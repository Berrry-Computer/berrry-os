#import <Foundation/Foundation.h>
#include "quickjs.h"
#include "../../app/ios/Runtime.m"

/* Opens one app spec in the real iOS runtime on the Mac host and writes the
 * settled frame as a PGM. Native services are stubbed: synchronous calls return
 * nil and requests fail, so this checks the JS side of each app under the iOS
 * capability set, not the UIKit/AV/EventKit services behind it.
 * Usage: app-sweep <resources> <documents> <spec> <out.pgm> [w h scale] */
int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc < 5) { fprintf(stderr, "usage: app-sweep resources documents spec out.pgm [w h scale]\n"); return 2; }
        int w = argc > 6 ? atoi(argv[5]) : 820, h = argc > 6 ? atoi(argv[6]) : 1180;
        double scale = argc > 7 ? atof(argv[7]) : 2;
        // Plausible iPad answers for the system-info and handoff probes, so
        // apps take their iOS paths; everything else is absent.
        NSDictionary *answers = @{
            @"battery.level": @87, @"device.model": @"iPad", @"keyboard.hardware": @NO,
            @"handoff.canCall": @YES, @"messages.canCompose": @YES, @"messages.result": @"",
            @"haptics.supported": @NO,
            @"network.status": @{@"known":@YES, @"connected":@YES, @"wifi":@YES, @"ipv4":@YES, @"ipv6":@YES},
        };
        berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) { return answers[operation]; });
        berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) {
            completion(@{@"error": @"unavailable in host sweep"});
        });
        berrry_enable_native_keyboard();
        if (berrry_start(argv[1], argv[2], w, h, scale) != 0) { fprintf(stderr, "SWEEP start failed\n"); return 1; }
        JS_SetPropertyStr(context, environment, "lastNavigationParams", JS_NewObject(context));
        JS_SetPropertyStr(context, environment, "lastNavigation", JS_NewString(context, argv[3]));
        for (int i = 0; i < 20; i++) {
            berrry_tick();
            [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
        }
        const char *route = berrry_route();
        printf("SWEEP route=%s zones=%d\n", route ? route : "(null)", berrry_zone_count());
        FILE *out = fopen(argv[4], "wb");
        if (!out) return 1;
        fprintf(out, "P5\n%d %d\n255\n", engine.width, engine.height);
        for (int y = 0; y < engine.height; y++)
            for (int x = 0; x < engine.width; x++) fputc(berrry_pixel_gray(x, y), out);
        fclose(out);
        berrry_save();
    }
    return 0;
}
