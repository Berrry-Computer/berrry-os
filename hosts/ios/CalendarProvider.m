#import "CalendarProvider.h"
#import "Runtime.h"
#import <UIKit/UIKit.h>
#import <math.h>
@interface BerrryCalendarProvider ()
@property(nonatomic,strong) EKEventStore *store;
@property(nonatomic,strong) dispatch_queue_t queue;
@property(atomic,readwrite) NSUInteger revision;
@end
@implementation BerrryCalendarProvider
- (instancetype)init { return [self initWithStore:[EKEventStore new]]; }
- (instancetype)initWithStore:(EKEventStore *)store {
    if ((self = [super init])) {
        _store = store;
        _queue = dispatch_queue_create("com.berrry.calendar", DISPATCH_QUEUE_SERIAL);
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(storeChanged:)
            name:EKEventStoreChangedNotification object:store];
    }
    return self;
}
- (void)storeChanged:(NSNotification *)notification {
    dispatch_async(self.queue, ^{
        self.revision++;
        dispatch_async(dispatch_get_main_queue(), ^{ berrry_native_changed(); });
    });
}
- (void)dealloc { [NSNotificationCenter.defaultCenter removeObserver:self]; }
static NSString *calText(id value) { return [value isKindOfClass:NSString.class] ? value : @""; }
static NSDate *calDate(id value) {
    if (![value isKindOfClass:NSNumber.class]) return nil;
    double ms = [value doubleValue];
    // EventKit dates outside years 1–9999 are not useful to the shared widget.
    if (!isfinite(ms) || ms < -62135596800000.0 || ms > 253402300799000.0) return nil;
    return [NSDate dateWithTimeIntervalSince1970:ms / 1000];
}
// Shared all-day dates are UTC midnights; EventKit uses floating local dates.
static NSDate *calFloatingDate(NSDate *date, BOOL toUTC) {
    NSCalendar *from = [[NSCalendar alloc] initWithCalendarIdentifier:NSCalendarIdentifierGregorian];
    NSCalendar *to = [[NSCalendar alloc] initWithCalendarIdentifier:NSCalendarIdentifierGregorian];
    NSTimeZone *utc = [NSTimeZone timeZoneForSecondsFromGMT:0];
    from.timeZone = toUTC ? NSTimeZone.defaultTimeZone : utc;
    to.timeZone = toUTC ? utc : NSTimeZone.defaultTimeZone;
    return [to dateFromComponents:[from components:NSCalendarUnitYear|NSCalendarUnitMonth|NSCalendarUnitDay fromDate:date]];
}
static id calFailure(NSError **error, NSString *message) {
    *error = [NSError errorWithDomain:@"BerrryCalendar" code:1 userInfo:@{NSLocalizedDescriptionKey:message}]; return nil;
}
- (EKEvent *)newEvent { return [EKEvent eventWithEventStore:self.store]; }
- (id)perform:(NSString *)method argument:(id)arg error:(NSError **)error {
    if ([method isEqual:@"listCalendars"]) {
        NSMutableArray *rows = [NSMutableArray array];
        for (EKCalendar *calendar in [self.store calendarsForEntityType:EKEntityTypeEvent]) {
            CGFloat red = 0, green = 0, blue = 0, alpha = 1;
            if (calendar.CGColor) [[UIColor colorWithCGColor:calendar.CGColor] getRed:&red green:&green blue:&blue alpha:&alpha];
            uint32_t color = 0xff000000 | ((uint32_t)(red*255)<<16) | ((uint32_t)(green*255)<<8) | (uint32_t)(blue*255);
            [rows addObject:@{@"id":calendar.calendarIdentifier, @"name":calendar.title ?: @"(unnamed)",
                @"account":calendar.source.title ?: @"", @"color":@(color), @"tz":NSTimeZone.localTimeZone.name,
                @"writable":@(calendar.allowsContentModifications), @"visible":@YES}];
        }
        return rows;
    }
    NSDictionary *fields = [arg isKindOfClass:NSDictionary.class] ? arg : @{};
    if ([method isEqual:@"listEvents"]) {
        NSDate *start = calDate(fields[@"start"]), *end = calDate(fields[@"end"]);
        if (!start || !end || [end compare:start] != NSOrderedDescending) return calFailure(error, @"Calendar range needs start < end");
        NSMutableArray *rows = [NSMutableArray array];
        NSMutableSet *seen = [NSMutableSet set];
        // EventKit truncates predicates wider than four years. Query in yearly
        // windows and deduplicate events spanning a boundary instead.
        for (NSDate *cursor = start; [cursor compare:end] == NSOrderedAscending;) {
            NSDate *next = [cursor dateByAddingTimeInterval:365*86400.0];
            if ([next compare:end] == NSOrderedDescending) next = end;
            NSPredicate *predicate = [self.store predicateForEventsWithStartDate:[cursor dateByAddingTimeInterval:-86400] endDate:[next dateByAddingTimeInterval:86400] calendars:nil];
            for (EKEvent *event in [self.store eventsMatchingPredicate:predicate]) {
                if (!event.eventIdentifier || !event.startDate || !event.endDate) continue;
                NSDate *eventStart = event.allDay ? calFloatingDate(event.startDate, YES) : event.startDate;
                NSDate *eventEnd = event.allDay ? calFloatingDate(event.endDate, YES) : event.endDate;
                if ([eventStart compare:end] != NSOrderedAscending || [eventEnd compare:start] != NSOrderedDescending) continue;
                NSString *key = [NSString stringWithFormat:@"%@:%f", event.eventIdentifier, eventStart.timeIntervalSince1970];
                if ([seen containsObject:key]) continue;
                [seen addObject:key];
                [rows addObject:@{@"id":event.eventIdentifier, @"eventId":event.eventIdentifier,
                    @"calId":event.calendar.calendarIdentifier, @"title":event.title ?: @"(no title)",
                    @"start":@(eventStart.timeIntervalSince1970*1000), @"end":@(eventEnd.timeIntervalSince1970*1000),
                    @"allDay":@(event.allDay), @"location":event.location ?: @"", @"desc":event.notes ?: @"",
                    @"tz":event.allDay ? @"UTC" : (event.timeZone.name ?: NSTimeZone.localTimeZone.name)}];
            }
            cursor = next;
        }
        [rows sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) { return [a[@"start"] compare:b[@"start"]]; }];
        return rows;
    }
    BOOL adding = [method isEqual:@"addEvent"];
    NSString *identifier = calText([arg isKindOfClass:NSString.class] ? arg : (fields[@"id"] ?: fields[@"eventId"]));
    if (!adding && !identifier.length) return calFailure(error, @"Calendar event identifier required");
    EKEvent *event = adding ? [self newEvent] : [self.store eventWithIdentifier:identifier];
    if (!event) return calFailure(error, @"Calendar event not found");
    if (adding) {
        event.calendar = [self.store calendarWithIdentifier:calText(fields[@"calId"])];
        if (!event.calendar) return calFailure(error, @"Calendar not found");
    }
    if (!event.calendar.allowsContentModifications) return calFailure(error, @"Calendar is read-only");
    if ([method isEqual:@"removeEvent"]) {
        if (![self.store removeEvent:event span:EKSpanFutureEvents commit:YES error:error]) return nil;
        return @1;
    }
    NSDate *start = fields[@"start"] ? calDate(fields[@"start"]) : (event.allDay ? calFloatingDate(event.startDate, YES) : event.startDate);
    NSDate *end = fields[@"end"] ? calDate(fields[@"end"]) : (event.allDay ? calFloatingDate(event.endDate, YES) : event.endDate);
    NSString *title = fields[@"title"] ? calText(fields[@"title"]) : event.title;
    if (!start || !end || [end compare:start] != NSOrderedDescending || !title.length)
        return calFailure(error, @"Calendar event needs title and start < end");
    NSTimeZone *zone = fields[@"tz"] ? [NSTimeZone timeZoneWithName:calText(fields[@"tz"])] : event.timeZone;
    if (fields[@"tz"] && !zone) return calFailure(error, @"Unknown calendar time zone");
    // Validate before changing a fetched object, so rejected requests do not
    // leave partially edited objects in the store's cache.
    BOOL allDay = fields[@"allDay"] ? ([fields[@"allDay"] isKindOfClass:NSNumber.class] && [fields[@"allDay"] boolValue]) : event.allDay;
    event.title = title;
    // Setting a timezone after allDay can convert the event back to timed.
    event.timeZone = allDay ? nil : (zone ?: NSTimeZone.localTimeZone);
    event.allDay = allDay;
    event.startDate = allDay ? calFloatingDate(start, NO) : start;
    event.endDate = allDay ? calFloatingDate(end, NO) : end;
    if (fields[@"location"]) event.location = calText(fields[@"location"]);
    if (fields[@"desc"]) event.notes = calText(fields[@"desc"]);
    BOOL saved = [self.store saveEvent:event span:EKSpanFutureEvents commit:YES error:error];
    if (!saved && *error) return nil; // EventKit also returns NO for an unchanged event.
    if (adding && !event.eventIdentifier) return calFailure(error, @"Calendar did not return an event identifier");
    return adding ? event.eventIdentifier : @1;
}
- (void)request:(NSString *)method arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion {
    if (![@[@"listCalendars", @"listEvents", @"addEvent", @"updateEvent", @"removeEvent"] containsObject:method]) {
        completion(@{@"error":@"Unknown calendar operation"}); return;
    }
    void (^authorized)(BOOL, NSError *) = ^(BOOL granted, NSError *permissionError) {
        if (!granted) { completion(@{@"error":permissionError.localizedDescription ?: @"Calendar permission denied"}); return; }
        dispatch_async(self.queue, ^{
            NSError *error = nil;
            id value = [self perform:method argument:arguments.firstObject error:&error];
            completion(value ? @{@"data":value} : @{@"error":error.localizedDescription ?: @"Calendar operation failed"});
        });
    };
    if (@available(iOS 17.0, *)) [self.store requestFullAccessToEventsWithCompletion:authorized];
    else [self.store requestAccessToEntityType:EKEntityTypeEvent completion:authorized];
}
@end
