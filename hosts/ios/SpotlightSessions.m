#import "SpotlightSessions.h"
#import <CoreSpotlight/CoreSpotlight.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

static NSString *const kDomain = @"com.berrry.os.sessions";

static NSString *sessionsPath(void) {
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    return [documents stringByAppendingPathComponent:@"data/widgets/sessions.json"];
}

static BOOL safeId(NSString *s) {
    static NSCharacterSet *bad;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        bad = [[NSCharacterSet characterSetWithCharactersInString:
            @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-"] invertedSet];
    });
    return s.length && s.length <= 80 && [s rangeOfCharacterFromSet:bad].location == NSNotFound;
}

void BerrrySpotlightIndexSessions(void) {
    if (!CSSearchableIndex.isIndexingAvailable) return;
    static NSDate *indexed;   // mtime of the sessions.json last indexed
    NSDictionary *attrs = [NSFileManager.defaultManager attributesOfItemAtPath:sessionsPath() error:NULL];
    NSDate *mtime = attrs.fileModificationDate;
    @synchronized (kDomain) {
        if (!mtime || [mtime isEqualToDate:indexed]) return;
        indexed = mtime;
    }
    NSData *data = [NSData dataWithContentsOfFile:sessionsPath()];
    NSDictionary *root = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
    NSArray *sessions = [root isKindOfClass:NSDictionary.class] ? root[@"sessions"] : nil;
    if (![sessions isKindOfClass:NSArray.class]) return;
    NSMutableArray<CSSearchableItem *> *items = [NSMutableArray array];
    for (NSDictionary *s in sessions) {
        if (![s isKindOfClass:NSDictionary.class]) continue;
        NSString *provider = s[@"provider"], *ident = s[@"id"], *title = s[@"title"];
        if (![provider isKindOfClass:NSString.class] || ![ident isKindOfClass:NSString.class] ||
            !safeId(provider) || !safeId(ident)) continue;
        CSSearchableItemAttributeSet *set = [[CSSearchableItemAttributeSet alloc] initWithContentType:UTTypeText];
        set.title = [title isKindOfClass:NSString.class] && title.length ? title : @"Agent session";
        double ms = [s[@"mtime"] doubleValue];
        NSDate *when = ms > 0 ? [NSDate dateWithTimeIntervalSince1970:ms / 1000] : nil;
        set.contentDescription = [NSString stringWithFormat:@"%@ session%@", provider,
            when ? [@" · " stringByAppendingString:[NSDateFormatter localizedStringFromDate:when
                dateStyle:NSDateFormatterMediumStyle timeStyle:NSDateFormatterShortStyle]] : @""];
        set.contentModificationDate = when;
        set.keywords = @[provider, @"agent", @"session", @"berrry"];
        NSString *unique = [NSString stringWithFormat:@"%@:%@", provider, ident];
        [items addObject:[[CSSearchableItem alloc] initWithUniqueIdentifier:unique domainIdentifier:kDomain attributeSet:set]];
    }
    CSSearchableIndex *index = CSSearchableIndex.defaultSearchableIndex;
    // Replace the whole domain: sessions that left the list leave Spotlight.
    [index deleteSearchableItemsWithDomainIdentifiers:@[kDomain] completionHandler:^(NSError *error) {
        if (!items.count) return;
        [index indexSearchableItems:items completionHandler:^(NSError *e) {
            if (e) NSLog(@"[spotlight] index failed: %@", e);
        }];
    }];
}

NSString *BerrrySpotlightLinkForActivity(NSUserActivity *activity) {
    if (![activity.activityType isEqualToString:CSSearchableItemActionType]) return nil;
    NSString *unique = activity.userInfo[CSSearchableItemActivityIdentifier];
    NSRange colon = [unique isKindOfClass:NSString.class] ? [unique rangeOfString:@":"] : NSMakeRange(NSNotFound, 0);
    if (colon.location == NSNotFound) return nil;
    NSString *provider = [unique substringToIndex:colon.location], *ident = [unique substringFromIndex:colon.location + 1];
    if (!safeId(provider) || !safeId(ident)) return nil;
    return [NSString stringWithFormat:@"berrry://app.agentlink@full?provider=%@&id=%@", provider, ident];
}
