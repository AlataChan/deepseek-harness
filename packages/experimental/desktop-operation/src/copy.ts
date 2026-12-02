/**
 * Localized preset descriptions, permission guidance, and boundary notices for desktop operation.
 * Host publication and the client helper both read this object.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/copy
 */

/** One locale's status sentences and platform-specific preset descriptions. */
export interface DesktopOperationCopy {
  /** Ready preset description on macOS. */
  readonly readyMacos: string
  /** Ready preset description on Windows (includes concise UIPI scope). */
  readonly readyWindows: string
  /** Host is not macOS Apple Silicon (`agent-desktop` backend). */
  readonly platformUnsupported: string
  /** Host is not a qualified `cua-driver` desktop tuple (`darwin-arm64` or `win32-x64`). */
  readonly cuaPlatformUnsupported: string
  /** macOS has not granted a permission (`agent-desktop` backend). */
  readonly permissionDenied: string
  /** macOS TCC guidance naming System Settings panes and Screen Recording restart (`cua-driver` backend). */
  readonly cuaPermissionDeniedMacos: string
  /** Windows desktop session UI Automation permission guidance (`cua-driver` backend). */
  readonly cuaPermissionDeniedWindows: string
  /** Status did not return a permission payload (`agent-desktop` backend). */
  readonly statusUnavailable: string
  /** Permission probe did not return a valid payload (`cua-driver` backend). */
  readonly cuaStatusUnavailable: string
  /** Another active session holds `SHARED_DESKTOP_LEASE_HELD` during cold probe. */
  readonly leaseBusy: string
  /** Windows User Interface Privilege Isolation (UIPI) refusal explanation. */
  readonly windowsUipiRefusal: string
  /** Text-only model route (`DeepSeek-V4-Pro`) accessibility-tree guidance. */
  readonly textOnlyModelNotice: string
}

/** Locale ids this package publishes. */
export type DesktopOperationLocale = 'en' | 'zh'

/** English and Chinese status sentences. */
export const desktopOperationCopy = {
  en: {
    readyMacos: 'Observe and operate desktop apps on this Mac. Only one desktop-operation session runs at a time.',
    readyWindows: 'Observe and operate desktop apps on this Windows PC (non-elevated Octopus cannot operate Administrator windows or UAC prompts). Only one desktop-operation session runs at a time.',
    platformUnsupported: 'Desktop operation is available on macOS Apple Silicon only.',
    cuaPlatformUnsupported: 'Desktop operation with Cua Driver is available on macOS Apple Silicon and 64-bit Windows only.',
    permissionDenied: 'Desktop operation cannot use a permission that macOS has not granted. This app will not change that permission.',
    cuaPermissionDeniedMacos: 'Desktop operation requires Accessibility and Screen Recording in System Settings → Privacy & Security (restart Octopus after granting Screen Recording). This app will not change macOS permissions.',
    cuaPermissionDeniedWindows: 'Desktop operation requires an interactive Windows desktop session with UI Automation enabled. This app will not change Windows permissions.',
    statusUnavailable: 'Desktop operation could not read agent-desktop status. The preset stays registered and this app will not change macOS permissions.',
    cuaStatusUnavailable: 'Desktop operation could not read Cua Driver permission status. The preset stays registered and this app will not change OS permissions.',
    leaseBusy: 'Another desktop-operation session currently holds the shared desktop lease (SHARED_DESKTOP_LEASE_HELD). Only one session runs at a time, and this app will not change OS permissions.',
    windowsUipiRefusal: 'Windows User Interface Privilege Isolation (UIPI) prevents non-elevated Octopus from operating Administrator-elevated windows or UAC secure prompts.',
    textOnlyModelNotice: 'The selected model route supports text input only; desktop operation uses the native accessibility tree (AX / UIA) without screenshots.',
  },
  zh: {
    readyMacos: '在这台 Mac 上观察并操作桌面应用。同一时间只有一个桌面操作会话。',
    readyWindows: '在这台 Windows 电脑上观察并操作桌面应用（标准权限进程无法操作管理员提权窗口或 UAC 安全提示）。同一时间只有一个桌面操作会话。',
    platformUnsupported: '桌面操作仅支持搭载 Apple 芯片的 macOS。',
    cuaPlatformUnsupported: '桌面操作（Cua Driver）仅支持搭载 Apple 芯片的 macOS 与 64 位 Windows。',
    permissionDenied: '桌面操作无法使用系统尚未授予的权限。本应用不会更改该权限。',
    cuaPermissionDeniedMacos: '桌面操作缺少系统权限：请在「系统设置 → 隐私与安全性」中开启「辅助功能」与「屏幕录制」（授予「屏幕录制」后需重启应用）。本应用不会更改系统权限。',
    cuaPermissionDeniedWindows: '桌面操作需要启用了 UI Automation 的交互式 Windows 桌面会话。本应用不会更改系统权限。',
    statusUnavailable: '桌面操作未能读到 agent-desktop 的状态。预设仍会登记，本应用不会更改系统权限。',
    cuaStatusUnavailable: '桌面操作未能读取 Cua Driver 的权限状态。预设仍会登记，本应用不会更改系统权限。',
    leaseBusy: '另一个桌面操作会话正持有共享桌面租约（SHARED_DESKTOP_LEASE_HELD）；同一时间仅允许一个会话运行，本应用不会更改系统权限。',
    windowsUipiRefusal: '受 Windows 用户界面特权隔离（UIPI）限制，标准权限运行的 Octopus 无法操作以管理员身份运行的窗口或 UAC 安全提示。',
    textOnlyModelNotice: '当前模型路线仅支持文本输入，桌面操作将仅通过原生无障碍树（AX / UIA）完成观察与验证，不发送截图。',
  },
} as const satisfies Record<DesktopOperationLocale, DesktopOperationCopy>
