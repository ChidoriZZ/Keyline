#import "ipc.h"
#import <Security/Security.h>

NSString *KHServiceLabel(NSString *hostBundleID) {
    return [hostBundleID stringByAppendingString:@".hosts-writer"];
}

NSString *KHPeerRequirement(NSString *selfIdentifier, NSString *peerIdentifier) {
    NSCharacterSet *invalidIdentifier = [[NSCharacterSet characterSetWithCharactersInString:
        @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-"] invertedSet];
    if (peerIdentifier.length == 0 || [peerIdentifier rangeOfCharacterFromSet:invalidIdentifier].location != NSNotFound) {
        return nil;
    }
    SecCodeRef ownCode = NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &ownCode) != errSecSuccess) return nil;
    CFDictionaryRef signingInfo = NULL;
    OSStatus result = SecCodeCopySigningInformation(ownCode, kSecCSSigningInformation, &signingInfo);
    CFRelease(ownCode);
    if (result != errSecSuccess || signingInfo == NULL) return nil;
    NSDictionary *info = CFBridgingRelease(signingInfo);
    NSString *team = info[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
    NSString *identifier = info[(__bridge NSString *)kSecCodeInfoIdentifier];
    NSCharacterSet *invalidTeam = [[NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"] invertedSet];
    if (![identifier isEqualToString:selfIdentifier] || team.length != 10 ||
        [team rangeOfCharacterFromSet:invalidTeam].location != NSNotFound) {
        return nil;
    }
    return [NSString stringWithFormat:
        @"anchor apple generic and certificate leaf[subject.OU] = \"%@\" and identifier \"%@\"",
        team, peerIdentifier];
}

NSDictionary *KHFailure(NSString *code, NSString *message) {
    return @{@"ok": @NO, @"code": code, @"message": message};
}

NSData *KHEncode(NSDictionary *message) {
    return [NSJSONSerialization dataWithJSONObject:message options:0 error:NULL];
}
