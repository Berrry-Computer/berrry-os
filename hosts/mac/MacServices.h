#pragma once
/* Native services of the Mac host: the operations Runtime.m's env objects
 * call through berrry_set_native_handler (clipboard, openUrl, battery,
 * device model, share, apps.list/open, terminal.directory). Main thread,
 * like every native handler call. Unknown operations answer nil. */
#import <Foundation/Foundation.h>

id BerrryMacServicePerform(NSString *operation, NSArray *arguments);
/* What env.system.homeDirectory reports (BerrryUserHome); set before
 * berrry_start. M1 keeps it inside the data root under build/mac/. */
void BerrryMacSetUserHome(NSString *path);
/* The widget tree the app runs; its parent checkout is where terminals start. */
void BerrryMacSetWidgetRoot(NSString *path);
