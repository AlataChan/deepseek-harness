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

// Called after an OS-owned administrator confirmation. The key never enters the WebView.
char *dsh_choose_cloud_model_key(const char *organization_utf8) {
    __block char *key = NULL;
    void (^present)(void) = ^{
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"配置云端 DeepSeek API Key";
        NSString *organization = [NSString stringWithUTF8String:organization_utf8];
        alert.informativeText = [NSString stringWithFormat:
            @"密钥将通过已验证的 SSH 连接发送到「%@」。服务器先发送一次简短的模型请求，成功后保存密钥并重启常驻服务。", organization];
        NSSecureTextField *field = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, 0, 350, 26)];
        alert.accessoryView = field;
        [alert addButtonWithTitle:@"测试并保存"];
        [alert addButtonWithTitle:@"取消"];
        alert.window.initialFirstResponder = field;
        if ([alert runModal] == NSAlertFirstButtonReturn && field.stringValue.length <= 512) {
            key = strdup(field.stringValue.UTF8String);
        }
        field.stringValue = @"";
    };
    if ([NSThread isMainThread]) present();
    else dispatch_sync(dispatch_get_main_queue(), present);
    return key;
}

// Called after an OS-owned administrator confirmation. The platform secret stays outside the WebView.
char *dsh_choose_cloud_ingress_secret(const char *organization_utf8, const char *app_id_utf8, int dingtalk) {
    __block char *secret = NULL;
    void (^present)(void) = ^{
        NSAlert *alert = [[NSAlert alloc] init];
        NSString *platform = dingtalk ? @"钉钉" : @"飞书";
        NSString *secretName = dingtalk ? @"AppSecret" : @"App Secret";
        NSString *idName = dingtalk ? @"Client ID" : @"App ID";
        alert.messageText = [NSString stringWithFormat:@"配置云端%@ %@", platform, secretName];
        NSString *organization = [NSString stringWithUTF8String:organization_utf8];
        NSString *appId = [NSString stringWithUTF8String:app_id_utf8];
        alert.informativeText = [NSString stringWithFormat:
            @"%@ 通过已验证的 SSH 连接写入「%@」的%@接入服务（%@ %@）。", secretName, organization, platform, idName, appId];
        NSSecureTextField *field = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, 0, 350, 26)];
        alert.accessoryView = field;
        [alert addButtonWithTitle:@"验证并启用"];
        [alert addButtonWithTitle:@"取消"];
        alert.window.initialFirstResponder = field;
        if ([alert runModal] == NSAlertFirstButtonReturn && field.stringValue.length <= 512) {
            secret = strdup(field.stringValue.UTF8String);
        }
        field.stringValue = @"";
    };
    if ([NSThread isMainThread]) present();
    else dispatch_sync(dispatch_get_main_queue(), present);
    return secret;
}

// Called after an OS-owned administrator confirmation. The search API key stays outside the WebView.
char *dsh_choose_cloud_web_search_key(const char *organization_utf8, int rotate) {
    __block char *key = NULL;
    void (^present)(void) = ^{
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = rotate ? @"轮换云端公开网页搜索 API Key" : @"配置云端公开网页搜索 API Key";
        NSString *organization = [NSString stringWithUTF8String:organization_utf8];
        alert.informativeText = [NSString stringWithFormat:
            @"密钥将通过已验证的 SSH 连接发送到「%@」。服务器先向 DeepSeek Search API 发送一次最小验证请求，成功后写入独立服务环境文件并重启常驻服务。", organization];
        NSSecureTextField *field = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, 0, 350, 26)];
        alert.accessoryView = field;
        [alert addButtonWithTitle:rotate ? @"验证并轮换" : @"验证并保存"];
        [alert addButtonWithTitle:@"取消"];
        alert.window.initialFirstResponder = field;
        if ([alert runModal] == NSAlertFirstButtonReturn && field.stringValue.length <= 512) {
            key = strdup(field.stringValue.UTF8String);
        }
        field.stringValue = @"";
    };
    if ([NSThread isMainThread]) present();
    else dispatch_sync(dispatch_get_main_queue(), present);
    return key;
}
