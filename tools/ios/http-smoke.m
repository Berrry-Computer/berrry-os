#import <Foundation/Foundation.h>
#include "quickjs.h"
#include <assert.h>
#include "../../app/ios/Runtime.h"
extern JSValue berrry_ios_http(JSContext *, int, JSValueConst *);

static JSValue evaluate(JSContext *ctx, const char *source) {
    JSValue value = JS_Eval(ctx, source, strlen(source), "http-smoke", JS_EVAL_TYPE_GLOBAL);
    assert(!JS_IsException(value));
    return value;
}
static void request(JSContext *ctx, const char *url) {
    JS_FreeValue(ctx, evaluate(ctx, "globalThis.reply = null"));
    JSValue args[] = {
        JS_NewString(ctx, url),
        evaluate(ctx, "({method:'POST',body:'hello iPad',headers:{'X-Berrry-Test':'native'}})"),
        evaluate(ctx, "(response => { globalThis.reply = response; })")
    };
    JS_FreeValue(ctx, berrry_ios_http(ctx, 3, args));
    for (int i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while ([deadline timeIntervalSinceNow] > 0) {
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        JSValue ready = evaluate(ctx, "reply !== null");
        int done = JS_ToBool(ctx, ready); JS_FreeValue(ctx, ready);
        if (done) return;
    }
    assert(!"HTTP callback timed out");
}
static void tap(const char *label) {
    for (int i = 0; i < berrry_zone_count(); i++) {
        int x, y, w, h;
        const char *id = berrry_zone(i, &x, &y, &w, &h);
        if (strcmp(id, label) && strcmp(berrry_zone_label(i), label)) continue;
        berrry_touch(0, x + w/2, y + h/2);
        berrry_touch(2, x + w/2, y + h/2);
        return;
    }
    fprintf(stderr, "Missing zone: %s\n", label);
    assert(!"Missing hit zone");
}
int main(int argc, char **argv) {
    @autoreleasepool {
        assert(argc == 4);
        JSRuntime *rt = JS_NewRuntime();
        JSContext *ctx = JS_NewContext(rt);
        request(ctx, argv[1]);
        JSValue ok = evaluate(ctx, "reply.status === 200 && reply.error === null && reply.json.body === 'hello iPad' && reply.json.header === 'native'");
        assert(JS_ToBool(ctx, ok)); JS_FreeValue(ctx, ok);
        request(ctx, "file:///not-an-http-url");
        ok = evaluate(ctx, "reply.status === 0 && typeof reply.error === 'string' && reply.json === null");
        assert(JS_ToBool(ctx, ok)); JS_FreeValue(ctx, ok);
        JS_FreeContext(ctx); JS_FreeRuntime(rt);
        puts("PASS: native HTTP POST, headers, body, JSON, and invalid-URL callback");
        assert(berrry_start(argv[2], argv[3], 820, 1140) == 0);
        tap("Next page"); tap("Notes"); tap("note:1");
        berrry_key("a", "a"); berrry_key("b", "b");
        tap("kbd:c"); tap("kbd:d");
        berrry_save();
        NSString *path = [[NSString stringWithUTF8String:argv[3]] stringByAppendingPathComponent:@"data/notes/1.txt"];
        NSString *saved = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
        assert([saved hasPrefix:@"abcd# Welcome to Berrry OS"]);
        // A cancelled key touch must never type another character.
        for (int i = 0; i < berrry_zone_count(); i++) {
            int x, y, w, h;
            if (strcmp(berrry_zone(i, &x, &y, &w, &h), "kbd:e")) continue;
            berrry_touch(0, x+w/2, y+h/2);
            berrry_touch(3, x+w/2, y+h/2);
            break;
        }
        berrry_save();
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:saved]);
        puts("PASS: hardware and overlay typing, cursor position, Documents writes, cancelled touch");
    }
}
