#pragma once
/*
 * Home Screen widget surface (docs/ios-berrry-os.md, "Home Screen widget").
 *
 * iOS does not let an app replace the Home Screen. The closest thing is a
 * WidgetKit widget, and WidgetKit only shows pictures: the extension
 * (WidgetExtension/BerrryWidgets.swift) cannot run QuickJS in its ~30 MB.
 * So the app draws: each Berrry widget the Home Screen shows is rendered
 * offscreen by the engine (CommandTestbed.m, BerrrySurfaceRenderSpec) into
 * the app group, as a PNG plus the hit zones it registered, and the extension
 * puts the picture up with a link on every zone.
 *
 * App group layout (<group>/surfaces/):
 *   catalog.json            what the widget's "Widget" picker offers: the
 *                           tree's os/surfaces.json, copied by the app
 *   wanted.json             {"<spec>|<family>": [w, h]} in points: the
 *                           extension records every widget it is asked to draw
 *   <spec>-<family>.png     the picture, at the screen's scale
 *   <spec>-<family>.json    {"w","h","scale","zones":[{id,x,y,w,h}],"at"}
 *
 * A zone whose id is an app spec (app.notes@full) opens it; every other tap
 * opens the catalog entry's "open" app.
 */
#import <Foundation/Foundation.h>

/* Renders everything wanted (or the first catalog entry when nothing is yet)
 * on a background queue, then asks WidgetKit to reload. Coalesced: a call
 * while one runs schedules one more pass. Safe from any thread. */
void BerrryWidgetSurfaceRefresh(NSString *reason);
