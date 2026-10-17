#import <Foundation/Foundation.h>
#import "CommandJob.h"
void BerrryRegisterJSCommand(void);
BerrryCommandJob *BerrryStartJSCommand(NSArray<NSString *> *arguments, NSString *directory,
                                     NSDictionary<NSString *, NSString *> *environment, NSError **error);

// Initial dimensions are installed before execution; legacy helpers use 80x24.
BerrryCommandJob *BerrryStartJSCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
                                     NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error);
