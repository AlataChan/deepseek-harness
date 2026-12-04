#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#include <dispatch/dispatch.h>

/**
 * Probe whether macOS LocalAuthentication (`LAPolicyDeviceOwnerAuthentication`,
 * Touch ID / Apple Watch / secure macOS login password sheet owned by the OS)
 * can be evaluated on this host. Returns 1 if available, 0 otherwise.
 */
int dsh_macos_can_evaluate_device_owner_auth(void) {
    @autoreleasepool {
        LAContext *context = [[LAContext alloc] init];
        NSError *error = nil;
        BOOL ok = [context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&error];
        return ok ? 1 : 0;
    }
}

/**
 * Request OS-owned user-present authentication via LocalAuthentication.framework.
 * Unlike AppleScript dialogs (`osascript`), `LAPolicyDeviceOwnerAuthentication`
 * is presented by the macOS secure system agent and cannot be confirmed by
 * Accessibility / AppleEvents UI automation.
 *
 * Returns:
 *   1  -> authenticated by physically present device owner
 *   0  -> user cancelled or authentication failed
 *  -1  -> LocalAuthentication unavailable on this host/session
 */
int dsh_macos_evaluate_device_owner_auth(const char *reason_utf8) {
    @autoreleasepool {
        if (reason_utf8 == NULL || reason_utf8[0] == '\0') {
            return -1;
        }
        LAContext *context = [[LAContext alloc] init];
        NSError *canError = nil;
        if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&canError]) {
            return -1;
        }
        NSString *reason = [NSString stringWithUTF8String:reason_utf8];
        if (reason == nil) {
            return -1;
        }
        __block int result = 0;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
                localizedReason:reason
                          reply:^(BOOL success, NSError * _Nullable error) {
            if (success && error == nil) {
                result = 1;
            } else {
                result = 0;
            }
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        return result;
    }
}

#import <AppKit/AppKit.h>

// Cocoa panels must run on the AppKit main thread. Only the native broker
// receives the URL, while the renderer receives a randomly assigned handle.
char *dsh_choose_bootstrap_file(int offline_release) {
    __block char *selected = NULL;
    void (^present)(void) = ^{
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.canChooseFiles = YES;
        panel.canChooseDirectories = NO;
        panel.allowsMultipleSelection = NO;
        panel.showsHiddenFiles = YES;
        panel.message = offline_release ? @"选择管理员提供的 Octopus Linux 离线安装包（.tar）" : @"选择用于登录你自己的 Linux 服务器的 SSH 私钥文件";
        if ([panel runModal] == NSModalResponseOK && panel.URL.isFileURL) {
            selected = strdup(panel.URL.fileSystemRepresentation);
        }
    };
    if ([NSThread isMainThread]) present();
    else dispatch_sync(dispatch_get_main_queue(), present);
    return selected;
}
