#import "hosts_store.h"
#import "ipc.h"
#include <assert.h>
#include <sys/stat.h>
#include <sys/xattr.h>
#include <unistd.h>

static void KHAssertResponse(NSDictionary *result, BOOL ok, NSString *content, BOOL canRestore) {
    static unsigned check = 0;
    check++;
    if ([result[@"ok"] boolValue] != ok || (content && ![result[@"content"] isEqual:content])) {
        NSLog(@"unexpected fixture result in check %u: %@, expected content: %@", check, result, content);
    }
    assert([result[@"ok"] boolValue] == ok);
    if (content) assert([result[@"content"] isEqual:content]);
    assert([result[@"canRestore"] boolValue] == canRestore);
    NSDictionary *wire = [NSJSONSerialization JSONObjectWithData:KHEncode(result) options:0 error:NULL];
    assert(wire[@"ok"] && CFGetTypeID((__bridge CFTypeRef)wire[@"ok"]) == CFBooleanGetTypeID());
    if (result[@"canRestore"]) {
        assert(wire[@"canRestore"] &&
               CFGetTypeID((__bridge CFTypeRef)wire[@"canRestore"]) == CFBooleanGetTypeID());
    }
}

static void KHWriteFixture(NSString *path, NSString *content) {
    assert([[content dataUsingEncoding:NSUTF8StringEncoding] writeToFile:path atomically:NO]);
}

int main(void) {
    @autoreleasepool {
        NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
        NSString *etc = [root stringByAppendingPathComponent:@"etc"];
        NSString *state = [root stringByAppendingPathComponent:@"state"];
        NSString *hosts = [etc stringByAppendingPathComponent:@"hosts"];
        NSString *backup = [state stringByAppendingPathComponent:@"backup.plist"];
        NSString *pending = [state stringByAppendingPathComponent:@"pending.plist"];
        NSFileManager *files = NSFileManager.defaultManager;
        assert([files createDirectoryAtPath:etc withIntermediateDirectories:YES
                        attributes:@{NSFilePosixPermissions: @0700} error:NULL]);

        NSString *baseline = @"\ufeff# 现有配置\r\n127.0.0.1 localhost\r\n";
        NSString *first = @"127.0.0.1 localhost\n192.0.2.2 one.example.test\n";
        NSString *second = @"127.0.0.1 localhost\n192.0.2.3 two.example.test\n";
        KHWriteFixture(hosts, baseline);
        const char *hostsPath = hosts.fileSystemRepresentation;
        assert(chmod(hostsPath, 0666) == 0);
        const char *attribute = "org.keyline.hosts.fixture";
        char marker[] = "keep";
        assert(setxattr(hostsPath, attribute, marker, sizeof(marker), 0, 0) == 0);
        KHHostsStore *store = [[KHHostsStore alloc] initWithHostsDirectory:etc
                                                            stateDirectory:state requiredOwner:geteuid()];
        NSDictionary *read = @{@"action": @"read"};
        KHAssertResponse([store execute:read], YES, baseline, NO);

        KHAssertResponse([store execute:@{@"action": @"apply", @"expected": baseline, @"content": first}],
            YES, first, YES);
        struct stat st;
        assert(stat(hostsPath, &st) == 0 && (st.st_mode & 0777) == 0666 && st.st_uid == geteuid());
        char actual[sizeof(marker)] = {0};
        assert(getxattr(hostsPath, attribute, actual, sizeof(actual), 0, 0) == sizeof(actual));
        assert(memcmp(actual, marker, sizeof(actual)) == 0);
        assert(stat(backup.fileSystemRepresentation, &st) == 0 && (st.st_mode & 0777) == 0600);
        assert(stat(state.fileSystemRepresentation, &st) == 0 && (st.st_mode & 0777) == 0700);

        NSDictionary *conflict = [store execute:@{@"action": @"apply", @"expected": baseline, @"content": second}];
        KHAssertResponse(conflict, NO, first, YES);
        assert([conflict[@"code"] isEqual:@"conflict"]);
        NSString *oversized = [@"" stringByPaddingToLength:KHMaxHostsBytes + 1 withString:@"a" startingAtIndex:0];
        KHAssertResponse([store execute:@{@"action": @"apply", @"expected": first, @"content": oversized}],
            NO, first, YES);
        KHAssertResponse([store execute:@{@"action": @"apply", @"expected": first, @"content": first}],
            YES, first, YES);
        assert(chmod(state.fileSystemRepresentation, 0755) == 0);
        KHAssertResponse([store execute:@{@"action": @"apply", @"expected": first, @"content": second}],
            NO, nil, NO);
        assert(chmod(state.fileSystemRepresentation, 0700) == 0);
        KHAssertResponse([store execute:read], YES, first, YES);

        KHAssertResponse([store execute:@{@"action": @"restore", @"expected": first}], YES, baseline, NO);
        assert([[NSData dataWithContentsOfFile:hosts] isEqual:[baseline dataUsingEncoding:NSUTF8StringEncoding]]);

        // Simulate a process interrupted between the atomic hosts replacement
        // and its receipt. The next read recovers the appropriate backup.
        NSDictionary *transaction = @{
            @"action": @"apply",
            @"before": [baseline dataUsingEncoding:NSUTF8StringEncoding],
            @"after": [second dataUsingEncoding:NSUTF8StringEncoding],
        };
        NSData *journal = [NSPropertyListSerialization dataWithPropertyList:transaction
                            format:NSPropertyListBinaryFormat_v1_0 options:0 error:NULL];
        assert([journal writeToFile:pending atomically:NO]);
        assert(chmod(pending.fileSystemRepresentation, 0600) == 0);
        KHAssertResponse([store execute:read], YES, baseline, NO);
        assert(![files fileExistsAtPath:pending]);
        assert([journal writeToFile:pending atomically:NO]);
        assert(chmod(pending.fileSystemRepresentation, 0600) == 0);
        KHWriteFixture(hosts, second);
        KHAssertResponse([store execute:read], YES, second, YES);
        KHAssertResponse([store execute:@{@"action": @"restore", @"expected": second}], YES, baseline, NO);

        assert(unlink(hostsPath) == 0);
        assert(symlink("/private/etc/hosts", hostsPath) == 0);
        KHAssertResponse([store execute:read], NO, nil, NO);
        assert([files removeItemAtPath:root error:NULL]);
        puts("Hosts writer fixture passed.");
    }
    return EXIT_SUCCESS;
}
