#import "hosts_store.h"
#import "ipc.h"
#include <copyfile.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *const KHHosts = "hosts";
static const char *const KHBackup = "backup.plist";
static const char *const KHPending = "pending.plist";

static NSData *KHHostsData(id string) {
    if (![string isKindOfClass:[NSString class]]) return nil;
    NSData *data = [string dataUsingEncoding:NSUTF8StringEncoding];
    if (!data || data.length > KHMaxHostsBytes ||
        (data.length && memchr(data.bytes, '\0', data.length))) return nil;
    return data;
}

NSString *KHHostsString(NSData *data) {
    if (!data || data.length > KHMaxHostsBytes) return nil;
    NSString *text;
    if (data.length >= 3 && memcmp(data.bytes, "\xef\xbb\xbf", 3) == 0) {
        // Foundation otherwise treats an initial UTF-8 marker as encoding
        // metadata. Keep it so a rollback restores all of the original bytes.
        NSMutableData *prefixed = [NSMutableData dataWithBytes:"/" length:1];
        [prefixed appendData:data];
        text = [[[NSString alloc] initWithData:prefixed encoding:NSUTF8StringEncoding] substringFromIndex:1];
    } else {
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    }
    return [data isEqual:KHHostsData(text)] ? text : nil;
}

static int KHOpenDirectory(NSString *path, uid_t owner, BOOL privateDirectory) {
    int fd = open(path.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd == -1) return -1;
    struct stat info;
    mode_t forbiddenMode = privateDirectory ? 0077 : 0022;
    if (fstat(fd, &info) == -1 || info.st_uid != owner || (info.st_mode & forbiddenMode)) {
        close(fd);
        return -1;
    }
    return fd;
}

// A missing file is distinguished from an unsafe or unreadable file. The caller
// takes ownership of retainedFD only on success.
static NSData *KHReadAt(int folder, const char *name, uid_t owner, NSUInteger limit,
                        BOOL privateFile, int *retainedFD, BOOL *missing) {
    if (missing) *missing = NO;
    int fd = openat(folder, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd == -1) {
        if (missing) *missing = errno == ENOENT;
        return nil;
    }
    struct stat info;
    if (fstat(fd, &info) == -1 || !S_ISREG(info.st_mode) || info.st_nlink != 1 ||
        info.st_uid != owner || info.st_size < 0 || (uint64_t)info.st_size > limit ||
        (privateFile && (info.st_mode & 0077))) {
        close(fd);
        return nil;
    }
    NSMutableData *content = [NSMutableData dataWithCapacity:(NSUInteger)info.st_size];
    uint8_t buffer[8192];
    while (true) {
        ssize_t size = read(fd, buffer, sizeof(buffer));
        if (size == 0) break;
        if (size < 0 && errno == EINTR) continue;
        if (size < 0 || (NSUInteger)size > limit - content.length) {
            close(fd);
            return nil;
        }
        [content appendBytes:buffer length:(NSUInteger)size];
    }
    if (retainedFD) *retainedFD = fd;
    else close(fd);
    return content;
}

static BOOL KHWrite(int fd, NSData *content) {
    const uint8_t *bytes = content.bytes;
    NSUInteger offset = 0;
    while (offset < content.length) {
        ssize_t size = write(fd, bytes + offset, content.length - offset);
        if (size < 0 && errno == EINTR) continue;
        if (size <= 0) return NO;
        offset += (NSUInteger)size;
    }
    return YES;
}

static BOOL KHCopyMetadata(int source, int target) {
    struct stat original, copied;
    if (fstat(source, &original) == -1 ||
        fcopyfile(source, target, NULL, COPYFILE_METADATA) == -1 ||
        fstat(target, &copied) == -1) return NO;
    // copyfile transfers ACLs and extended attributes. Verify ownership and
    // mode separately, including the nonstandard permissions of older hosts.
    BOOL ownerChanged = copied.st_uid != original.st_uid || copied.st_gid != original.st_gid;
    if (ownerChanged && fchown(target, original.st_uid, original.st_gid) == -1) return NO;
    if ((ownerChanged || (copied.st_mode & 07777) != (original.st_mode & 07777)) &&
        fchmod(target, original.st_mode & 07777) == -1) return NO;
    // Hosts readers need a fresh modification time even when the mode and
    // extended metadata are kept unchanged.
    return futimens(target, NULL) == 0;
}

static BOOL KHReplaceAt(int folder, const char *name, NSData *content, int metadataFD,
                        BOOL (^beforeRename)(void), BOOL *renamed) {
    if (renamed) *renamed = NO;
    if (!content) return NO;
    NSString *tempName = [@".keyline-hosts-" stringByAppendingString:NSUUID.UUID.UUIDString];
    const char *temp = tempName.UTF8String;
    const char *stagedName = temp;
    int stage = folder;
    // The staged file inherits the permissions of hosts, which may allow
    // other users to write to it. Keep that file in a private directory until
    // the checked replacement is committed.
    if (metadataFD != -1) {
        if (mkdirat(folder, temp, 0700) == -1) return NO;
        stage = openat(folder, temp, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        stagedName = "hosts";
    }
    int fd = stage == -1 ? -1 : openat(stage, stagedName, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    BOOL ready = fd != -1 && KHWrite(fd, content) &&
        (metadataFD == -1 || KHCopyMetadata(metadataFD, fd)) && fsync(fd) == 0;
    if (fd != -1 && close(fd) == -1) ready = NO;
    BOOL installed = ready && (!beforeRename || beforeRename()) && renameat(stage, stagedName, folder, name) == 0;
    if (renamed) *renamed = installed;
    if (!installed && fd != -1) unlinkat(stage, stagedName, 0);
    if (metadataFD != -1) {
        if (stage != -1) close(stage);
        unlinkat(folder, temp, AT_REMOVEDIR);
    }
    return installed && fsync(folder) == 0;
}

static BOOL KHRemoveAt(int folder, const char *name) {
    if (unlinkat(folder, name, 0) == -1 && errno != ENOENT) return NO;
    return fsync(folder) == 0;
}

static NSDictionary *KHReceipt(int state, const char *name, uid_t owner, BOOL *valid) {
    BOOL missing;
    NSData *data = KHReadAt(state, name, owner, KHMaxWireBytes, YES, NULL, &missing);
    *valid = missing;
    if (!data) return nil;
    id object = [NSPropertyListSerialization propertyListWithData:data options:NSPropertyListImmutable
                                                           format:NULL error:NULL];
    if (![object isKindOfClass:[NSDictionary class]]) return nil;
    NSDictionary *receipt = object;
    for (NSString *key in @[@"before", @"after"]) {
        id bytes = receipt[key];
        if (![bytes isKindOfClass:[NSData class]] || !KHHostsString(bytes)) return nil;
    }
    NSString *action = receipt[@"action"];
    if (![action isEqual:@"apply"] && ![action isEqual:@"restore"]) return nil;
    *valid = YES;
    return receipt;
}

static NSData *KHReceiptData(NSDictionary *receipt) {
    return [NSPropertyListSerialization dataWithPropertyList:receipt format:NSPropertyListBinaryFormat_v1_0
                                                      options:0 error:NULL];
}

static BOOL KHFinishPending(int state, NSDictionary *pending) {
    BOOL backedUp = [pending[@"action"] isEqual:@"apply"]
        ? KHReplaceAt(state, KHBackup, KHReceiptData(pending), -1, nil, NULL)
        : KHRemoveAt(state, KHBackup);
    return backedUp && KHRemoveAt(state, KHPending);
}

static NSDictionary *KHState(NSDictionary *result, NSString *current, NSDictionary *backup) {
    NSMutableDictionary *details = result.mutableCopy;
    if (current) details[@"content"] = current;
    details[@"canRestore"] = backup ? @YES : @NO;
    return details;
}

@implementation KHHostsStore {
    NSString *_hostsDirectory;
    NSString *_stateDirectory;
    uid_t _owner;
}

- (instancetype)initWithHostsDirectory:(NSString *)hostsDirectory
                         stateDirectory:(NSString *)stateDirectory
                          requiredOwner:(uid_t)owner {
    self = [super init];
    if (self) {
        _hostsDirectory = hostsDirectory.copy;
        _stateDirectory = stateDirectory.copy;
        _owner = owner;
    }
    return self;
}

- (NSDictionary *)execute:(NSDictionary *)request {
    NSString *action = request[@"action"];
    if (![action isEqual:@"read"] && ![action isEqual:@"apply"] && ![action isEqual:@"restore"]) {
        return KHFailure(@"invalidRequest", @"不支持这个 Hosts 操作。");
    }
    int hostsDirectory = KHOpenDirectory(_hostsDirectory, _owner, NO);
    if (hostsDirectory == -1) return KHFailure(@"hostsUnavailable", @"无法安全打开系统 hosts 的目录。");
    int stateDirectory = -1;
    if (mkdir(_stateDirectory.fileSystemRepresentation, 0700) == 0 || errno == EEXIST) {
        stateDirectory = KHOpenDirectory(_stateDirectory, _owner, YES);
    }
    NSDictionary *result;
    if (stateDirectory == -1) {
        result = KHFailure(@"backupUnavailable", @"无法打开 Hosts 写入助手的备份目录。");
    } else if (flock(stateDirectory, LOCK_EX | LOCK_NB) == -1) {
        result = KHFailure(@"writerBusy", @"另一项 Hosts 操作正在运行，请稍后重试。");
    } else {
        result = [self execute:request action:action hostsDirectory:hostsDirectory stateDirectory:stateDirectory];
    }
    if (stateDirectory != -1) close(stateDirectory);
    close(hostsDirectory);
    return result;
}

- (NSDictionary *)execute:(NSDictionary *)request action:(NSString *)action
            hostsDirectory:(int)hostsDirectory stateDirectory:(int)stateDirectory {
    int source = -1;
    NSData *data = KHReadAt(hostsDirectory, KHHosts, _owner, KHMaxHostsBytes, NO, &source, NULL);
    NSDictionary *result = [self execute:request action:action hostsDirectory:hostsDirectory
                         stateDirectory:stateDirectory data:data metadata:source];
    if (source != -1) close(source);
    return result;
}

- (NSDictionary *)execute:(NSDictionary *)request action:(NSString *)action hostsDirectory:(int)hostsDirectory
            stateDirectory:(int)stateDirectory data:(NSData *)currentData metadata:(int)metadata {
    NSString *current = KHHostsString(currentData);
    if (!current) return KHFailure(@"hostsUnavailable", @"当前系统 hosts 无法作为 UTF-8 文本安全读取。");

    BOOL valid;
    NSDictionary *pending = KHReceipt(stateDirectory, KHPending, _owner, &valid);
    if (valid && pending) {
        // Recover a transaction interrupted after installation. If the checked
        // content never reached the target, keep the previous successful backup.
        valid = [currentData isEqual:pending[@"after"]]
            ? fsync(hostsDirectory) == 0 && KHFinishPending(stateDirectory, pending)
            : KHRemoveAt(stateDirectory, KHPending);
    }
    NSDictionary *backup = valid ? KHReceipt(stateDirectory, KHBackup, _owner, &valid) : nil;
    if (!valid) {
        return KHState(KHFailure(@"backupUnavailable", @"无法校验系统 hosts 的上次备份。"), current, nil);
    }
    if ([action isEqual:@"read"]) return KHState(@{@"ok": @YES}, current, backup);

    NSData *expected = KHHostsData(request[@"expected"]);
    if (!expected) return KHState(KHFailure(@"invalidRequest", @"缺少系统 hosts 的原始内容。"), current, backup);
    if (![expected isEqual:currentData]) {
        return KHState(KHFailure(@"conflict", @"系统 hosts 已改变，请刷新后重新预览。"), current, backup);
    }
    BOOL restoring = [action isEqual:@"restore"];
    if (restoring && !backup) {
        return KHState(KHFailure(@"noBackup", @"没有可以恢复的 Hosts 备份。"), current, nil);
    }
    NSData *replacementData = restoring ? backup[@"before"] : KHHostsData(request[@"content"]);
    if (!replacementData) {
        return KHState(KHFailure(@"invalidContent", @"Hosts 内容必须是 256 KiB 以内的 UTF-8 文本。"), current, backup);
    }
    if ([currentData isEqual:replacementData]) {
        if (restoring && !KHRemoveAt(stateDirectory, KHBackup)) {
            return KHState(KHFailure(@"backupUnavailable", @"无法清理已恢复的 Hosts 备份。"), current, backup);
        }
        return KHState(@{@"ok": @YES}, current, restoring ? nil : backup);
    }

    struct stat original;
    if (fstat(metadata, &original) == -1) {
        return KHState(KHFailure(@"hostsUnavailable", @"无法确认系统 hosts 的文件状态。"), current, backup);
    }
    NSDictionary *transaction = @{@"action": action, @"before": currentData, @"after": replacementData};
    if (!KHReplaceAt(stateDirectory, KHPending, KHReceiptData(transaction), -1, nil, NULL)) {
        return KHState(KHFailure(@"backupUnavailable", @"写入前无法保存 Hosts 备份。"), current, backup);
    }
    __block BOOL changedDuringWrite = NO;
    BOOL renamed = NO;
    BOOL wrote = KHReplaceAt(hostsDirectory, KHHosts, replacementData, metadata, ^BOOL {
        int latestFD = -1;
        NSData *latest = KHReadAt(hostsDirectory, KHHosts, self->_owner, KHMaxHostsBytes, NO, &latestFD, NULL);
        struct stat snapshot;
        changedDuringWrite = ![latest isEqual:expected] || fstat(latestFD, &snapshot) == -1 ||
            snapshot.st_dev != original.st_dev || snapshot.st_ino != original.st_ino ||
            snapshot.st_ctimespec.tv_sec != original.st_ctimespec.tv_sec ||
            snapshot.st_ctimespec.tv_nsec != original.st_ctimespec.tv_nsec;
        if (latestFD != -1) close(latestFD);
        return !changedDuringWrite;
    }, &renamed);
    NSData *installedData = KHReadAt(hostsDirectory, KHHosts, _owner, KHMaxHostsBytes, NO, NULL, NULL);
    NSString *installed = KHHostsString(installedData);
    if (changedDuringWrite) {
        KHRemoveAt(stateDirectory, KHPending);
        return KHState(KHFailure(@"conflict", @"系统 hosts 在应用时改变，请重新预览。"), installed, backup);
    }
    if (!wrote || ![installedData isEqual:replacementData]) {
        if (!renamed || (installedData && ![installedData isEqual:replacementData])) KHRemoveAt(stateDirectory, KHPending);
        return KHState(KHFailure(@"writeFailed", @"未能确认系统 hosts 已写入，请查看当前内容。"), installed, backup);
    }
    if (!KHFinishPending(stateDirectory, transaction)) {
        return KHState(KHFailure(@"backupUnavailable", @"系统 hosts 已写入，备份状态需要重新校验。"), installed, backup);
    }
    return KHState(@{@"ok": @YES}, installed, restoring ? nil : transaction);
}
@end
