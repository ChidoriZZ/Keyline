#import <Foundation/Foundation.h>
#import <ServiceManagement/ServiceManagement.h>
#include <string.h>

static NSString *const plistName = @"keyline-hosts-writer.plist";

static BOOL hasWriter(void) {
    NSBundle *bundle = NSBundle.mainBundle;
    NSString *identifier = bundle.bundleIdentifier;
    if (![identifier isEqualToString:@"dev.keyline.launcher"] &&
        ![identifier isEqualToString:@"dev.keyline.launcher.dev"]) {
        return NO;
    }
    NSString *contents = [bundle.bundlePath stringByAppendingPathComponent:@"Contents"];
    NSString *plist = [contents stringByAppendingPathComponent:
        [@"Library/LaunchDaemons" stringByAppendingPathComponent:plistName]];
    NSString *writer = [contents stringByAppendingPathComponent:@"MacOS/keyline-hosts-writer"];
    return [NSFileManager.defaultManager fileExistsAtPath:plist] &&
        [NSFileManager.defaultManager isExecutableFileAtPath:writer];
}

static NSString *authorization(SMAppService *service) API_AVAILABLE(macos(13.0)) {
    switch (service.status) {
        case SMAppServiceStatusNotRegistered: return @"unregistered";
        case SMAppServiceStatusEnabled: return @"enabled";
        case SMAppServiceStatusRequiresApproval: return @"requiresApproval";
        case SMAppServiceStatusNotFound: return @"unregistered";
    }
    return @"unavailable";
}

static NSDictionary *result(const char *action) {
    if (@available(macOS 13.0, *)) {
        if (hasWriter()) {
            SMAppService *service = [SMAppService daemonServiceWithPlistName:plistName];
            NSString *status = authorization(service);
            NSError *error = nil;
            if (strcmp(action, "register") == 0 && [status isEqualToString:@"unregistered"]) {
                BOOL registered = [service registerAndReturnError:&error];
                status = authorization(service);
                if (!registered && ![status isEqualToString:@"requiresApproval"] &&
                    ![status isEqualToString:@"enabled"]) {
                    NSLog(@"Hosts daemon registration failed: %@ (%ld)", error.domain, (long)error.code);
                    return @{@"error": error.localizedDescription ?: @"macOS 拒绝注册 Hosts 助手。"};
                }
            } else if (strcmp(action, "unregister") == 0 &&
                       ([status isEqualToString:@"enabled"] || [status isEqualToString:@"requiresApproval"])) {
                BOOL removed = [service unregisterAndReturnError:&error];
                status = authorization(service);
                if (!removed && ([status isEqualToString:@"enabled"] ||
                                 [status isEqualToString:@"requiresApproval"])) {
                    return @{@"error": error.localizedDescription ?: @"无法停用 Hosts 助手。"};
                }
            } else if (strcmp(action, "openSettings") == 0) {
                [SMAppService openSystemSettingsLoginItems];
            }
            return @{@"authorization": status};
        }
    }
    return @{@"authorization": @"unavailable"};
}

char *keyline_hosts_service(const char *action) {
    @autoreleasepool {
        NSData *data = [NSJSONSerialization dataWithJSONObject:result(action) options:0 error:NULL];
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return json ? strdup(json.UTF8String) : NULL;
    }
}
