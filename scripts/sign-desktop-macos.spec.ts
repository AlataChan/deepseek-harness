import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LOCAL_CODESIGN_CERT_NAME,
  machOFiles,
  nestedCodeBundles,
  prepareDesktopMachO,
  resolveLocalInternalCodesignIdentity,
  signDesktopMachO,
  verifyAssistHelperAfterSeal,
  verifyDesktopBundleSignatures,
} from './sign-desktop-macos.ts'

const native = vi.hoisted(() => vi.fn<(command: string, args: readonly string[], options?: unknown) => {
  status: number | null
  stdout?: string
  stderr: string
}>())
vi.mock('node:child_process', () => ({ spawnSync: native }))
afterEach(() => { native.mockReset() })

it('prepares embedded addons and helpers while retaining the downloaded Node signature', () => {
  const app = mkdtempSync(join(tmpdir(), 'desktop-preparation-signatures-'))
  try {
    const resources = join(app, 'Contents/Resources/resources')
    mkdirSync(resources, { recursive: true })
    const node = join(resources, 'node')
    const addon = join(resources, 'addon.node')
    const helper = join(resources, 'helper')
    for (const path of [node, addon, helper]) writeFileSync(path, Buffer.from('cffaedfe00000000', 'hex'))
    native.mockReturnValue({ status: 0, stderr: '' })
    prepareDesktopMachO(app)
    expect(native.mock.calls[0]?.[1]).toEqual(['--verify', '--strict', node])
    const signed = native.mock.calls.filter(call => call[1].includes('--force')).map(call => call[1].at(-1))
    expect(signed).toEqual([addon, helper])

    native.mockClear()
    prepareDesktopMachO(app, DEFAULT_LOCAL_CODESIGN_CERT_NAME)
    const localSignedCalls = native.mock.calls.filter(call => call[1].includes('--force'))
    expect(localSignedCalls.every(call => call[1][2] === DEFAULT_LOCAL_CODESIGN_CERT_NAME)).toBe(true)

    native.mockImplementation((_command, args) => ({
      status: args.includes('--verify') && args.at(-1) === addon ? 1 : 0,
      stderr: 'invalid addon signature',
    }))
    expect(() => { prepareDesktopMachO(app) }).toThrow(/verify prepared native code/)
  } finally { rmSync(app, { recursive: true, force: true }) }
})

describe('resolveLocalInternalCodesignIdentity', () => {
  it('defaults to portable ad-hoc, forces ad-hoc in CI/release, honors explicit override, and detects Octopus Local Dev only on opt-in', () => {
    /* Default internal builds MUST stay portable ad-hoc so shared DMGs never embed a machine-local cert. */
    expect(resolveLocalInternalCodesignIdentity({})).toBe('-')
    expect(resolveLocalInternalCodesignIdentity({ CI: 'true', OCTOPUS_LOCAL_CODESIGN_IDENTITY: 'Custom' }, { optIn: true })).toBe('-')
    expect(resolveLocalInternalCodesignIdentity({ GITHUB_ACTIONS: 'true', OCTOPUS_USE_LOCAL_CODESIGN: '1' })).toBe('-')
    expect(resolveLocalInternalCodesignIdentity({ DSH_RELEASE_OPERATION: 'release' }, { optIn: true })).toBe('-')
    expect(native).not.toHaveBeenCalled()

    expect(resolveLocalInternalCodesignIdentity({ OCTOPUS_LOCAL_CODESIGN_IDENTITY: '  My Local Cert  ' })).toBe('My Local Cert')
    expect(resolveLocalInternalCodesignIdentity({ OCTOPUS_LOCAL_CODESIGN_IDENTITY: '   ' })).toBe('-')
    expect(resolveLocalInternalCodesignIdentity({ OCTOPUS_LOCAL_CODESIGN_IDENTITY: '-' })).toBe('-')
    expect(native).not.toHaveBeenCalled()

    /* Ignore arbitrary enterprise or unrelated certificates in Keychain even when opted in. */
    native.mockReturnValue({
      status: 0,
      stdout: '  1) 33B144884DEBEA24BDEE18812AF979B735263B55 "s-hi.agent@7AEDD847.cas"\n     1 valid identities found\n',
      stderr: '',
    })
    expect(resolveLocalInternalCodesignIdentity({}, { optIn: true })).toBe('-')

    /* Auto-select exact Octopus Local Dev certificate when opted in via option or env. */
    native.mockReturnValue({
      status: 0,
      stdout: `  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "${DEFAULT_LOCAL_CODESIGN_CERT_NAME}"\n     1 valid identities found\n`,
      stderr: '',
    })
    expect(resolveLocalInternalCodesignIdentity({}, { optIn: true })).toBe(DEFAULT_LOCAL_CODESIGN_CERT_NAME)
    expect(resolveLocalInternalCodesignIdentity({ OCTOPUS_USE_LOCAL_CODESIGN: '1' })).toBe(DEFAULT_LOCAL_CODESIGN_CERT_NAME)

    /* Fall back cleanly if security fails. */
    native.mockReturnValue({ status: 1, stdout: '', stderr: 'keychain locked' })
    expect(resolveLocalInternalCodesignIdentity({}, { optIn: true })).toBe('-')
  })
})

describe('native desktop signing inventory', () => {
  it('includes extensionless helpers and dylibs while skipping aliases and data', () => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-native-code-'))
    try {
      mkdirSync(join(root, 'nested'))
      for (const name of ['rg', 'spawn-helper', 'nested/libvips.dylib', 'nested/libsherpa.dylib', 'addon.node']) {
        writeFileSync(join(root, name), Buffer.from('cffaedfe00000000', 'hex'))
      }
      writeFileSync(join(root, 'universal'), Buffer.from('cafebabe00000002', 'hex'))
      writeFileSync(join(root, 'Java.class'), Buffer.from('cafebabe00000042', 'hex'))
      writeFileSync(join(root, 'data.json'), '{}')
      symlinkSync('nested', join(root, 'alias'))
      expect(machOFiles(root).map(path => path.slice(root.length + 1)).sort()).toEqual([
        'addon.node', 'nested/libsherpa.dylib', 'nested/libvips.dylib', 'rg', 'spawn-helper', 'universal',
      ])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

it('signs nested app and framework containers after their contents', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-native-bundles-'))
  try {
    mkdirSync(join(root, 'Office.app/Contents/Frameworks/Native.framework'), { recursive: true })
    symlinkSync('Office.app', join(root, 'Alias.app'))
    expect(nestedCodeBundles(root).map(path => path.slice(root.length + 1))).toEqual([
      'Office.app/Contents/Frameworks/Native.framework', 'Office.app',
    ])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('refuses a native signer failure and verifies runtime, timestamp and team on every signed file', () => {
  const app = mkdtempSync(join(tmpdir(), 'desktop-signatures-'))
  try {
    mkdirSync(join(app, 'Contents/Resources/resources'), { recursive: true })
    mkdirSync(join(app, 'Contents/Helpers'), { recursive: true })
    const node = join(app, 'Contents/Resources/resources/node')
    const helper = join(app, 'Contents/Helpers/octopus-assist-helper')
    const diag = join(app, 'Contents/Helpers/octopus-assist-diagnostic-fixture')
    writeFileSync(node, Buffer.from('cffaedfe00000000', 'hex'))
    writeFileSync(helper, Buffer.from('cffaedfe00000000', 'hex'))
    writeFileSync(diag, Buffer.from('cffaedfe00000000', 'hex'))
    native.mockReturnValue({ status: 1, stderr: 'injected signing failure' })
    expect(() => { signDesktopMachO(app, 'Developer ID', 'TEAM', 'node.plist') }).toThrow(/Signing native code failed/)
    expect(native).toHaveBeenCalledTimes(1)
    native.mockReset().mockReturnValue({ status: 0, stderr: 'TeamIdentifier=TEAM\nflags=0x10000(runtime)\nTimestamp=Oct 18\n' })
    signDesktopMachO(app, 'Developer ID', 'TEAM', 'node.plist')
    expect(native.mock.calls.every(call => call[0] === '/usr/bin/codesign')).toBe(true)
    const signCalls = native.mock.calls.filter(call => call[1].includes('--force'))
    const nodeSignCall = signCalls.find(call => call[1].at(-1) === node)
    const helperSignCall = signCalls.find(call => call[1].at(-1) === helper)
    const diagSignCall = signCalls.find(call => call[1].at(-1) === diag)
    expect(nodeSignCall?.[1]).toContain('--entitlements')
    expect(nodeSignCall?.[1]).toContain('node.plist')
    expect(helperSignCall?.[1]).toContain('--entitlements')
    expect(helperSignCall?.[1].some(arg => arg.endsWith('desktop-assist-helper-entitlements.plist'))).toBe(true)
    expect(diagSignCall?.[1]).not.toContain('--entitlements')
    expect(native.mock.calls.some(call => call[1].join(' ') === `--verify --strict ${node}`)).toBe(true)
    for (const stderr of ['TeamIdentifier=OTHER\nflags=runtime\nTimestamp=t', 'TeamIdentifier=TEAM\nTimestamp=t', 'TeamIdentifier=TEAM\nflags=runtime']) {
      native.mockReturnValue({ status: 0, stderr })
      expect(() => { signDesktopMachO(app, 'Developer ID', 'TEAM', 'node.plist') }).toThrow(/lacks the required Developer ID/)
    }
  } finally { rmSync(app, { recursive: true, force: true }) }
})

describe('static bundle and assist verification without --deep reliance or bundled execution', () => {
  it('enforces public Team ID, runtime, timestamp, non-adhoc, and per-binary checks beyond --deep', () => {
    const app = mkdtempSync(join(tmpdir(), 'desktop-verify-bundle-'))
    try {
      const resources = join(app, 'Contents/Resources/resources')
      const helpers = join(app, 'Contents/Helpers')
      mkdirSync(resources, { recursive: true })
      mkdirSync(helpers, { recursive: true })
      const node = join(resources, 'node')
      const helper = join(helpers, 'octopus-assist-helper')
      writeFileSync(node, Buffer.from('cffaedfe00000000', 'hex'))
      writeFileSync(helper, Buffer.from('cffaedfe00000000', 'hex'))

      expect(() => { verifyDesktopBundleSignatures(app, 'public') }).toThrow(/TeamIdentifier/)
      expect(() => { verifyDesktopBundleSignatures(app, 'public', '   ') }).toThrow(/TeamIdentifier/)

      const validPublic = 'Authority=Developer ID Application: Test\nTeamIdentifier=TEAM123\nflags=0x10000(runtime)\nTimestamp=Dec 22\n'
      native.mockReturnValue({ status: 0, stdout: '', stderr: validPublic })
      verifyDesktopBundleSignatures(app, 'public', 'TEAM123')
      /* Must inspect outer app, -R anchor/OU, and every embedded Mach-O individually (never --deep alone). */
      expect(native.mock.calls.some(call => call[1].includes('-R'))).toBe(true)
      expect(native.mock.calls.some(call => call[1].includes('--strict') && call[1].at(-1) === helper)).toBe(true)
      expect(native.mock.calls.some(call => call[1].includes('--strict') && call[1].at(-1) === node)).toBe(true)

      /* Reject ad-hoc signature on an embedded binary even if --deep passes. */
      native.mockImplementation((_cmd, args) => ({
        status: 0,
        stdout: '',
        stderr: args.at(-1) === helper
          ? 'Signature=adhoc\nTeamIdentifier=TEAM123\nflags=0x10000(runtime)\nTimestamp=Dec 22\n'
          : validPublic,
      }))
      expect(() => { verifyDesktopBundleSignatures(app, 'public', 'TEAM123') }).toThrow(/must not be ad-hoc signed/)

      /* Reject wrong TeamIdentifier on an embedded binary even if outer app passes. */
      native.mockImplementation((_cmd, args) => ({
        status: 0,
        stdout: '',
        stderr: args.at(-1) === node
          ? 'TeamIdentifier=OTHER99\nflags=0x10000(runtime)\nTimestamp=Dec 22\n'
          : validPublic,
      }))
      expect(() => { verifyDesktopBundleSignatures(app, 'public', 'TEAM123') }).toThrow(/lacks required TeamIdentifier=TEAM123/)

      /* Reject failed -R Developer ID anchor/OU requirement. */
      native.mockImplementation((_cmd, args) => ({
        status: args.includes('-R') ? 1 : 0,
        stdout: '',
        stderr: args.includes('-R') ? 'designated requirement failed' : validPublic,
      }))
      expect(() => { verifyDesktopBundleSignatures(app, 'public', 'TEAM123') }).toThrow(/Developer ID anchor\/OU/)

      /* Internal mode checks strict outer and embedded binaries without requiring public Team ID. */
      native.mockReturnValue({ status: 0, stdout: '', stderr: 'Signature=adhoc\n' })
      expect(() => { verifyDesktopBundleSignatures(app, 'internal') }).not.toThrow()
    } finally { rmSync(app, { recursive: true, force: true }) }
  })

  it('distinguishes static public assist verification (zero bundled execution) from post-keychain mounted public execution', () => {
    const app = mkdtempSync(join(tmpdir(), 'desktop-verify-assist-public-'))
    try {
      const helpers = join(app, 'Contents/Helpers')
      const res = join(app, 'Contents/Resources/resources')
      const assistDir = join(res, 'assist')
      const localesDir = join(assistDir, 'locales')
      const harnessLib = join(res, 'harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib')
      mkdirSync(helpers, { recursive: true })
      mkdirSync(localesDir, { recursive: true })
      mkdirSync(harnessLib, { recursive: true })
      const helper = join(helpers, 'octopus-assist-helper')
      const diag = join(helpers, 'octopus-assist-diagnostic-fixture')
      const node = join(res, 'node')
      writeFileSync(helper, Buffer.from('cffaedfe00000000', 'hex'))
      writeFileSync(diag, Buffer.from('cffaedfe00000000', 'hex'))
      writeFileSync(node, Buffer.from('cffaedfe00000000', 'hex'))

      const sha = (buf: string): string => createHash('sha256').update(buf).digest('hex')
      writeFileSync(join(localesDir, 'en.json'), '{"ok":true}\n')
      writeFileSync(join(localesDir, 'zh.json'), '{"ok":true}\n')
      writeFileSync(join(harnessLib, 'assist-supervisor.js'), 'export const s = 1\n')
      writeFileSync(join(harnessLib, 'assist-worker.js'), 'export const w = 1\n')
      writeFileSync(join(assistDir, 'manifest.json'), JSON.stringify({
        files: {
          'locales/en.json': sha('{"ok":true}\n'),
          'locales/zh.json': sha('{"ok":true}\n'),
          '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-supervisor.js': sha('export const s = 1\n'),
          '../harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib/assist-worker.js': sha('export const w = 1\n'),
        },
      }))

      expect(() => { verifyAssistHelperAfterSeal(app, 'public') }).toThrow(/TeamIdentifier/)

      const makeDetail = (id: string): string => [
        `Identifier=${id}`,
        'Info.plist entries=4',
        `CDHash=${'a'.repeat(40)}`,
        'TeamIdentifier=PUBTEAM1',
        'flags=0x10000(runtime)',
        'Timestamp=Dec 22',
      ].join('\n')

      let helperEntitlementsXml = '<plist><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>'
      native.mockImplementation((cmd, args) => {
        if (cmd === '/usr/bin/codesign') {
          if (args.includes('-r-')) return { status: 0, stdout: 'designated => identifier "x"', stderr: '' }
          if (args.includes('--entitlements')) {
            return { status: 0, stdout: helperEntitlementsXml, stderr: '' }
          }
          const target = String(args.at(-1))
          if (target === helper) return { status: 0, stdout: '', stderr: makeDetail('com.octopus.dsh.assist-helper') }
          if (target === diag) return { status: 0, stdout: '', stderr: makeDetail('com.octopus.dsh.assist-diagnostic-fixture') }
          return { status: 0, stdout: '', stderr: makeDetail('node') }
        }
        if (cmd === node) return { status: 0, stdout: 'v24.14.0\n', stderr: '' }
        if (cmd === helper) return { status: 0, stdout: JSON.stringify({ ok: true, manifestOk: true, allowTestHarness: false }), stderr: '' }
        return { status: 1, stdout: '', stderr: `unexpected command: ${cmd}` }
      })

      /* Static public verification MUST execute ONLY /usr/bin/codesign (ZERO bundled node/helper execution). */
      const staticRes = verifyAssistHelperAfterSeal(app, 'public', 'PUBTEAM1', { allowBundledExecution: false })
      expect(staticRes.nodeVerified).toBe(true)
      expect(native.mock.calls.every(call => call[0] === '/usr/bin/codesign')).toBe(true)
      expect(native.mock.calls.some(call => call[1].includes('--entitlements') && call[1].at(-1) === helper)).toBe(true)

      /* Reject missing audio-input entitlement or forbidden JIT entitlement on public helper. */
      helperEntitlementsXml = '<plist><dict></dict></plist>'
      expect(() => { verifyAssistHelperAfterSeal(app, 'public', 'PUBTEAM1', { allowBundledExecution: false }) }).toThrow(/audio-input/)
      helperEntitlementsXml = '<plist><dict><key>com.apple.security.device.audio-input</key><true/><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>'
      expect(() => { verifyAssistHelperAfterSeal(app, 'public', 'PUBTEAM1', { allowBundledExecution: false }) }).toThrow(/forbidden code-signing entitlement/)
      helperEntitlementsXml = '<plist><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>'

      /* Mounted post-keychain public verification executes bundled node and helper --verify-seal with public-developer-id and --team-id. */
      native.mockClear()
      const mountedRes = verifyAssistHelperAfterSeal(app, 'public', 'PUBTEAM1', { allowBundledExecution: true })
      expect(mountedRes.nodeVerified).toBe(true)
      const helperCall = native.mock.calls.find(call => call[0] === helper)
      expect(helperCall?.[1]).toContain('--signing-mode')
      expect(helperCall?.[1]).toContain('public-developer-id')
      expect(helperCall?.[1]).toContain('--team-id')
      expect(helperCall?.[1]).toContain('PUBTEAM1')
    } finally { rmSync(app, { recursive: true, force: true }) }
  })
})
