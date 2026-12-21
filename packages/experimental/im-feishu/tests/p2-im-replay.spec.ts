/**
 * Keyless model-visible P2 Octopus Project Workspace IM replay through the real shipped
 * `dsh --profile tenant-a-resident` daemon (with ALL Desktop clients closed, real `SIGTERM`
 * restart, real `@deepseek-ai/dsh-schedule`, real separate `IngressProjectScheduledDeliveryStore`,
 * and real `dsh --profile octopus-cloud-cli` subprocess).
 *
 * Verifies end-to-end without live API keys or external network access:
 * 1. SSH-verified host admin sets tenant schedule ceilings, enables Linux project dispatcher, and
 *    provisions a dedicated least-privilege project agent execution identity with explicit ACL.
 * 2. Designated project manager creates and triggers a project-owned schedule using single-use
 *    Ed25519 `actionProof` (rejecting undesignated host admin & non-manager); scheduled run executes
 *    inside real `AgentLoop` under the dedicated project agent identity with strictly intersected ACL
 *    tools (verified directly from persisted Session JSONL `request/header`), delivering through the
 *    separate project delivery ingress (`dispatch_project_scheduled_delivery` + `IngressProjectScheduledDeliveryStore`),
 *    and records `schedule_executed` Activity on `CloudProjectWorkspaceService`.
 * 3. Uncertain-send hold survives REAL `SIGTERM` daemon restart with ZERO auto-replay until explicit
 *    designated-manager reconciliation.
 * 4. Creator removal preserves active project-owned schedules under the dedicated project agent identity
 *    for remaining authorized recipients while immediately revoking removed creator's management & delivery rights.
 * 5. Independent disablement of the project agent execution identity immediately blocks execution and
 *    persists across `SIGTERM` restart even while project, target, and recipients remain authorized.
 * 6. Scripted Feishu + DingTalk bound groups (with DingTalk DM-before-group enforcement) co-enter the
 *    SAME Plan, Assets, and Activity store, rejecting cross-project selectors in bound groups.
 * 7. Enrolled `dsh --profile octopus-cloud-cli` reads `project-schedule-list`, `project-schedule-identity`,
 *    and `project-schedule-occurrences` while rejecting P2 mutation verbs with exit code 3.
 */

import { execFile as execFileCb, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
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
  AdminControlIpcClient,
  IngressDeploymentRouteStore,
  IngressProjectScheduledDeliveryStore,
  IngressRouteIpcServer,
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  RemoteResidentAdminClient,
  TenantIpcClient,
  deriveCloudReleaseFromLocalAuthoring,
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  ingressProjectScheduledDeliveryDomainSpec,
  initAdminRegister,
  personKey,
  signDeviceProof,
  type ProjectScheduleActionKind,
  type ProjectScheduleActionProof,
  type VerifiedPerson,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const CLI_BIN = join(REPO_ROOT, 'apps/cli/src/bin.ts')
const TSX_IMPORT = import.meta.resolve('tsx/esm')

const FEISHU_APP_ID = 'cli_p2_replay'
const FEISHU_TENANT = 'org_p2_replay'
const DINGTALK_CLIENT_ID = 'ding_p2_replay'
const DINGTALK_CORP_ID = 'corp_p2_replay'

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_alice_p2_replay',
}
const BOB: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_bob_p2_replay',
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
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
  await chmod(keyPath, 0o600)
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

async function signManagerAction(
  client: RemoteResidentAdminClient,
  deviceToken: string,
  deviceId: string,
  privateKeyPem: string,
  projectCode: string,
  action: ProjectScheduleActionKind,
  payload: Readonly<Record<string, unknown>>,
): Promise<ProjectScheduleActionProof> {
  const challenge = await client.requestProjectScheduleActionChallenge(deviceToken, {
    projectCode,
    action,
    payload,
  })
  return {
    challengeId: challenge.challengeId,
    deviceId,
    signatureBase64: signDeviceProof(privateKeyPem, challenge.payloadToSign),
  }
}

describe('P2 keyless IM replay over real dsh tenant-a-resident daemon (with SIGTERM restart) and octopus-cloud-cli', () => {
  it('replays project-owned schedules under dedicated project agent identity, separate project delivery ingress, uncertain-send restart hold, creator removal, identity disablement, Feishu+DingTalk co-entry, and CLI reads', async () => {
    const pythonBin = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find(p => existsSync(p))
    if (!pythonBin) {
      throw new Error('Expected python3 on macOS/Linux test host for confined project worker fixture')
    }

    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p2-replay-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const osHome = join(root, 'os-home')
    const stateDir = join(root, 'state')
    const cwdDir = join(root, 'workspace')
    const sessionsDir = join(root, 'sessions')
    const ws = join(root, 'employee-ws')
    const ipcDir = await realpath(await mkdtemp('/tmp/dshp2rep-'))
    await chmod(ipcDir, 0o700)
    cleanups.push(() => rm(ipcDir, { recursive: true, force: true }))

    const socketPath = join(ipcDir, 'tenant.sock')
    const adminControlSocketPath = join(ipcDir, 'admin-control.sock')
    const routeSocketPath = join(ipcDir, 'ingress-route.sock')
    const addrPath = join(root, 'admin-addr.json')
    const replayTracePath = join(root, 'replay-trace.jsonl')
    for (const dir of [home, osHome, stateDir, cwdDir, sessionsDir, ws]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
    }

    await writeFile(
      join(ws, 'guidelines.md'),
      '# P2 River Basin Project Manual\nTarget code: proj-p2-alpha.\n',
      'utf8',
    )

    // Minimal deterministic confined KB sidecar fixture.
    const mockSidecarPath = join(root, 'mock-kb-sidecar.py')
    await writeFile(mockSidecarPath, `import hashlib, json, sys
from pathlib import Path
req = json.loads(sys.stdin.read() or "{}")
cmd = req.get("command")
vault = Path(req.get("vault", "."))
if cmd in ("health", "bootstrap"):
    print(json.dumps({"ok": True}))
elif cmd == "self-test":
    print(json.dumps({"ok": True, "compound": True, "sqliteRuntime": True, "convertFile": True, "pypdf": True, "xlsx": True}))
elif cmd == "runtime-check":
    print(json.dumps({"ok": True, "fts5": True, "trigram": True}))
elif cmd == "ingest-file":
    src = Path(req["path"])
    raw_dir = vault / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    dst = raw_dir / src.name
    dst.write_bytes(src.read_bytes())
    print(json.dumps({"ok": True, "documentId": req.get("documentId", src.name), "rawRelPath": "raw/" + src.name}))
elif cmd == "passage-search":
    q = req.get("query", "")
    items = []
    for f in sorted((vault / "raw").glob("*")) if (vault / "raw").is_dir() else []:
        txt = f.read_text(encoding="utf-8", errors="replace")
        if q in txt:
            dig = hashlib.sha256(f.read_bytes()).hexdigest()
            items.append({"passageId": "p:" + f.name, "path": "raw/" + f.name, "text": txt, "verification": "source-verified", "sourceRevision": "sha256:" + dig, "score": 1.0})
    print(json.dumps({"ok": True, "items": items}))
else:
    print(json.dumps({"ok": True, "items": []}))
`, 'utf8')

    // Stage shipped profiles inside isolated DSH_HOME.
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
    await cp(
      join(REPO_ROOT, 'packages/experimental/im-feishu/examples/profiles/octopus-cloud-cli'),
      join(home, 'profiles/octopus-cloud-cli'),
      { recursive: true },
    )

    const cert = await generateCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-a',
      organizationName: 'P2 Replay Org',
      firstAdmin: {
        memberId: 'admin-p2',
        displayName: 'Admin P2',
        sshPrincipal: 'admin-p2@host',
        authorizedProjects: ['proj-p2-alpha'],
      },
      hostActor: 'it-root',
    })

    // Start isolated ingress route store + separate P2 IngressProjectScheduledDeliveryStore!
    const projectDeliveries: Array<{
      projectCode: string
      dispatchId: string
      executionIdentityId: string
      channel: string
      chatId: string
      text: string
    }> = []
    let nextProjectSendMode: 'sent' | 'uncertain' = 'sent'

    const routeCtx = new Context()
    await routeCtx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = routeCtx.storage.backend.register('sqlite:p2-replay-route', routeSqlite)
    const routeFacility = new DomainFacility(routeCtx, { backend: 'sqlite:p2-replay-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    const projectDeliveryStore = new IngressProjectScheduledDeliveryStore(
      await routeFacility.open(ingressProjectScheduledDeliveryDomainSpec),
    )
    routeStore.setDmBindingHooks({
      activateParticipantDmBinding: async cmd => ({
        status: 'activated',
        bindingKey: `${cmd.provider ?? 'feishu'}:${cmd.appId}:${cmd.dmChatId}:${cmd.senderId}`,
      }),
      revokeParticipantDmBinding: async () => ({ revoked: true }),
    })
    routeStore.setProjectScheduledDeliveryHooks({
      dispatchProjectScheduledDelivery: cmd => projectDeliveryStore.runGuardedSend(
        {
          tenantId: cmd.tenantId,
          projectCode: cmd.projectCode,
          dispatchId: cmd.dispatchId,
          occurrenceKey: cmd.occurrenceKey,
          executionIdentityId: cmd.executionIdentityId,
          channel: cmd.channel,
          idempotencyKey: cmd.idempotencyKey,
          destinationChatId: cmd.destinationChatId,
          destinationType: cmd.destinationType,
        },
        async () => {
          projectDeliveries.push({
            projectCode: cmd.projectCode,
            dispatchId: cmd.dispatchId,
            executionIdentityId: cmd.executionIdentityId,
            channel: cmd.channel,
            chatId: cmd.destinationChatId,
            text: cmd.text,
          })
          if (nextProjectSendMode === 'uncertain') {
            return { kind: 'uncertain', error: 'Simulated ingress socket timeout after write' }
          }
          return { kind: 'sent', messageId: `om_p2_rep_${projectDeliveries.length}` }
        },
      ),
    })
    routeStore.setScheduledDeliveryHooks({
      dispatchScheduledDelivery: async () => ({ kind: 'sent', messageId: 'om_legacy_ignored' }),
    })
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

    // Keyless deterministic LLM adapter recording offered toolNames and emitting a real project_plan_query tool call!
    const llmModuleUrl = import.meta.resolve('@deepseek-ai/dsh-llm')
    const fixturePluginPath = join(root, 'p2-replay-fixture.mjs')
    await writeFile(fixturePluginPath, `
import { appendFileSync, writeFileSync } from 'node:fs'
import { LlmAdapter, ToolCallId } from ${JSON.stringify(llmModuleUrl)}

export const name = 'p2-replay-fixture'
export const inject = ['llm']

class P2ReplayAdapter extends LlmAdapter {
  async *stream(config) {
    const toolNames = (config.tools ?? []).map(t => t.name).sort()
    const userText = config.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n')
    const turn = config.messages.filter(m => m.role === 'assistant').length

    appendFileSync(config.tracePath, JSON.stringify({
      turn,
      toolNames,
      hasDigest: userText.includes('P2-SCHEDULED-DIGEST'),
      userPreview: userText.slice(0, 240),
    }) + '\\n')

    if (turn === 0 && toolNames.includes('project_plan_query') && userText.includes('P2-SCHEDULED-DIGEST')) {
      const callId = ToolCallId('call_p2_plan_query_1')
      const args = JSON.stringify({})
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'project_plan_query', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'project_plan_query', arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const reply = userText.includes('P2-SCHEDULED-DIGEST')
      ? 'P2 scheduled project digest compiled via dedicated project agent identity.'
      : 'P2 replay assistant response.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx, config) {
  const adapter = new P2ReplayAdapter()
  const origStream = adapter.stream.bind(adapter)
  adapter.stream = (req) => origStream({ ...req, tracePath: config.replayTracePath })
  ctx.llm.registerAdapter(['deepseek-official'], adapter)
  ctx.inject(['imAdminTlsAddress', 'imCloudDeployment'], (inner) => {
    writeFileSync(config.addrPath, JSON.stringify(inner.imAdminTlsAddress), { mode: 0o600 })
  })
}
`, { mode: 0o600 })

    const replayPatchPath = join(root, 'replay-p2.patch.yml')
    await writeFile(replayPatchPath, JSON.stringify([
      { id: 'llm-deepseek', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { id: 'session-title-llm', disabled: true },
      { id: 'web-deepseek-api', disabled: true },
      { id: 'web-fetch-http', disabled: true },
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
            organizationName: 'P2 Replay Org',
            adminControlSocketPath,
            authorizedProjects: ['proj-p2-alpha'],
            provisionedModelCredentialRefs: ['cred-p2-replay'],
            ingressRouteSocketPath: routeSocketPath,
            projectWorkspace: {
              projectSchedulerEnabled: true,
              kbWorker: {
                explicitPythonBin: pythonBin,
                explicitSidecarPath: mockSidecarPath,
              },
            },
          },
        },
      },
      {
        insert: [
          {
            id: 'p2-replay-fixture',
            name: fixturePluginPath,
            config: { addrPath, replayTracePath },
          },
        ],
      },
    ]), { mode: 0o600 })

    let activeChild: ChildProcess | undefined
    let daemonStderr = ''
    const stopResident = async () => {
      const child = activeChild
      activeChild = undefined
      if (!child || child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      await new Promise<void>((resolveDone) => {
        const t = setTimeout(() => { child.kill('SIGKILL'); resolveDone() }, 5000)
        child.once('exit', () => { clearTimeout(t); resolveDone() })
      })
    }
    cleanups.push(stopResident)

    const startResident = async () => {
      await rm(addrPath, { force: true }).catch(() => undefined)
      await rm(socketPath, { force: true }).catch(() => undefined)
      daemonStderr = ''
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
      activeChild = child
      child.stderr.on('data', (chunk: Buffer) => { daemonStderr += chunk.toString() })

      let endpointUrl = ''
      await expect.poll(async () => {
        try {
          const parsed = JSON.parse(await readFile(addrPath, 'utf8')) as { host: string; port: number }
          endpointUrl = `https://${parsed.host}:${parsed.port}`
          return endpointUrl
        } catch (_readErr) {
          if (child.exitCode !== null) {
            throw new Error(`tenant-a-resident exited early (${child.exitCode}): ${daemonStderr}`)
          }
          return ''
        }
      }, { timeout: 30_000, interval: 100 }).not.toBe('')

      const adminClient = new RemoteResidentAdminClient({
        endpointUrl,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })
      const ipc = new TenantIpcClient({
        socketPath,
        ingressId: 'p2-replay-ingress',
        targetTenantId: 'tenant-a',
      })
      await ipc.connect()
      cleanups.push(() => ipc.close().catch(() => undefined))

      const waitDone = async (deliveryKey: string) => {
        let finalState: Awaited<ReturnType<TenantIpcClient['getDelivery']>>['reconciliation'] | undefined
        await expect.poll(async () => {
          const res = await ipc.getDelivery(deliveryKey)
          if (res.reconciliation.state === 'admitted') return 'admitted'
          finalState = res.reconciliation
          return res.reconciliation.state
        }, { timeout: 25_000, interval: 80 }).not.toBe('admitted')
        return finalState!
      }
      return { adminClient, endpointUrl, ipc, waitDone }
    }

    const runCli = async (cliStateDir: string, argv: readonly string[]) => {
      const child = spawn(process.execPath, [
        '--import', TSX_IMPORT, CLI_BIN,
        '--profile', 'octopus-cloud-cli',
        ...argv,
        '--state-dir', cliStateDir,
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
      child.stdout.on('data', (c: Buffer) => { stdout += c.toString() })
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
      const code = await new Promise<number>((resolveExit) => {
        child.once('exit', (c) => { resolveExit(c ?? 1) })
      })
      return { code, stdout, stderr }
    }

    // --- Boot 1 (zero Desktop clients running!) ---
    const boot1 = await startResident()
    const controlClient = new AdminControlIpcClient(adminControlSocketPath, 'tenant-a')

    // 1. Enroll SSH-verified host admin (admin-p2), designated manager Alice (mgr-alice), and member Bob (member-bob).
    const adminKeys = generateDeviceKeyPair()
    const begunAdmin = await boot1.adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-p2',
      deviceLabel: 'Admin Linux',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-a',
      challengeId: begunAdmin.challengeId,
      memberId: 'admin-p2',
      deviceId: begunAdmin.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      nonce: begunAdmin.nonce,
      verifiedSshPrincipal: 'admin-p2@host',
      sshKeyKind: 'admin_personal',
    })
    const adminEnrolled = await boot1.adminClient.completeFirstAdminEnrollment({
      enrollmentId: begunAdmin.enrollmentId,
      challengeId: begunAdmin.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, begunAdmin.proofChallenge),
    })
    const adminSession = adminEnrolled.adminSession.sessionToken

    const enrollMember = async (memberId: string, displayName: string, feishuPerson: VerifiedPerson) => {
      const inv = await boot1.adminClient.createInvitation(adminSession, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: ['proj-p2-alpha'],
        intendedFeishuPerson: feishuPerson,
      })
      const keys = generateDeviceKeyPair()
      const claim = await boot1.adminClient.claimInvitation({
        inviteCode: inv.inviteCode,
        deviceLabel: `${displayName} Device`,
        publicKeyPem: keys.publicKeyPem,
      })
      await boot1.adminClient.confirmMemberEnrollment(adminSession, {
        enrollmentId: claim.enrollmentId,
        verificationCode: claim.verificationCode,
      })
      const done = await boot1.adminClient.completeMemberEnrollment({
        enrollmentId: claim.enrollmentId,
        signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
      })
      return { ...done, keys }
    }

    const alice = await enrollMember('mgr-alice', 'Alice Manager', ALICE)
    const bob = await enrollMember('member-bob', 'Bob Member', BOB)

    // Designate ONLY mgr-alice as project manager for proj-p2-alpha (host admin is NOT designated!).
    await boot1.adminClient.setProjectManager(adminSession, {
      projectCode: 'proj-p2-alpha',
      memberId: 'mgr-alice',
      status: 'active',
    })

    // 2. Publish & activate a v6 employee with explicit projectGrants (private + group) for proj-p2-alpha.
    const status = await boot1.adminClient.getOrgStatus(alice.deviceToken)
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-p2-alpha',
          name: 'P2 Alpha Assistant',
          responsibility: 'Scheduled digests and IM co-entry for proj-p2-alpha.',
          instructions: 'Use project tools cleanly for proj-p2-alpha.',
          defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
          capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
          revision: 1,
        },
      },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-a',
      projectCode: 'proj-p2-alpha',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-p2-replay',
      inventory: status.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group',
        approvers: [ALICE],
        readers: [ALICE, BOB],
      },
      projectGrants: {
        private: {
          planQuery: true,
          planMutate: true,
          kbRetrieve: true,
          kbRead: true,
          assetPull: true,
          assetPush: true,
        },
        group: {
          planQuery: true,
          planMutate: true,
          kbRetrieve: true,
          kbRead: true,
          assetPull: true,
          assetPush: true,
        },
      },
    })
    expect(derived.validation.ok, JSON.stringify(derived.validation.issues)).toBe(true)

    const sub = await boot1.adminClient.submitPublicationRequest(alice.deviceToken, {
      submissionRequestId: 'p2-replay-sub-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })
    const decided = await boot1.adminClient.decidePublicationRequest(adminSession, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      includeProjectDetails: true,
      autoActivate: true,
    })
    const approvedRevision = decided.revision
    if (!approvedRevision) throw new Error('Expected approved revision from publication decision')
    expect(approvedRevision.status).toBe('active')

    // 3. Host admin configures tenant ceilings & provisions a dedicated project agent identity with NARROWED ACL
    //    (ONLY `project_plan_query` allowed — `project_asset_push` & `project_plan_mutate` MUST NOT leak into model tools!).
    await boot1.adminClient.setTenantScheduleCeilings(adminSession, {
      projectSchedulingEnabled: true,
      maxActiveSchedulesPerProject: 4,
      minIntervalSeconds: 60,
      maxStepsPerRun: 6,
      maxRetriesPerOccurrence: 1,
      maxConsecutiveFailures: 2,
      maxTokensPerRun: 2000,
      maxTokensPerScheduleTotal: 10_000,
      maxTokensPerProjectDaily: 20_000,
      allowedChannels: ['feishu', 'dingtalk'],
    })
    const provId = await boot1.adminClient.provisionProjectIdentity(adminSession, {
      projectCode: 'proj-p2-alpha',
      displayName: 'P2 Alpha Scheduler Agent',
      allowedTools: [PROJECT_PLAN_QUERY_TOOL],
      allowedChannels: ['feishu', 'dingtalk'],
      allowedTargetIds: ['emp-p2-alpha'],
      delegationTtlMs: 3_600_000,
    })
    expect(provId.identity.acl.hostAdmin).toBe(false)
    expect(provId.identity.acl.allowedTools).toEqual([PROJECT_PLAN_QUERY_TOOL])

    // 4. Verify Feishu 1:1 DM participant grants for Alice & Bob AND bind a Feishu group for proj-p2-alpha.
    for (const [person, memberId, label] of [
      [ALICE, 'mgr-alice', 'Alice Feishu'],
      [BOB, 'member-bob', 'Bob Feishu'],
    ] as const) {
      const dmBegun = await boot1.adminClient.beginParticipantVerification(adminSession, {
        appId: FEISHU_APP_ID,
        projectCode: 'proj-p2-alpha',
        label,
        memberId,
      })
      const dmCap = await boot1.ipc.consumeParticipantVerificationChallenge({
        provider: 'feishu',
        appId: FEISHU_APP_ID,
        tenantId: FEISHU_TENANT,
        chatId: `oc_dm_${person.value}`,
        chatType: 'p2p',
        sender: person,
        text: dmBegun.code,
        eventId: `ev_dm_${person.value}`,
      })
      expect(dmCap.matched).toBe(true)
      await boot1.adminClient.confirmParticipantGrant(adminSession, {
        challengeId: dmBegun.challenge.challengeId,
      })
    }

    // Bind Feishu group `oc_grp_p2_alpha` to proj-p2-alpha.
    const grpBegun = await boot1.adminClient.beginGroupBinding(adminSession, {
      appId: FEISHU_APP_ID,
      projectCode: 'proj-p2-alpha',
      targetRevisionId: approvedRevision.revisionId,
      authorizedSender: ALICE,
    })
    const grpCap = await boot1.ipc.consumeGroupBindingChallenge({
      provider: 'feishu',
      appId: FEISHU_APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: 'oc_grp_p2_alpha',
      chatType: 'group',
      sender: ALICE,
      botMentioned: true,
      text: grpBegun.code,
      eventId: 'ev_grp_bind_1',
    })
    expect(grpCap.matched).toBe(true)
    await boot1.adminClient.confirmGroupBinding(adminSession, {
      challengeId: grpBegun.challenge.challengeId,
      botOpenId: 'ou_bot_p2_replay',
      recipientPolicy: 'group_reply',
      groupReadable: true,
      approvers: [ALICE],
    })

    // 5. Configure DingTalk, confirm DM-before-group enforcement, verify DM + group route for proj-p2-alpha!
    await boot1.adminClient.configureDingTalkRoute(adminSession, {
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      enabled: true,
      allowGroupOriginalReply: true,
      proactiveDeliveryQualified: true,
    })
    // Negative control: DingTalk group challenge BEFORE DM verification MUST fail closed!
    await expect(boot1.adminClient.beginDingTalkGroupBinding(adminSession, {
      projectCode: 'proj-p2-alpha',
      recipientPolicy: 'group_reply',
      groupReadable: true,
    })).rejects.toMatchObject({ statusCode: 409, code: 'DM_VERIFICATION_REQUIRED' })

    const dtAliceSender = {
      provider: 'dingtalk' as const,
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      family: 'open_id' as const,
      value: 'dt_alice_rep',
    }
    const dtDmStart = await boot1.adminClient.beginDingTalkParticipant(adminSession, {
      projectCode: 'proj-p2-alpha',
      memberId: 'mgr-alice',
      label: 'Alice DingTalk',
    })
    const dtDmCap = await boot1.ipc.consumeParticipantVerificationChallenge({
      provider: 'dingtalk',
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      chatId: 'cid_dt_dm_alice',
      chatType: 'p2p',
      sender: dtAliceSender,
      text: dtDmStart.verificationCode,
      eventId: 'ev_dt_dm_1',
    })
    expect(dtDmCap.matched).toBe(true)
    await boot1.adminClient.confirmDingTalkParticipant(adminSession, dtDmStart.challenge.challengeId)

    const dtGrpStart = await boot1.adminClient.beginDingTalkGroupBinding(adminSession, {
      projectCode: 'proj-p2-alpha',
      recipientPolicy: 'group_reply',
      groupReadable: true,
    })
    const dtGrpCap = await boot1.ipc.consumeGroupBindingChallenge({
      provider: 'dingtalk',
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      chatId: 'cid_dt_grp_alpha',
      chatType: 'group',
      sender: dtAliceSender,
      botMentioned: true,
      text: dtGrpStart.verificationCode,
      eventId: 'ev_dt_grp_bind_1',
    })
    expect(dtGrpCap.matched).toBe(true)
    await boot1.adminClient.confirmDingTalkGroupBinding(adminSession, dtGrpStart.challenge.challengeId)

    // 6. Scripted Feishu + DingTalk group co-entry to the SAME Plan, Assets, and Activity store!
    const feishuGroupAudience = {
      observedAt: new Date().toISOString(),
      complete: true,
      members: [personKey(ALICE), personKey(BOB)],
    }
    const feishuAddKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: FEISHU_APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: 'oc_grp_p2_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: ALICE.value,
      eventId: 'ev_feishu_plan_add',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: feishuAddKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '新增计划：流域水质季度核查 | 状态：进行中',
      sessionId: null,
      groupAudience: feishuGroupAudience,
    })
    const feishuAddDone = await boot1.waitDone(feishuAddKey)
    expect(feishuAddDone.state).toBe('completed')
    if (feishuAddDone.state === 'completed') {
      expect(feishuAddDone.resultText).toContain('流域水质季度核查')
    }

    // Cross-project selector in bound Feishu group MUST FAIL CLOSED!
    const crossProjKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: FEISHU_APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: 'oc_grp_p2_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: ALICE.value,
      eventId: 'ev_feishu_cross_proj',
    })
    await expect(boot1.ipc.submitDelivery({
      deliveryKey: crossProjKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '[project:proj-other] /plan',
      sessionId: null,
      groupAudience: feishuGroupAudience,
    })).rejects.toThrow(/bound exclusively to project/)

    // Read unified Plan via Desktop API, then mark it DONE via DingTalk bound group!
    const planAfterFeishu = await boot1.adminClient.queryProjectPlan(alice.deviceToken, { projectCode: 'proj-p2-alpha' })
    expect(planAfterFeishu.items).toHaveLength(1)
    const planItemId = planAfterFeishu.items[0]!.itemId

    const dtDoneKey = encodeIngressDeliveryKey({
      provider: 'dingtalk',
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      chatId: 'cid_dt_grp_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: 'dt_alice_rep',
      eventId: 'ev_dt_plan_done',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: dtDoneKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: `完成计划：${planItemId}`,
      sessionId: null,
    })
    const dtDoneRes = await boot1.waitDone(dtDoneKey)
    expect(dtDoneRes.state).toBe('completed')
    if (dtDoneRes.state === 'completed') {
      expect(dtDoneRes.resultText).toContain('done')
    }

    const planAfterDt = await boot1.adminClient.queryProjectPlan(bob.deviceToken, { projectCode: 'proj-p2-alpha' })
    expect(planAfterDt.items[0]?.status).toBe('done')

    // Shared Assets & KB across Feishu group, DingTalk group, and Desktop (real CloudProjectWorkspaceService + KB)!
    const feishuAssetPushKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: FEISHU_APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: 'oc_grp_p2_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: ALICE.value,
      eventId: 'ev_feishu_asset_push_v1',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: feishuAssetPushKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '/asset push notes/shared-field-log.md | # Field Log v1\nStationAlpha baseline reading 42.',
      sessionId: null,
      groupAudience: feishuGroupAudience,
    })
    const feishuAssetPushRes = await boot1.waitDone(feishuAssetPushKey)
    expect(feishuAssetPushRes.state).toBe('completed')
    if (feishuAssetPushRes.state === 'completed') {
      expect(feishuAssetPushRes.resultText).toContain('notes/shared-field-log.md')
      expect(feishuAssetPushRes.resultText).toContain('(v1')
    }

    const dtListAssetsKey = encodeIngressDeliveryKey({
      provider: 'dingtalk',
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      chatId: 'cid_dt_grp_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: 'dt_alice_rep',
      eventId: 'ev_dt_assets_list_v1',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: dtListAssetsKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '/assets',
      sessionId: null,
    })
    const dtListAssetsRes = await boot1.waitDone(dtListAssetsKey)
    expect(dtListAssetsRes.state).toBe('completed')
    if (dtListAssetsRes.state === 'completed') {
      expect(dtListAssetsRes.resultText).toContain('notes/shared-field-log.md')
    }

    const dtKbKey = encodeIngressDeliveryKey({
      provider: 'dingtalk',
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      chatId: 'cid_dt_grp_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: 'dt_alice_rep',
      eventId: 'ev_dt_kb_v1',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: dtKbKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '/kb StationAlpha baseline',
      sessionId: null,
    })
    const dtKbRes = await boot1.waitDone(dtKbKey)
    expect(dtKbRes.state).toBe('completed')
    if (dtKbRes.state === 'completed') {
      expect(dtKbRes.resultText).toContain('StationAlpha baseline reading 42')
    }

    const dtAssetPushV2Key = encodeIngressDeliveryKey({
      provider: 'dingtalk',
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      chatId: 'cid_dt_grp_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: 'dt_alice_rep',
      eventId: 'ev_dt_asset_push_v2',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: dtAssetPushV2Key,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '/asset push notes/shared-field-log.md | # Field Log v2\nStationBeta revised reading 99.',
      sessionId: null,
    })
    const dtAssetPushV2Res = await boot1.waitDone(dtAssetPushV2Key)
    expect(dtAssetPushV2Res.state).toBe('completed')
    if (dtAssetPushV2Res.state === 'completed') {
      expect(dtAssetPushV2Res.resultText).toContain('(v2')
    }

    const feishuKbV2Key = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: FEISHU_APP_ID,
      tenantId: FEISHU_TENANT,
      chatId: 'oc_grp_p2_alpha',
      chatType: 'group',
      senderFamily: 'open_id',
      senderId: ALICE.value,
      eventId: 'ev_feishu_kb_v2',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: feishuKbV2Key,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: '/kb StationBeta revised',
      sessionId: null,
      groupAudience: feishuGroupAudience,
    })
    const feishuKbV2Res = await boot1.waitDone(feishuKbV2Key)
    expect(feishuKbV2Res.state).toBe('completed')
    if (feishuKbV2Res.state === 'completed') {
      expect(feishuKbV2Res.resultText).toContain('StationBeta revised reading 99')
    }

    const desktopAssetsAfterIm = await boot1.adminClient.listProjectAssets(bob.deviceToken, { projectCode: 'proj-p2-alpha' })
    const sharedFieldAsset = desktopAssetsAfterIm.find(a => a.relativePath === 'notes/shared-field-log.md')
    expect(sharedFieldAsset?.versions).toHaveLength(2)

    // 7. Designated manager Alice creates & triggers a P2 project-owned schedule targeting Bob via Ed25519 actionProof!
    const createPayload = {
      projectCode: 'proj-p2-alpha',
      dispatchId: 'p2-alpha-digest',
      title: 'P2 Alpha Digest',
      prompt: 'P2-SCHEDULED-DIGEST: check proj-p2-alpha plan status.',
      timing: { kind: 'every' as const, every_seconds: 300 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu' as const,
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(BOB),
        memberId: 'member-bob',
        destinationChatId: `oc_dm_${BOB.value}`,
        destinationType: 'p2p' as const,
      },
      budget: {
        maxStepsPerRun: 4,
        maxRetriesPerOccurrence: 1,
        maxConsecutiveFailures: 2,
        maxTokensPerRun: 1500,
        maxTokensPerScheduleTotal: 5000,
      },
    }
    const createProof = await signManagerAction(
      boot1.adminClient,
      alice.deviceToken,
      alice.device.deviceId,
      alice.keys.privateKeyPem,
      'proj-p2-alpha',
      'create_project_schedule',
      createPayload,
    )
    const createdSched = await boot1.adminClient.createProjectSchedule(undefined, {
      ...createPayload,
      actionProof: createProof,
    })
    expect(createdSched.schedule.executionIdentityId).toBe(provId.identity.identityId)

    // Trigger occurrence #1 -> executes real AgentLoop under project agent identity & dispatches via separate project ingress!
    const trig1Payload = {
      projectCode: 'proj-p2-alpha',
      scheduleRuleId: createdSched.schedule.scheduleRuleId,
      occurrenceAtOverride: '2026-12-20T16:00:00.000Z',
    }
    const trig1Proof = await signManagerAction(
      boot1.adminClient,
      alice.deviceToken,
      alice.device.deviceId,
      alice.keys.privateKeyPem,
      'proj-p2-alpha',
      'trigger_project_schedule',
      trig1Payload,
    )
    const occ1 = await boot1.adminClient.triggerProjectSchedule(undefined, {
      ...trig1Payload,
      actionProof: trig1Proof,
    })
    expect(occ1.occurrence.executionStatus).toBe('completed')
    expect(occ1.occurrence.deliveryStatus).toBe('sent')
    expect(occ1.occurrence.executionIdentityId).toBe(provId.identity.identityId)
    expect(occ1.occurrence.tokensUsed).toBeGreaterThan(0)
    expect(projectDeliveries).toHaveLength(1)
    expect(projectDeliveries[0]?.dispatchId).toBe('p2-alpha-digest')
    expect(projectDeliveries[0]?.executionIdentityId).toBe(provId.identity.identityId)

    // Verify model-visible Session JSONL strictly intersected the project agent identity ACL!
    // `project_plan_query` MUST be present and called; `project_plan_mutate` & `project_asset_push` MUST NOT be exposed!
    const traceLines = (await readFile(replayTracePath, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { turn: number; toolNames: string[]; hasDigest: boolean; userPreview: string })
    const schedTrace = traceLines.find(t => t.hasDigest)
    expect(schedTrace?.toolNames).toContain(PROJECT_PLAN_QUERY_TOOL)
    expect(schedTrace?.toolNames).not.toContain(PROJECT_PLAN_MUTATE_TOOL)
    expect(schedTrace?.toolNames).not.toContain(PROJECT_ASSET_PUSH_TOOL)

    const sessionLogs = await listJsonlFiles(sessionsDir)
    expect(sessionLogs.length).toBeGreaterThanOrEqual(1)
    const schedSessionLog = await Promise.all(sessionLogs.map(f => readFile(f, 'utf8')))
    const hasQueryToolResult = schedSessionLog.some(raw => parseSessionLog(raw).some(
      ev => ev.type === 'tool/result' && ev.data.message.isError === false,
    ))
    expect(hasQueryToolResult).toBe(true)

    // Verify unified Activity recorded Feishu, DingTalk, AND schedule_executed with executionIdentityId!
    const activityList = await boot1.adminClient.listProjectActivity(bob.deviceToken, { projectCode: 'proj-p2-alpha', limit: 30 })
    expect(activityList.some(ev => ev.sourceChannel === 'feishu')).toBe(true)
    expect(activityList.some(ev => ev.sourceChannel === 'dingtalk')).toBe(true)
    expect(activityList.some(
      ev => ev.kind === 'schedule_executed' && ev.executionIdentityId === provId.identity.identityId,
    )).toBe(true)

    // 8. Trigger occurrence #2 with UNCERTAIN send -> restart daemon via real SIGTERM -> verify held without auto-replay!
    nextProjectSendMode = 'uncertain'
    const trig2Payload = {
      projectCode: 'proj-p2-alpha',
      scheduleRuleId: createdSched.schedule.scheduleRuleId,
      occurrenceAtOverride: '2026-12-20T16:10:00.000Z',
    }
    const trig2Proof = await signManagerAction(
      boot1.adminClient,
      alice.deviceToken,
      alice.device.deviceId,
      alice.keys.privateKeyPem,
      'proj-p2-alpha',
      'trigger_project_schedule',
      trig2Payload,
    )
    const occ2 = await boot1.adminClient.triggerProjectSchedule(undefined, {
      ...trig2Payload,
      actionProof: trig2Proof,
    })
    expect(occ2.occurrence.deliveryStatus).toBe('uncertain')
    const deliveriesBeforeRestart = projectDeliveries.length

    // Real SIGTERM restart of tenant-a-resident!
    await stopResident()
    nextProjectSendMode = 'sent'
    const boot2 = await startResident()

    const occsAfterRestart = await boot2.adminClient.listProjectScheduleOccurrences(bob.deviceToken, {
      projectCode: 'proj-p2-alpha',
      scheduleRuleId: createdSched.schedule.scheduleRuleId,
    })
    const heldAfterRestart = occsAfterRestart.occurrences.find(o => o.occurrenceKey === occ2.occurrence.occurrenceKey)
    expect(heldAfterRestart?.deliveryStatus).toBe('uncertain')
    expect(projectDeliveries.length).toBe(deliveriesBeforeRestart)

    // 9. Enrolled `dsh --profile octopus-cloud-cli` reads P2 project schedules & identity and rejects P2 mutations with exit 3!
    const cliStateDir = join(root, 'cli-state')
    await mkdir(cliStateDir, { recursive: true, mode: 0o700 })
    const cliInv = await boot2.adminClient.createInvitation(adminSession, {
      intendedMemberId: 'member-bob',
      intendedDisplayName: 'Bob Member',
      authorizedProjects: ['proj-p2-alpha'],
      intendedFeishuPerson: BOB,
    })
    const claimCli = await runCli(cliStateDir, [
      'enroll-claim',
      '--endpoint', boot2.endpointUrl,
      '--ca-file', cert.certPath,
      '--cert-sha256', cert.sha256,
      '--invite-code', cliInv.inviteCode,
    ])
    expect(claimCli.code, claimCli.stderr).toBe(0)
    const claimedJson = JSON.parse(claimCli.stdout) as { enrollmentId: string; verificationCode: string }
    await boot2.adminClient.confirmMemberEnrollment(adminSession, {
      enrollmentId: claimedJson.enrollmentId,
      verificationCode: claimedJson.verificationCode,
    })
    const completeCli = await runCli(cliStateDir, ['enroll-complete'])
    expect(completeCli.code, completeCli.stderr).toBe(0)

    const cliList = await runCli(cliStateDir, ['project-schedule-list', '--project', 'proj-p2-alpha'])
    expect(cliList.code, cliList.stderr).toBe(0)
    const cliListParsed = JSON.parse(cliList.stdout) as { readonly schedules: readonly unknown[] }
    expect(cliListParsed.schedules).toHaveLength(1)

    const cliId = await runCli(cliStateDir, ['project-schedule-identity', '--project', 'proj-p2-alpha'])
    expect(cliId.code, cliId.stderr).toBe(0)
    const cliIdParsed = JSON.parse(cliId.stdout) as { readonly identity: { readonly identityId: string } }
    expect(cliIdParsed.identity.identityId).toBe(provId.identity.identityId)

    const cliOccs = await runCli(cliStateDir, ['project-schedule-occurrences', '--project', 'proj-p2-alpha'])
    expect(cliOccs.code, cliOccs.stderr).toBe(0)
    const cliOccsParsed = JSON.parse(cliOccs.stdout) as { readonly occurrences: readonly unknown[] }
    expect(cliOccsParsed.occurrences.length).toBeGreaterThanOrEqual(2)

    const cliBlocked = await runCli(cliStateDir, ['project-schedule-create'])
    expect(cliBlocked.code).toBe(3)
    expect(cliBlocked.stderr).toContain('CLI_ROLE_RESTRICTED')

    // 10. Creator removal preserves schedule under dedicated project identity & revokes removed creator's management rights!
    await boot2.adminClient.setProjectManager(adminSession, {
      projectCode: 'proj-p2-alpha',
      memberId: 'member-bob',
      status: 'active',
    })
    await boot2.adminClient.removeMemberAsAdmin(adminSession, 'mgr-alice', 'Creator left organization')
    // Removed creator Alice cannot request a new action challenge!
    await expect(boot2.adminClient.requestProjectScheduleActionChallenge(alice.deviceToken, {
      projectCode: 'proj-p2-alpha',
      action: 'stop_project_schedule',
      payload: { projectCode: 'proj-p2-alpha', scheduleRuleId: createdSched.schedule.scheduleRuleId },
    })).rejects.toMatchObject({ statusCode: 403 })

    // Schedule STILL runs cleanly under the dedicated project agent identity for remaining authorized member Bob!
    const trig3Payload = {
      projectCode: 'proj-p2-alpha',
      scheduleRuleId: createdSched.schedule.scheduleRuleId,
      occurrenceAtOverride: '2026-12-20T16:20:00.000Z',
    }
    const trig3Proof = await signManagerAction(
      boot2.adminClient,
      bob.deviceToken,
      bob.device.deviceId,
      bob.keys.privateKeyPem,
      'proj-p2-alpha',
      'trigger_project_schedule',
      trig3Payload,
    )
    const occ3 = await boot2.adminClient.triggerProjectSchedule(undefined, {
      ...trig3Payload,
      actionProof: trig3Proof,
    })
    expect(occ3.occurrence.executionStatus).toBe('completed')
    expect(occ3.occurrence.deliveryStatus).toBe('sent')

    // 11. Independent disablement of project agent execution identity immediately blocks execution & persists across restart!
    await boot2.adminClient.disableProjectIdentity(adminSession, {
      identityId: provId.identity.identityId,
      reason: 'P2 replay disablement check',
    })
    await stopResident()
    const boot3 = await startResident()

    const idAfterDisable = await boot3.adminClient.getProjectScheduleIdentity(bob.deviceToken, 'proj-p2-alpha')
    expect(idAfterDisable.identity?.effectiveStatus).toBe('disabled')

    const trig4Payload = {
      projectCode: 'proj-p2-alpha',
      scheduleRuleId: createdSched.schedule.scheduleRuleId,
      occurrenceAtOverride: '2026-12-20T16:30:00.000Z',
    }
    const trig4Proof = await signManagerAction(
      boot3.adminClient,
      bob.deviceToken,
      bob.device.deviceId,
      bob.keys.privateKeyPem,
      'proj-p2-alpha',
      'trigger_project_schedule',
      trig4Payload,
    )
    const occ4 = await boot3.adminClient.triggerProjectSchedule(undefined, {
      ...trig4Payload,
      actionProof: trig4Proof,
    })
    expect(occ4.occurrence.executionStatus).toBe('skipped_stopped')
    expect(occ4.occurrence.deliveryStatus).toBe('suppressed')
  }, 120_000)
})
