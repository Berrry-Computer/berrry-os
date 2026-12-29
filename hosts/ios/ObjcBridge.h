#pragma once
/* env.objc: JS calls Objective-C by name (docs/ios-berrry-os.md, "env.objc").
 * The iOS counterpart of Android's env.jni: a lib under os/lib can reach an iOS API
 * with hot reload instead of an app rebuild.
 *
 * DIY build only. hosts/ios/project.yml sets BERRRY_OBJC_BRIDGE=1; a store
 * build (BERRRY_STORE, scripts/build-ios.sh) and a standalone app
 * (tools/ios/standalone-project.rb) compile it out, and so does every build
 * that does not set it (the Mac host, tools/ios/app-sweep). */
#if defined(BERRRY_STORE) || defined(BERRRY_MAC) && BERRRY_MAC
#undef BERRRY_OBJC_BRIDGE
#define BERRRY_OBJC_BRIDGE 0
#endif
#ifndef BERRRY_OBJC_BRIDGE
#define BERRRY_OBJC_BRIDGE 0
#endif

#if BERRRY_OBJC_BRIDGE
#import <Foundation/Foundation.h>
#include "quickjs.h"

/* On the JS thread, once per context: sets env.objc. post(block) runs a
 * block on the JS thread (Runtime.m js_post); after() runs there after every
 * JS callback a block or delegate delivered (asks for a repaint). */
void berrry_objc_install(JSContext *ctx, JSValue env,
                         void (^post)(dispatch_block_t), void (^after)(void));
/* On the JS thread, before the context is freed (hot reload, restart): frees
 * the callbacks it holds; late calls from blocks and delegates do nothing.
 * Pinned objects survive. */
void berrry_objc_forget_all(void);
#endif
