#import <Contacts/Contacts.h>
@interface BerrryContactsProvider : NSObject
- (instancetype)initWithStore:(CNContactStore *)store;
- (void)request:(NSString *)method arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion;
@end
