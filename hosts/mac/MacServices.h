#pragma once
/* Native services of the Mac host: the operations Runtime.m's env objects
 * call through berrry_set_native_handler (clipboard, openUrl, battery,
 * device model). Main thread, like every native handler call. Unknown
 * operations answer nil. Grows into the full MacServices of
 * docs/mac-berrry-os.md (share, apps.list/open, panels) in M2. */
#import <Foundation/Foundation.h>

id BerrryMacServicePerform(NSString *operation, NSArray *arguments);
/* What env.system.homeDirectory reports (BerrryUserHome); set before
 * berrry_start. M1 keeps it inside the data root under build/mac/. */
void BerrryMacSetUserHome(NSString *path);
