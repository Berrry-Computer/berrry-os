#pragma once
#import <AppKit/AppKit.h>
@class BerrryMacView;
/* BERRRY_MAC_DRIVE=<script>: play a scripted session against the window
 * (hosts/mac/MacDriver.m lists the commands). No-op when unset. */
void BerrryMacDriveStart(NSWindow *window, BerrryMacView *view);
