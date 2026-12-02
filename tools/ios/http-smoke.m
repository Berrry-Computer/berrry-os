#import <Foundation/Foundation.h>
#include "quickjs.h"
#include <assert.h>
#include "../../hosts/ios/Runtime.m"
#import "../../hosts/ios/TerminalSession.h"
extern JSValue berrry_ios_http(JSContext *, int, JSValueConst *);
/* The runtime now runs JS on its own thread and publishes a committed copy
 * of the frame (Runtime.h). This test drives the engine directly from main
 * (BERRRY_JS_THREAD=0, set in main) and reads the raster it just drew, so it
 * keeps the synchronous shapes it was written against. */
static int test_gray(int x, int y) {
    return engine.base && x >= 0 && y >= 0 && x < engine.width && y < engine.height
         ? raster_gray(engine.base[(size_t)y * engine.width + x]) : -1;
}
#define berrry_pixel_gray test_gray
static int test_resize(int width, int height, double scale) {
    int result = resize_impl(width, height, scale);
    if (result == 0) publish(1);
    return result;
}
static int test_start(const char *resources, const char *documents, int width, int height, double scale) {
    __block int started = -1;
    berrry_start(resources, documents, width, height, scale, ^(int ok) { started = ok; });
    while (started < 0) [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    return started ? 0 : -1;
}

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
        setenv("BERRRY_JS_THREAD", "0", 1);
        setenv("BERRRY_NAV_SLIDE", "0", 1);
        setenv("BERRRY_PAPER", "0", 1);   // pixel checks expect pure black/white
        assert(test_start(argv[2], argv[3], 1640, 2280, 2) == 0);
        // Exercise the real pager against the host's advertised capabilities.
        JSValue global = JS_GetGlobalObject(context);
        JS_SetPropertyStr(context, global, "testDrawing", JS_DupValue(context, drawing));
        JS_SetPropertyStr(context, global, "testEnvironment", JS_DupValue(context, environment));
        JS_FreeValue(context, global);
        assert(engine.width == 1640 && engine.height == 2280 && engine.ui_scale == 2);
        assert(engine.mono_font.loaded && engine.mono_font.fallback && engine.font.fallback);
        assert(ttf_face_for(&engine.mono_font,0x1f600) && ttf_face_for(&engine.font,0x2691));
        int resolved = 0;
        ttf_resolve(&engine.mono_font,0x1f600,&resolved); assert(resolved == 0x1f600);
        JS_FreeValue(context,evaluate(context,"testDrawing.setFont(40,'mono');testDrawing.setColor('#FFFFFF');testDrawing.fillRect(0,0,200,200);testDrawing.setColor('#000000');testDrawing.fillText('😀',0,0)"));
        unsigned char emojiRaster[200*200];
        for(int row=0;row<200;row++) for(int col=0;col<200;col++) emojiRaster[row*200+col]=(unsigned char)berrry_pixel_gray(col,row);
        JS_FreeValue(context,evaluate(context,"testDrawing.setColor('#FFFFFF');testDrawing.fillRect(0,0,200,200);testDrawing.setColor('#000000');testDrawing.fillText('?',0,0)"));
        BOOL differentGlyph=NO,hasInk=NO;
        for(int row=0;row<200;row++) for(int col=0;col<200;col++) {
            if(emojiRaster[row*200+col] < 255) hasInk=YES;
            if(emojiRaster[row*200+col] != berrry_pixel_gray(col,row)) differentGlyph=YES;
        }
        assert(hasInk && differentGlyph);
        puts("PASS: explicit iOS bundled font directory loads mono/symbol/emoji fallbacks and renders emoji pixels distinct from question-mark substitution");
        for (int page = 1; page <= 2; page++) {
            char script[512];
            snprintf(script, sizeof(script),
                "testDrawing.setColor('#FFFFFF'); testDrawing.fillRect(0,0,1640,2280);"
                "testDrawing.setColor('#000000');"
                "drawPageIndicator(testDrawing,testEnvironment,%d,3,400,100,400,100);", page);
            JS_FreeValue(context, evaluate(context, script));
            // At 2x these dots have radius 10 and spacing 14; centers 566,600,634.
            for (int dot = 0; dot < 3; dot++) {
                int cx = 566 + dot * 34;
                assert(berrry_pixel_gray(cx, 150) == (dot == page ? 0 : 255));
                assert(berrry_pixel_gray(cx + 10, 150) == 0);
            }
        }
        repaint();
        puts("PASS: 2x framebuffer and filled pager marker follows selected page");
        tap("Next page"); tap("Notes"); tap("note:1");
        berrry_key("a", "a"); berrry_key("b", "b");
        tap("kbd:c"); tap("kbd:d");
        berrry_save(NULL);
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
        berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:saved]);
        puts("PASS: hardware and overlay typing, cursor position, Documents writes, cancelled touch");
        NSString *route = [NSString stringWithUTF8String:berrry_route()];
        // Resize while a keyboard touch is down; releasing old coordinates
        // afterward must not enter a key in the new layout.
        tap("kbd:e");
        berrry_save(NULL);
        saved = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
        for (int i = 0; i < berrry_zone_count(); i++) {
            int x, y, w, h;
            if (strcmp(berrry_zone(i, &x, &y, &w, &h), "kbd:f")) continue;
            berrry_touch(0, x+w/2, y+h/2);
            break;
        }
        for (int i = 0; i < 6; i++) {
            int width = i % 2 ? 800 : 2280, height = i % 2 ? 1600 : 1640;
            assert(test_resize(width, height, 2) == 0);
            assert(engine.width == width && engine.height == height && engine.base && engine.shadow);
            JSValue size = JS_GetPropertyStr(context, environment, "w");
            int value; JS_ToInt32(context, &value, size); JS_FreeValue(context, size);
            assert(value == width);
            JSValue screen = JS_GetPropertyStr(context, environment, "screen");
            size = JS_GetPropertyStr(context, screen, "h");
            JS_ToInt32(context, &value, size); JS_FreeValue(context, size); JS_FreeValue(context, screen);
            assert(value == height);
            assert([[NSString stringWithUTF8String:berrry_route()] isEqualToString:route]);
        }
        berrry_touch(2, 1, 1); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:saved]);
        assert(test_resize(0, 1600, 2) == -1);
        assert(test_resize(800, 1600, NAN) == -1);
        assert(engine.width == 800 && engine.height == 1600);
        tap("kbd:f"); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] hasPrefix:@"abcdef# Welcome"]);
        puts("PASS: landscape/narrow reflow, retained route/editor, cancelled gesture, new keyboard hit zones");
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) { return nil; });
        __block BOOL rejectLocation = NO;
        berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) {
            assert([operation isEqual:@"location.request"]);
            completion(rejectLocation ? @{@"error":@"permission denied"} : @{@"data":@{@"lat":@0, @"lng":@1, @"acc":@50}});
            // A duplicate host completion must not reuse freed JS values.
            completion(@{@"error":@"duplicate"});
        });
        berrry_ios_install_services(context, environment);
        NSString *unicodeBaseline = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
        for (NSString *cluster in @[@"👩🏽‍💻", @"é", @"🇺🇦", @"👍🏽"]) {
            berrry_key(cluster.UTF8String, cluster.UTF8String);
            berrry_save(NULL);
            NSString *inserted = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
            assert([inserted containsString:cluster]);
            berrry_key("ArrowLeft", ""); berrry_key("ArrowRight", "");
            berrry_key("Backspace", ""); berrry_save(NULL);
            assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:unicodeBaseline]);
            berrry_key(cluster.UTF8String, cluster.UTF8String);
            berrry_key("ArrowLeft", ""); berrry_key("delete", ""); berrry_save(NULL);
            assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:unicodeBaseline]);
        }
        puts("PASS: actual Notes Unicode insertion, cursor movement and both delete directions preserve saved bytes");
        __block NSString *clipboardFixture = @"";
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) {
            if ([operation isEqual:@"clipboard.set"]) { clipboardFixture = arguments.firstObject; return @YES; }
            if ([operation isEqual:@"clipboard.get"]) return clipboardFixture;
            return nil;
        });
        berrry_key("selectall", ""); berrry_key("copy", "");
        assert([clipboardFixture isEqualToString:unicodeBaseline]);
        berrry_key("cut", ""); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:@""]);
        berrry_key("paste", ""); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:unicodeBaseline]);
        puts("PASS: actual Notes select-all/copy/cut/paste round trip restores identical file bytes");
        berrry_key("undo", ""); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:@""]);
        berrry_key("undo", ""); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:unicodeBaseline]);
        berrry_key("redo", ""); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:@""]);
        berrry_key("redo", ""); berrry_save(NULL);
        assert([[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil] isEqualToString:unicodeBaseline]);
        puts("PASS: actual Notes undo/redo through native key decoding and QuickJS cache restores identical file bytes");
        for (int mode = 0; mode < 2; mode++) {
            rejectLocation = mode;
            JS_FreeValue(context, evaluate(context, "globalThis.locationReply=null; testEnvironment.location.request().then(v=>locationReply=v,e=>locationReply={error:e})"));
            NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:2];
            int ready = 0;
            while (!ready && deadline.timeIntervalSinceNow > 0) {
                [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
                berrry_tick();
                JSValue result = evaluate(context, "locationReply!==null");
                ready = JS_ToBool(context, result); JS_FreeValue(context, result);
            }
            assert(ready);
            JSValue result = evaluate(context, mode ? "locationReply.error==='permission denied'" : "testEnvironment.capabilities.gps && locationReply.lat===0 && locationReply.lng===1 && locationReply.acc===50");
            assert(JS_ToBool(context, result)); JS_FreeValue(context, result);
        }
        puts("PASS: native location Promise resolution/rejection and duplicate completion guard");
        berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) {
            assert([operation isEqual:@"contacts.remove"]);
            assert([arguments isEqual:@[@{@"rawId":@"ios-contact-123"}]]);
            completion(@{@"data":@1});
        });
        JS_FreeValue(context, evaluate(context, "globalThis.contactReply=null; testEnvironment.contacts.remove({rawId:'ios-contact-123'}).then(v=>contactReply=v)"));
        NSDate *contactDeadline = [NSDate dateWithTimeIntervalSinceNow:2];
        BOOL contactReady = NO;
        while (!contactReady && contactDeadline.timeIntervalSinceNow > 0) {
            [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
            berrry_tick();
            JSValue result = evaluate(context, "contactReply===1");
            contactReady = JS_ToBool(context, result); JS_FreeValue(context, result);
        }
        assert(contactReady);
        puts("PASS: native contacts Promise argument forwarding and string identifier preservation");
        berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) {
            assert([operation isEqual:@"calendar.updateEvent"]);
            assert([arguments.firstObject[@"id"] isEqual:@"event-id"]);
            assert([arguments.firstObject[@"start"] isEqual:@0]);
            completion(@{@"data":@1});
        });
        JS_FreeValue(context, evaluate(context, "globalThis.calendarReply=null; testEnvironment.calendar.updateEvent({id:'event-id',start:0}).then(v=>calendarReply=v)"));
        NSDate *calendarDeadline = [NSDate dateWithTimeIntervalSinceNow:2];
        BOOL calendarReady = NO;
        while (!calendarReady && calendarDeadline.timeIntervalSinceNow > 0) {
            [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
            berrry_tick();
            JSValue result = evaluate(context, "calendarReply===1");
            calendarReady = JS_ToBool(context, result); JS_FreeValue(context, result);
        }
        assert(calendarReady);
        puts("PASS: native calendar Promise arguments and result");
        __block NSData *pcmBytes;
        berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) {
            assert([operation isEqual:@"pcm.write"]);
            pcmBytes = arguments.firstObject;
            completion(@{@"data":@2});
        });
        JS_FreeValue(context, evaluate(context, "globalThis.pcmReply=null; var pcmSource=new Uint8Array([99,0,128,255,127,99]); testEnvironment.pcm.write(pcmSource.subarray(1,5)).then(v=>pcmReply=v); pcmSource.fill(7)"));
        const uint8_t expectedPCM[] = {0,128,255,127};
        assert([pcmBytes isEqualToData:[NSData dataWithBytes:expectedPCM length:4]]);
        NSDate *pcmDeadline = [NSDate dateWithTimeIntervalSinceNow:2];
        BOOL pcmReady = NO;
        while (!pcmReady && pcmDeadline.timeIntervalSinceNow > 0) {
            [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
            berrry_tick();
            JSValue result = evaluate(context, "pcmReply===2");
            pcmReady = JS_ToBool(context, result); JS_FreeValue(context, result);
        }
        assert(pcmReady);
        JSValue invalidPCM = evaluate(context, "(()=>{try{testEnvironment.pcm.write(new Uint16Array(2));return false}catch(e){return true}})()");
        assert(JS_ToBool(context, invalidPCM)); JS_FreeValue(context, invalidPCM);
        puts("PASS: native PCM byte slice, copy ownership, Promise completion and input validation");
        int previousDepth = routes.count;
        assert(previousDepth > 0);
        JS_FreeValue(context, evaluate(context, "Promise.resolve().then(()=>testEnvironment.back())"));
        berrry_tick();
        assert(routes.count == previousDepth - 1);
        puts("PASS: Promise-driven Back navigates without another input event");
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) { return nil; });
        berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) { completion(@{@"data":@[]}); });
        int clockDepth = routes.count;
        berrry_open_clock(); berrry_open_clock(); berrry_tick();
        assert(strstr(berrry_route(), "app.clock@full"));
        assert(routes.count == clockDepth + 1);
        berrry_open_clock(); berrry_tick();
        assert(routes.count == clockDepth + 1);
        puts("PASS: native notification routing opens Clock once and preserves its existing route");
        JS_FreeValue(context, evaluate(context, "testEnvironment.state.timerRunning=true;testEnvironment.state.timerEndsAt=Date.now()-1000;testEnvironment.state.timerTotal=15;testEnvironment.state.timerRemaining=1;testEnvironment.back()"));
        berrry_tick(); berrry_open_clock(); berrry_tick();
        BOOL dismissFound=NO;
        for(int i=0;i<berrry_zone_count();i++){int x,y,w,h; if(!strcmp(berrry_zone(i,&x,&y,&w,&h),"alarm_dismiss")) dismissFound=YES;}
        assert(dismissFound);
        puts("PASS: expired timer renders its completion screen after reopening Clock");
        berrry_enable_native_keyboard(); berrry_set_keyboard_inset(420);
        JS_FreeValue(context, evaluate(context, "testEnvironment.showKeyboard('email')"));
        reset_hit_zones(&engine);
        assert(render_keyboard_overlay(context, &engine, environment) == 0);
        assert(berrry_native_keyboard_visible());
        assert(!strcmp(berrry_native_keyboard_mode(), "email"));
        assert(berrry_zone_count() == 0);
        JSValue insetOK = evaluate(context, "testEnvironment.system.keyboardInset === 420");
        assert(JS_ToBool(context, insetOK)); JS_FreeValue(context, insetOK);
        JS_FreeValue(context, evaluate(context, "testEnvironment.hideKeyboard()"));
        render_keyboard_overlay(context, &engine, environment);
        assert(!berrry_native_keyboard_visible());
        puts("PASS: native keyboard mode/inset bridge replaces the drawn keyboard and hides on request");
        set_env_input(context, environment, "kbd:👩🏽‍💻", 0, 0, 0);
        JSValue unicodeOK = evaluate(context, "testEnvironment.input.text === '👩🏽‍💻' && testEnvironment.input.rawText === '👩🏽‍💻'");
        assert(JS_ToBool(context, unicodeOK)); JS_FreeValue(context, unicodeOK);
        set_env_input(context, environment, "kbd:ctrl-c", 0, 0, 0);
        JSValue controlOK = evaluate(context, "testEnvironment.input.key === 'Control' && testEnvironment.input.hit === 'kbd:ctrl-c' && !testEnvironment.input.text");
        assert(JS_ToBool(context, controlOK)); JS_FreeValue(context, controlOK);
        puts("PASS: composed Unicode and Control shortcuts survive shared widget input dispatch");
        JSValue boundariesOK = evaluate(context, "['👩🏽‍💻','é','🇺🇦','👍🏽'].every(cluster=>{var t='a'+cluster+'z', end=1+cluster.length; return testEnvironment.text.boundary(t,end,-1)===1 && testEnvironment.text.boundary(t,1,1)===end && testEnvironment.text.boundary(t,2,0)===1})");
        assert(JS_ToBool(context, boundariesOK)); JS_FreeValue(context, boundariesOK);
        set_env_input(context, environment, "kbd:backspace", 0, 0, 0);
        JSValue deletionOK = evaluate(context, "(()=>{var s={value:'a👩🏽‍💻'};fieldInput(testEnvironment,s,'value',{focused:true});return s.value==='a' && _fieldFilterValue('a','👩🏽‍💻','text',{maxLen:2},testEnvironment)==='a'})()");
        assert(JS_ToBool(context, deletionOK)); JS_FreeValue(context, deletionOK);
        puts("PASS: Foundation grapheme boundaries and shared field deletion through the real QuickJS bridge");
        BerrryTerminal *pasteTerminal = &engine.terminals[0];
        pasteTerminal->master_fd = 12345;
        __block NSData *pasteBytes = nil;
        __block int pasteWrites = 0;
        __block BOOL acceptPaste = YES;
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) {
            if ([operation isEqual:@"terminal.write"] || [operation isEqual:@"terminal.paste"]) { pasteWrites++; pasteBytes = arguments[1]; return @(acceptPaste); }
            return nil;
        });
        const char *enablePaste = "\x1b[?2004h";
        for (const char *c=enablePaste;*c;c++) term_feed_byte(pasteTerminal, *c);
        assert(pasteTerminal->bracketed_paste_mode);
        JS_FreeValue(context, evaluate(context, "testEnvironment.termPaste('one\\ntwo😀',0)"));
        NSData *expectedPaste = [@"\x1b[200~one\ntwo😀\x1b[201~" dataUsingEncoding:NSUTF8StringEncoding];
        assert([pasteBytes isEqualToData:expectedPaste] && pasteWrites == 1);
        JS_FreeValue(context, evaluate(context, "testEnvironment.termWrite('typed',0)"));
        assert([pasteBytes isEqualToData:[@"typed" dataUsingEncoding:NSUTF8StringEncoding]]);
        acceptPaste = NO;
        JSValue rejectedPaste = evaluate(context, "testEnvironment.termPaste('rejected',0) === false");
        assert(JS_ToBool(context, rejectedPaste)); JS_FreeValue(context, rejectedPaste);
        acceptPaste = YES;
        const char *disablePaste = "\x1b[?2004l";
        for (const char *c=disablePaste;*c;c++) term_feed_byte(pasteTerminal, *c);
        JS_FreeValue(context, evaluate(context, "testEnvironment.termPaste('plain',0)"));
        assert([pasteBytes isEqualToData:[@"plain" dataUsingEncoding:NSUTF8StringEncoding]]);
        for (const char *c=enablePaste;*c;c++) term_feed_byte(pasteTerminal, *c);
        term_feed_byte(pasteTerminal, 27); term_feed_byte(pasteTerminal, 'c');
        assert(!pasteTerminal->bracketed_paste_mode);
        pasteTerminal->master_fd = -1;
        puts("PASS: bracketed-paste negotiation, exact UTF-8 framing, atomic rejection, ordinary typing and reset");
        term_init(pasteTerminal);
        term_feed_byte(pasteTerminal, 'P');
        const char *dirtyModes = "\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?2026h\x1b[?6h\x1b[2;4r\x1b[4h\x1b[7m\x1b]unfinished";
        for (const char *c=dirtyModes;*c;c++) term_feed_byte(pasteTerminal, *c);
        for (const char *c=BERRRY_TERMINAL_PROMPT_RESET;*c;c++) term_feed_byte(pasteTerminal, *c);
        assert(!pasteTerminal->using_alt_screen && !pasteTerminal->bracketed_paste_mode && !pasteTerminal->sync_output_mode);
        assert(!pasteTerminal->origin_mode && !pasteTerminal->insert_mode && pasteTerminal->cursor_visible && pasteTerminal->auto_wrap);
        assert(pasteTerminal->scroll_top == 0 && pasteTerminal->scroll_bottom == pasteTerminal->rows-1);
        assert(pasteTerminal->cursor_row == 0 && pasteTerminal->cursor_col == 1 && pasteTerminal->current_attr == 0);
        term_feed_byte(pasteTerminal, '$');
        assert(pasteTerminal->cells[0][0].ch == 'P' && pasteTerminal->cells[0][1].ch == '$');
        assert(pasteTerminal->parse_state == TERM_PS_NORMAL);
        puts("PASS: prompt recovery cancels unfinished OSC, restores primary cursor and clears program modes without erasing output");
        term_init_grid(pasteTerminal, 4, 2);
        for (const char *c="ABCD";*c;c++) term_feed_byte(pasteTerminal, *c);
        assert(pasteTerminal->wrap_pending);
        for (const char *c=BERRRY_TERMINAL_PROMPT_RESET;*c;c++) term_feed_byte(pasteTerminal, *c);
        term_feed_byte(pasteTerminal, 'E');
        assert(pasteTerminal->cells[0][3].ch == 'D' && pasteTerminal->cells[1][0].ch == 'E');
        puts("PASS: prompt recovery preserves pending right-edge wrapping");
        __block NSMutableArray *terminalReplies = [NSMutableArray new];
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) {
            assert([operation isEqual:@"terminal.reply"]);
            assert([arguments[0] intValue] == 12345);
            [terminalReplies addObject:arguments[1]]; return @YES;
        });
        term_init(pasteTerminal); pasteTerminal->master_fd = 12345;
        const char *queries = "\x1b[4;9H\x1b[6n\x1b[c";
        for (const char *c=queries;*c;c++) term_feed_byte(pasteTerminal, *c);
        assert(terminalReplies.count == 2);
        assert([terminalReplies[0] isEqualToData:[@"\x1b[4;9R" dataUsingEncoding:NSUTF8StringEncoding]]);
        assert([terminalReplies[1] isEqualToData:[@"\x1b[?1;2c" dataUsingEncoding:NSUTF8StringEncoding]]);
        pasteTerminal->master_fd = -1;
        puts("PASS: cursor and device-attribute queries use the native reply transport with exact bytes and session identity");
        term_init(pasteTerminal); term_init_grid(pasteTerminal, 20, 3);
        const char *copyFixture = "first\r\n\r\nUTF8:é😀中\r\nlast";
        for (const char *c=copyFixture;*c;c++) term_feed_byte(pasteTerminal, (unsigned char)*c);
        JSValue copyOK = evaluate(context, "testEnvironment.termGetLines(0,true).text==='first\\n\\nUTF8:é😀中\\nlast' && testEnvironment.termGetLines(0).text===undefined");
        assert(JS_ToBool(context, copyOK)); JS_FreeValue(context, copyOK);
        pasteTerminal->scroll_offset = 1;
        copyOK = evaluate(context, "testEnvironment.termGetLines(0,true).text==='first\\n\\nUTF8:é😀中\\nlast'");
        assert(JS_ToBool(context, copyOK)); JS_FreeValue(context, copyOK);
        const char *alternateCopy = "\x1b[?1049hALT";
        for (const char *c=alternateCopy;*c;c++) term_feed_byte(pasteTerminal, (unsigned char)*c);
        copyOK = evaluate(context, "testEnvironment.termGetLines(0,true).text==='ALT'");
        assert(JS_ToBool(context, copyOK)); JS_FreeValue(context, copyOK);
        term_init(pasteTerminal); term_init_grid(pasteTerminal, 20, 3);
        for (int i=0;i<TERM_HISTORY_ROWS+8;i++) {
            char row[40]; snprintf(row,sizeof(row),"row-%d\r\n",i);
            for (const char *c=row;*c;c++) term_feed_byte(pasteTerminal, (unsigned char)*c);
        }
        JSValue boundedCopy = evaluate(context, "testEnvironment.termGetLines(0,true).text.split('\\n')");
        JSValue count = JS_GetPropertyStr(context, boundedCopy, "length");
        int lineCount=0; JS_ToInt32(context,&lineCount,count); JS_FreeValue(context,count);
        assert(lineCount == TERM_HISTORY_ROWS+2);
        JSValue first = JS_GetPropertyUint32(context,boundedCopy,0);
        const char *firstText = JS_ToCString(context,first); assert(!strcmp(firstText,"row-6"));
        JS_FreeCString(context,firstText); JS_FreeValue(context,first); JS_FreeValue(context,boundedCopy);
        puts("PASS: terminal copy snapshot includes retained scrollback, internal blanks, Unicode, alternate-screen isolation and bounded ring order");
        NSArray *wrapCases = @[
            @[@"abcdefghij", @"abcdefghij"],
            @[@"abcd\r\nefgh", @"abcd\nefgh"],
            @[@"ab  cd", @"ab  cd"],
            @[@"abc中d", @"abc中d"],
            @[@"a😀bcdefgh", @"a😀bcdefgh"],
            @[@"abcdefgh\r\n\r\nlast", @"abcdefgh\n\nlast"],
            @[@"abcd\x1b" @"Eefgh", @"abcd\nefgh"],
            @[@"abcd\x1b[?7lX", @"abcX"]
        ];
        for (NSArray *fixture in wrapCases) {
            term_init(pasteTerminal); term_init_grid(pasteTerminal, 4, 3);
            NSData *input = [fixture[0] dataUsingEncoding:NSUTF8StringEncoding];
            const unsigned char *bytes = input.bytes;
            for (NSUInteger i=0;i<input.length;i++) term_feed_byte(pasteTerminal,bytes[i]);
            JSValue snapshot = evaluate(context, "testEnvironment.termGetLines(0,true).text");
            const char *copied = JS_ToCString(context,snapshot);
            assert(copied && [fixture[1] isEqualToString:[NSString stringWithUTF8String:copied]]);
            JS_FreeCString(context,copied); JS_FreeValue(context,snapshot);
        }
        term_init(pasteTerminal); term_init_grid(pasteTerminal,4,2);
        for (const char *c="abcdefgh\r\nij\r\nkl";*c;c++) term_feed_byte(pasteTerminal,*c);
        term_resize(pasteTerminal,2,2);
        copyOK = evaluate(context, "testEnvironment.termGetLines(0,true).text==='abcdefgh\\nij\\nkl'");
        assert(JS_ToBool(context,copyOK)); JS_FreeValue(context,copyOK);
        puts("PASS: terminal copy joins actual soft wraps, preserves hard newlines and boundary spaces, omits wide-cell padding and retains history widths after resize");
        __block NSString *fieldClipboard = @"";
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) {
            if ([operation isEqual:@"clipboard.set"]) { fieldClipboard = arguments.firstObject; return @YES; }
            if ([operation isEqual:@"clipboard.get"]) return fieldClipboard;
            return nil;
        });
        JS_FreeValue(context, evaluate(context, "globalThis.fieldClipboardState={value:'12.5'}"));
        for (NSString *action in @[@"selectall", @"copy", @"cut", @"undo", @"redo", @"paste", @"selectall", @"7"]) {
            NSString *hit = [@"kbd:" stringByAppendingString:action];
            set_env_input(context, environment, hit.UTF8String, 0, 0, 0);
            JS_FreeValue(context, evaluate(context, "fieldInput(testEnvironment,fieldClipboardState,'value',{id:'clipboard_field',focused:true,filter:'decimal'})"));
            if ([action isEqual:@"cut"] || [action isEqual:@"redo"]) {
                JSValue cutOK = evaluate(context, "fieldClipboardState.value===''");
                assert(JS_ToBool(context, cutOK)); JS_FreeValue(context, cutOK);
            }
            if ([action isEqual:@"undo"]) {
                JSValue undoOK = evaluate(context, "fieldClipboardState.value==='12.5' && testEnvironment.cache('_fieldSelection:clipboard_field').text==='12.5'");
                assert(JS_ToBool(context, undoOK)); JS_FreeValue(context, undoOK);
            }
        }
        assert([fieldClipboard isEqual:@"12.5"]);
        JSValue fieldOK = evaluate(context, "fieldClipboardState.value==='7'");
        assert(JS_ToBool(context, fieldOK)); JS_FreeValue(context, fieldOK);
        puts("PASS: real shared field cache and clipboard bridge preserve select/copy/cut/paste/replacement semantics");
        for (NSString *action in @[@"home", @"2", @"right", @"backspace", @"undo"]) {
            NSString *hit = [@"kbd:" stringByAppendingString:action];
            set_env_input(context, environment, hit.UTF8String, 0, 0, 0);
            JS_FreeValue(context, evaluate(context, "fieldInput(testEnvironment,fieldClipboardState,'value',{id:'clipboard_field',focused:true,filter:'decimal'})"));
            NSString *expected = [action isEqual:@"home"] ? @"7" : ([action isEqual:@"backspace"] ? @"2" : @"27");
            JSValue actual = evaluate(context, "fieldClipboardState.value");
            const char *value = JS_ToCString(context, actual);
            assert(value && [expected isEqualToString:[NSString stringWithUTF8String:value]]);
            JS_FreeCString(context, value); JS_FreeValue(context, actual);
        }
        puts("PASS: actual shared field cursor insertion, forward movement, backspace and undo through native key decoding");
        for (NSString *action in @[@"home", @"right", @"selectright", @"copy", @"cut"]) {
            NSString *hit = [@"kbd:" stringByAppendingString:action];
            set_env_input(context, environment, hit.UTF8String, 0, 0, 0);
            JS_FreeValue(context, evaluate(context, "fieldInput(testEnvironment,fieldClipboardState,'value',{id:'clipboard_field',focused:true,filter:'decimal'})"));
        }
        assert([fieldClipboard isEqual:@"7"]);
        JSValue partialOK = evaluate(context, "fieldClipboardState.value==='2'");
        assert(JS_ToBool(context,partialOK)); JS_FreeValue(context,partialOK);
        puts("PASS: native Shift-selection decoding copies/cuts only the selected field range");
        JS_FreeValue(context, evaluate(context, "fieldClipboardState.value='ab\\ncd'"));
        for (NSString *action in @[@"home", @"right", @"selectdown", @"copy"]) {
            JS_FreeValue(context, evaluate(context, "drawTextField(testDrawing,testEnvironment,fieldClipboardState.value,0,0,300,120,'clipboard_field',{focused:true,multiline:true})"));
            NSString *hit = [@"kbd:" stringByAppendingString:action];
            set_env_input(context, environment, hit.UTF8String, 0, 0, 0);
            JS_FreeValue(context, evaluate(context, "fieldInput(testEnvironment,fieldClipboardState,'value',{id:'clipboard_field',focused:true,multiline:true})"));
        }
        assert([fieldClipboard isEqual:@"b\nc"]);
        puts("PASS: native Shift-down selects across actual rendered field rows and copies exact range");
        JSValue wordOK = evaluate(context, "(()=>{let w=testEnvironment.text.wordRange('hello world',8); let e=testEnvironment.text.wordRange('a👩🏽‍💻 z',3); return w.start===6 && w.end===11 && e.start===1 && e.end===8 && testEnvironment.text.wordRange('',0)===undefined})()");
        assert(JS_ToBool(context,wordOK)); JS_FreeValue(context,wordOK);
        puts("PASS: native word selection distinguishes words and preserves complete emoji clusters");
        JSValue originalModule = module;
        module = evaluate(context, "({render(){},onInput(events,env){globalThis.dragRepeatCount=(globalThis.dragRepeatCount||0)+1;env.text.repeatDrag(50);return false}})");
        for (int ending = 2; ending <= 3; ending++) {
            berrry_touch(0,10,10); berrry_touch(1,400,10);
            assert(drag_repeat_at > 0);
            JSValue countBefore = evaluate(context,"dragRepeatCount");
            int before; JS_ToInt32(context,&before,countBefore); JS_FreeValue(context,countBefore);
            usleep(70000); berrry_tick();
            JSValue countAfter = evaluate(context,"dragRepeatCount");
            int after; JS_ToInt32(context,&after,countAfter); JS_FreeValue(context,countAfter);
            assert(after == before + 1);
            berrry_touch(ending,400,10);
            countBefore = evaluate(context,"dragRepeatCount");
            JS_ToInt32(context,&before,countBefore); JS_FreeValue(context,countBefore);
            assert(drag_repeat_at == 0);
            usleep(70000); berrry_tick();
            countAfter = evaluate(context,"dragRepeatCount");
            JS_ToInt32(context,&after,countAfter); JS_FreeValue(context,countAfter);
            assert(after == before);
        }
        JS_FreeValue(context,module); module = originalModule;
        puts("PASS: opt-in stationary drag repeats on ticks and stops on release or cancellation");
        __block int frameBegins = 0, frameEnds = 0;
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) {
            if ([operation isEqual:@"frame.begin"]) frameBegins++;
            if ([operation isEqual:@"frame.end"]) frameEnds++;
            return nil;
        });
        originalModule = module;
        module = evaluate(context,"({render(){globalThis.keyFrameCount=(globalThis.keyFrameCount||0)+1},onInput(){return true}})");
        berrry_key("x","x");
        assert(frameBegins == 1 && frameEnds == 1);
        JSValue renderedOnce = evaluate(context,"keyFrameCount===1");
        assert(JS_ToBool(context,renderedOnce)); JS_FreeValue(context,renderedOnce);
        JS_FreeValue(context,module);
        module = evaluate(context,"({render(){globalThis.keyFrameCount++},onInput(){return false}})");
        berrry_key("x","x");
        assert(frameBegins == 1 && frameEnds == 1);
        JS_FreeValue(context,module);
        module = evaluate(context,"({render(){globalThis.keyFrameCount++}})");
        berrry_key("x","x");
        assert(frameBegins == 2 && frameEnds == 2);
        renderedOnce = evaluate(context,"keyFrameCount===2");
        assert(JS_ToBool(context,renderedOnce)); JS_FreeValue(context,renderedOnce);
        JS_FreeValue(context,module); module = originalModule;
        puts("PASS: key delivery renders once, ignored keys do not render, and native lifecycle hooks match actual frames");
    }
}
