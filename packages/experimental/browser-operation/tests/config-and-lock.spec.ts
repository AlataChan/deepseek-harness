import { describe, expect, it } from 'vitest'
import * as HostPlugin from '../src/index.ts'
import * as ToolsPlugin from '../src/tools.ts'
import * as ServerPlugin from '../src/server.ts'

describe('browser-operation config, validation, and dependency lock', () => {
  it('exports named Cordis plugins with no default export', () => {
    expect('default' in HostPlugin).toBe(false)
    expect('default' in ToolsPlugin).toBe(false)
    expect('default' in ServerPlugin).toBe(false)
    expect(HostPlugin.name).toBe('experimental-browser-operation')
    expect(ToolsPlugin.name).toBe('experimental-browser-operation-tools')
    expect(ServerPlugin.name).toBe('experimental-browser-operation-server')
  })

  it('pins agent-browser 0.43.0 with qualified darwin-arm64 digest', () => {
    const lock = HostPlugin.readDependencyLock()
    expect(lock.package).toBe('agent-browser')
    expect(lock.version).toBe('0.43.0')
    expect(lock.license).toBe('Apache-2.0')
    const arm64 = HostPlugin.qualifiedPlatformTarget('darwin', 'arm64')
    expect(arm64).toBeDefined()
    expect(arm64?.sha256).toBe('05338a8eeddf0b3f9ebf0c87a6c21aedc10685608c68618e1a8483c43eae9c3f')
    expect(arm64?.bytes).toBe(17755040)
    expect(HostPlugin.qualifiedPlatformTarget('win32', 'x64')).toBeUndefined()
    expect(HostPlugin.qualifiedPlatformTarget('linux', 'x64')).toBeUndefined()
    expect(HostPlugin.RUNTIME_LOCK_ID).toMatch(/^[a-f0-9]{12}$/u)
  })

  it('validates config paths, digests, URLs, and bounds explicitly', () => {
    expect(() => HostPlugin.resolveConfig({ runtimeRoot: 'relative/path' })).toThrow('absolute path')
    expect(() => HostPlugin.resolveConfig({ binaryPath: 'bin/agent-browser' })).toThrow('absolute path')
    expect(() => HostPlugin.resolveConfig({ executablePath: 'chrome' })).toThrow('absolute path')
    expect(() => HostPlugin.resolveConfig({ expectedBinarySha256: 'not-a-digest' })).toThrow('64-character hex')
    expect(() => HostPlugin.resolveConfig({ downloadUrl: 'http://example.com/bin' })).toThrow('https://')
    expect(() => HostPlugin.resolveConfig({ downloadUrl: 'https://user:pass@example.com/bin' })).toThrow('credentials')
    expect(() => HostPlugin.resolveConfig({ actionTimeoutMs: 100 })).toThrow()

    const resolved = HostPlugin.resolveConfig({
      runtimeRoot: '/tmp/bo-root',
      downloadUrl: 'http://127.0.0.1:8080/agent-browser',
      expectedBinarySha256: 'A'.repeat(64),
    })
    expect(resolved.runtimeRoot).toBe('/tmp/bo-root')
    expect(resolved.expectedBinarySha256).toBe('a'.repeat(64))
    expect(resolved.headless).toBe(true)
    expect(resolved.blockActiveWrites).toBe(true)
  })

  it('rejects forbidden overrides, unsafe URL protocols, embedded credentials, and malformed refs/tabs/selectors', () => {
    for (const key of ['session', 'namespace', 'profile', 'executable', 'executablePath', 'args', 'cdp', 'eval', 'state', 'restore']) {
      expect(() => { HostPlugin.assertNoForbiddenOverrides({ [key]: 'x' }) }).toThrow('forbidden override')
    }
    expect(HostPlugin.validateHttpUrl('https://www.lwpa.org.cn/Pub/s/69/5973.shtml')).toBe('https://www.lwpa.org.cn/Pub/s/69/5973.shtml')
    expect(() => HostPlugin.validateHttpUrl('file:///etc/passwd')).toThrow('disallowed URL protocol')
    expect(() => HostPlugin.validateHttpUrl('javascript:alert(1)')).toThrow('disallowed URL protocol')
    expect(() => HostPlugin.validateHttpUrl('https://user:secret@example.com/')).toThrow('embedded credentials')
    expect(HostPlugin.validateRef('e42')).toBe('@e42')
    expect(HostPlugin.validateRef('@e7')).toBe('@e7')
    expect(() => HostPlugin.validateRef('div > a')).toThrow('invalid element ref')
    expect(HostPlugin.validateTabId('t2')).toBe('t2')
    expect(() => HostPlugin.validateTabId('2')).toThrow('invalid tabId')
    expect(HostPlugin.validateSelector('main article')).toBe('main article')
    expect(() => HostPlugin.validateSelector('')).toThrow('invalid CSS selector')
    expect(() => HostPlugin.validateSelector('div\nscript')).toThrow('invalid CSS selector')
    expect(HostPlugin.scrubUrlCredentials('failed https://alice:secret123@host.test/x DEEPSEEK_API_KEY=sk-abc')).toBe(
      'failed https://[redacted]@host.test/x DEEPSEEK_API_KEY=[redacted]',
    )
  })
})
