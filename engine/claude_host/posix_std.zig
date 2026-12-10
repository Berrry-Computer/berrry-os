//! Digest, HMAC, AES-ECB, PBKDF2 and zlib for claude-qjs on Linux (the
//! Kindle build, hosts/kindle/build-claude-qjs.sh): macOS uses CommonCrypto
//! + libz (platform_posix.c), a static musl build has neither, so these come
//! from Zig's std, the same code as bare metal
//! (hosts/baremetal/src/claude_platform.zig bm_claude_*). Zig 0.17.
//! platform_posix.c calls them when built with -DCLAUDE_POSIX_STD.
const std = @import("std");

// https:// (posix_tls.zig) rides in the same object: one copy of std.crypto.
comptime {
    _ = @import("posix_tls.zig");
}

const sha2 = std.crypto.hash.sha2;
const Sha1 = std.crypto.hash.Sha1;
const Md5 = std.crypto.hash.Md5;
const hmac = std.crypto.auth.hmac;
const gpa = std.heap.c_allocator;

fn algIs(alg: [*:0]const u8, name: []const u8) bool {
    return std.ascii.eqlIgnoreCase(std.mem.span(alg), name);
}

fn hashInto(comptime H: type, p: []const u8, out: *[64]u8) c_int {
    var d: [H.digest_length]u8 = undefined;
    H.hash(p, &d, .{});
    @memcpy(out[0..d.len], &d);
    return d.len;
}

export fn claude_std_digest(alg: [*:0]const u8, p: [*]const u8, n: usize, out: *[64]u8) callconv(.c) c_int {
    const b = p[0..n];
    if (algIs(alg, "sha256")) return hashInto(sha2.Sha256, b, out);
    if (algIs(alg, "sha1")) return hashInto(Sha1, b, out);
    if (algIs(alg, "sha512")) return hashInto(sha2.Sha512, b, out);
    if (algIs(alg, "sha384")) return hashInto(sha2.Sha384, b, out);
    if (algIs(alg, "md5")) return hashInto(Md5, b, out);
    return -1;
}

fn macInto(comptime M: type, key: []const u8, p: []const u8, out: *[64]u8) c_int {
    var d: [M.mac_length]u8 = undefined;
    M.create(&d, p, key);
    @memcpy(out[0..d.len], &d);
    return d.len;
}

export fn claude_std_hmac(alg: [*:0]const u8, key: [*]const u8, klen: usize, p: [*]const u8, n: usize, out: *[64]u8) callconv(.c) c_int {
    const k = key[0..klen];
    const b = p[0..n];
    if (algIs(alg, "sha256")) return macInto(hmac.sha2.HmacSha256, k, b, out);
    if (algIs(alg, "sha1")) return macInto(hmac.HmacSha1, k, b, out);
    if (algIs(alg, "sha512")) return macInto(hmac.sha2.HmacSha512, k, b, out);
    if (algIs(alg, "sha384")) return macInto(hmac.sha2.HmacSha384, k, b, out);
    if (algIs(alg, "md5")) return macInto(hmac.HmacMd5, k, b, out);
    return -1;
}

fn ecb(comptime Aes: type, encrypt: bool, key: []const u8, in: []const u8, out: []u8) void {
    var i: usize = 0;
    if (encrypt) {
        const ctx = Aes.initEnc(key[0 .. Aes.key_bits / 8].*);
        while (i < in.len) : (i += 16) ctx.encrypt(out[i..][0..16], in[i..][0..16]);
    } else {
        const ctx = Aes.initDec(key[0 .. Aes.key_bits / 8].*);
        while (i < in.len) : (i += 16) ctx.decrypt(out[i..][0..16], in[i..][0..16]);
    }
}

export fn claude_std_aes_ecb(encrypt: c_int, key: [*]const u8, klen: usize, in: [*]const u8, out: [*]u8, len: usize) callconv(.c) c_int {
    if (len % 16 != 0) return -1;
    const aes = std.crypto.core.aes;
    switch (klen) {
        16 => ecb(aes.Aes128, encrypt != 0, key[0..klen], in[0..len], out[0..len]),
        32 => ecb(aes.Aes256, encrypt != 0, key[0..klen], in[0..len], out[0..len]),
        else => return -1,
    }
    return 0;
}

export fn claude_std_pbkdf2(alg: [*:0]const u8, pass: [*]const u8, plen: usize, salt: [*]const u8, slen: usize, iterations: c_uint, out: [*]u8, outlen: usize) callconv(.c) c_int {
    const pw = pass[0..plen];
    const s = salt[0..slen];
    const dk = out[0..outlen];
    const r = if (algIs(alg, "sha256"))
        std.crypto.pwhash.pbkdf2(dk, pw, s, iterations, hmac.sha2.HmacSha256)
    else if (algIs(alg, "sha1"))
        std.crypto.pwhash.pbkdf2(dk, pw, s, iterations, hmac.HmacSha1)
    else if (algIs(alg, "sha512"))
        std.crypto.pwhash.pbkdf2(dk, pw, s, iterations, hmac.sha2.HmacSha512)
    else
        return -1;
    r catch return -1;
    return 0;
}

const flate = std.compress.flate;
const Z_DATA_ERROR: c_int = -3;
const Z_MEM_ERROR: c_int = -4;

/// kind: 0 inflate 1 deflate 2 gunzip 3 gzip 4 inflateRaw 5 deflateRaw
/// 6 unzip (zlib or gzip); 7/8 brotli are not offered. *outp is malloc'd
/// (the host frees it with free()).
export fn claude_std_zlib(kind: c_int, in: [*]const u8, n: usize, outp: *?[*]u8, outn: *usize) callconv(.c) c_int {
    if (kind < 0 or kind > 6) return Z_DATA_ERROR;
    const src = in[0..n];
    var aw: std.Io.Writer.Allocating = .init(gpa);
    defer aw.deinit();
    if (kind == 1 or kind == 3 or kind == 5) {
        const container: flate.Container = switch (kind) {
            1 => .zlib,
            3 => .gzip,
            else => .raw,
        };
        const window = gpa.alloc(u8, flate.max_window_len) catch return Z_MEM_ERROR;
        defer gpa.free(window);
        var comp = flate.Compress.init(&aw.writer, window, container, .default) catch return Z_MEM_ERROR;
        comp.writer.writeAll(src) catch return Z_MEM_ERROR;
        comp.finish() catch return Z_MEM_ERROR;
    } else {
        const container: flate.Container = switch (kind) {
            0 => .zlib,
            2 => .gzip,
            4 => .raw,
            else => if (n >= 2 and src[0] == 0x1f and src[1] == 0x8b) .gzip else .zlib,
        };
        var r: std.Io.Reader = .fixed(src);
        var dec = flate.Decompress.init(&r, container, &.{});
        _ = dec.reader.streamRemaining(&aw.writer) catch return Z_DATA_ERROR;
    }
    const bytes = aw.written();
    const buf: [*]u8 = @ptrCast(std.c.malloc(@max(bytes.len, 1)) orelse return Z_MEM_ERROR);
    @memcpy(buf[0..bytes.len], bytes);
    outp.* = buf;
    outn.* = bytes.len;
    return 0;
}
