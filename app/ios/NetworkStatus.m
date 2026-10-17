#import "NetworkStatus.h"
#import "Runtime.h"
#import <Network/Network.h>

@interface BerrryNetworkStatus ()
@property(nonatomic,strong) nw_path_monitor_t monitor;
@property(nonatomic,copy) NSDictionary *latest;
@end

@implementation BerrryNetworkStatus
- (instancetype)init {
    if ((self = [super init])) {
        _latest = @{@"known":@NO};
        _monitor = nw_path_monitor_create();
        __weak typeof(self) weak = self;
        // Updates land on main, where all JS and native-service state lives.
        nw_path_monitor_set_queue(_monitor, dispatch_get_main_queue());
        nw_path_monitor_set_update_handler(_monitor, ^(nw_path_t path) {
            NSDictionary *next = @{
                @"known":@YES,
                @"connected":@(nw_path_get_status(path) == nw_path_status_satisfied),
                @"wifi":@(nw_path_uses_interface_type(path, nw_interface_type_wifi)),
                @"cellular":@(nw_path_uses_interface_type(path, nw_interface_type_cellular)),
                @"wired":@(nw_path_uses_interface_type(path, nw_interface_type_wired)),
                @"expensive":@(nw_path_is_expensive(path)),
                @"constrained":@(nw_path_is_constrained(path)),
                @"ipv4":@(nw_path_has_ipv4(path)),
                @"ipv6":@(nw_path_has_ipv6(path)),
            };
            if ([next isEqualToDictionary:weak.latest]) return;
            weak.latest = next;
            berrry_native_changed();
        });
        nw_path_monitor_start(_monitor);
    }
    return self;
}
- (NSDictionary *)status { return self.latest; }
- (void)dealloc { nw_path_monitor_cancel(_monitor); }
@end
