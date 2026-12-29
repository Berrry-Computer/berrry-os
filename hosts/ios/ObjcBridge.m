/* env.objc: a JS-to-Objective-C bridge for the iOS host (ObjcBridge.h,
 * docs/ios-berrry-os.md "env.objc").
 *
 * Calls go through NSMethodSignature + NSInvocation, so anything the runtime
 * can describe is reachable; no code is generated (iOS forbids it), which is
 * why blocks come in a fixed set of shapes written here. Handles are a
 * QuickJS class whose finalizer releases the object. Every entry point runs
 * on the JS thread; env.objc.main() hops to main with dispatch_sync (main
 * never waits for JS, docs/threading.md). Blocks and delegates may be called
 * on any thread: they box their arguments as Objective-C objects and post
 * the JS callback to the JS thread, so JS never runs on main. */
#import "ObjcBridge.h"
#if BERRRY_OBJC_BRIDGE
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#include <ctype.h>
#include <math.h>
#include "../../engine/engine.h"

static JSClassID objc_class_id;
static void (^g_post)(dispatch_block_t);
static void (^g_after)(void);

/* ---- callbacks: JS functions that blocks and delegates call ----
 * Only the JS thread touches the table. A token (captured by its block or
 * held by its delegate) frees its entry when it deallocs; forget_all empties
 * the table before a context goes, and ids are never reused, so a late call
 * finds nothing. */
typedef struct { JSContext *ctx; JSValue fn; } ObjcCallback;
static NSMutableDictionary<NSNumber *, NSValue *> *g_callbacks;
static NSUInteger g_next_callback = 1;

static void callback_free(NSUInteger cid) {
    NSValue *v = g_callbacks[@(cid)];
    if (!v) return;
    ObjcCallback *cb = v.pointerValue;
    [g_callbacks removeObjectForKey:@(cid)];
    JS_FreeValue(cb->ctx, cb->fn);
    free(cb);
}
void berrry_objc_forget_all(void) {
    for (NSNumber *key in g_callbacks.allKeys) callback_free(key.unsignedIntegerValue);
}
static NSUInteger callback_add(JSContext *ctx, JSValueConst fn) {
    if (!g_callbacks) g_callbacks = [NSMutableDictionary dictionary];
    ObjcCallback *cb = calloc(1, sizeof(*cb));
    cb->ctx = ctx;
    cb->fn = JS_DupValue(ctx, fn);
    NSUInteger cid = g_next_callback++;
    g_callbacks[@(cid)] = [NSValue valueWithPointer:cb];
    return cid;
}

@interface BerrryObjcToken : NSObject
@property(nonatomic, readonly) NSUInteger cid;
@end
@implementation BerrryObjcToken
- (instancetype)initWithId:(NSUInteger)cid { if ((self = [super init])) _cid = cid; return self; }
- (void)dealloc {
    NSUInteger cid = _cid;
    void (^post)(dispatch_block_t) = g_post;
    if (post) post(^{ callback_free(cid); });
}
@end

/* A struct field set (CGRect ...) on its way to JS as a plain object. */
@interface BerrryObjcStruct : NSObject
@property(nonatomic, copy) NSDictionary<NSString *, NSNumber *> *fields;
@end
@implementation BerrryObjcStruct
@end

/* ---- handles ---- */
static void handle_finalizer(JSRuntime *rt, JSValue val) {
    (void)rt;
    void *p = JS_GetOpaque(val, objc_class_id);
    if (!p) return;
    id obj = (__bridge_transfer id)p;
    // UIKit objects dealloc on main.
    if (!NSThread.isMainThread && [obj isKindOfClass:UIResponder.class])
        dispatch_async(dispatch_get_main_queue(), ^{ (void)obj; });
}
static JSClassDef handle_class = { "ObjcHandle", .finalizer = handle_finalizer };

static JSValue new_handle(JSContext *ctx, id obj) {
    if (!obj) return JS_NULL;
    JSValue h = JS_NewObjectClass(ctx, (int)objc_class_id);
    if (JS_IsException(h)) return h;
    JS_SetOpaque(h, (__bridge_retained void *)obj);
    return h;
}
static BOOL is_handle(JSValueConst v) { return JS_GetClassID(v) == objc_class_id && JS_IsObject(v); }
static id handle_object(JSValueConst v) {
    void *p = JS_GetOpaque(v, objc_class_id);
    return p ? (__bridge id)p : nil;
}

static NSString *js_nsstring(JSContext *ctx, JSValueConst v) {
    const char *s = JS_ToCString(ctx, v);
    if (!s) return nil;
    NSString *r = [NSString stringWithUTF8String:s];
    JS_FreeCString(ctx, s);
    return r;
}

/* ---- JS -> Objective-C objects ---- */
static id js_to_object(JSContext *ctx, JSValueConst v, NSString **err, int depth) {
    if (depth > 32) { *err = @"value nested too deep"; return nil; }
    if (JS_IsUndefined(v) || JS_IsNull(v)) return nil;
    if (is_handle(v)) return handle_object(v);
    if (JS_IsBool(v)) return JS_ToBool(ctx, v) ? @YES : @NO;
    if (JS_IsNumber(v)) {
        double d; JS_ToFloat64(ctx, &d, v);
        if (d == (double)(long long)d && fabs(d) < 9007199254740992.0) return @((long long)d);
        return @(d);
    }
    if (JS_IsString(v)) return js_nsstring(ctx, v);
    if (JS_IsFunction(ctx, v)) { *err = @"a function: pass env.objc.block(shape, fn) for a block"; return nil; }
    if (!JS_IsObject(v)) { *err = @"unsupported JS value"; return nil; }
    size_t size;
    uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, v);
    if (bytes) return [NSData dataWithBytes:bytes length:size];
    JS_FreeValue(ctx, JS_GetException(ctx));   // not an ArrayBuffer
    size_t offset, length, per;
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, v, &offset, &length, &per);
    if (!JS_IsException(buffer)) {
        bytes = JS_GetArrayBuffer(ctx, &size, buffer);
        NSData *data = bytes && offset + length <= size ? [NSData dataWithBytes:bytes + offset length:length] : nil;
        JS_FreeValue(ctx, buffer);
        if (data) return data;
        *err = @"detached typed array"; return nil;
    }
    JS_FreeValue(ctx, JS_GetException(ctx));
    if (JS_IsArray(ctx, v)) {
        JSValue lenv = JS_GetPropertyStr(ctx, v, "length");
        uint32_t n = 0; JS_ToUint32(ctx, &n, lenv); JS_FreeValue(ctx, lenv);
        NSMutableArray *out = [NSMutableArray arrayWithCapacity:n];
        for (uint32_t i = 0; i < n; i++) {
            JSValue e = JS_GetPropertyUint32(ctx, v, i);
            id o = js_to_object(ctx, e, err, depth + 1);
            JS_FreeValue(ctx, e);
            if (*err) return nil;
            [out addObject:o ?: NSNull.null];
        }
        return out;
    }
    JSPropertyEnum *props; uint32_t count;
    if (JS_GetOwnPropertyNames(ctx, &props, &count, v, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        *err = @"unreadable object"; return nil;
    }
    NSMutableDictionary *out = [NSMutableDictionary dictionaryWithCapacity:count];
    for (uint32_t i = 0; i < count; i++) {
        if (!*err) {
            const char *key = JS_AtomToCString(ctx, props[i].atom);
            JSValue e = JS_GetProperty(ctx, v, props[i].atom);
            id o = js_to_object(ctx, e, err, depth + 1);
            if (key && !*err) out[@(key)] = o ?: NSNull.null;
            JS_FreeValue(ctx, e);
            if (key) JS_FreeCString(ctx, key);
        }
        JS_FreeAtom(ctx, props[i].atom);
    }
    js_free(ctx, props);
    return *err ? nil : out;
}

/* ---- Objective-C objects -> JS ----
 * Shallow (call results, callback arguments): strings, numbers, booleans,
 * nil/NSNull and struct boxes become JS values, every other object a
 * handle. Deep (toJS): NSArray, NSDictionary, NSData and NSDate too. */
static JSValue object_to_js(JSContext *ctx, id o, BOOL deep, int depth) {
    if (!o || o == (id)NSNull.null) return JS_NULL;
    if ([o isKindOfClass:NSString.class]) return JS_NewString(ctx, [o UTF8String] ?: "");
    if ([o isKindOfClass:NSNumber.class]) {
        NSNumber *n = o;
        if (CFGetTypeID((__bridge CFTypeRef)n) == CFBooleanGetTypeID()) return JS_NewBool(ctx, n.boolValue);
        if (CFNumberIsFloatType((__bridge CFNumberRef)n)) return JS_NewFloat64(ctx, n.doubleValue);
        if (n.objCType[0] == 'Q' || n.objCType[0] == 'L') return JS_NewFloat64(ctx, (double)n.unsignedLongLongValue);
        return JS_NewInt64(ctx, n.longLongValue);
    }
    if ([o isKindOfClass:BerrryObjcStruct.class]) {
        JSValue obj = JS_NewObject(ctx);
        NSDictionary *fields = ((BerrryObjcStruct *)o).fields;
        for (NSString *k in fields) JS_SetPropertyStr(ctx, obj, k.UTF8String, JS_NewFloat64(ctx, [fields[k] doubleValue]));
        return obj;
    }
    if (deep && depth < 32) {
        if ([o isKindOfClass:NSArray.class]) {
            JSValue arr = JS_NewArray(ctx);
            uint32_t i = 0;
            for (id e in (NSArray *)o) JS_SetPropertyUint32(ctx, arr, i++, object_to_js(ctx, e, YES, depth + 1));
            return arr;
        }
        if ([o isKindOfClass:NSDictionary.class]) {
            JSValue obj = JS_NewObject(ctx);
            for (id k in (NSDictionary *)o)
                JS_SetPropertyStr(ctx, obj, [[k description] UTF8String], object_to_js(ctx, ((NSDictionary *)o)[k], YES, depth + 1));
            return obj;
        }
        if ([o isKindOfClass:NSData.class]) return js_new_uint8array(ctx, [o bytes], [o length]);
        if ([o isKindOfClass:NSDate.class]) return JS_NewFloat64(ctx, [o timeIntervalSince1970] * 1000.0);
    }
    return new_handle(ctx, o);
}

/* ---- type encodings ---- */
static const char *skip_qualifiers(const char *t) {
    while (*t && strchr("rnNoORVA", *t)) t++;
    return t;
}
typedef enum { ST_NONE, ST_RECT, ST_POINT, ST_SIZE, ST_RANGE, ST_INSETS, ST_VECTOR } StructKind;
static StructKind struct_kind(const char *t) {
    if (!strncmp(t, "{CGRect=", 8)) return ST_RECT;
    if (!strncmp(t, "{CGPoint=", 9)) return ST_POINT;
    if (!strncmp(t, "{CGSize=", 8)) return ST_SIZE;
    if (!strncmp(t, "{_NSRange=", 10) || !strncmp(t, "{NSRange=", 9)) return ST_RANGE;
    if (!strncmp(t, "{UIEdgeInsets=", 14)) return ST_INSETS;
    if (!strncmp(t, "{CGVector=", 10)) return ST_VECTOR;
    return ST_NONE;
}
static BOOL scalar_type(char c) { return c && strchr("cCsSiIlLqQfdB", c) != NULL; }
/* What the bridge can pass (arg) or return. */
static BOOL supported(const char *t, BOOL arg) {
    t = skip_qualifiers(t);
    switch (t[0]) {
    case '@': case '#': case ':': case '*': return YES;
    case 'v': return !arg;
    case '{': return struct_kind(t) != ST_NONE;
    case '^': return arg;   // NULL, or an out slot for ^@
    default: return scalar_type(t[0]);
    }
}

static double prop_num(JSContext *ctx, JSValueConst obj, const char *a, const char *b) {
    JSValue v = JS_GetPropertyStr(ctx, obj, a);
    if (JS_IsUndefined(v) && b) v = JS_GetPropertyStr(ctx, obj, b);
    double d = 0; JS_ToFloat64(ctx, &d, v);
    JS_FreeValue(ctx, v);
    return d;
}
static void js_to_struct(JSContext *ctx, JSValueConst v, StructKind k, void *buf) {
    switch (k) {
    case ST_RECT: *(CGRect *)buf = CGRectMake(prop_num(ctx, v, "x", NULL), prop_num(ctx, v, "y", NULL),
                                              prop_num(ctx, v, "w", "width"), prop_num(ctx, v, "h", "height")); break;
    case ST_POINT: *(CGPoint *)buf = CGPointMake(prop_num(ctx, v, "x", NULL), prop_num(ctx, v, "y", NULL)); break;
    case ST_SIZE: *(CGSize *)buf = CGSizeMake(prop_num(ctx, v, "w", "width"), prop_num(ctx, v, "h", "height")); break;
    case ST_RANGE: *(NSRange *)buf = NSMakeRange((NSUInteger)prop_num(ctx, v, "location", "loc"),
                                                 (NSUInteger)prop_num(ctx, v, "length", "len")); break;
    case ST_INSETS: *(UIEdgeInsets *)buf = UIEdgeInsetsMake(prop_num(ctx, v, "top", NULL), prop_num(ctx, v, "left", NULL),
                                                            prop_num(ctx, v, "bottom", NULL), prop_num(ctx, v, "right", NULL)); break;
    case ST_VECTOR: *(CGVector *)buf = CGVectorMake(prop_num(ctx, v, "dx", NULL), prop_num(ctx, v, "dy", NULL)); break;
    default: break;
    }
}
static BerrryObjcStruct *struct_box(StructKind k, const void *buf) {
    BerrryObjcStruct *s = [BerrryObjcStruct new];
    switch (k) {
    case ST_RECT: { CGRect r = *(const CGRect *)buf;
        s.fields = @{@"x":@(r.origin.x), @"y":@(r.origin.y), @"w":@(r.size.width), @"h":@(r.size.height)}; break; }
    case ST_POINT: { CGPoint p = *(const CGPoint *)buf; s.fields = @{@"x":@(p.x), @"y":@(p.y)}; break; }
    case ST_SIZE: { CGSize z = *(const CGSize *)buf; s.fields = @{@"w":@(z.width), @"h":@(z.height)}; break; }
    case ST_RANGE: { NSRange r = *(const NSRange *)buf; s.fields = @{@"location":@(r.location), @"length":@(r.length)}; break; }
    case ST_INSETS: { UIEdgeInsets e = *(const UIEdgeInsets *)buf;
        s.fields = @{@"top":@(e.top), @"left":@(e.left), @"bottom":@(e.bottom), @"right":@(e.right)}; break; }
    case ST_VECTOR: { CGVector v = *(const CGVector *)buf; s.fields = @{@"dx":@(v.dx), @"dy":@(v.dy)}; break; }
    default: return nil;
    }
    return s;
}

/* Raw bytes of one value of type t as an object (NSNull for nil or what the
 * bridge does not convert). Objects are retained by the caller's strong ref. */
static id box_raw(const char *t, const void *buf) {
    t = skip_qualifiers(t);
    switch (t[0]) {
    case '@': case '#': { id o = (__bridge id)*(void *const *)buf; return o ?: NSNull.null; }
    case ':': { SEL s = *(const SEL *)buf; return s ? NSStringFromSelector(s) : NSNull.null; }
    case '*': { const char *s = *(const char *const *)buf; return s ? @(s) : NSNull.null; }
    case 'B': return *(const bool *)buf ? @YES : @NO;
    case 'c': return @(*(const signed char *)buf);
    case 'C': return @(*(const unsigned char *)buf);
    case 's': return @(*(const short *)buf);
    case 'S': return @(*(const unsigned short *)buf);
    case 'i': return @(*(const int *)buf);
    case 'I': return @(*(const unsigned int *)buf);
    case 'l': return @(*(const long *)buf);
    case 'L': return @(*(const unsigned long *)buf);
    case 'q': return @(*(const long long *)buf);
    case 'Q': return @(*(const unsigned long long *)buf);
    case 'f': return @(*(const float *)buf);
    case 'd': return @(*(const double *)buf);
    case '{': { StructKind k = struct_kind(t); return k ? struct_box(k, buf) : NSNull.null; }
    default: return NSNull.null;
    }
}

/* Selectors whose result the caller owns (+1), by the ARC family rules. */
static BOOL in_family(const char *name, const char *family) {
    while (*name == '_') name++;
    size_t n = strlen(family);
    return !strncmp(name, family, n) && !islower((unsigned char)name[n]);
}
static BOOL returns_owned(const char *sel) {
    return in_family(sel, "alloc") || in_family(sel, "new") || in_family(sel, "copy") ||
           in_family(sel, "mutableCopy") || in_family(sel, "init");
}

/* ---- calls ---- */
static JSValue invoke(JSContext *ctx, id target, JSValueConst selv, int argc, JSValueConst *argv, BOOL onMain) {
    if (!target) return JS_ThrowTypeError(ctx, "objc: call on a null handle");
    NSString *selName = JS_IsString(selv) ? js_nsstring(ctx, selv) : nil;
    if (!selName.length) return JS_ThrowTypeError(ctx, "objc: selector must be a string");
    SEL sel = NSSelectorFromString(selName);
    NSMethodSignature *sig = nil;
    @try { sig = [target methodSignatureForSelector:sel]; } @catch (NSException *e) { sig = nil; }
    if (!sig) return JS_ThrowTypeError(ctx, "objc: %s does not respond to %s",
                                       object_getClassName(target), selName.UTF8String);
    NSUInteger nargs = sig.numberOfArguments - 2;
    if ((NSUInteger)argc != nargs)
        return JS_ThrowTypeError(ctx, "objc: %s takes %lu argument(s), got %d",
                                 selName.UTF8String, (unsigned long)nargs, argc);
    const char *rtype = skip_qualifiers(sig.methodReturnType);
    if (!supported(rtype, NO))
        return JS_ThrowTypeError(ctx, "objc: %s returns unsupported type %s", selName.UTF8String, rtype);
    NSInvocation *inv = [NSInvocation invocationWithMethodSignature:sig];
    inv.target = target;
    inv.selector = sel;
    // Objects alive until retainArguments (precise: ARC may not end it early).
    __attribute__((objc_precise_lifetime)) NSMutableArray *keep = [NSMutableArray array];
    // ^@ out parameters: a JS array gets the value written there as [0].
    void *outSlots[16]; int outArg[16]; int outCount = 0;
    void **outs_p = outSlots;   // blocks cannot capture the array itself
    for (NSUInteger i = 0; i < nargs; i++) {
        const char *t = skip_qualifiers([sig getArgumentTypeAtIndex:i + 2]);
        JSValueConst v = argv[i];
        NSUInteger size = 0, align = 0;
        NSGetSizeAndAlignment(t, &size, &align);
        if (!supported(t, YES) || size > 64)
            return JS_ThrowTypeError(ctx, "objc: %s argument %lu has unsupported type %s",
                                     selName.UTF8String, (unsigned long)i + 1, t);
        _Alignas(16) unsigned char buf[64];
        memset(buf, 0, sizeof buf);
        switch (t[0]) {
        case '@': case '#': {
            id o = nil;
            if (t[0] == '#' && JS_IsString(v)) {
                o = NSClassFromString(js_nsstring(ctx, v));
                if (!o) return JS_ThrowTypeError(ctx, "objc: no class %s", [js_nsstring(ctx, v) UTF8String]);
            } else if (t[1] == '?') {   // a block: only env.objc.block() handles
                if (!(JS_IsNull(v) || JS_IsUndefined(v) || is_handle(v)))
                    return JS_ThrowTypeError(ctx, "objc: %s argument %lu is a block: pass env.objc.block(shape, fn)",
                                             selName.UTF8String, (unsigned long)i + 1);
                o = is_handle(v) ? handle_object(v) : nil;
            } else {
                NSString *err = nil;
                o = js_to_object(ctx, v, &err, 0);
                if (err) return JS_ThrowTypeError(ctx, "objc: %s argument %lu: %s",
                                                  selName.UTF8String, (unsigned long)i + 1, err.UTF8String);
            }
            if (o) [keep addObject:o];
            *(void **)buf = (__bridge void *)o;
            break;
        }
        case ':': {
            NSString *s = JS_IsString(v) ? js_nsstring(ctx, v) : nil;
            *(SEL *)buf = s.length ? NSSelectorFromString(s) : NULL;
            break;
        }
        case '*': {
            NSString *s = (JS_IsNull(v) || JS_IsUndefined(v)) ? nil : js_nsstring(ctx, v);
            if (s) [keep addObject:s];
            *(const char **)buf = s.UTF8String;
            break;
        }
        case '{': js_to_struct(ctx, v, struct_kind(t), buf); break;
        case '^':
            if (JS_IsNull(v) || JS_IsUndefined(v)) { *(void **)buf = NULL; break; }
            if (t[1] == '@' && JS_IsArray(ctx, v) && outCount < 16) {
                outSlots[outCount] = NULL;
                outArg[outCount] = (int)i;
                *(void ***)buf = &outSlots[outCount];
                outCount++;
                break;
            }
            return JS_ThrowTypeError(ctx, "objc: %s argument %lu is a pointer (%s): pass null%s",
                                     selName.UTF8String, (unsigned long)i + 1, t,
                                     t[1] == '@' ? " or [] for an out value" : "");
        case 'f': { double d = 0; JS_ToFloat64(ctx, &d, v); *(float *)buf = (float)d; break; }
        case 'd': { double d = 0; JS_ToFloat64(ctx, &d, v); *(double *)buf = d; break; }
        case 'B': *(bool *)buf = JS_ToBool(ctx, v); break;
        default: {
            int64_t n = 0;
            if (JS_IsBool(v)) n = JS_ToBool(ctx, v);
            else if (JS_ToInt64Ext(ctx, &n, v) < 0) return JS_EXCEPTION;
            switch (t[0]) {
            case 'c': *(signed char *)buf = (signed char)n; break;
            case 'C': *(unsigned char *)buf = (unsigned char)n; break;
            case 's': *(short *)buf = (short)n; break;
            case 'S': *(unsigned short *)buf = (unsigned short)n; break;
            case 'i': *(int *)buf = (int)n; break;
            case 'I': *(unsigned int *)buf = (unsigned int)n; break;
            case 'l': *(long *)buf = (long)n; break;
            case 'L': *(unsigned long *)buf = (unsigned long)n; break;
            case 'q': *(long long *)buf = n; break;
            case 'Q': *(unsigned long long *)buf = (unsigned long long)n; break;
            }
        }
        }
        [inv setArgument:buf atIndex:(NSInteger)i + 2];
    }
    [inv retainArguments];
    BOOL owned = returns_owned(sel_getName(sel));
    BOOL consumesSelf = in_family(sel_getName(sel), "init");
    NSUInteger rlen = sig.methodReturnLength;
    __block id result = nil;
    __block NSString *thrown = nil;
    NSMutableArray *outs = [NSMutableArray array];
    void (^run)(void) = ^{
        @autoreleasepool {
            @try {
                // init consumes its receiver: give it a reference of its own,
                // so the handle that made the call keeps its own.
                if (consumesSelf) CFRetain((__bridge CFTypeRef)target);
                [inv invoke];
                if (rtype[0] == 'v') result = nil;
                else if (rtype[0] == '@' || rtype[0] == '#') {
                    void *p = NULL;
                    [inv getReturnValue:&p];
                    id o = owned ? (__bridge_transfer id)p : (__bridge id)p;
                    result = o ?: NSNull.null;
                } else {
                    void *rbuf = calloc(1, rlen < 16 ? 16 : rlen);
                    [inv getReturnValue:rbuf];
                    result = box_raw(rtype, rbuf);
                    free(rbuf);
                }
                for (int k = 0; k < outCount; k++) {
                    id o = (__bridge id)outs_p[k];   // autoreleased by the callee: keep it
                    [outs addObject:o ?: NSNull.null];
                }
            } @catch (NSException *e) {
                thrown = [NSString stringWithFormat:@"%@: %@", e.name, e.reason];
            }
        }
    };
    if (onMain && !NSThread.isMainThread) dispatch_sync(dispatch_get_main_queue(), run);
    else run();
    if (thrown) return JS_ThrowInternalError(ctx, "objc: %s raised %s", selName.UTF8String, thrown.UTF8String);
    for (int k = 0; k < (int)outs.count; k++) {
        JSValue v = object_to_js(ctx, outs[k], NO, 0);
        JS_SetPropertyUint32(ctx, argv[outArg[k]], 0, v);
    }
    if (rtype[0] == 'v') return JS_UNDEFINED;
    return object_to_js(ctx, result, NO, 0);
}

/* env.objc.call(h, sel, ...) / h.call(sel, ...) */
static JSValue js_call(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
    (void)this_val;
    if (argc < 2 || !is_handle(argv[0])) return JS_ThrowTypeError(ctx, "objc: call(handle, selector, ...args)");
    return invoke(ctx, handle_object(argv[0]), argv[1], argc - 2, argv + 2, magic);
}
static JSValue js_handle_call(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
    if (!is_handle(this_val)) return JS_ThrowTypeError(ctx, "objc: not a handle");
    if (argc < 1) return JS_ThrowTypeError(ctx, "objc: call(selector, ...args)");
    return invoke(ctx, handle_object(this_val), argv[0], argc - 1, argv + 1, magic);
}

static JSValue js_cls(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1 || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx, "objc: cls(name)");
    Class c = NSClassFromString(js_nsstring(ctx, argv[0]));
    return c ? new_handle(ctx, c) : JS_NULL;
}

static JSValue responds(JSContext *ctx, JSValueConst h, JSValueConst selv) {
    if (!is_handle(h)) return JS_FALSE;
    id o = handle_object(h);
    NSString *s = JS_IsString(selv) ? js_nsstring(ctx, selv) : nil;
    if (!o || !s.length) return JS_FALSE;
    return JS_NewBool(ctx, [o respondsToSelector:NSSelectorFromString(s)]);
}
static JSValue js_responds(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    return argc < 2 ? JS_FALSE : responds(ctx, argv[0], argv[1]);
}
static JSValue js_handle_responds(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    return argc < 1 ? JS_FALSE : responds(ctx, this_val, argv[0]);
}

static JSValue js_tojs(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1 || !is_handle(argv[0])) return argc ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
    return object_to_js(ctx, handle_object(argv[0]), YES, 0);
}
static JSValue js_handle_tojs(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc; (void)argv;
    return is_handle(this_val) ? object_to_js(ctx, handle_object(this_val), YES, 0) : JS_UNDEFINED;
}
static JSValue js_handle_tostring(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc; (void)argv;
    id o = is_handle(this_val) ? handle_object(this_val) : nil;
    NSString *d = nil;
    @try { d = [o description]; } @catch (NSException *e) { d = nil; }
    return JS_NewString(ctx, (d ?: @"<objc>").UTF8String);
}
static JSValue js_handle_classname(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)argc; (void)argv;
    id o = is_handle(this_val) ? handle_object(this_val) : nil;
    return o ? JS_NewString(ctx, object_getClassName(o)) : JS_NULL;
}
static JSValue js_is_handle(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)ctx; (void)this_val;
    return JS_NewBool(ctx, argc > 0 && is_handle(argv[0]));
}

/* ---- pins: objects kept past their handle, a hot reload included ---- */
static NSMutableDictionary<NSNumber *, id> *g_pins;
static int g_next_pin = 1;
static JSValue js_pin(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    id o = argc > 0 && is_handle(argv[0]) ? handle_object(argv[0]) : nil;
    if (!o) return JS_ThrowTypeError(ctx, "objc: pin(handle)");
    if (!g_pins) g_pins = [NSMutableDictionary dictionary];
    int n = g_next_pin++;
    g_pins[@(n)] = o;
    return JS_NewInt32(ctx, n);
}
static JSValue js_from_pin(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int n = 0;
    if (argc < 1 || JS_ToInt32(ctx, &n, argv[0]) < 0) return JS_NULL;
    return new_handle(ctx, g_pins[@(n)]);
}
static JSValue js_release(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int n = 0;
    if (argc < 1 || JS_ToInt32(ctx, &n, argv[0]) < 0 || !g_pins[@(n)]) return JS_FALSE;
    id o = g_pins[@(n)];
    [g_pins removeObjectForKey:@(n)];
    if (!NSThread.isMainThread && [o isKindOfClass:UIResponder.class])
        dispatch_async(dispatch_get_main_queue(), ^{ (void)o; });
    return JS_TRUE;
}

/* ---- delivering a call from Objective-C to JS ---- */
static void fire(NSUInteger cid, NSArray *args) {
    void (^post)(dispatch_block_t) = g_post;
    if (!post) return;
    post(^{
        NSValue *v = g_callbacks[@(cid)];
        if (!v) return;   // freed, or made by a context that is gone
        ObjcCallback *cb = v.pointerValue;
        JSContext *ctx = cb->ctx;
        JSValue fn = JS_DupValue(ctx, cb->fn);   // the callback may free its own entry
        int n = (int)args.count;
        JSValue *jsargs = n ? calloc((size_t)n, sizeof(JSValue)) : NULL;
        for (int i = 0; i < n; i++) jsargs[i] = object_to_js(ctx, args[i], NO, 0);
        JSValue r = JS_Call(ctx, fn, JS_UNDEFINED, n, jsargs);
        if (JS_IsException(r)) dump_exception(ctx);
        JS_FreeValue(ctx, r);
        for (int i = 0; i < n; i++) JS_FreeValue(ctx, jsargs[i]);
        free(jsargs);
        JS_FreeValue(ctx, fn);
        if (g_after) g_after();
    });
}

/* ---- blocks: a fixed set of shapes (no runtime code generation on iOS) ----
 * Shapes are the block's type encoding without the "@?" for the block
 * itself: "v" void(^)(void), "vB" (BOOL), "vB@" (BOOL, NSError*), "v@"
 * (id), "v@@" (id, NSError*), "vq" (NSInteger), "vd" (double). */
static JSValue js_block(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2 || !JS_IsString(argv[0]) || !JS_IsFunction(ctx, argv[1]))
        return JS_ThrowTypeError(ctx, "objc: block(shape, fn)");
    NSString *shape = [js_nsstring(ctx, argv[0]) stringByReplacingOccurrencesOfString:@"@?" withString:@""];
    // NSInteger is "l" or "q" depending on the platform; accept both.
    if ([shape isEqualToString:@"vl"]) shape = @"vq";
    BerrryObjcToken *tok = nil;
    id blk = nil;
#define TOKEN() (tok = [[BerrryObjcToken alloc] initWithId:callback_add(ctx, argv[1])])
    if ([shape isEqualToString:@"v"]) { TOKEN(); blk = [^{ fire(tok.cid, @[]); } copy]; }
    else if ([shape isEqualToString:@"vB"]) { TOKEN(); blk = [^(BOOL b) { fire(tok.cid, @[@(b)]); } copy]; }
    else if ([shape isEqualToString:@"vB@"]) {
        TOKEN(); blk = [^(BOOL b, id e) { fire(tok.cid, @[@(b), e ?: NSNull.null]); } copy];
    } else if ([shape isEqualToString:@"v@"]) { TOKEN(); blk = [^(id o) { fire(tok.cid, @[o ?: NSNull.null]); } copy]; }
    else if ([shape isEqualToString:@"v@@"]) {
        TOKEN(); blk = [^(id o, id e) { fire(tok.cid, @[o ?: NSNull.null, e ?: NSNull.null]); } copy];
    } else if ([shape isEqualToString:@"vq"]) { TOKEN(); blk = [^(NSInteger n) { fire(tok.cid, @[@(n)]); } copy]; }
    else if ([shape isEqualToString:@"vd"]) { TOKEN(); blk = [^(double d) { fire(tok.cid, @[@(d)]); } copy]; }
#undef TOKEN
    if (!blk) return JS_ThrowTypeError(ctx, "objc: block shape %s is not one of v, vB, vB@, v@, v@@, vq, vd",
                                       shape.UTF8String);
    return new_handle(ctx, blk);
}

/* ---- delegates: forwardInvocation: to JS ----
 * Answers the protocol's methods that JS implemented, on any thread, by
 * posting them to the JS thread. The call returns before JS runs, so a
 * method with a result gets zero (nil, 0, NO). */
@interface BerrryObjcDelegate : NSObject
@property(nonatomic) Protocol *protocol;
@property(nonatomic, copy) NSDictionary<NSString *, BerrryObjcToken *> *methods;
@property(nonatomic, copy) NSDictionary<NSString *, NSString *> *types;
@end
@implementation BerrryObjcDelegate
- (BOOL)conformsToProtocol:(Protocol *)p {
    return protocol_isEqual(p, _protocol) || protocol_conformsToProtocol(_protocol, p) || [super conformsToProtocol:p];
}
- (BOOL)respondsToSelector:(SEL)s {
    return _methods[NSStringFromSelector(s)] != nil || [super respondsToSelector:s];
}
- (NSMethodSignature *)methodSignatureForSelector:(SEL)s {
    NSString *types = _types[NSStringFromSelector(s)];
    if (types) return [NSMethodSignature signatureWithObjCTypes:types.UTF8String];
    return [super methodSignatureForSelector:s];
}
- (void)forwardInvocation:(NSInvocation *)inv {
    BerrryObjcToken *tok = _methods[NSStringFromSelector(inv.selector)];
    if (!tok) { [super forwardInvocation:inv]; return; }
    NSMethodSignature *sig = inv.methodSignature;
    NSMutableArray *args = [NSMutableArray array];
    for (NSUInteger i = 2; i < sig.numberOfArguments; i++) {
        const char *t = [sig getArgumentTypeAtIndex:i];
        NSUInteger size = 0;
        NSGetSizeAndAlignment(t, &size, NULL);
        void *buf = calloc(1, size < 16 ? 16 : size);
        [inv getArgument:buf atIndex:(NSInteger)i];
        [args addObject:box_raw(t, buf) ?: NSNull.null];
        free(buf);
    }
    NSUInteger rlen = sig.methodReturnLength;
    if (rlen) {
        void *zero = calloc(1, rlen);
        [inv setReturnValue:zero];
        free(zero);
    }
    fire(tok.cid, args);
}
@end

static const char *protocol_types(Protocol *p, SEL s) {
    for (int required = 1; required >= 0; required--) {
        struct objc_method_description d = protocol_getMethodDescription(p, s, (BOOL)required, YES);
        if (d.types) return d.types;
    }
    return NULL;
}
static JSValue js_delegate(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2 || !JS_IsString(argv[0]) || !JS_IsObject(argv[1]))
        return JS_ThrowTypeError(ctx, "objc: delegate(protocolName, {selector: fn, ...})");
    NSString *name = js_nsstring(ctx, argv[0]);
    Protocol *p = NSProtocolFromString(name);
    if (!p) return JS_ThrowTypeError(ctx, "objc: no protocol %s", name.UTF8String);
    JSPropertyEnum *props; uint32_t count;
    if (JS_GetOwnPropertyNames(ctx, &props, &count, argv[1], JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
        return JS_EXCEPTION;
    NSMutableDictionary *methods = [NSMutableDictionary dictionary], *types = [NSMutableDictionary dictionary];
    NSString *bad = nil;
    // Check every method before registering any callback.
    for (uint32_t i = 0; i < count && !bad; i++) {
        const char *key = JS_AtomToCString(ctx, props[i].atom);
        JSValue fn = JS_GetProperty(ctx, argv[1], props[i].atom);
        const char *t = key ? protocol_types(p, sel_registerName(key)) : NULL;
        if (!t) bad = [NSString stringWithFormat:@"%s is not a method of %@", key ?: "?", name];
        else if (!JS_IsFunction(ctx, fn)) bad = [NSString stringWithFormat:@"%s is not a function", key];
        else types[@(key)] = @(t);
        JS_FreeValue(ctx, fn);
        if (key) JS_FreeCString(ctx, key);
    }
    if (!bad) {
        for (uint32_t i = 0; i < count; i++) {
            const char *key = JS_AtomToCString(ctx, props[i].atom);
            JSValue fn = JS_GetProperty(ctx, argv[1], props[i].atom);
            methods[@(key)] = [[BerrryObjcToken alloc] initWithId:callback_add(ctx, fn)];
            JS_FreeValue(ctx, fn);
            JS_FreeCString(ctx, key);
        }
    }
    for (uint32_t i = 0; i < count; i++) JS_FreeAtom(ctx, props[i].atom);
    js_free(ctx, props);
    if (bad) return JS_ThrowTypeError(ctx, "objc: delegate: %s", bad.UTF8String);
    BerrryObjcDelegate *d = [BerrryObjcDelegate new];
    d.protocol = p;
    d.methods = methods;
    d.types = types;
    return new_handle(ctx, d);
}

/* ---- install ---- */
void berrry_objc_install(JSContext *ctx, JSValue env, void (^post)(dispatch_block_t), void (^after)(void)) {
    g_post = [post copy];
    g_after = [after copy];
    if (!objc_class_id) JS_NewClassID(&objc_class_id);
    JSRuntime *rt = JS_GetRuntime(ctx);
    if (!JS_IsRegisteredClass(rt, objc_class_id)) JS_NewClass(rt, objc_class_id, &handle_class);
    JSValue proto = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, proto, "call", JS_NewCFunctionMagic(ctx, js_handle_call, "call", 1, JS_CFUNC_generic_magic, 0));
    JS_SetPropertyStr(ctx, proto, "main", JS_NewCFunctionMagic(ctx, js_handle_call, "main", 1, JS_CFUNC_generic_magic, 1));
    JS_SetPropertyStr(ctx, proto, "responds", JS_NewCFunction(ctx, js_handle_responds, "responds", 1));
    JS_SetPropertyStr(ctx, proto, "toJS", JS_NewCFunction(ctx, js_handle_tojs, "toJS", 0));
    JS_SetPropertyStr(ctx, proto, "toString", JS_NewCFunction(ctx, js_handle_tostring, "toString", 0));
    JS_SetPropertyStr(ctx, proto, "className", JS_NewCFunction(ctx, js_handle_classname, "className", 0));
    JS_SetClassProto(ctx, objc_class_id, proto);

    JSValue objc = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, objc, "cls", JS_NewCFunction(ctx, js_cls, "cls", 1));
    JS_SetPropertyStr(ctx, objc, "call", JS_NewCFunctionMagic(ctx, js_call, "call", 2, JS_CFUNC_generic_magic, 0));
    JS_SetPropertyStr(ctx, objc, "main", JS_NewCFunctionMagic(ctx, js_call, "main", 2, JS_CFUNC_generic_magic, 1));
    JS_SetPropertyStr(ctx, objc, "responds", JS_NewCFunction(ctx, js_responds, "responds", 2));
    JS_SetPropertyStr(ctx, objc, "toJS", JS_NewCFunction(ctx, js_tojs, "toJS", 1));
    JS_SetPropertyStr(ctx, objc, "isHandle", JS_NewCFunction(ctx, js_is_handle, "isHandle", 1));
    JS_SetPropertyStr(ctx, objc, "block", JS_NewCFunction(ctx, js_block, "block", 2));
    JS_SetPropertyStr(ctx, objc, "delegate", JS_NewCFunction(ctx, js_delegate, "delegate", 2));
    JS_SetPropertyStr(ctx, objc, "pin", JS_NewCFunction(ctx, js_pin, "pin", 1));
    JS_SetPropertyStr(ctx, objc, "fromPin", JS_NewCFunction(ctx, js_from_pin, "fromPin", 1));
    JS_SetPropertyStr(ctx, objc, "release", JS_NewCFunction(ctx, js_release, "release", 1));
    JS_SetPropertyStr(ctx, env, "objc", objc);
}
#endif
