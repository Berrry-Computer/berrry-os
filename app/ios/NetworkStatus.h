#import <Foundation/Foundation.h>

/* Read-only connectivity for the Connectivity app. iOS gives third-party apps
 * no Wi-Fi/Bluetooth radio control or scan results, only the current path. */
@interface BerrryNetworkStatus : NSObject
- (NSDictionary *)status;
@end
