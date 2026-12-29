#pragma once
// Agent sessions in iOS Spotlight: swipe down on the Home Screen, type part
// of a session title, tap it, and Berrry resumes it in the terminal.
// The list is data/widgets/sessions.json (os/services/widget_feed).
#import <Foundation/Foundation.h>

// Re-index from sessions.json when it changed since the last call. Any thread.
void BerrrySpotlightIndexSessions(void);
// A Spotlight tap (NSUserActivity of CSSearchableItemActionType) as the
// berrry:// link that resumes that session, or nil for anything else.
NSString *BerrrySpotlightLinkForActivity(NSUserActivity *activity);
