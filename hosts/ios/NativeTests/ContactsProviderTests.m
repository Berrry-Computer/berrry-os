#import <XCTest/XCTest.h>
#import "../ContactsProvider.h"

@interface ContactSaveFixture : CNSaveRequest
@property(nonatomic,strong) CNMutableContact *added, *deleted;
@end
@implementation ContactSaveFixture
- (void)addContact:(CNMutableContact *)contact toContainerWithIdentifier:(NSString *)identifier { self.added = contact; }
- (void)deleteContact:(CNMutableContact *)contact { self.deleted = contact; }
@end
@interface ContactStoreFixture : CNContactStore
@property(nonatomic,strong) NSMutableArray<CNContact *> *rows;
@property(nonatomic) BOOL denied, failSave;
@property(nonatomic) NSUInteger saves;
@end
@implementation ContactStoreFixture
- (instancetype)init { if ((self = [super init])) _rows = [NSMutableArray array]; return self; }
- (void)requestAccessForEntityType:(CNEntityType)type completionHandler:(void (^)(BOOL, NSError *))completion { completion(!self.denied, nil); }
- (BOOL)enumerateContactsWithFetchRequest:(CNContactFetchRequest *)request error:(NSError **)error usingBlock:(void (^)(CNContact *, BOOL *))block {
    BOOL stop = NO;
    for (CNContact *contact in self.rows) { block(contact, &stop); if (stop) break; }
    return YES;
}
- (CNContact *)unifiedContactWithIdentifier:(NSString *)identifier keysToFetch:(NSArray *)keys error:(NSError **)error {
    for (CNContact *contact in self.rows) if ([contact.identifier isEqual:identifier]) return contact;
    return nil;
}
- (BOOL)executeSaveRequest:(CNSaveRequest *)request error:(NSError **)error {
    self.saves++;
    if (self.failSave) { *error = [NSError errorWithDomain:@"fixture" code:1 userInfo:@{NSLocalizedDescriptionKey:@"Read-only store"}]; return NO; }
    ContactSaveFixture *save = (id)request;
    if (save.added) [self.rows addObject:save.added.copy];
    if (save.deleted) {
        NSIndexSet *indexes = [self.rows indexesOfObjectsPassingTest:^BOOL(CNContact *c, NSUInteger i, BOOL *stop) { return [c.identifier isEqual:save.deleted.identifier]; }];
        [self.rows removeObjectsAtIndexes:indexes];
    }
    return YES;
}
@end
@interface ContactProviderFixture : BerrryContactsProvider
@end
@implementation ContactProviderFixture
- (CNSaveRequest *)saveRequest { return [ContactSaveFixture new]; }
@end
@interface ContactsProviderTests : XCTestCase
@end
@implementation ContactsProviderTests
- (NSDictionary *)call:(BerrryContactsProvider *)provider method:(NSString *)method argument:(id)arg {
    XCTestExpectation *done = [self expectationWithDescription:method];
    __block NSDictionary *reply;
    [provider request:method arguments:arg ? @[arg] : @[] completion:^(NSDictionary *value) { reply = value; [done fulfill]; }];
    [self waitForExpectations:@[done] timeout:5];
    return reply;
}
- (void)testLiveLocalContactRoundTrip {
#if !TARGET_OS_SIMULATOR
    XCTSkip(@"Live contact probe is simulator-only");
#else
    if (![NSProcessInfo.processInfo.environment[@"BERRRY_CONTACTS_LIVE"] isEqual:@"1"])
        XCTSkip(@"Enable BERRRY_CONTACTS_LIVE for an isolated local-store probe");
    CNContactStore *store = [CNContactStore new];
    BerrryContactsProvider *provider = [[BerrryContactsProvider alloc] initWithStore:store];
    NSDictionary *access = [self call:provider method:@"list" argument:@{@"limit":@1}];
    XCTAssertNil(access[@"error"]); if (access[@"error"]) return;
    NSString *containerID = store.defaultContainerIdentifier;
    NSError *error = nil;
    NSArray *containers;
    // Inspect the default destination, never create a contact in a remote account.
    containers = [store containersMatchingPredicate:nil error:&error];
    CNContainer *destination = nil;
    for (CNContainer *container in containers) if ([container.identifier isEqual:containerID]) destination = container;
    if (!destination || destination.type != CNContainerTypeLocal) XCTSkip(@"Default contacts container is not local");
    NSString *name = [@"Berrry isolated test " stringByAppendingString:NSUUID.UUID.UUIDString];
    NSDictionary *fields = @{@"name":name, @"phone":@"+1 202 555 0188", @"email":@"test@example.invalid"};
    NSDictionary *added = [self call:provider method:@"add" argument:fields];
    XCTAssertNil(added[@"error"]);
    NSString *identifier = added[@"data"];
    if (![identifier isKindOfClass:NSString.class]) return;
    @try {
        CNContactStore *reader = [CNContactStore new];
        NSArray *keys = @[CNContactGivenNameKey,CNContactPhoneNumbersKey,CNContactEmailAddressesKey];
        CNContact *contact = [reader unifiedContactWithIdentifier:identifier keysToFetch:keys error:&error];
        XCTAssertNotNil(contact); XCTAssertEqualObjects(contact.givenName, name);
        XCTAssertEqualObjects(contact.phoneNumbers.firstObject.value.stringValue, fields[@"phone"]);
        XCTAssertEqualObjects(contact.emailAddresses.firstObject.value, fields[@"email"]);
        NSArray *rows = [self call:provider method:@"list" argument:@{@"search":name}][@"data"];
        XCTAssertEqual(rows.count, 1); XCTAssertEqualObjects(rows.firstObject[@"rawId"], identifier);
        NSDictionary *lookup = [self call:provider method:@"getByPhone" argument:@"12025550188"][@"data"];
        XCTAssertEqualObjects(lookup[@"rawId"], identifier);
    } @finally {
        XCTAssertEqualObjects([self call:provider method:@"remove" argument:identifier][@"data"], @1);
        CNContactStore *reader = [CNContactStore new];
        XCTAssertNil([reader unifiedContactWithIdentifier:identifier keysToFetch:@[CNContactGivenNameKey] error:nil]);
    }
#endif
}
- (void)testReadSearchLookupAndPhonelessContacts {
    ContactStoreFixture *store = [ContactStoreFixture new];
    CNMutableContact *alice = [CNMutableContact new]; alice.givenName = @"Alice";
    alice.phoneNumbers = @[[CNLabeledValue labeledValueWithLabel:CNLabelHome value:[CNPhoneNumber phoneNumberWithStringValue:@"+1 (555) 0100"]], [CNLabeledValue labeledValueWithLabel:CNLabelWork value:[CNPhoneNumber phoneNumberWithStringValue:@"555-0200"]]];
    CNMutableContact *bob = [CNMutableContact new]; bob.givenName = @"Bob";
    [store.rows addObjectsFromArray:@[alice, bob]];
    BerrryContactsProvider *provider = [[ContactProviderFixture alloc] initWithStore:store];
    NSArray *rows = [self call:provider method:@"list" argument:@{}][@"data"];
    XCTAssertEqual(rows.count, 3); XCTAssertEqualObjects(rows[0][@"rawId"], alice.identifier);
    XCTAssertEqualObjects(rows[2][@"phone"], @"");
    NSArray *filtered = [self call:provider method:@"list" argument:@{@"search":@"ali", @"limit":@1}][@"data"];
    XCTAssertEqual(filtered.count, 1);
    XCTAssertEqualObjects([self call:provider method:@"getByPhone" argument:@"15550100"][@"data"][@"name"], @"Alice");
    XCTAssertEqualObjects([self call:provider method:@"getByPhone" argument:@"unknown"][@"data"], NSNull.null);
}
- (void)testAddDeleteAndSaveFailure {
    ContactStoreFixture *store = [ContactStoreFixture new];
    BerrryContactsProvider *provider = [[ContactProviderFixture alloc] initWithStore:store];
    NSString *identifier = [self call:provider method:@"add" argument:@{@"name":@"Test Person", @"email":@"test@example.invalid"}][@"data"];
    XCTAssertTrue(identifier.length > 0); XCTAssertEqual(store.rows.count, 1);
    XCTAssertEqualObjects(store.rows[0].emailAddresses.firstObject.value, @"test@example.invalid");
    XCTAssertEqualObjects([self call:provider method:@"remove" argument:@{@"rawId":identifier}][@"data"], @1);
    XCTAssertEqual(store.rows.count, 0);
    store.failSave = YES;
    XCTAssertEqualObjects([self call:provider method:@"add" argument:@{@"name":@"Failed"}][@"error"], @"Read-only store");
    XCTAssertEqual(store.rows.count, 0);
}
- (void)testDeniedAndInvalidRequestsDoNotWrite {
    ContactStoreFixture *store = [ContactStoreFixture new];
    BerrryContactsProvider *provider = [[ContactProviderFixture alloc] initWithStore:store];
    store.denied = YES;
    XCTAssertNotNil([self call:provider method:@"add" argument:@{@"name":@"Denied"}][@"error"]);
    store.denied = NO;
    XCTAssertNotNil([self call:provider method:@"add" argument:@{}][@"error"]);
    XCTAssertNotNil([self call:provider method:@"remove" argument:@42][@"error"]);
    XCTAssertEqual(store.saves, 0);
}
@end
