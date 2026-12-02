#import "ContactsProvider.h"
@interface BerrryContactsProvider ()
@property(nonatomic,strong) CNContactStore *store;
@property(nonatomic,strong) dispatch_queue_t queue;
@end
@implementation BerrryContactsProvider
- (instancetype)init { return [self initWithStore:[CNContactStore new]]; }
- (instancetype)initWithStore:(CNContactStore *)store {
    if ((self = [super init])) { _store = store; _queue = dispatch_queue_create("com.berrry.contacts", DISPATCH_QUEUE_SERIAL); }
    return self;
}
static NSString *contactText(id value) { return [value isKindOfClass:NSString.class] ? value : @""; }
static NSString *phoneKey(NSString *value) {
    return [[value componentsSeparatedByCharactersInSet:NSCharacterSet.decimalDigitCharacterSet.invertedSet] componentsJoinedByString:@""];
}
- (CNSaveRequest *)saveRequest { return [CNSaveRequest new]; }
- (id)perform:(NSString *)method argument:(id)arg error:(NSError **)error {
    NSArray *keys = @[CNContactIdentifierKey, CNContactGivenNameKey, CNContactFamilyNameKey,
        CNContactOrganizationNameKey, CNContactPhoneNumbersKey, CNContactEmailAddressesKey,
        [CNContactFormatter descriptorForRequiredKeysForStyle:CNContactFormatterStyleFullName]];
    if ([method isEqual:@"list"] || [method isEqual:@"getByPhone"]) {
        NSDictionary *options = [arg isKindOfClass:NSDictionary.class] ? arg : @{};
        NSString *search = contactText(options[@"search"]);
        NSInteger limit = [options[@"limit"] isKindOfClass:NSNumber.class] ? [options[@"limit"] integerValue] : 500;
        limit = MAX(1, MIN(limit, 10000));
        BOOL lookup = [method isEqual:@"getByPhone"];
        NSString *number = contactText(arg), *normalized = phoneKey(number);
        CNContactFetchRequest *request = [[CNContactFetchRequest alloc] initWithKeysToFetch:keys];
        request.sortOrder = CNContactSortOrderUserDefault;
        NSMutableArray *rows = [NSMutableArray array];
        BOOL ok = [self.store enumerateContactsWithFetchRequest:request error:error usingBlock:^(CNContact *contact, BOOL *stop) {
            NSString *name = [CNContactFormatter stringFromContact:contact style:CNContactFormatterStyleFullName];
            if (!name.length) name = contact.organizationName;
            if (!name.length) name = contact.phoneNumbers.firstObject.value.stringValue;
            if (!name.length) name = contact.emailAddresses.firstObject.value;
            if (!name.length) name = @"Unnamed contact";
            if (search.length && [name rangeOfString:search options:NSCaseInsensitiveSearch|NSDiacriticInsensitiveSearch].location == NSNotFound) return;
            NSArray *phones = contact.phoneNumbers.count ? contact.phoneNumbers : @[[NSNull null]];
            NSMutableSet *seen = [NSMutableSet set];
            for (id labeled in phones) {
                NSString *phone = labeled == NSNull.null ? @"" : ((CNLabeledValue<CNPhoneNumber *> *)labeled).value.stringValue;
                if ([seen containsObject:phone]) continue;
                [seen addObject:phone];
                if (lookup && ![phone isEqual:number] && (!normalized.length || ![phoneKey(phone) isEqual:normalized])) continue;
                if (lookup && !phone.length) continue;
                [rows addObject:@{@"rawId":contact.identifier, @"name":name, @"phone":phone,
                    @"normalized":phoneKey(phone), @"email":contact.emailAddresses.firstObject.value ?: @""}];
                if (lookup || rows.count >= limit) { *stop = YES; break; }
            }
        }];
        if (!ok) return nil;
        return lookup ? (rows.firstObject ?: NSNull.null) : rows;
    }
    CNSaveRequest *save = [self saveRequest];
    CNMutableContact *contact;
    if ([method isEqual:@"add"]) {
        NSDictionary *fields = [arg isKindOfClass:NSDictionary.class] ? arg : @{};
        NSString *name = contactText(fields[@"name"]), *phone = contactText(fields[@"phone"]), *email = contactText(fields[@"email"]);
        if (!name.length && !phone.length && !email.length) return nil;
        contact = [CNMutableContact new];
        contact.givenName = name;
        if (phone.length) contact.phoneNumbers = @[[CNLabeledValue labeledValueWithLabel:CNLabelPhoneNumberMain value:[CNPhoneNumber phoneNumberWithStringValue:phone]]];
        if (email.length) contact.emailAddresses = @[[CNLabeledValue labeledValueWithLabel:CNLabelHome value:email]];
        [save addContact:contact toContainerWithIdentifier:nil];
    } else if ([method isEqual:@"remove"]) {
        NSString *identifier = contactText(arg);
        if ([arg isKindOfClass:NSDictionary.class]) identifier = contactText(arg[@"rawId"] ?: arg[@"contactId"]);
        if (!identifier.length) return nil;
        CNContact *existing = [self.store unifiedContactWithIdentifier:identifier keysToFetch:keys error:error];
        if (!existing) return nil;
        contact = existing.mutableCopy;
        [save deleteContact:contact];
    } else return nil;
    if (![self.store executeSaveRequest:save error:error]) return nil;
    return [method isEqual:@"add"] ? contact.identifier : @1;
}
- (void)request:(NSString *)method arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion {
    if (![@[@"list", @"getByPhone", @"add", @"remove"] containsObject:method]) {
        completion(@{@"error":@"Unknown contacts operation"}); return;
    }
    [self.store requestAccessForEntityType:CNEntityTypeContacts completionHandler:^(BOOL granted, NSError *permissionError) {
        if (!granted) { completion(@{@"error":permissionError.localizedDescription ?: @"Contacts permission denied"}); return; }
        dispatch_async(self.queue, ^{
            NSError *error = nil;
            id value = [self perform:method argument:arguments.firstObject error:&error];
            completion(value ? @{@"data":value} : @{@"error":error.localizedDescription ?: @"Invalid contacts request"});
        });
    }];
}
@end
