;; WASI environment fixture. Regenerate with:
;; wat2wasm environment.wat -o environment.wasm
(module
  (import "wasi_snapshot_preview1" "environ_sizes_get"
    (func $sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "environ_get"
    (func $get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write"
    (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 65535) "\0a")
  (func (export "_start")
    (local $i i32) (local $ptr i32) (local $length i32)
    (if (call $sizes (i32.const 1024) (i32.const 1028)) (then unreachable))
    (if (i32.gt_u (i32.load (i32.const 1024)) (i32.const 256)) (then unreachable))
    (if (i32.gt_u (i32.load (i32.const 1028)) (i32.const 60000)) (then unreachable))
    (if (call $get (i32.const 0) (i32.const 4096)) (then unreachable))
    (i32.store (i32.const 2056) (i32.const 65535))
    (i32.store (i32.const 2060) (i32.const 1))
    (block $done
      (loop $entries
        (br_if $done (i32.ge_u (local.get $i) (i32.load (i32.const 1024))))
        (local.set $ptr (i32.load (i32.mul (local.get $i) (i32.const 4))))
        (local.set $length (i32.const 0))
        (block $end_string
          (loop $bytes
            (if (i32.ge_u (i32.add (local.get $ptr) (local.get $length)) (i32.const 64096))
              (then unreachable))
            (br_if $end_string (i32.eqz (i32.load8_u (i32.add (local.get $ptr) (local.get $length)))))
            (local.set $length (i32.add (local.get $length) (i32.const 1)))
            (br $bytes)))
        (i32.store (i32.const 2048) (local.get $ptr))
        (i32.store (i32.const 2052) (local.get $length))
        (if (call $write (i32.const 1) (i32.const 2048) (i32.const 2) (i32.const 2064))
          (then unreachable))
        (if (i32.ne (i32.load (i32.const 2064)) (i32.add (local.get $length) (i32.const 1)))
          (then unreachable))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $entries)))))
