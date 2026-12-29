#!/usr/bin/env node
/** Verify IM settings discovery and configuration against an explicit installed runtime, without platform calls. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isAbsolute, join, resolve, win32 } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { InstalledCompanionRunner, validateInstalledTarget } from './verify-dsh-context-installed-flows.mjs'

/** Reject runtime imports tied to a build machine's filesystem.
 * @param source - Emitted standalone IM Host bundle.
 * @returns Normally only when imports use package or relative specifiers.
 */
export function assertPortableImImports(source) {
  for (const match of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)["']([^"']+)["']/gu)) {
    const id = match[1]
    assert(!isAbsolute(id) && !win32.isAbsolute(id) && !id.startsWith('file:'), 'IM bundle contains an absolute filesystem import')
  }
}

/**
 * Exercise installed public settings RPCs and cold-start persistence with synthetic credentials only.
 * @param target - Packaged app or installed resources directory.
 * @returns Completion after all owned companion processes stop and temporary state is removed.
 */
export async function verifyInstalledImSettings(target) {
  const bundle = validateInstalledTarget(target)
  const name = '@deepseek-ai/dsh-experimental-desktop-im'
  const source = join(bundle.pluginRoot, name)
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  assert.equal(manifest.name, name)
  assertPortableImImports(readFileSync(join(source, 'lib', 'index.js'), 'utf8'))
  assert(manifest.dsh?.client && manifest.exports?.['./client'], 'IM settings must have an installed Client')
  const inventory = JSON.parse(readFileSync(join(bundle.pluginRoot, 'plugins.json'), 'utf8'))
  assert.equal(inventory.plugins[name].defaultEnabled, true, 'IM settings entry must be discoverable without enabling a channel')
  const client = readFileSync(join(source, 'lib', 'client.js'), 'utf8')
  assert(client.includes('settings.section') && client.includes('IM 接入'), 'Installed Client must contribute the IM settings entry')
  assert(
    client.includes('desktop-im-shared-employees') && client.includes('assistants.directory.actions') && client.includes('assistants.detail.actions') && client.includes('assistants.team.header.actions'),
    'Installed Client must contribute decoupled employee and standing-team cloud publish slots',
  )
  assert(
    client.includes('cloud-approval-inbox') && client.includes('review-file-picker'),
    'Installed Client must include the server-backed approval inbox and interactive file picker',
  )
  const root = mkdtempSync(join(tmpdir(), 'desktop-im-installed-'))
  const home = join(root, 'home'); const workspace = join(root, 'workspace')
  mkdirSync(home); mkdirSync(workspace)
  let runner
  const call = (method, args = {}) => runner.call(`desktopIm/${method}`, args)
  try {
    runner = new InstalledCompanionRunner(bundle, home, workspace)
    runner.seedProfile()
    const profile = join(home, '.dsh', 'profiles', 'desktop')
    const destination = join(profile, 'node_modules', name)
    mkdirSync(join(profile, 'node_modules', '@deepseek-ai'), { recursive: true })
    cpSync(source, destination, { recursive: true })
    const profilePath = join(profile, 'package.json')
    const savedProfile = JSON.parse(readFileSync(profilePath, 'utf8'))
    savedProfile.dependencies[name] = manifest.version
    savedProfile.dsh.profile.bundles.push(name)
    writeFileSync(profilePath, JSON.stringify(savedProfile) + '\n')
    await runner.start({ offline: process.platform === 'darwin' })
    await assert.rejects(call('listSharedEmployees'), error => error?.code === 'desktopIm/cloud-not-configured',
      'A fresh installation must require an organization connection to list shared employees')
    const initial = await call('list')
    assert.deepEqual(initial.map(row => [row.channel, row.enabled, row.phase, row.secretConfigured]), [
      ['feishu', false, 'off', false], ['dingtalk', false, 'off', false],
    ])
    const providers = await runner.call('llm/listProviders', {})
    assert(providers.some(provider => provider.id === 'deepseek-official'), 'Installed desktop must provide its normal model route')
    for (const channel of ['feishu', 'dingtalk']) {
      const config = { appId: 'synthetic-app', tenantId: 'synthetic-org', chatId: 'synthetic-chat', senderId: 'synthetic-operator',
        cwd: workspace, provider: 'deepseek-official', model: 'deepseek-v4-flash' }
      const saved = await call('save', { channel, config, secret: `synthetic-${channel}-secret` })
      assert.equal(saved.enabled, false)
      assert.equal(saved.secretConfigured, true)
      assert(!JSON.stringify(saved).includes(`synthetic-${channel}-secret`), 'Settings response leaked a secret')
      const disk = readFileSync(join(profile, 'im', `${channel}.json`), 'utf8')
      assert(!disk.includes(`synthetic-${channel}-secret`), 'Connection JSON leaked a secret')
      await call('setEnabled', { channel, enabled: false })
    }
    await assert.rejects(runner.call('desktopIm/setEnabled', { channel: 'unconfigured-platform', enabled: true }),
      'Invalid-channel control must fail')
    // Keyless guided-pairing RPC boundary checks (fail closed without opening any platform socket).
    await assert.rejects(
      call('confirmPairing', {
        channel: 'feishu',
        input: {
          attemptId: '00000000-0000-4000-8000-000000000000',
          cwd: workspace,
          provider: 'deepseek-official',
          model: 'deepseek-v4-flash',
        },
      }),
      'Stale or unmatched pairing attempt confirmation must fail closed',
    )
    await assert.rejects(
      call('beginPairing', {
        channel: 'feishu',
        input: { appId: 'different-app-id', secret: '' },
      }),
      'Blank stored secret must not be reused for a different App ID',
    )
    // Keyless Feishu QR RPC checks: Gateway argument signatures accept the Client's call forms and
    // validation runs inside the Remote methods (never `gateway/signature-invalid`, never a platform call).
    const notSignatureInvalid = (error, pattern) => error?.code !== 'gateway/signature-invalid'
      && typeof error?.message === 'string' && pattern.test(error.message)
    await assert.rejects(
      call('beginFeishuQr', { input: { cwd: 'relative/path' } }),
      error => notSignatureInvalid(error, /absolute workspace/iu),
      'beginFeishuQr must reject a relative workspace inside its own validation',
    )
    const cancelledQr = await call('cancelFeishuQr', {})
    assert.equal(cancelledQr.channel, 'feishu', 'cancelFeishuQr with no attempt must return the Feishu snapshot')
    await assert.rejects(
      call('retryFeishuPendingActivation', {}),
      error => notSignatureInvalid(error, /No pending Feishu app/iu),
      'retryFeishuPendingActivation without a staged app must reject cleanly',
    )
    const discardedQr = await call('discardFeishuPending', {})
    assert.equal(discardedQr.channel, 'feishu', 'discardFeishuPending with no staged app must return the Feishu snapshot')
    assert.equal(discardedQr.feishuQr, undefined, 'Discarding with no staged app must leave no QR state')
    assert(!existsSync(join(profile, 'im', 'feishu')), 'Saving must not create a channel runtime')
    // Exercise v2 cloud onboarding state, offline draft persistence, and workspace file picker safety (no platform calls).
    const initialOrg = await call('getCloudOrgConnectionStatus')
    assert.equal(initialOrg.connected, false, 'Fresh desktop must start disconnected from cloud org')
    assert.equal(initialOrg.draft, null, 'Fresh desktop must have no pending publish draft')
    writeFileSync(join(workspace, 'guidelines.md'), '# Policy\nKeep answers factual.\n')
    writeFileSync(join(workspace, 'photo.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
    try { symlinkSync('/etc/hosts', join(workspace, 'escape.md')) } catch { /* ignore on platforms denying symlink */ }
    const scanned = await call('listWorkspaceReleaseFiles', { workspaceDir: workspace })
    const guideEntry = scanned.files.find(file => file.relativePath === 'guidelines.md')
    assert(guideEntry && guideEntry.selectable === true && typeof guideEntry.sha256 === 'string' && guideEntry.sha256.length === 64,
      'Workspace file picker must expose selectable text files with SHA-256 digests')
    const binEntry = scanned.files.find(file => file.relativePath === 'photo.bin')
    assert(binEntry && binEntry.selectable === false && binEntry.reason === 'binary_file_not_supported',
      'Workspace file picker must block binary files')
    const symEntry = scanned.files.find(file => file.relativePath === 'escape.md')
    if (symEntry) {
      assert(symEntry.selectable === false && symEntry.reason === 'symlink_not_allowed',
        'Workspace file picker must block symlinks')
    }
    const savedDraft = await call('saveCloudPublishDraft', {
      draft: {
        sourceKind: 'employee',
        sourceId: 'emp-installed-smoke',
        sourceName: 'Installed Smoke Assistant',
        workspaceDir: workspace,
        selectedRelativePaths: ['guidelines.md'],
        audienceScope: 'narrow',
        savedAt: '2026-12-02T00:00:00.000Z',
      },
    })
    assert.equal(savedDraft.draft?.sourceId, 'emp-installed-smoke', 'Cloud publish draft must persist when disconnected')
    await assert.rejects(
      call('listCloudPublicationRequests', {}),
      'Disconnected inbox query must fail closed',
    )
    await runner.stop()
    // Simulate a lingering companion holding ownership.sqlite during cold restart,
    // verify structured desktopIm/ownership-busy refusal, then verify in-place recovery once released.
    const externalLock = new DatabaseSync(join(profile, 'im', 'ownership.sqlite'))
    try {
      externalLock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;')
      runner = new InstalledCompanionRunner(bundle, home, workspace)
      await runner.start({ offline: process.platform === 'darwin' })
      await assert.rejects(
        call('list'),
        error => typeof error === 'object' && error !== null && 'code' in error && error.code === 'desktopIm/ownership-busy',
        'Blocked ownership.sqlite bootstrap must fail loudly with desktopIm/ownership-busy',
      )
    } finally {
      externalLock.close()
    }
    const restarted = await call('list')
    assert(restarted.every(row => row.enabled === false && row.secretConfigured === true && row.config?.appId === 'synthetic-app'))
    const restartedOrg = await call('getCloudOrgConnectionStatus')
    assert.equal(restartedOrg.draft?.sourceId, 'emp-installed-smoke', 'Saved cloud publish draft must survive cold restart')
    const clearedDraft = await call('clearCloudPublishDraft')
    assert.equal(clearedDraft.draft, null, 'Clearing cloud publish draft must remove persisted draft')
    console.log('READY: installed IM settings discovery, cloud v2 file picker/draft persistence, redaction, saved OFF state, invalid-channel refusal, keyless Feishu QR RPC signatures, blocked-ownership recovery and cold restart passed')
  } finally {
    await runner?.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyInstalledImSettings(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1 })
}
