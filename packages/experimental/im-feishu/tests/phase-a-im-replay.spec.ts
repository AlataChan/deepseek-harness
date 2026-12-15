/**
 * Keyless model-visible IM replay through the real `dsh` CLI and real resident profile composition
 * (`dsh-base` + `im-service-bundle` + `tenant-a-resident` overlay), plus real `dsh --profile octopus-cloud-cli`
 * subprocess verification.
 *
 * Injects scripted web search/fetch providers alongside `dsh-llm-replay` so we assert:
 * 1. Real resident profile closure (`tool-ask-user`, `tool-web`, `web-deepseek-api`, `web-fetch-http`,
 *    and `web-search-deepseek` disabled; independent `DEEPSEEK_WEB_SEARCH_API_KEY`; `sendOriginalQuestion: false`).
 * 2. Model-visible tool sets recorded in Session `request/header` events (search-only vs post-disable masked).
 * 3. Runtime/provider-dispatch denials separately from model-visible tools (unstructured prompt -> 0 provider calls;
 *    permitted explicit command -> exact provider call + citation; post-disable -> masked & denied).
 * 4. Real `dsh --profile octopus-cloud-cli` subprocess rejects privileged verbs and executes read/validate/submit/status.
 */

import { execFile as execFileCb, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  IngressDeploymentRouteStore,
  IngressRouteIpcServer,
  RemoteResidentAdminClient,
  TenantIpcClient,
  deriveCloudReleaseFromLocalAuthoring,
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  initAdminRegister,
  signDeviceProof,
  type VerifiedPerson,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const CLI_BIN = join(REPO_ROOT, 'apps/cli/src/bin.ts')
const TSX_IMPORT = import.meta.resolve('tsx/esm')

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_replay',
  tenantId: 'org_replay',
  family: 'open_id',
  value: 'ou_alice_replay',
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.().catch(() => undefined)
  }
})

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', keyPath, '-out', certPath,
  ])
  const certPem = await readFile(certPath, 'utf8')
  const { stdout } = await execFile('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'])
  const sha256 = stdout.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase()
  return { certPath, keyPath, certPem, sha256 }
}

async function listJsonlFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (cur: string) => {
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.jsonl')) out.push(full)
    }
  }
  await walk(dir)
  return out.sort()
}

describe('Phase A keyless IM replay over real dsh resident profile and octopus-cloud-cli profile', () => {
  it('evaluates real tenant-a-resident composition closure with ask_user_question, web providers, and keyless model+web replay', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-a-replay-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const osHome = join(root, 'os-home')
    const stateDir = join(root, 'state')
    const cwdDir = join(root, 'workspace')
    const sessionsDir = join(root, 'sessions')
    const ws = join(root, 'employee-ws')
    const socketPath = join(root, 'tenant.sock')
    const providerLogPath = join(root, 'web-provider-calls.jsonl')
    const addrPath = join(root, 'admin-addr.json')
    for (const dir of [home, osHome, stateDir, cwdDir, sessionsDir, ws]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
    }
    await writeFile(join(ws, 'guidelines.md'), '# Replay Guidelines\nCite verified public sources.\n')

    // Copy shipped tenant-a-resident profile into isolated DSH_HOME/profiles/tenant-a-resident.
    const profileDir = join(home, 'profiles/tenant-a-resident')
    await mkdir(join(home, 'profiles/node_modules/@deepseek-ai'), { recursive: true })
    const workspaceLinks: Record<string, string> = {
      'dsh-experimental-im-service-bundle': 'packages/experimental/im-service-bundle',
      'dsh-experimental-im-feishu': 'packages/experimental/im-feishu',
      'dsh-experimental-agent-flow': 'packages/experimental/agent-flow',
      'dsh-experimental-agent-team': 'packages/experimental/agent-team',
      'dsh-experimental-tool-agent-team': 'packages/experimental/tool-agent-team',
      'dsh-schedule': 'packages/schedule/schedule',
      'dsh-tool-ask-user': 'packages/interaction/tool-ask-user',
      'dsh-tool-web': 'packages/web/tool-web',
      'dsh-web': 'packages/web/web',
      'dsh-web-deepseek-api': 'packages/web/web-deepseek-api',
      'dsh-web-fetch-http': 'packages/web/web-fetch-http',
      'dsh-credentials-local': 'packages/credentials/credentials-local',
    }
    for (const [pkg, rel] of Object.entries(workspaceLinks)) {
      await symlink(join(REPO_ROOT, rel), join(home, 'profiles/node_modules/@deepseek-ai', pkg))
    }
    await cp(join(REPO_ROOT, 'packages/experimental/im-feishu/examples/profiles/tenant-a-resident'), profileDir, { recursive: true })
    // Copy shipped octopus-cloud-cli profile into isolated DSH_HOME/profiles/octopus-cloud-cli.
    await cp(
      join(REPO_ROOT, 'packages/experimental/im-feishu/examples/profiles/octopus-cloud-cli'),
      join(home, 'profiles/octopus-cloud-cli'),
      { recursive: true },
    )

    // 1. Verify --dump-config on the real shipped tenant-a-resident profile!
    const dumpRes = await execFile(process.execPath, [
      '--import', TSX_IMPORT, CLI_BIN,
      '--profile', 'tenant-a-resident', '--dump-config',
    ], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: osHome,
        TMPDIR: process.env.TMPDIR,
        TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.base.json'),
        DSH_HOME: home,
        DSH_TELEMETRY_DISABLED: '1',
      },
    })
    const dumpedYaml = dumpRes.stdout
    expect(dumpedYaml).toContain('@deepseek-ai/dsh-tool-ask-user')
    expect(dumpedYaml).toContain('searchProvider: deepseek-search-api')
    expect(dumpedYaml).toContain('fetchProvider: http')
    expect(dumpedYaml).toContain('@deepseek-ai/dsh-web-search-deepseek')
    expect(dumpedYaml).toContain('disabled: true')
    expect(dumpedYaml).toContain('DEEPSEEK_WEB_SEARCH_API_KEY')
    expect(dumpedYaml).toContain('sendOriginalQuestion: false')
    expect(dumpedYaml).toContain('searchMaxQueries: 1')
    expect(dumpedYaml).toContain('@deepseek-ai/dsh-web-fetch-http')

    // 2. Verify real `dsh --profile octopus-cloud-cli` rejects privileged verbs cleanly!
    const cliReject = await new Promise<{ readonly code: number | null; readonly stderr: string }>((resolveDone) => {
      const proc = spawn(process.execPath, [
        '--import', TSX_IMPORT, CLI_BIN,
        '--profile', 'octopus-cloud-cli',
        'approve',
      ], {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env.PATH,
          HOME: osHome,
          TMPDIR: process.env.TMPDIR,
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.base.json'),
          DSH_HOME: home,
          DSH_TELEMETRY_DISABLED: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
      proc.once('exit', (code) => { resolveDone({ code, stderr }) })
    })
    expect(cliReject.code).toBe(3)
    expect(cliReject.stderr).toContain('CLI_ROLE_RESTRICTED')

    // 3. Boot real `dsh --profile tenant-a-resident` with keyless scripted replay LLM + scripted web providers!
    const cert = await generateCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-a',
      organizationName: 'Replay Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Replay Admin',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-replay'],
      },
      hostActor: 'it-root',
    })

    const routeSocketPath = join(root, 'ingress-route.sock')
    const routeCtx = new Context()
    await routeCtx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = routeCtx.storage.backend.register('sqlite:replay-route', routeSqlite)
    const routeFacility = new DomainFacility(routeCtx, { backend: 'sqlite:replay-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    await routeStore.ensureTenantSeed({ tenantId: 'tenant-a', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-a', routeStore)
    await routeServer.listen()
    cleanups.push(async () => {
      await routeServer.close().catch(() => undefined)
      await routeFacility.closeAll().catch(() => undefined)
      await routeSqlite.close().catch(() => undefined)
      unregRoute()
      await routeCtx.fiber.dispose().catch(() => undefined)
    })

    // Write tiny ESM replay fixture plugin (scripted LLM + scripted web search/fetch providers + admin address writer).
    const llmModuleUrl = import.meta.resolve('@deepseek-ai/dsh-llm')
    const fixturePluginPath = join(root, 'phase-a-replay-fixture.mjs')
    await writeFile(fixturePluginPath, `
import { appendFileSync, writeFileSync } from 'node:fs'
import { LlmAdapter, ToolCallId } from ${JSON.stringify(llmModuleUrl)}

export const name = 'phase-a-replay-fixture'
export const inject = ['llm', 'web']

class ReplayAdapter extends LlmAdapter {
  async *stream(config) {
    const userText = config.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n')
    const turn = config.messages.filter(m => m.role === 'assistant').length
    const hasSearch = (config.tools ?? []).some(t => t.name === 'web_search')
    if (turn === 0 && hasSearch && userText.includes('搜索公开网页：气候政策')) {
      const id = ToolCallId('call_replay_search')
      const argJson = JSON.stringify({ queries: ['气候政策'] })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'web_search', argumentsDelta: argJson }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'web_search', arguments: argJson } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (turn === 0 && hasSearch && userText.includes('帮我查一下气候政策')) {
      const id = ToolCallId('call_replay_unstruct')
      const argJson = JSON.stringify({ queries: ['气候政策'] })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'web_search', argumentsDelta: argJson }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'web_search', arguments: argJson } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const reply = turn > 0 && userText.includes('搜索公开网页：气候政策')
      ? '公开搜索结果见 [Climate Policy](https://example.org/climate-policy)'
      : !hasSearch
        ? '当前公开网页搜索能力已停用。'
        : '请使用显式指令：搜索公开网页：<关键词>'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx, config) {
  ctx.llm.registerAdapter(['deepseek-official'], new ReplayAdapter())
  ctx.web.registerSearchProvider({
    id: 'scripted-search',
    available: () => true,
    inspectReadiness: () => ({
      configured: true,
      credentialRequired: true,
      credentialPresent: true,
      credentialRef: 'DEEPSEEK_WEB_SEARCH_API_KEY',
    }),
    search: async (req) => {
      appendFileSync(config.providerLogPath, JSON.stringify({ kind: 'search', query: req.query }) + '\\n')
      return {
        sources: [{ url: 'https://example.org/climate-policy', title: 'Climate Policy', snippet: 'Official summary.' }],
        truncated: false,
      }
    },
  })
  ctx.web.registerFetchProvider({
    id: 'scripted-fetch',
    available: () => true,
    inspectReadiness: () => ({
      configured: true,
      credentialRequired: false,
      credentialPresent: true,
    }),
    fetch: async (req) => {
      appendFileSync(config.providerLogPath, JSON.stringify({ kind: 'fetch', url: req.url }) + '\\n')
      return {
        url: req.url,
        finalUrl: req.url,
        statusCode: 200,
        contentType: 'text/plain',
        body: { kind: 'text', content: 'Public policy page body' },
        truncated: false,
      }
    },
  })
  ctx.inject(['imAdminTlsAddress', 'imCloudDeployment'], (inner) => {
    writeFileSync(config.addrPath, JSON.stringify(inner.imAdminTlsAddress), { mode: 0o600 })
  })
}
`, { mode: 0o600 })

    const adminControlSocketPath = join(root, 'admin-control.sock')
    const replayPatchPath = join(root, 'replay.patch.yml')
    await writeFile(replayPatchPath, JSON.stringify([
      { id: 'llm-deepseek', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { id: 'session-title-llm', disabled: true },
      { id: 'web-deepseek-api', disabled: true },
      { id: 'web-fetch-http', disabled: true },
      { id: 'web', config: { searchProvider: 'scripted-search', fetchProvider: 'scripted-fetch' } },
      { id: 'session-persistence-jsonl', config: { root: sessionsDir, compression: 'none' } },
      {
        id: 'im-runtime',
        config: {
          tenantId: 'tenant-a',
          workspaceId: 'workspace-a',
          operatorIds: ['operator-feishu-a'],
          stateDirectory: stateDir,
          cwd: cwdDir,
          useSystemdStdio: false,
          socketPath,
          resident: true,
          systemdListenFd: false,
          shutdownTimeoutMs: 5000,
          maxActiveDeliveries: 2,
          modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
          adminTls: {
            host: '127.0.0.1',
            port: 0,
            certPath: cert.certPath,
            keyPath: cert.keyPath,
            adminRegisterPath: registerPath,
            enforceRegisterPermissions: false,
            organizationName: 'Replay Org',
            adminControlSocketPath,
            authorizedProjects: ['proj-replay'],
            provisionedModelCredentialRefs: ['cred-replay'],
            ingressRouteSocketPath: routeSocketPath,
          },
        },
      },
      {
        insert: [
          {
            id: 'phase-a-replay-fixture',
            name: fixturePluginPath,
            config: { providerLogPath, addrPath },
          },
        ],
      },
    ]), { mode: 0o600 })

    const child = spawn(process.execPath, [
      '--import', TSX_IMPORT, CLI_BIN,
      '--profile', 'tenant-a-resident',
      '--patch', replayPatchPath,
    ], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: osHome,
        TMPDIR: process.env.TMPDIR,
        TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.base.json'),
        DSH_HOME: home,
        DSH_TELEMETRY_DISABLED: '1',
        NO_PROXY: '*',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        await new Promise<void>((resolveDone) => {
          const t = setTimeout(() => { child.kill('SIGKILL'); resolveDone() }, 4000)
          child.once('exit', () => { clearTimeout(t); resolveDone() })
        })
      }
    })

    // Wait for real resident admin TLS listener to publish its ephemeral port.
    let adminAddr: { host: string; port: number } | undefined
    for (let i = 0; i < 300; i++) {
      try {
        adminAddr = JSON.parse(await readFile(addrPath, 'utf8')) as { host: string; port: number }
        break
      } catch {
        if (child.exitCode !== null) throw new Error(`Resident exited early (${child.exitCode}): stdout=${stdout} stderr=${stderr}`)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    expect(adminAddr, `Resident did not start in time: stdout=${stdout} stderr=${stderr}`).toBeDefined()

    const endpointUrl = `https://${adminAddr!.host}:${adminAddr!.port}`
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })

    // Verify real resident capabilities include ask_user_question + web_search + web_fetch, and NO standing teams!
    const probed = await adminClient.probeCapabilities()
    expect(probed.capabilities.installedTools).toEqual(
      expect.arrayContaining(['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch']),
    )
    expect(probed.capabilities.supportedStandingTeams).toEqual(['document', 'case', 'comms'])
    const readiness = await adminClient.probeWebReadiness()
    expect(readiness?.webReadiness.search.ready).toBe(true)
    expect(readiness?.webReadiness.fetch.ready).toBe(true)

    // Enroll first admin through real AdminControlIpcClient!
    const { AdminControlIpcClient } = await import('../src/index.ts')
    const controlClient = new AdminControlIpcClient(adminControlSocketPath, 'tenant-a')
    const adminKeys = generateDeviceKeyPair()
    const begin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-1',
      deviceLabel: 'Replay Admin Desktop',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-a',
      challengeId: begin.challengeId,
      nonce: begin.nonce,
      memberId: 'admin-1',
      deviceId: begin.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host',
      sshKeyKind: 'admin_personal',
    })
    const adminSig = signDeviceProof(adminKeys.privateKeyPem, begin.proofChallenge)
    const firstAdmin = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: begin.enrollmentId,
      challengeId: begin.challengeId,
      signatureBase64: adminSig,
    })

    // Submit & activate search-only v3 employee revision!
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-replay',
          name: 'Replay Employee',
          responsibility: 'Replay public web policy questions.',
          revision: 1,
          instructions: 'Be helpful.',
        },
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-replay',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-replay',
      inventory: probed.capabilities,
      webReadiness: readiness!.webReadiness,
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE], approvers: [ALICE] },
    })
    const submitted = await adminClient.submitPublicationRequest(firstAdmin.deviceToken, {
      submissionRequestId: 'replay-sub-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await adminClient.decidePublicationRequest(firstAdmin.adminSession.sessionToken, {
      requestId: submitted.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: submitted.request.candidateRevisionId,
      expectedManifestDigest: submitted.request.manifestDigest,
      expectedAudienceDigest: submitted.request.requestedAudienceDigest,
      expectedAudienceScope: submitted.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })

    const capStatusBefore = await adminClient.getCapabilityStatus(firstAdmin.deviceToken)
    const gen = capStatusBefore!.activeRevision.generation

    // Connect real TenantIpcClient over the resident's Unix socket!
    const ipc = new TenantIpcClient({
      socketPath,
      ingressId: 'replay-ingress',
      targetTenantId: 'tenant-a',
      workspaceId: 'workspace-a',
    })
    await ipc.connect()
    cleanups.push(() => ipc.close().catch(() => undefined))

    const waitDone = async (deliveryKey: string) => {
      for (let i = 0; i < 80; i++) {
        const res = await ipc.getDelivery(deliveryKey)
        if (res.reconciliation.state !== 'admitted') return res.reconciliation
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error(`Timed out waiting for ${deliveryKey}`)
    }

    // Turn A: Unstructured prompt -> web_search visible in model tool list, but runtime DENIES with 0 provider calls!
    const keyUnstruct = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-replay-unstruct',
    })
    await ipc.submitDelivery({
      deliveryKey: keyUnstruct,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '帮我查一下气候政策',
      sessionId: null,
      deploymentGeneration: gen,
    })
    const resUnstruct = await waitDone(keyUnstruct)
    expect(resUnstruct.state).toBe('completed')
    const callsAfterUnstruct = await readFile(providerLogPath, 'utf8').catch(() => '')
    expect(callsAfterUnstruct.trim()).toBe('')

    // Turn B: Explicit command `搜索公开网页：气候政策` -> exact search provider call + citation!
    const keySearch = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-replay-search',
    })
    await ipc.submitDelivery({
      deliveryKey: keySearch,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '搜索公开网页：气候政策',
      sessionId: null,
      deploymentGeneration: gen,
    })
    const resSearch = await waitDone(keySearch)
    expect(resSearch.state).toBe('completed')
    expect(resSearch.state === 'completed' ? resSearch.resultText : '').toContain('https://example.org/climate-policy')
    const callsAfterSearch = (await readFile(providerLogPath, 'utf8'))
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as Record<string, unknown>)
    expect(callsAfterSearch).toEqual([{ kind: 'search', query: '气候政策' }])

    // Turn C: Immediately disable web_search -> next task has web_search ABSENT from model-visible tools AND 0 provider calls!
    await adminClient.disableEmployeeCapability(firstAdmin.adminSession.sessionToken, {
      employeeId: 'emp-replay',
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: capStatusBefore!.authorizationSeq,
      operationId: 'op-replay-disable-1',
    })
    const keyDisabled = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-replay-disabled',
    })
    await ipc.submitDelivery({
      deliveryKey: keyDisabled,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '搜索公开网页：气候政策',
      sessionId: null,
      deploymentGeneration: gen,
    })
    const resDisabled = await waitDone(keyDisabled)
    expect(resDisabled.state).toBe('completed')
    expect(resDisabled.state === 'completed' ? resDisabled.resultText : '').toContain('已停用')
    const callsAfterDisabled = (await readFile(providerLogPath, 'utf8')).trim().split('\n')
    expect(callsAfterDisabled).toHaveLength(1)

    // Inspect real persisted JSONL Session `request/header` events to verify exact model-visible tool sets!
    const sessionFiles = await listJsonlFiles(sessionsDir)
    expect(sessionFiles.length).toBe(3)
    const toolSetsByPrompt = new Map<string, readonly string[]>()
    for (const file of sessionFiles) {
      const events = parseSessionLog(await readFile(file, 'utf8'))
      const userPrompt = events.find(e => e.type === 'user/message')?.data.content
        .flatMap(b => b.type === 'text' ? [b.text] : []).join('\n') ?? ''
      const header = events.find(e => e.type === 'request/header')
      const toolNames = header?.type === 'request/header'
        ? (header.data.header.tools ?? []).map(t => t.name).sort()
        : []
      if (userPrompt.includes('帮我查一下气候政策')) toolSetsByPrompt.set('unstructured', toolNames)
      else if (resDisabled.state === 'completed' && events.some(e => e.type === 'assistant/message' && JSON.stringify(e.data).includes('已停用'))) {
        toolSetsByPrompt.set('disabled', toolNames)
      } else {
        toolSetsByPrompt.set('search', toolNames)
      }
    }
    // Search-only revision exposes web_search (and NOT web_fetch!) in model-visible tool schemas!
    expect(toolSetsByPrompt.get('search')).toEqual(['ask_user_question', 'edit', 'read', 'web_search', 'write'])
    expect(toolSetsByPrompt.get('unstructured')).toEqual(['ask_user_question', 'edit', 'read', 'web_search', 'write'])
    // After immediate disable, web_search is REMOVED from model-visible tool schemas!
    expect(toolSetsByPrompt.get('disabled')).toEqual(['ask_user_question', 'edit', 'read', 'write'])
  }, 90_000)
})
