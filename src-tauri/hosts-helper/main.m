#import "hosts_store.h"
#import "ipc.h"
#include <unistd.h>

#ifndef KEYLINE_HOSTS_HOST_BUNDLE_ID
#error Define KEYLINE_HOSTS_HOST_BUNDLE_ID to the signed Keyline bundle identifier.
#endif

@interface KHWriterDaemon : NSObject <NSXPCListenerDelegate, KHWriterProtocol>
@end

static NSString *KHDecodeHosts(id encoded) {
    if (![encoded isKindOfClass:[NSString class]] || [encoded length] > ((KHMaxHostsBytes + 2) / 3) * 4) {
        return nil;
    }
    return KHHostsString([[NSData alloc] initWithBase64EncodedString:encoded options:0]);
}

@implementation KHWriterDaemon {
    KHHostsStore *_store;
    dispatch_queue_t _queue;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        NSString *state = @"/private/var/db/dev.keyline.hosts-writer";
        _store = [[KHHostsStore alloc] initWithHostsDirectory:@"/private/etc" stateDirectory:state requiredOwner:0];
        _queue = dispatch_queue_create("keyline.hosts-writer.store", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

- (BOOL)listener:(__unused NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    connection.exportedInterface = [NSXPCInterface interfaceWithProtocol:@protocol(KHWriterProtocol)];
    connection.exportedObject = self;
    [connection resume];
    return YES;
}

- (void)handleRequest:(NSData *)request reply:(void (^)(NSData *))reply {
    dispatch_async(_queue, ^{
        @autoreleasepool {
            id parsed = request.length <= KHMaxWireBytes
                ? [NSJSONSerialization JSONObjectWithData:request options:0 error:NULL] : nil;
            NSDictionary *result = KHFailure(@"invalidRequest", @"Hosts 请求内容无效。");
            if ([parsed isKindOfClass:[NSDictionary class]]) {
                NSMutableDictionary *decoded = [NSMutableDictionary dictionary];
                decoded[@"action"] = parsed[@"action"];
                // The Foundation JSON decoder strips a BOM at the start of a
                // string value. Transport exact hosts bytes as base64.
                decoded[@"expected"] = KHDecodeHosts(parsed[@"expectedBase64"]);
                decoded[@"content"] = KHDecodeHosts(parsed[@"contentBase64"]);
                result = [self->_store execute:decoded];
            }
            reply(KHEncode(result));
        }
    });
}
@end

int main(void) {
    @autoreleasepool {
        if (geteuid() != 0) return EXIT_FAILURE;
        NSString *bundleID = KEYLINE_HOSTS_HOST_BUNDLE_ID;
        NSString *requirement = KHPeerRequirement(@"keyline-hosts-writer", bundleID);
        if (!requirement) return EXIT_FAILURE;
        NSString *label = KHServiceLabel(bundleID);
        __attribute__((objc_precise_lifetime)) KHWriterDaemon *delegate = [[KHWriterDaemon alloc] init];
        __attribute__((objc_precise_lifetime)) NSXPCListener *listener = [[NSXPCListener alloc] initWithMachServiceName:label];
        [listener setConnectionCodeSigningRequirement:requirement];
        listener.delegate = delegate;
        [listener resume];
        dispatch_main();
    }
}
