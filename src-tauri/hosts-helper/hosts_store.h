#import <Foundation/Foundation.h>
#include <sys/types.h>

NSString *KHHostsString(NSData *data);

@interface KHHostsStore : NSObject
- (instancetype)initWithHostsDirectory:(NSString *)hostsDirectory
                         stateDirectory:(NSString *)stateDirectory
                          requiredOwner:(uid_t)owner;
// All requests run on the daemon's serial queue.
- (NSDictionary *)execute:(NSDictionary *)request;
@end
