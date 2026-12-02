#import <UIKit/UIKit.h>
// UIKit owns the keyboard; widgets continue receiving their existing key events.
@interface BerrryKeyboardInput : UITextView
@property(nonatomic,copy) void (^keyHandler)(NSString *key, NSString *text);
+ (NSString *)specialKeyForCode:(UIKeyboardHIDUsage)code characters:(NSString *)characters modifiers:(UIKeyModifierFlags)modifiers;
// Discard unconfirmed text before the runtime changes its insertion target.
- (void)cancelComposition;
- (void)showMode:(NSString *)mode;
@end
