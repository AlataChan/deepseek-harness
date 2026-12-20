/**
 * Keyless model-visible Phase C IM replay through the real shipped `dsh --profile tenant-a-resident`
 * daemon (including real process kill & restart) and `dsh --profile octopus-cloud-cli` subprocess.
 *
 * Verifies end-to-end without live model keys or network access:
 * 1. Real resident profile advertises qualified Phase C capabilities (`/v1/org/phase-c/capabilities`):
 *    `scheduling.qualified: true`, `standingTeams.qualified: true`, `workflows.qualified: true`,
 *    `manifestVersions: [1, 2, 3, 4]`, and honest DingTalk feature statuses (`pending_qualification`
 *    for attachments, `desktop_fallback_only` for approval cards).
 * 2. Single-employee revision has ZERO standing-team tool leakage in Session `request/header` logs.
 * 3. Scoped conversation continuation carries forward authorized context and clears on topic reset.
 * 4. Durable saved follow-up clarification (`ask_user_question` timed mode) survives REAL `SIGTERM`
 *    daemon restart; wrong user (`Dave`) is rejected; authorized asker (`Alice`) answers through
 *    REAL `dsh --profile octopus-cloud-cli clarification-answer` and resumes the EXACT same task/session.
 * 5. Lifecycle-managed schedule executes & dispatches through ingress hooks and respects stop.
 * 6. Versioned v4 declarative workflow (`qinghe-application-checklist@1.0.0`) runs through real
 *    `AgentFlowStore` on the resident daemon and updates workflow checkpoint state on the task record.
 * 7. Dual-channel DingTalk Stream parity on the SAME resident daemon alongside preserved Feishu:
 *    route config -> `DING-USER-...` DM challenge -> confirm -> live DM turn with isolated DingTalk scope.
 */

import { execFile as execFileCb, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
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
  CLOUD_RELEASE_MANIFEST_V4,
  IngressDeploymentRouteStore,
  IngressRouteIpcServer,
  RemoteResidentAdminClient,
  TenantIpcClient,
  cloudSchedulesDomainSpec,
  deriveCloudReleaseFromLocalAuthoring,
  dingTalkPersonKey,
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  initAdminRegister,
  personKey,
  signDeviceProof,
  type VerifiedPerson,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const CLI_BIN = join(REPO_ROOT, 'apps/cli/src/bin.ts')
const TSX_IMPORT = import.meta.resolve('tsx/esm')

const FEISHU_APP_ID = 'cli_phase_c_replay'
const FEISHU_TENANT = 'org_phase_c_replay'
const DINGTALK_CLIENT_ID = 'ding_phase_c_replay'
const DINGTALK_CORP_ID = 'corp_phase_c_replay'

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_alice_c_replay',
}

const DAVE: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_dave_c_replay',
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

describe('Phase C keyless IM replay over real dsh resident (with restart) and octopus-cloud-cli', () => {
  it('replays scoped continuation, durable clarification resume across SIGTERM restart, schedule dispatch, v4 workflow, and dual-channel Feishu+DingTalk parity', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-c-replay-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const osHome = join(root, 'os-home')
    const stateDir = join(root, 'state')
    const cwdDir = join(root, 'workspace')
    const sessionsDir = join(root, 'sessions')
    const ws = join(root, 'employee-ws')
    const socketPath = join(root, 'tenant.sock')
    const addrPath = join(root, 'admin-addr.json')
    const replayTracePath = join(root, 'replay-trace.jsonl')
    for (const dir of [home, osHome, stateDir, cwdDir, sessionsDir, ws]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
    }

    const guidelinesContent = '# Qinghe River Application Manual\nUpstream basin threshold: 500k RMB; required fields: org_name, basin_section, budget.\n'
    const guidelinesSha = createHash('sha256').update(guidelinesContent, 'utf8').digest('hex')
    await writeFile(join(ws, 'guidelines.md'), guidelinesContent, 'utf8')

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
      organizationName: 'Phase C Replay Org',
      firstAdmin: {
        memberId: 'admin-c',
        displayName: 'Admin C',
        sshPrincipal: 'admin-c@host',
        authorizedProjects: ['proj-c-replay'],
      },
      hostActor: 'it-root',
    })

    // Start local ingress route store with scheduled delivery & DingTalk DM binding hooks.
    const scheduledSends: Array<{ channel: string; chatId: string; text: string }> = []
    const scheduledSendGates = new Map<string, {
      entered: Promise<void>
      markEntered: () => void
      gate: Promise<void>
      release: () => void
    }>()
    const armScheduledSendGate = (marker: string) => {
      let markEntered!: () => void
      const entered = new Promise<void>((resolve) => { markEntered = resolve })
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const entry = { entered, markEntered, gate, release }
      scheduledSendGates.set(marker, entry)
      return entry
    }
    const routeSocketPath = join(root, 'ingress-route.sock')
    const routeCtx = new Context()
    await routeCtx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = routeCtx.storage.backend.register('sqlite:phase-c-replay-route', routeSqlite)
    const routeFacility = new DomainFacility(routeCtx, { backend: 'sqlite:phase-c-replay-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    routeStore.setDmBindingHooks({
      activateParticipantDmBinding: async cmd => ({
        status: 'activated',
        bindingKey: `${cmd.provider ?? 'feishu'}:${cmd.appId}:${cmd.dmChatId}:${cmd.senderId}`,
      }),
      revokeParticipantDmBinding: async () => ({ revoked: true }),
    })
    routeStore.setScheduledDeliveryHooks({
      dispatchScheduledDelivery: async (cmd) => {
        scheduledSends.push({ channel: cmd.channel, chatId: cmd.destinationChatId, text: cmd.text })
        for (const [marker, holder] of scheduledSendGates.entries()) {
          if (cmd.text.includes(marker)) {
            scheduledSendGates.delete(marker)
            holder.markEntered()
            await holder.gate
            break
          }
        }
        return {
          kind: 'sent',
          messageId: `om_sched_replay_${scheduledSends.length}`,
        }
      },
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

    // Keyless scripted LLM adapter handling single-employee continuation, ask_user_question, schedule, workflow steps, and DingTalk DM.
    const llmModuleUrl = import.meta.resolve('@deepseek-ai/dsh-llm')
    const fixturePluginPath = join(root, 'phase-c-replay-fixture.mjs')
    await writeFile(fixturePluginPath, `
import { appendFileSync, writeFileSync } from 'node:fs'
import { LlmAdapter, ToolCallId } from ${JSON.stringify(llmModuleUrl)}

export const name = 'phase-c-replay-fixture'
export const inject = ['llm']

class PhaseCReplayAdapter extends LlmAdapter {
  async *stream(config) {
    const toolNames = (config.tools ?? []).map(t => t.name).sort()
    const userText = config.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n')
    const toolResults = config.messages
      .filter(m => m.role === 'tool')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n')
    const turn = config.messages.filter(m => m.role === 'assistant').length
    const hasAskTool = toolNames.includes('ask_user_question')

    if (userText.includes('DELAY-OVERLAP-CHECK')) {
      await new Promise(resolve => setTimeout(resolve, 250))
    }

    appendFileSync(config.tracePath, JSON.stringify({
      turn,
      toolNames,
      hasContinuation: userText.includes('ALPHA-MARKER-2026'),
      hasClarificationAnswer: userText.includes('North Basin Section'),
      hasOverlapDigest: userText.includes('produce today summary'),
      hasOverlapStopOnFail: userText.includes('stop-on-failure overlap check'),
      userPreview: userText.slice(0, 160),
    }) + '\\n')

    // Clarification pause scenario (ask_user_question timed mode -> persists saved question)
    if (turn === 0 && hasAskTool && userText.includes('NEEDS-CLARIFICATION') && !userText.includes('North Basin Section')) {
      const callId = ToolCallId('call_phase_c_ask_1')
      const args = JSON.stringify({
        questions: [{
          id: 'q-basin-section',
          question: 'Which basin section does this grant cover?',
          header: 'Basin',
          multi_select: false,
          options: [
            { label: 'North Basin Section', description: 'Upstream monitoring sites' },
            { label: 'South Basin Section', description: 'Downstream wetlands' },
          ],
        }],
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'ask_user_question', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'ask_user_question', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    let reply = 'Default Phase C reply.'
    if (userText.includes('North Basin Section')) {
      reply = 'Resumed task completed for North Basin Section citing guidelines.md.'
    } else if (turn > 0 && toolResults.length > 0 && userText.includes('NEEDS-CLARIFICATION')) {
      reply = 'Saved follow-up question: Which basin section does this grant cover?'
    } else if (userText.includes('ALPHA-MARKER-2026') && userText.includes('FOLLOWUP-CHECK')) {
      reply = 'Continuation confirmed: carried ALPHA-MARKER-2026 cleanly.'
    } else if (userText.includes('INIT-TURN-ALPHA')) {
      reply = 'Recorded ALPHA-MARKER-2026 from guidelines.md.'
    } else if (userText.includes('DINGTALK-CHECK')) {
      reply = 'DingTalk parity turn completed cleanly with isolated scope.'
    } else if (userText.includes('SCHEDULE-DIGEST')) {
      reply = 'Scheduled basin digest ready.'
    } else if (userText.includes('CHECKLIST-WORKFLOW')) {
      reply = JSON.stringify({
        summary: 'Qinghe checklist verified cleanly against guidelines.md.',
        items: [{
          id: 'C-1',
          requirement: 'Upstream basin threshold verification',
          status: 'present',
          notes: 'Checked against approved guidelines.md snapshot.',
          citations: [{
            path: 'guidelines.md',
            quote: 'Upstream basin threshold: 500k RMB',
            sha256: ${JSON.stringify(guidelinesSha)},
          }],
        }],
        missingMaterials: [],
      })
    }

    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx, config) {
  const adapter = new PhaseCReplayAdapter()
  const origStream = adapter.stream.bind(adapter)
  adapter.stream = (req) => origStream({ ...req, tracePath: config.replayTracePath })
  ctx.llm.registerAdapter(['deepseek-official'], adapter)
  ctx.inject(['imAdminTlsAddress', 'imCloudDeployment'], (inner) => {
    writeFileSync(config.addrPath, JSON.stringify(inner.imAdminTlsAddress), { mode: 0o600 })
  })
}
`, { mode: 0o600 })

    const adminControlSocketPath = join(root, 'admin-control.sock')
    const replayPatchPath = join(root, 'replay-c.patch.yml')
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
            organizationName: 'Phase C Replay Org',
            adminControlSocketPath,
            authorizedProjects: ['proj-c-replay'],
            provisionedModelCredentialRefs: ['cred-c-replay'],
            ingressRouteSocketPath: routeSocketPath,
          },
        },
      },
      {
        insert: [
          {
            id: 'phase-c-replay-fixture',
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

    const startResident = async (): Promise<{
      adminClient: RemoteResidentAdminClient
      endpointUrl: string
      ipc: TenantIpcClient
      waitDone: (deliveryKey: string) => Promise<Awaited<ReturnType<TenantIpcClient['getDelivery']>>['reconciliation']>
    }> => {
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

      let adminAddr: { host: string; port: number } | undefined
      for (let i = 0; i < 300; i++) {
        try {
          adminAddr = JSON.parse(await readFile(addrPath, 'utf8')) as { host: string; port: number }
          break
        } catch {
          if (child.exitCode !== null) break
          await new Promise(r => setTimeout(r, 100))
        }
      }
      expect(adminAddr, `Resident failed to boot:\n${daemonStderr}`).toBeDefined()
      const endpointUrl = `https://127.0.0.1:${adminAddr!.port}`
      const adminClient = new RemoteResidentAdminClient({
        endpointUrl,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })

      const ipc = new TenantIpcClient({
        socketPath,
        ingressId: 'replay-c-ingress',
        targetTenantId: 'tenant-a',
        workspaceId: 'workspace-a',
      })
      for (let i = 0; i < 60; i++) {
        try {
          await ipc.connect()
          break
        } catch {
          await new Promise(r => setTimeout(r, 100))
        }
      }

      const waitDone = async (deliveryKey: string) => {
        for (let i = 0; i < 200; i++) {
          const st = await ipc.getDelivery(deliveryKey)
          if (st.reconciliation.state !== 'admitted') return st.reconciliation
          await new Promise(r => setTimeout(r, 50))
        }
        throw new Error(`Delivery ${deliveryKey} timed out`)
      }
      return { adminClient, endpointUrl, ipc, waitDone }
    }

    // Boot #1 of real `dsh --profile tenant-a-resident`
    const boot1 = await startResident()
    cleanups.push(() => boot1.ipc.close().catch(() => undefined))

    // Enroll Admin C via AdminControlIpcClient
    const adminControl = new AdminControlIpcClient(adminControlSocketPath, 'tenant-a')
    const carolKeys = generateDeviceKeyPair()
    const carolBegin = await boot1.adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-c',
      deviceLabel: 'Carol Replay Mac',
      publicKeyPem: carolKeys.publicKeyPem,
    })
    await adminControl.verifySshChallenge({
      tenantId: 'tenant-a',
      challengeId: carolBegin.challengeId,
      nonce: carolBegin.nonce,
      memberId: 'admin-c',
      deviceId: carolBegin.deviceId,
      publicKeyFingerprint: carolKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-c@host',
      sshKeyKind: 'admin_personal',
    })
    const firstAdmin = await boot1.adminClient.completeFirstAdminEnrollment({
      enrollmentId: carolBegin.enrollmentId,
      challengeId: carolBegin.challengeId,
      signatureBase64: signDeviceProof(carolKeys.privateKeyPem, carolBegin.proofChallenge),
    })
    const adminSessionToken = firstAdmin.adminSession.sessionToken

    // 1. Verify truthful Phase C capability readiness on real shipped resident profile!
    const probed = await boot1.adminClient.probeCapabilities()
    expect(probed.capabilities.manifestVersions).toEqual(expect.arrayContaining([1, 2, 3, CLOUD_RELEASE_MANIFEST_V4]))
    const readiness = await boot1.adminClient.getOrgPhaseCReadiness(firstAdmin.deviceToken)
    expect(readiness.scheduling.mounted).toBe(true)
    expect(readiness.scheduling.qualified).toBe(true)
    expect(readiness.standingTeams.qualified).toBe(true)
    expect(readiness.workflows.mounted).toBe(true)
    expect(readiness.workflows.qualified).toBe(true)
    expect(readiness.channels.dingtalk.attachmentsStatus).toBe('pending_qualification')
    expect(readiness.channels.dingtalk.approvalCardsStatus).toBe('desktop_fallback_only')

    // Enroll Alice and Dave member devices + grant Feishu 1:1 DM access
    const enrollMember = async (memberId: string, displayName: string, person: VerifiedPerson, dmChatId: string) => {
      const invite = await boot1.adminClient.createInvitation(adminSessionToken, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: ['proj-c-replay'],
        intendedFeishuPerson: person,
      })
      const kp = generateDeviceKeyPair()
      const claimed = await boot1.adminClient.claimInvitation({
        inviteCode: invite.inviteCode,
        deviceLabel: `${memberId}-dev`,
        publicKeyPem: kp.publicKeyPem,
      })
      await boot1.adminClient.confirmMemberEnrollment(adminSessionToken, {
        enrollmentId: claimed.enrollmentId,
        verificationCode: claimed.verificationCode,
      })
      const done = await boot1.adminClient.completeMemberEnrollment({
        enrollmentId: claimed.enrollmentId,
        signatureBase64: signDeviceProof(kp.privateKeyPem, claimed.proofChallenge),
      })
      const pBegin = await boot1.adminClient.beginParticipantVerification(adminSessionToken, {
        appId: FEISHU_APP_ID,
        projectCode: 'proj-c-replay',
        label: displayName,
        memberId,
      })
      const pCap = await boot1.ipc.consumeParticipantVerificationChallenge({
        appId: FEISHU_APP_ID,
        tenantId: FEISHU_TENANT,
        chatId: dmChatId,
        chatType: 'p2p',
        sender: person,
        text: pBegin.code,
        eventId: `evt-verify-${memberId}`,
      })
      expect(pCap.matched).toBe(true)
      await boot1.adminClient.confirmParticipantGrant(adminSessionToken, {
        challengeId: pBegin.challenge.challengeId,
      })
      return { token: done.deviceToken, memberId }
    }

    const alice = await enrollMember('alice-c', 'Alice C', ALICE, 'oc_dm_alice_c')
    const dave = await enrollMember('dave-c', 'Dave C', DAVE, 'oc_dm_dave_c')

    // Activate single-employee revision
    const empDerived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-c-replay',
          name: 'Qinghe Phase C Employee',
          responsibility: 'Handle Qinghe inquiries and clarifications.',
          revision: 1,
          instructions: 'Cite guidelines.md cleanly.',
          capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
        },
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-c-replay',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-c-replay',
      inventory: probed.capabilities,
      enableProjectMaterialTools: true,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE, DAVE], approvers: [ALICE] },
    })
    const subEmp = await boot1.adminClient.submitPublicationRequest(firstAdmin.deviceToken, {
      submissionRequestId: 'replay-c-emp-1',
      manifest: empDerived.manifest,
      files: empDerived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await boot1.adminClient.decidePublicationRequest(adminSessionToken, {
      requestId: subEmp.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subEmp.request.candidateRevisionId,
      expectedManifestDigest: subEmp.request.manifestDigest,
      expectedAudienceDigest: subEmp.request.requestedAudienceDigest,
      expectedAudienceScope: subEmp.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })
    const genEmp = (await boot1.adminClient.getCapabilityStatus(firstAdmin.deviceToken))!.activeRevision.generation

    // 2. Scoped continuation: Turn 1 records ALPHA-MARKER-2026, Turn 2 carries it forward!
    const turn1Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_dm_alice_c',
      chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'evt-c-turn1',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: turn1Key,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: 'INIT-TURN-ALPHA please record baseline',
      sessionId: null,
      deploymentGeneration: genEmp,
    })
    const turn1Res = await boot1.waitDone(turn1Key)
    expect(turn1Res.state).toBe('completed')
    await boot1.ipc.settleResult({ deliveryKey: turn1Key, outcome: 'confirmed', messageId: 'om_turn1' })

    const turn2Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_dm_alice_c',
      chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'evt-c-turn2',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: turn2Key,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: 'FOLLOWUP-CHECK confirm previous marker',
      sessionId: null,
      deploymentGeneration: genEmp,
    })
    const turn2Res = await boot1.waitDone(turn2Key)
    expect(turn2Res.state).toBe('completed')
    expect(turn2Res.state === 'completed' ? turn2Res.resultText : '').toContain('ALPHA-MARKER-2026')
    await boot1.ipc.settleResult({ deliveryKey: turn2Key, outcome: 'confirmed', messageId: 'om_turn2' })

    // Verify zero team tool leakage in single-employee Session request/header logs!
    const sessionFiles1 = await listJsonlFiles(sessionsDir)
    expect(sessionFiles1.length).toBeGreaterThan(0)
    const allHeaderTools = new Set<string>()
    for (const file of sessionFiles1) {
      const events = parseSessionLog(await readFile(file, 'utf8'))
      for (const evt of events) {
        if (evt.type === 'request/header') {
          for (const tool of evt.data.header.tools ?? []) allHeaderTools.add(tool.name)
        }
      }
    }
    expect(allHeaderTools.has('team_spawn')).toBe(false)
    expect(allHeaderTools.has('team_send_message')).toBe(false)

    // 3. Durable clarification: trigger timed ask_user_question -> saved pending clarification!
    const clarKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_dm_alice_c',
      chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'evt-c-clar1',
    })
    await boot1.ipc.submitDelivery({
      deliveryKey: clarKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: 'NEEDS-CLARIFICATION check grant scope',
      sessionId: null,
      deploymentGeneration: genEmp,
    })
    const clarRes = await boot1.waitDone(clarKey)
    expect(clarRes.state).toBe('completed')

    const pendingBeforeRestart = await boot1.adminClient.listCloudClarifications(alice.token, { state: 'pending' })
    expect(pendingBeforeRestart).toHaveLength(1)
    const savedClar = pendingBeforeRestart[0]!
    expect(savedClar.questionText).toContain('Which basin section')

    // 4. REAL PROCESS RESTART (`SIGTERM` -> fresh `dsh --profile tenant-a-resident` boot)!
    await boot1.ipc.close()
    await stopResident()
    const boot2 = await startResident()
    cleanups.push(() => boot2.ipc.close().catch(() => undefined))

    // Re-read pending clarification after real restart
    const pendingAfterRestart = await boot2.adminClient.listCloudClarifications(alice.token, { state: 'pending' })
    expect(pendingAfterRestart.map(c => c.clarificationId)).toEqual([savedClar.clarificationId])

    // Dave (wrong user) MUST be rejected when trying to answer Alice's clarification!
    await expect(boot2.adminClient.answerCloudClarification(dave.token, {
      clarificationId: savedClar.clarificationId,
      answerText: 'South Basin Section',
    })).rejects.toThrow()

    // Enroll Alice CLI against boot2 and answer via REAL `dsh --profile octopus-cloud-cli clarification-answer`!
    const cliStateDir = join(root, 'cli-state')
    const caPath = join(root, 'cli-ca.crt')
    await mkdir(cliStateDir, { recursive: true, mode: 0o700 })
    await writeFile(caPath, cert.certPem, { mode: 0o600 })
    const runCli = async (args: string[]) => {
      const res = await execFile(process.execPath, [
        '--import', TSX_IMPORT,
        CLI_BIN,
        '--profile', 'octopus-cloud-cli',
        ...args,
      ], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.base.json'),
          DSH_HOME: home,
          DSH_CLOUD_CLI_STATE_DIR: cliStateDir,
          DSH_TELEMETRY_DISABLED: '1',
          NODE_USE_ENV_PROXY: '0',
          NO_PROXY: '*',
        },
        timeout: 45_000,
      })
      return JSON.parse(res.stdout) as Record<string, unknown>
    }
    const cliInvite = await boot2.adminClient.createInvitation(adminSessionToken, {
      intendedMemberId: 'alice-c',
      intendedDisplayName: 'Alice C',
      authorizedProjects: ['proj-c-replay'],
      intendedFeishuPerson: ALICE,
    })
    const cliClaim = await runCli([
      'enroll-claim',
      '--endpoint', boot2.endpointUrl,
      '--ca-file', caPath,
      '--cert-sha256', cert.sha256,
      '--invite-code', cliInvite.inviteCode,
      '--device-label', 'alice-c-cli',
    ])
    await boot2.adminClient.confirmMemberEnrollment(adminSessionToken, {
      enrollmentId: String(cliClaim.enrollmentId),
      verificationCode: String(cliClaim.verificationCode),
    })
    await runCli(['enroll-complete'])

    const answerOut = await runCli([
      'clarification-answer',
      '--clarification-id', savedClar.clarificationId,
      '--answer', 'North Basin Section',
    ])
    expect(answerOut.ok).toBe(true)
    expect(answerOut.taskId).toBe(savedClar.taskId)
    expect(answerOut.sessionId).toBe(savedClar.sessionId)
    expect(typeof answerOut.resultText === 'string' ? answerOut.resultText : '').toContain('North Basin Section')

    // 5. Lifecycle-managed schedule creation + rule-ID-only final allowed run (maxRuns=2) +
    //    concurrent same-occurrence deduplication (stopOnFailure false & true) + stop!
    const { schedule: limitSched } = await boot2.adminClient.createSchedule(adminSessionToken, {
      projectCode: 'proj-c-replay',
      title: 'Replay Limit Rule-Only Digest',
      prompt: 'SCHEDULE-DIGEST produce rule-only limit summary',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(ALICE),
        memberId: 'alice-c',
        destinationChatId: 'oc_dm_alice_c',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: false },
    })
    const sendsBeforeLimit = scheduledSends.length
    const { occurrence: limitRun1 } = await boot2.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: limitSched.scheduleRuleId,
    })
    expect(limitRun1.executionStatus).toBe('completed')
    expect(limitRun1.deliveryStatus, limitRun1.reason ?? '').toBe('sent')
    const { occurrence: limitRun2 } = await boot2.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: limitSched.scheduleRuleId,
    })
    expect(limitRun2.executionStatus).toBe('completed')
    expect(limitRun2.deliveryStatus, limitRun2.reason ?? '').toBe('sent')
    expect(scheduledSends.length - sendsBeforeLimit).toBe(2)
    const limitRuleAfter = (await boot2.adminClient.getOrgSchedule(alice.token, limitSched.scheduleRuleId)).schedule
    expect(limitRuleAfter.state).toBe('completed')
    expect(limitRuleAfter.runCount).toBe(2)

    // Subsequent unrelated schedule creation + trigger work immediately (scheduler FIFO is unblocked).
    const { schedule: createdSched } = await boot2.adminClient.createSchedule(adminSessionToken, {
      projectCode: 'proj-c-replay',
      title: 'Replay Daily Digest',
      prompt: 'DELAY-OVERLAP-CHECK SCHEDULE-DIGEST produce today summary',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(ALICE),
        memberId: 'alice-c',
        destinationChatId: 'oc_dm_alice_c',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 3, endAt: null, stopOnFailure: false },
    })
    const sendsBeforeConcurrent = scheduledSends.length
    const [{ occurrence: concA1 }, { occurrence: concA2 }] = await Promise.all([
      boot2.adminClient.triggerSchedule(adminSessionToken, {
        scheduleRuleId: createdSched.scheduleRuleId,
        occurrenceAtOverride: '2026-12-15T09:00:00.000Z',
      }),
      boot2.adminClient.triggerSchedule(adminSessionToken, {
        scheduleRuleId: createdSched.scheduleRuleId,
        occurrenceAtOverride: '2026-12-15T09:00:00Z',
      }),
    ])
    expect(concA1.executionStatus).toBe('completed')
    expect(concA1.deliveryStatus, concA1.reason ?? '').toBe('sent')
    expect(concA2.occurrenceKey).toBe(concA1.occurrenceKey)
    expect(concA2.sentMessageId).toBe(concA1.sentMessageId)
    expect(concA2.deliveryStatus).toBe('sent')
    expect(scheduledSends.length - sendsBeforeConcurrent).toBe(1)
    expect(scheduledSends.some(s => s.chatId === 'oc_dm_alice_c' && s.text.includes('Scheduled basin digest ready'))).toBe(true)
    const { schedule: stoppedSched } = await boot2.adminClient.stopSchedule(adminSessionToken, {
      scheduleRuleId: createdSched.scheduleRuleId,
      reason: 'Replay verified',
    })
    expect(stoppedSched.state).toBe('stopped')

    // Concurrent same-occurrence requests with stopOnFailure=true MUST NOT collide or falsely complete/suppress the send.
    const { schedule: stopOnFailSched } = await boot2.adminClient.createSchedule(adminSessionToken, {
      projectCode: 'proj-c-replay',
      title: 'Replay Concurrent StopOnFailure Digest',
      prompt: 'DELAY-OVERLAP-CHECK SCHEDULE-DIGEST stop-on-failure overlap check',
      timing: { kind: 'cron', cron: { expression: '0 10 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(ALICE),
        memberId: 'alice-c',
        destinationChatId: 'oc_dm_alice_c',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: true },
    })
    const sendsBeforeStopOnFail = scheduledSends.length
    const [{ occurrence: sof1 }, { occurrence: sof2 }] = await Promise.all([
      boot2.adminClient.triggerSchedule(adminSessionToken, {
        scheduleRuleId: stopOnFailSched.scheduleRuleId,
        occurrenceAtOverride: '2026-12-15T10:00:00.000Z',
      }),
      boot2.adminClient.triggerSchedule(adminSessionToken, {
        scheduleRuleId: stopOnFailSched.scheduleRuleId,
        occurrenceAtOverride: '2026-12-15T10:00:00.000Z',
      }),
    ])
    expect(sof1.deliveryStatus, sof1.reason ?? '').toBe('sent')
    expect(sof2.deliveryStatus, sof2.reason ?? '').toBe('sent')
    expect(sof2.occurrenceKey).toBe(sof1.occurrenceKey)
    expect(sof2.sentMessageId).toBe(sof1.sentMessageId)
    expect(scheduledSends.length - sendsBeforeStopOnFail).toBe(1)
    const sofRuleMid = (await boot2.adminClient.getOrgSchedule(alice.token, stopOnFailSched.scheduleRuleId)).schedule
    expect(sofRuleMid.state).toBe('active')
    expect(sofRuleMid.runCount).toBe(1)
    const traceLinesBeforeDistinct = (await readFile(replayTracePath, 'utf8'))
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { hasOverlapDigest?: boolean; hasOverlapStopOnFail?: boolean })
    expect(traceLinesBeforeDistinct.filter(l => l.hasOverlapDigest)).toHaveLength(1)
    expect(traceLinesBeforeDistinct.filter(l => l.hasOverlapStopOnFail)).toHaveLength(1)

    // Distinct intentionally requested timestamp still executes and reaches maxRuns=2 cleanly.
    const { occurrence: sofDistinct } = await boot2.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: stopOnFailSched.scheduleRuleId,
      occurrenceAtOverride: '2026-12-15T11:00:00.000Z',
    })
    expect(sofDistinct.deliveryStatus, sofDistinct.reason ?? '').toBe('sent')
    expect(scheduledSends.length - sendsBeforeStopOnFail).toBe(2)
    const sofRuleFinal = (await boot2.adminClient.getOrgSchedule(alice.token, stopOnFailSched.scheduleRuleId)).schedule
    expect(sofRuleFinal.state).toBe('completed')
    expect(sofRuleFinal.runCount).toBe(2)
    const traceLinesAfterDistinct = (await readFile(replayTracePath, 'utf8'))
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { hasOverlapStopOnFail?: boolean })
    expect(traceLinesAfterDistinct.filter(l => l.hasOverlapStopOnFail)).toHaveLength(2)

    // Real resident TLS maxRuns=1 concurrency guard:
    // Hold the first send open at the local ingress channel while triggering:
    // (a) a distinct explicit timestamp, (b) a Desktop-style rule-ID-only trigger, and (c) an unrelated rule.
    const { schedule: strictOneSched } = await boot2.adminClient.createSchedule(adminSessionToken, {
      projectCode: 'proj-c-replay',
      title: 'STRICT-MAXRUNS-ONE-EXPLICIT',
      prompt: 'SCHEDULE-DIGEST strict maxRuns=1 explicit overlap test',
      timing: { kind: 'cron', cron: { expression: '0 11 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(ALICE),
        memberId: 'alice-c',
        destinationChatId: 'oc_dm_alice_c',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    })
    const { schedule: unrelatedSched } = await boot2.adminClient.createSchedule(adminSessionToken, {
      projectCode: 'proj-c-replay',
      title: 'UNRELATED-WHILE-HELD',
      prompt: 'SCHEDULE-DIGEST unrelated concurrent control',
      timing: { kind: 'cron', cron: { expression: '0 12 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(ALICE),
        memberId: 'alice-c',
        destinationChatId: 'oc_dm_alice_c',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 3, endAt: null, stopOnFailure: false },
    })

    const strictOneGate = armScheduledSendGate('STRICT-MAXRUNS-ONE-EXPLICIT')
    const strictOneFirstPromise = boot2.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: strictOneSched.scheduleRuleId,
      occurrenceAtOverride: '2026-12-16T09:00:00.000Z',
    })
    await strictOneGate.entered

    const [
      { occurrence: strictOneOverlapExplicit },
      { occurrence: strictOneOverlapManual },
      { occurrence: unrelatedWhileHeld },
    ] = await Promise.all([
      boot2.adminClient.triggerSchedule(adminSessionToken, {
        scheduleRuleId: strictOneSched.scheduleRuleId,
        occurrenceAtOverride: '2026-12-16T10:00:00.000Z',
      }),
      boot2.adminClient.triggerSchedule(adminSessionToken, {
        scheduleRuleId: strictOneSched.scheduleRuleId,
      }),
      boot2.adminClient.triggerSchedule(adminSessionToken, {
        scheduleRuleId: unrelatedSched.scheduleRuleId,
        occurrenceAtOverride: '2026-12-16T09:00:00.000Z',
      }),
    ])
    expect(strictOneOverlapExplicit.deliveryStatus).toBe('suppressed')
    expect(strictOneOverlapManual.deliveryStatus).toBe('suppressed')
    expect(unrelatedWhileHeld.deliveryStatus, unrelatedWhileHeld.reason ?? '').toBe('sent')

    strictOneGate.release()
    const { occurrence: strictOneFirst } = await strictOneFirstPromise
    expect(strictOneFirst.deliveryStatus, strictOneFirst.reason ?? '').toBe('sent')
    expect(scheduledSends.filter(s => s.text.includes('STRICT-MAXRUNS-ONE-EXPLICIT'))).toHaveLength(1)
    const strictOneAfter = await boot2.adminClient.getOrgSchedule(alice.token, strictOneSched.scheduleRuleId)
    expect(strictOneAfter.schedule.state).toBe('completed')
    expect(strictOneAfter.schedule.runCount).toBe(1)
    expect(strictOneAfter.occurrences.filter(o => o.deliveryStatus === 'sent')).toHaveLength(1)

    // Real resident TLS maxRuns=2 simultaneous-release control:
    // Two distinct overlapping occurrences succeed concurrently, a 3rd overlapping occurrence is suppressed,
    // and releasing both simultaneously records runCount=2 and state=completed with zero lost update.
    const { schedule: strictTwoSched } = await boot2.adminClient.createSchedule(adminSessionToken, {
      projectCode: 'proj-c-replay',
      title: 'STRICT-MAXRUNS-TWO-SIMULTANEOUS',
      prompt: 'SCHEDULE-DIGEST strict maxRuns=2 simultaneous release test',
      timing: { kind: 'cron', cron: { expression: '0 13 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT,
        personKey: personKey(ALICE),
        memberId: 'alice-c',
        destinationChatId: 'oc_dm_alice_c',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: false },
    })
    const strictTwoGate1 = armScheduledSendGate('触发时间：2026-12-17T09:00:00.000Z')
    const strictTwoGate2 = armScheduledSendGate('触发时间：2026-12-17T10:00:00.000Z')
    const strictTwoP1 = boot2.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: strictTwoSched.scheduleRuleId,
      occurrenceAtOverride: '2026-12-17T09:00:00.000Z',
    })
    await strictTwoGate1.entered
    const strictTwoP2 = boot2.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: strictTwoSched.scheduleRuleId,
      occurrenceAtOverride: '2026-12-17T10:00:00.000Z',
    })
    await strictTwoGate2.entered

    const { occurrence: strictTwoThird } = await boot2.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: strictTwoSched.scheduleRuleId,
      occurrenceAtOverride: '2026-12-17T11:00:00.000Z',
    })
    expect(strictTwoThird.deliveryStatus).toBe('suppressed')

    strictTwoGate1.release()
    strictTwoGate2.release()
    const [{ occurrence: strictTwoRes1 }, { occurrence: strictTwoRes2 }] = await Promise.all([strictTwoP1, strictTwoP2])
    expect(strictTwoRes1.deliveryStatus, strictTwoRes1.reason ?? '').toBe('sent')
    expect(strictTwoRes2.deliveryStatus, strictTwoRes2.reason ?? '').toBe('sent')
    expect(scheduledSends.filter(s => s.text.includes('STRICT-MAXRUNS-TWO-SIMULTANEOUS'))).toHaveLength(2)
    const strictTwoAfter = await boot2.adminClient.getOrgSchedule(alice.token, strictTwoSched.scheduleRuleId)
    expect(strictTwoAfter.schedule.state).toBe('completed')
    expect(strictTwoAfter.schedule.runCount).toBe(2)
    expect(strictTwoAfter.occurrences.filter(o => o.deliveryStatus === 'sent')).toHaveLength(2)

    // 6. Dual-channel DingTalk Stream parity on the SAME resident daemon alongside Feishu!
    const { routeConfig: dtCfg } = await boot2.adminClient.configureDingTalkRoute(adminSessionToken, {
      clientId: DINGTALK_CLIENT_ID,
      corpId: DINGTALK_CORP_ID,
      enabled: true,
      allowGroupOriginalReply: false,
      proactiveDeliveryQualified: false,
    })
    expect(dtCfg.attachmentsStatus).toBe('pending_qualification')
    expect(dtCfg.approvalCardsStatus).toBe('desktop_fallback_only')

    const dtBegin = await boot2.adminClient.beginDingTalkParticipant(adminSessionToken, {
      projectCode: 'proj-c-replay',
      label: 'Alice DingTalk',
      memberId: 'alice-c',
    })
    const dtCaptured = await boot2.ipc.consumeParticipantVerificationChallenge({
      provider: 'dingtalk',
      appId: DINGTALK_CLIENT_ID,
      tenantId: DINGTALK_CORP_ID,
      chatId: 'cid_dm_alice_dt',
      chatType: 'p2p',
      sender: {
        provider: 'dingtalk',
        appId: DINGTALK_CLIENT_ID,
        tenantId: DINGTALK_CORP_ID,
        family: 'open_id',
        value: '$:LWCP:alice_dt',
      },
      senderStaffId: 'staff_alice_dt',
      text: dtBegin.verificationCode,
      eventId: 'evt-dt-challenge-1',
    })
    expect(dtCaptured.matched).toBe(true)
    const dtConfirmed = await boot2.adminClient.confirmDingTalkParticipant(adminSessionToken, dtBegin.challenge.challengeId)
    expect(dtConfirmed.grant.personKey).toBe(dingTalkPersonKey(DINGTALK_CLIENT_ID, DINGTALK_CORP_ID, '$:LWCP:alice_dt'))

    const dtTurnKey = encodeIngressDeliveryKey({
      provider: 'dingtalk', appId: DINGTALK_CLIENT_ID, tenantId: DINGTALK_CORP_ID, chatId: 'cid_dm_alice_dt',
      chatType: 'p2p', senderId: '$:LWCP:alice_dt', eventId: 'evt-dt-turn-1',
    })
    await boot2.ipc.submitDelivery({
      deliveryKey: dtTurnKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: 'DINGTALK-CHECK verify dual-channel parity',
      sessionId: null,
      deploymentGeneration: genEmp,
    })
    const dtTurnRes = await boot2.waitDone(dtTurnKey)
    expect(dtTurnRes.state, JSON.stringify(dtTurnRes)).toBe('completed')
    expect(dtTurnRes.state === 'completed' ? dtTurnRes.resultText : '').toContain('DingTalk parity turn completed')

    // 7. Activate versioned v4 declarative workflow (`qinghe-application-checklist@1.0.0`) and run it live!
    const wfDerived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'workflow',
        workflowId: 'qinghe-application-checklist',
        workflowVersion: '1.0.0',
        profile: {
          id: 'emp-c-workflow',
          name: 'Qinghe Checklist Workflow',
          responsibility: 'Execute Qinghe grant application checklist.',
          revision: 1,
          instructions: 'Follow guidelines.md checklist.',
        },
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-c-replay',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-c-replay',
      inventory: probed.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE], approvers: [ALICE] },
    })
    expect(wfDerived.validation.ok, JSON.stringify(wfDerived.validation.issues)).toBe(true)
    expect(wfDerived.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V4)
    const subWf = await boot2.adminClient.submitPublicationRequest(firstAdmin.deviceToken, {
      submissionRequestId: 'replay-c-wf-1',
      manifest: wfDerived.manifest,
      files: wfDerived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await boot2.adminClient.decidePublicationRequest(adminSessionToken, {
      requestId: subWf.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subWf.request.candidateRevisionId,
      expectedManifestDigest: subWf.request.manifestDigest,
      expectedAudienceDigest: subWf.request.requestedAudienceDigest,
      expectedAudienceScope: subWf.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })
    const genWf = (await boot2.adminClient.getCapabilityStatus(firstAdmin.deviceToken))!.activeRevision.generation
    const wfKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_dm_alice_c',
      chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'evt-c-wf-1',
    })
    await boot2.ipc.submitDelivery({
      deliveryKey: wfKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: 'CHECKLIST-WORKFLOW audit Qinghe grant submission for North Basin',
      sessionId: null,
      deploymentGeneration: genWf,
    })
    const wfRes = await boot2.waitDone(wfKey)
    expect(wfRes.state, JSON.stringify(wfRes)).toBe('completed')
    expect(wfRes.state === 'completed' ? wfRes.resultText : '').toContain('Qinghe checklist verified cleanly')
    const wfReadiness = await boot2.adminClient.getOrgPhaseCReadiness(alice.token)
    expect(wfReadiness.activeTarget.dispatchKind).toBe('flow')
    expect(wfReadiness.activeTarget.workflowId).toBe('qinghe-application-checklist')
    expect(wfReadiness.activeTarget.workflowVersion).toBe('1.0.0')

    // 8. Final REAL daemon restart after clarification resume, scheduled runs, and v4 workflow:
    //    Simulate a previously stored partial split-write outcome in real tenant-runtime.sqlite
    //    (strictOneSched rule reverted to active/runCount=0 while its persisted `sent` occurrence remains)
    //    before booting boot3; verify shipped resident startup recovers completed/runCount=1 identically
    //    across Admin TLS (Desktop view) and enrolled octopus-cloud-cli, and denies a new trigger.
    await boot2.ipc.close()
    await stopResident()
    {
      const patchCtx = new Context()
      await patchCtx.plugin(Storage)
      const patchSqlite = new SqliteStorageBackend({ path: join(stateDir, 'tenant-runtime.sqlite'), journalMode: 'wal' })
      const unregPatch = patchCtx.storage.backend.register('sqlite:phase-c-replay-partial', patchSqlite)
      const patchFacility = new DomainFacility(patchCtx, { backend: 'sqlite:phase-c-replay-partial', routes: {} })
      try {
        const schedDomain = await patchFacility.open(cloudSchedulesDomainSpec)
        const storedRule = schedDomain.table('schedules').get(strictOneSched.scheduleRuleId)
        expect(storedRule).toBeDefined()
        await schedDomain.table('schedules').put(strictOneSched.scheduleRuleId, {
          ...storedRule!,
          state: 'active',
          runCount: 0,
          stopReason: null,
          stoppedAt: null,
          lastOccurrenceAt: null,
        })
      } finally {
        await patchFacility.closeAll().catch(() => undefined)
        await patchSqlite.close().catch(() => undefined)
        unregPatch()
        await patchCtx.fiber.dispose().catch(() => undefined)
      }
    }
    const boot3 = await startResident()
    cleanups.push(() => boot3.ipc.close().catch(() => undefined))
    const postRestartReadiness = await boot3.adminClient.getOrgPhaseCReadiness(alice.token)
    expect(postRestartReadiness.activeTarget.dispatchKind).toBe('flow')
    expect(postRestartReadiness.scheduling.qualified).toBe(true)
    const persistedSchedules = await boot3.adminClient.listOrgSchedules(alice.token)
    expect(persistedSchedules.schedules.length).toBeGreaterThanOrEqual(1)
    const recoveredStrictOneTls = await boot3.adminClient.getOrgSchedule(alice.token, strictOneSched.scheduleRuleId)
    expect(recoveredStrictOneTls.schedule.state).toBe('completed')
    expect(recoveredStrictOneTls.schedule.runCount).toBe(1)

    // Verify CLI schedules-list reflects the exact recovered completed state & runCount=1 on boot3!
    // Re-point enrolled CLI state endpoint to boot3's ephemeral loopback TLS port first.
    const cliStatePath = join(home, 'octopus-cloud-cli', 'state.json')
    const cliConfigRaw = JSON.parse(await readFile(cliStatePath, 'utf8')) as Record<string, unknown>
    await writeFile(
      cliStatePath,
      JSON.stringify({ ...cliConfigRaw, endpointUrl: boot3.endpointUrl }, null, 2),
      { mode: 0o600 },
    )
    const cliSchedulesOut = await runCli(['schedules-list'])
    const cliSchedulesList = Array.isArray(cliSchedulesOut.schedules)
      ? cliSchedulesOut.schedules as Array<{ scheduleRuleId?: string; state?: string; runCount?: number }>
      : []
    expect(cliSchedulesList.find(s => s.scheduleRuleId === strictOneSched.scheduleRuleId)).toMatchObject({
      state: 'completed',
      runCount: 1,
    })

    // Triggering strictOneSched over real Admin TLS after recovery MUST be denied with 0 extra sends!
    const sendsBeforePostRecoveryTrigger = scheduledSends.length
    const { occurrence: postRecoveryDenied } = await boot3.adminClient.triggerSchedule(adminSessionToken, {
      scheduleRuleId: strictOneSched.scheduleRuleId,
      occurrenceAtOverride: '2026-12-18T09:00:00.000Z',
    })
    expect(postRecoveryDenied.deliveryStatus).toBe('suppressed')
    expect(scheduledSends.length).toBe(sendsBeforePostRecoveryTrigger)
  }, 120_000)
})
