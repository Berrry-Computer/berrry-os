#import <XCTest/XCTest.h>
#import "../CalendarProvider.h"
@interface CalendarFixture : NSObject
@property(nonatomic,copy) NSString *calendarIdentifier, *title;
@property(nonatomic) BOOL allowsContentModifications;
- (CGColorRef)CGColor;
- (EKSource *)source;
@end
@implementation CalendarFixture
- (CGColorRef)CGColor { return nil; }
- (EKSource *)source { return nil; }
@end
@interface EventFixture : NSObject
@property(nonatomic,copy) NSString *eventIdentifier, *title, *location, *notes;
@property(nonatomic,strong) NSDate *startDate, *endDate;
@property(nonatomic,strong) NSTimeZone *timeZone;
@property(nonatomic,strong) CalendarFixture *calendar;
@property(nonatomic,getter=isAllDay) BOOL allDay;
@end
@implementation EventFixture
@end
@interface EventStoreFixture : EKEventStore
@property(nonatomic,strong) CalendarFixture *fixtureCalendar;
@property(nonatomic,strong) NSMutableArray<EventFixture *> *events;
@property(nonatomic) BOOL denied, failSave, unchanged;
@property(nonatomic) NSUInteger queries, saves, deletes;
@property(nonatomic) EKSpan lastSpan;
@end
@implementation EventStoreFixture
- (instancetype)init {
    if ((self = [super init])) {
        _events = [NSMutableArray array]; _fixtureCalendar = [CalendarFixture new];
        _fixtureCalendar.calendarIdentifier = @"cal-string-id"; _fixtureCalendar.title = @"Test calendar";
        _fixtureCalendar.allowsContentModifications = YES;
    } return self;
}
- (void)requestFullAccessToEventsWithCompletion:(EKEventStoreRequestAccessCompletionHandler)completion { completion(!self.denied, nil); }
- (void)requestAccessToEntityType:(EKEntityType)type completion:(EKEventStoreRequestAccessCompletionHandler)completion { completion(!self.denied, nil); }
- (NSArray *)calendarsForEntityType:(EKEntityType)type { return @[self.fixtureCalendar]; }
- (EKCalendar *)calendarWithIdentifier:(NSString *)identifier { return [identifier isEqual:self.fixtureCalendar.calendarIdentifier] ? (id)self.fixtureCalendar : nil; }
- (EKEvent *)eventWithIdentifier:(NSString *)identifier {
    for (EventFixture *event in self.events) if ([event.eventIdentifier isEqual:identifier]) return (id)event;
    return nil;
}
- (NSPredicate *)predicateForEventsWithStartDate:(NSDate *)start endDate:(NSDate *)end calendars:(NSArray *)calendars {
    self.queries++; return [NSPredicate predicateWithValue:YES];
}
- (NSArray *)eventsMatchingPredicate:(NSPredicate *)predicate { return self.events.copy; }
- (BOOL)saveEvent:(EKEvent *)value span:(EKSpan)span commit:(BOOL)commit error:(NSError **)error {
    self.saves++; self.lastSpan = span;
    if (self.failSave) { *error = [NSError errorWithDomain:@"fixture" code:1 userInfo:@{NSLocalizedDescriptionKey:@"Save failed"}]; return NO; }
    if (self.unchanged) return NO;
    EventFixture *event = (id)value;
    if (!event.eventIdentifier) { event.eventIdentifier = @"event-string-id"; [self.events addObject:event]; }
    return YES;
}
- (BOOL)removeEvent:(EKEvent *)event span:(EKSpan)span commit:(BOOL)commit error:(NSError **)error {
    self.deletes++; self.lastSpan = span; [self.events removeObject:(id)event]; return YES;
}
@end
@interface CalendarProviderFixture : BerrryCalendarProvider
@end
@implementation CalendarProviderFixture
- (EKEvent *)newEvent { return (id)[EventFixture new]; }
@end
@interface CalendarProviderTests : XCTestCase
@end
@implementation CalendarProviderTests
- (NSDictionary *)call:(BerrryCalendarProvider *)provider method:(NSString *)method arg:(id)arg {
    XCTestExpectation *done = [self expectationWithDescription:method];
    __block NSDictionary *reply;
    [provider request:method arguments:arg ? @[arg] : @[] completion:^(NSDictionary *value) { reply = value; [done fulfill]; }];
    [self waitForExpectations:@[done] timeout:5]; return reply;
}
- (void)testLiveLocalCalendarRoundTrip {
#if !TARGET_OS_SIMULATOR
    XCTSkip(@"Live calendar probe is simulator-only");
#else
    if (![NSProcessInfo.processInfo.environment[@"BERRRY_CALENDAR_LIVE"] isEqual:@"1"])
        XCTSkip(@"Enable BERRRY_CALENDAR_LIVE for an isolated local-store probe");
    EKEventStore *store = [EKEventStore new];
    BerrryCalendarProvider *provider = [[BerrryCalendarProvider alloc] initWithStore:store];
    NSDictionary *access = [self call:provider method:@"listCalendars" arg:nil];
    XCTAssertNil(access[@"error"]);
    if (access[@"error"]) return;
    EKSource *local = nil;
    for (EKSource *source in store.sources) if (source.sourceType == EKSourceTypeLocal) { local = source; break; }
    if (!local) XCTSkip(@"Simulator has no local calendar source; remote accounts are not used");
    EKCalendar *calendar = [EKCalendar calendarForEntityType:EKEntityTypeEvent eventStore:store];
    calendar.title = [@"Berrry isolated test " stringByAppendingString:NSUUID.UUID.UUIDString];
    calendar.source = local;
    NSError *error = nil;
    XCTAssertTrue([store saveCalendar:calendar commit:YES error:&error], @"%@", error);
    if (!calendar.calendarIdentifier) return;
    @try {
        NSNumber *start = @1800000000000;
        NSDictionary *fields = @{@"calId":calendar.calendarIdentifier, @"title":@"Initial", @"start":start,
            @"end":@1800003600000, @"tz":@"UTC"};
        NSDictionary *added = [self call:provider method:@"addEvent" arg:fields];
        XCTAssertNil(added[@"error"]);
        NSString *identifier = added[@"data"];
        if (![identifier isKindOfClass:NSString.class]) return;
        EKEventStore *reader = [EKEventStore new];
        EKEvent *saved = [reader eventWithIdentifier:identifier];
        XCTAssertEqualObjects(saved.title, @"Initial");
        XCTAssertEqualWithAccuracy(saved.startDate.timeIntervalSince1970, 1800000000, 0.01);
        NSDictionary *patch = @{@"id":identifier, @"title":@"Updated", @"start":@1800007200000, @"end":@1800010800000};
        XCTAssertEqualObjects([self call:provider method:@"updateEvent" arg:patch][@"data"], @1);
        reader = [EKEventStore new];
        saved = [reader eventWithIdentifier:identifier];
        XCTAssertEqualObjects(saved.title, @"Updated");
        XCTAssertEqualWithAccuracy(saved.startDate.timeIntervalSince1970, 1800007200, 0.01);
        XCTAssertEqualObjects([self call:provider method:@"removeEvent" arg:identifier][@"data"], @1);
        reader = [EKEventStore new];
        XCTAssertNil([reader eventWithIdentifier:identifier]);

        double midnight = floor(1800000000.0 / 86400) * 86400000;
        NSDictionary *allDay = @{@"calId":calendar.calendarIdentifier, @"title":@"All day", @"start":@(midnight),
            @"end":@(midnight + 86400000), @"allDay":@YES, @"tz":@"UTC"};
        NSString *allDayID = [self call:provider method:@"addEvent" arg:allDay][@"data"];
        XCTAssertNotNil(allDayID);
        NSDictionary *dayRange = @{@"start":@(midnight - 86400000), @"end":@(midnight + 172800000)};
        NSArray *dayRows = [self call:provider method:@"listEvents" arg:dayRange][@"data"];
        dayRows = [dayRows filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"calId == %@", calendar.calendarIdentifier]];
        XCTAssertEqual(dayRows.count, 1);
        XCTAssertEqualObjects(dayRows.firstObject[@"allDay"], @YES);
        XCTAssertEqualWithAccuracy([dayRows.firstObject[@"start"] doubleValue], midnight, 1);
        XCTAssertEqualWithAccuracy([dayRows.firstObject[@"end"] doubleValue], midnight + 86400000, 1);
        if (allDayID) XCTAssertEqualObjects([self call:provider method:@"removeEvent" arg:allDayID][@"data"], @1);

        EKEvent *recurring = [EKEvent eventWithEventStore:store];
        recurring.calendar = calendar; recurring.title = @"Three occurrences";
        recurring.timeZone = [NSTimeZone timeZoneForSecondsFromGMT:0];
        recurring.startDate = [NSDate dateWithTimeIntervalSince1970:1800000000];
        recurring.endDate = [recurring.startDate dateByAddingTimeInterval:3600];
        recurring.recurrenceRules = @[[[EKRecurrenceRule alloc] initRecurrenceWithFrequency:EKRecurrenceFrequencyDaily
            interval:1 end:[EKRecurrenceEnd recurrenceEndWithOccurrenceCount:3]]];
        XCTAssertTrue([store saveEvent:recurring span:EKSpanThisEvent commit:YES error:&error], @"%@", error);
        NSDictionary *range = @{@"start":start, @"end":@1800345600000};
        NSArray *rows = [self call:provider method:@"listEvents" arg:range][@"data"];
        NSPredicate *own = [NSPredicate predicateWithFormat:@"calId == %@", calendar.calendarIdentifier];
        rows = [rows filteredArrayUsingPredicate:own];
        XCTAssertEqual(rows.count, 3, @"EventKit must expand the daily recurrence");
        XCTAssertEqualObjects([self call:provider method:@"removeEvent" arg:recurring.eventIdentifier][@"data"], @1);
        rows = [self call:provider method:@"listEvents" arg:range][@"data"];
        XCTAssertEqual([rows filteredArrayUsingPredicate:own].count, 0, @"Whole series must be removed");
    } @finally {
        NSError *cleanupError = nil;
        XCTAssertTrue([store removeCalendar:calendar commit:YES error:&cleanupError], @"%@", cleanupError);
        EKEventStore *reader = [EKEventStore new];
        XCTAssertNil([reader calendarWithIdentifier:calendar.calendarIdentifier]);
    }
#endif
}
- (void)testCalendarCRUDAndUnchangedSave {
    EventStoreFixture *store = [EventStoreFixture new];
    BerrryCalendarProvider *provider = [[CalendarProviderFixture alloc] initWithStore:store];
    NSArray *calendars = [self call:provider method:@"listCalendars" arg:nil][@"data"];
    XCTAssertEqualObjects(calendars[0][@"id"], @"cal-string-id");
    NSDictionary *fields = @{@"calId":@"cal-string-id", @"title":@"Test", @"start":@0, @"end":@3600000, @"tz":@"UTC"};
    XCTAssertEqualObjects([self call:provider method:@"addEvent" arg:fields][@"data"], @"event-string-id");
    XCTAssertEqual(store.events.count, 1); XCTAssertEqual(store.lastSpan, EKSpanFutureEvents);
    NSDictionary *patch = @{@"id":@"event-string-id", @"title":@"Changed"};
    XCTAssertEqualObjects([self call:provider method:@"updateEvent" arg:patch][@"data"], @1);
    XCTAssertEqualObjects(store.events[0].title, @"Changed");
    store.unchanged = YES;
    XCTAssertEqualObjects([self call:provider method:@"updateEvent" arg:patch][@"data"], @1);
    XCTAssertEqualObjects([self call:provider method:@"removeEvent" arg:@"event-string-id"][@"data"], @1);
    XCTAssertEqual(store.events.count, 0);
}
- (void)testRangeWindowsOccurrenceDedupAndValidation {
    EventStoreFixture *store = [EventStoreFixture new];
    BerrryCalendarProvider *provider = [[CalendarProviderFixture alloc] initWithStore:store];
    for (int day = 1; day <= 2; day++) {
        EventFixture *event = [EventFixture new]; event.eventIdentifier = @"recurring-id"; event.title = @"Repeated";
        event.calendar = store.fixtureCalendar; event.startDate = [NSDate dateWithTimeIntervalSince1970:day*86400];
        event.endDate = [event.startDate dateByAddingTimeInterval:3600]; [store.events addObject:event];
    }
    NSDictionary *range = @{@"start":@0, @"end":@(5*365*86400000.0)};
    NSArray *rows = [self call:provider method:@"listEvents" arg:range][@"data"];
    XCTAssertEqual(store.queries, 5); XCTAssertEqual(rows.count, 2);
    XCTAssertEqualObjects(rows[0][@"id"], @"recurring-id");
    XCTAssertLessThan([rows[0][@"start"] doubleValue], [rows[1][@"start"] doubleValue]);
    NSDictionary *invalid = @{@"id":@"recurring-id", @"start":@900000, @"end":@0};
    XCTAssertNotNil([self call:provider method:@"updateEvent" arg:invalid][@"error"]);
    XCTAssertEqualObjects(store.events[0].startDate, [NSDate dateWithTimeIntervalSince1970:86400]);
    store.fixtureCalendar.allowsContentModifications = NO;
    XCTAssertNotNil([self call:provider method:@"removeEvent" arg:@"recurring-id"][@"error"]);
    XCTAssertEqual(store.saves, 0); XCTAssertEqual(store.deletes, 0);
}
- (void)testDenialSaveFailureAndChangeRevision {
    EventStoreFixture *store = [EventStoreFixture new];
    BerrryCalendarProvider *provider = [[CalendarProviderFixture alloc] initWithStore:store];
    store.denied = YES;
    XCTAssertNotNil([self call:provider method:@"listCalendars" arg:nil][@"error"]);
    store.denied = NO; store.failSave = YES;
    NSDictionary *fields = @{@"calId":@"cal-string-id", @"title":@"Test", @"start":@0, @"end":@3600000, @"allDay":@YES};
    XCTAssertEqualObjects([self call:provider method:@"addEvent" arg:fields][@"error"], @"Save failed");
    [NSNotificationCenter.defaultCenter postNotificationName:EKEventStoreChangedNotification object:store];
    // The following request queues behind the change on the provider queue.
    [self call:provider method:@"listCalendars" arg:nil];
    XCTAssertEqual(provider.revision, 1);
}
@end
