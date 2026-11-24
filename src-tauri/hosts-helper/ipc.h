#import <Foundation/Foundation.h>

static const NSUInteger KHMaxHostsBytes = 256 * 1024;
static const NSUInteger KHMaxWireBytes = 12 * KHMaxHostsBytes + 1024;

@protocol KHWriterProtocol
- (void)handleRequest:(NSData *)request reply:(void (^)(NSData *))reply;
@end

NSString *KHServiceLabel(NSString *hostBundleID);
NSString *KHPeerRequirement(NSString *selfIdentifier, NSString *peerIdentifier);
NSDictionary *KHFailure(NSString *code, NSString *message);
NSData *KHEncode(NSDictionary *message);
