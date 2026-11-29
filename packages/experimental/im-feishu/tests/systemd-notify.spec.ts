import { describe, expect, it, vi } from 'vitest'
import { EX_CONFIG, resolveWatchdogIntervalMs, SystemdNotifier } from '../src/systemd-notify.ts'

describe('systemd-notify', () => {
  it('defines EX_CONFIG as 78', () => {
    expect(EX_CONFIG).toBe(78)
  })

  it('derives watchdog interval per sd_watchdog_enabled(3)', () => {
    expect(resolveWatchdogIntervalMs({}, 123, 1000)).toBeNull()
    expect(resolveWatchdogIntervalMs({ NOTIFY_SOCKET: '/run/systemd/notify' }, 123, 1000)).toBeNull()
    expect(resolveWatchdogIntervalMs({ NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: '30000000' }, 123, 1000)).toBe(15000)
    expect(resolveWatchdogIntervalMs({ NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: '30000000', WATCHDOG_PID: '123' }, 123, 1000)).toBe(15000)
    expect(resolveWatchdogIntervalMs({ NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: '30000000', WATCHDOG_PID: '999' }, 123, 1000)).toBeNull()
    expect(resolveWatchdogIntervalMs({ NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: '500000' }, 123, 1000)).toBe(1000)
  })

  it('serializes READY, WATCHDOG, STOPPING notifications and sanitizes status text', async () => {
    const calls: (readonly string[])[] = []
    const notifier = new SystemdNotifier(
      { minWatchdogIntervalMs: 50 },
      { NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: '100000' },
      42,
      async (args) => { calls.push(args) },
    )
    expect(notifier.enabled).toBe(true)
    expect(notifier.watchdogIntervalMs).toBe(50)

    await notifier.notifyReady('ready\nline2\0extra')
    await notifier.notifyWatchdog()
    await notifier.notifyStatus('healthy')
    await notifier.notifyStopping('draining\r\nnow')
    await notifier.close()

    expect(calls).toEqual([
      ['--ready', '--status=ready line2 extra'],
      ['WATCHDOG=1'],
      ['--status=healthy'],
      ['STOPPING=1', 'STATUS=draining now'],
    ])
  })

  it('is a no-op when NOTIFY_SOCKET is absent or disabled', async () => {
    const transport = vi.fn(async () => {})
    const notifier = new SystemdNotifier({ enabled: true }, {}, 42, transport)
    expect(notifier.enabled).toBe(false)
    expect(notifier.watchdogIntervalMs).toBeNull()
    await notifier.notifyReady('ignored')
    await notifier.notifyStopping('ignored')
    notifier.startWatchdog()
    await notifier.close()
    expect(transport).not.toHaveBeenCalled()
  })
})
