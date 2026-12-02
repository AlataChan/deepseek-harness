/** Locale sentences the preset card and status notices can show across backends. */
import { describe, expect, it } from 'vitest'
import { desktopOperationCopy } from '../src/copy.ts'
import { desktopOperationLocales } from '../src/client/locales.ts'
import { desktopOperationStatusText } from '../src/client/status.ts'

describe('desktop-operation status copy', () => {
  it('matches the English and Chinese sentences for agent-desktop and cua-driver', () => {
    expect(desktopOperationStatusText('ready', 'en')).toBe('')
    expect(desktopOperationStatusText('ready', 'zh', 'cua-driver')).toBe('')

    expect(desktopOperationStatusText('platform-unsupported', 'en')).toBe(
      desktopOperationCopy.en.platformUnsupported,
    )
    expect(desktopOperationStatusText('platform-unsupported', 'zh')).toBe(
      desktopOperationCopy.zh.platformUnsupported,
    )
    expect(desktopOperationStatusText('platform-unsupported', 'en', 'cua-driver')).toBe(
      desktopOperationCopy.en.cuaPlatformUnsupported,
    )
    expect(desktopOperationStatusText('platform-unsupported', 'zh', 'cua-driver')).toBe(
      desktopOperationCopy.zh.cuaPlatformUnsupported,
    )

    expect(desktopOperationStatusText('permission-denied', 'en')).toBe(
      'Desktop operation cannot use a permission that macOS has not granted. This app will not change that permission.',
    )
    expect(desktopOperationStatusText('permission-denied', 'zh')).toBe(
      '桌面操作无法使用系统尚未授予的权限。本应用不会更改该权限。',
    )
    expect(desktopOperationStatusText('permission-denied', 'en', 'cua-driver')).toContain(
      'Accessibility and Screen Recording',
    )
    expect(desktopOperationStatusText('permission-denied', 'zh', 'cua-driver')).toContain(
      '辅助功能',
    )
    expect(desktopOperationStatusText('permission-denied', 'zh', 'cua-driver')).toContain(
      '屏幕录制',
    )
    expect(desktopOperationStatusText('permission-denied', 'zh', 'cua-driver', 'win32')).toBe(
      desktopOperationCopy.zh.cuaPermissionDeniedWindows,
    )
    expect(desktopOperationStatusText('permission-denied', 'en', 'cua-driver', 'darwin')).toBe(
      desktopOperationCopy.en.cuaPermissionDeniedMacos,
    )

    expect(desktopOperationStatusText('status-unavailable', 'en')).toBe(
      'Desktop operation could not read agent-desktop status. The preset stays registered and this app will not change macOS permissions.',
    )
    expect(desktopOperationStatusText('status-unavailable', 'zh')).toBe(
      '桌面操作未能读到 agent-desktop 的状态。预设仍会登记，本应用不会更改系统权限。',
    )
    expect(desktopOperationStatusText('status-unavailable', 'en', 'cua-driver')).toBe(
      desktopOperationCopy.en.cuaStatusUnavailable,
    )
    expect(desktopOperationStatusText('status-unavailable', 'zh', 'cua-driver')).toBe(
      desktopOperationCopy.zh.cuaStatusUnavailable,
    )

    expect(desktopOperationStatusText('lease-busy', 'en', 'cua-driver')).toBe(
      desktopOperationCopy.en.leaseBusy,
    )
    expect(desktopOperationStatusText('lease-busy', 'zh', 'cua-driver')).toBe(
      desktopOperationCopy.zh.leaseBusy,
    )

    expect(desktopOperationStatusText('windows-uipi', 'en', 'cua-driver')).toBe(
      desktopOperationCopy.en.windowsUipiRefusal,
    )
    expect(desktopOperationStatusText('windows-uipi', 'zh', 'cua-driver')).toBe(
      desktopOperationCopy.zh.windowsUipiRefusal,
    )

    expect(desktopOperationStatusText('text-only-route', 'en', 'cua-driver')).toBe(
      desktopOperationCopy.en.textOnlyModelNotice,
    )
    expect(desktopOperationStatusText('text-only-route', 'zh', 'cua-driver')).toBe(
      desktopOperationCopy.zh.textOnlyModelNotice,
    )

    expect(desktopOperationLocales.zh.platformUnsupported).toBe(
      desktopOperationStatusText('platform-unsupported', 'zh'),
    )
    expect(desktopOperationLocales.en.permissionDenied).toBe(
      desktopOperationStatusText('permission-denied', 'en'),
    )
  })
})
