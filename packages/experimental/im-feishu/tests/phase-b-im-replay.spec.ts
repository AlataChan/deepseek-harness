/**
 * Keyless model-visible Phase B IM replay through the real `dsh --profile tenant-a-resident`
 * daemon and `dsh --profile octopus-cloud-cli` subprocess.
 *
 * Verifies end-to-end without live model keys or network access:
 * 1. Real resident profile advertises `project_material_search` and `save_task_deliverable`.
 * 2. Revisions without `enableProjectMaterialTools` keep exact Phase A model-visible tools
 *    (zero Phase B tool leakage).
 * 3. Revisions with `enableProjectMaterialTools: true` expose `project_material_search` and
 *    `save_task_deliverable` in Session `request/header` events.
 * 4. Real IPC chunked inbound PDF attachment transfer -> confined worker parsing -> model prompt
 *    + live `project_material_search` citation + `save_task_deliverable` immutable v1 artifact.
 * 5. Private delivery settlement gate (`ipc.settleResult`), two-identity isolation (Alice vs Dave),
 *    real `dsh --profile octopus-cloud-cli` chunked digest-verified artifact download, and local
 *    `CLI_ROLE_RESTRICTED` rejection of project-publication approval/reconcile verbs.
 */

import { execFile as execFileCb, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  AdminControlIpcClient,
  IngressDeploymentRouteStore,
  IngressRouteIpcServer,
  RemoteResidentAdminClient,
  TenantIpcClient,
  buildAttachmentChunks,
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

const APP_ID = 'cli_phase_b_replay'
const FEISHU_TENANT = 'org_phase_b_replay'

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_alice_b_replay',
}

const DAVE: VerifiedPerson = {
  provider: 'feishu',
  appId: APP_ID,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_dave_b_replay',
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.().catch(() => undefined)
  }
})

function buildSyntheticPdf(text: string): Buffer {
  const compressed = deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, 'utf8'))
  const header = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1')
  const footer = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')
  return Buffer.concat([header, compressed, footer])
}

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

describe('Phase B keyless IM replay over real dsh resident and octopus-cloud-cli profiles', () => {
  it('replays project_material_search, confined PDF attachment parsing, save_task_deliverable, two-identity isolation, and authenticated CLI download', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-b-replay-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const osHome = join(root, 'os-home')
    const stateDir = join(root, 'state')
    const cwdDir = join(root, 'workspace')
    const sessionsDir = join(root, 'sessions')
    const ws = join(root, 'employee-ws')
    const cliDownloadDir = join(root, 'cli-downloads')
    const socketPath = join(root, 'tenant.sock')
    const addrPath = join(root, 'admin-addr.json')
    const replayTracePath = join(root, 'replay-trace.jsonl')
    for (const dir of [home, osHome, stateDir, cwdDir, sessionsDir, ws, cliDownloadDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
    }

    await writeFile(
      join(ws, 'guidelines.md'),
      '# River Field Manual\nApproved public pH benchmark is 7.0-7.8 for all wetland stations.\nCite exact snapshot files.\n',
      'utf8',
    )
    await writeFile(
      join(ws, 'private-donors.md'),
      '# Private Donors\nConfidential donor budget code DONOR-PRIVATE-404.\n',
      'utf8',
    )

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
      organizationName: 'Phase B Replay Org',
      firstAdmin: {
        memberId: 'admin-b',
        displayName: 'Admin B',
        sshPrincipal: 'admin-b@host',
        authorizedProjects: ['proj-b-replay'],
      },
      hostActor: 'it-root',
    })

    const routeSocketPath = join(root, 'ingress-route.sock')
    const routeCtx = new Context()
    await routeCtx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = routeCtx.storage.backend.register('sqlite:phase-b-replay-route', routeSqlite)
    const routeFacility = new DomainFacility(routeCtx, { backend: 'sqlite:phase-b-replay-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    routeStore.setDmBindingHooks({
      activateParticipantDmBinding: async cmd => ({
        status: 'activated',
        bindingKey: `${cmd.appId}:${cmd.dmChatId}:${cmd.senderId}`,
      }),
      revokeParticipantDmBinding: async () => ({ revoked: true }),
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

    // Scripted keyless LLM fixture driving project_material_search + save_task_deliverable.
    const llmModuleUrl = import.meta.resolve('@deepseek-ai/dsh-llm')
    const fixturePluginPath = join(root, 'phase-b-replay-fixture.mjs')
    await writeFile(fixturePluginPath, `
import { appendFileSync, writeFileSync } from 'node:fs'
import { LlmAdapter, ToolCallId } from ${JSON.stringify(llmModuleUrl)}

export const name = 'phase-b-replay-fixture'
export const inject = ['llm']

class PhaseBReplayAdapter extends LlmAdapter {
  async *stream(config) {
    const toolNames = (config.tools ?? []).map(t => t.name).sort()
    const userText = config.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      .join('\\n')
    const turn = config.messages.filter(m => m.role === 'assistant').length
    appendFileSync(config.tracePath, JSON.stringify({ turn, toolNames, hasPdfExtract: userText.includes('Station North pH 7.42') }) + '\\n')

    const hasMaterialSearch = toolNames.includes('project_material_search')
    const hasDeliverable = toolNames.includes('save_task_deliverable')

    if (turn === 0 && hasMaterialSearch && hasDeliverable && userText.includes('Prepare water brief')) {
      const searchId = ToolCallId('call_phase_b_search')
      const searchArgs = JSON.stringify({ query: 'pH benchmark' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: searchId, name: 'project_material_search', argumentsDelta: searchArgs }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: searchId, name: 'project_material_search', arguments: searchArgs } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    if (turn === 1 && hasDeliverable && userText.includes('Prepare water brief')) {
      const saveId = ToolCallId('call_phase_b_save')
      const saveArgs = JSON.stringify({
        fileName: 'water-brief.md',
        kind: 'report',
        title: 'Water Quality Brief',
        content: '# Water Quality Brief\\nStation North reading 7.42 falls within guidelines.md 7.0-7.8 pH benchmark.\\n',
        sourceRefs: ['guidelines.md'],
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: saveId, name: 'save_task_deliverable', argumentsDelta: saveArgs }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: saveId, name: 'save_task_deliverable', arguments: saveArgs } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const reply = hasMaterialSearch
      ? 'Completed Water Quality Brief citing guidelines.md and saved water-brief.md v1.'
      : 'Control revision handled without Phase B material tools.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx, config) {
  const adapter = new PhaseBReplayAdapter()
  const origStream = adapter.stream.bind(adapter)
  adapter.stream = (req) => origStream({ ...req, tracePath: config.replayTracePath })
  ctx.llm.registerAdapter(['deepseek-official'], adapter)
  ctx.inject(['imAdminTlsAddress', 'imCloudDeployment'], (inner) => {
    writeFileSync(config.addrPath, JSON.stringify(inner.imAdminTlsAddress), { mode: 0o600 })
  })
}
`, { mode: 0o600 })

    const adminControlSocketPath = join(root, 'admin-control.sock')
    const replayPatchPath = join(root, 'replay-b.patch.yml')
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
            organizationName: 'Phase B Replay Org',
            adminControlSocketPath,
            authorizedProjects: ['proj-b-replay'],
            provisionedModelCredentialRefs: ['cred-b-replay'],
            ingressRouteSocketPath: routeSocketPath,
          },
        },
      },
      {
        insert: [
          {
            id: 'phase-b-replay-fixture',
            name: fixturePluginPath,
            config: { addrPath, replayTracePath },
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

    // 1. Real resident profile reports Phase B project material + deliverable tools installed.
    const probed = await adminClient.probeCapabilities()
    expect(probed.capabilities.installedTools).toEqual(
      expect.arrayContaining(['ask_user_question', 'read', 'write', 'edit', 'project_material_search', 'save_task_deliverable']),
    )

    // 2. Enroll first admin, Alice (owner), and Dave (peer) + verify Alice's 1:1 Feishu participant grant.
    const controlClient = new AdminControlIpcClient(adminControlSocketPath, 'tenant-a')
    const adminKeys = generateDeviceKeyPair()
    const begin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-b',
      deviceLabel: 'Admin Desktop',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-a',
      challengeId: begin.challengeId,
      nonce: begin.nonce,
      memberId: 'admin-b',
      deviceId: begin.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-b@host',
      sshKeyKind: 'admin_personal',
    })
    const firstAdmin = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: begin.enrollmentId,
      challengeId: begin.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, begin.proofChallenge),
    })

    const enrollMember = async (memberId: string, displayName: string, person: VerifiedPerson) => {
      const invite = await adminClient.createInvitation(firstAdmin.adminSession.sessionToken, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: ['proj-b-replay'],
        intendedFeishuPerson: person,
      })
      const kp = generateDeviceKeyPair()
      const claimed = await adminClient.claimInvitation({
        inviteCode: invite.inviteCode,
        deviceLabel: `${memberId}-device`,
        publicKeyPem: kp.publicKeyPem,
      })
      await adminClient.confirmMemberEnrollment(firstAdmin.adminSession.sessionToken, {
        enrollmentId: claimed.enrollmentId,
        verificationCode: claimed.verificationCode,
      })
      const done = await adminClient.completeMemberEnrollment({
        enrollmentId: claimed.enrollmentId,
        signatureBase64: signDeviceProof(kp.privateKeyPem, claimed.proofChallenge),
      })
      return { deviceToken: done.deviceToken, inviteCode: invite.inviteCode }
    }

    const alice = await enrollMember('alice-b', 'Alice B', ALICE)
    const dave = await enrollMember('dave-b', 'Dave B', DAVE)

    // Connect TenantIpcClient so we can complete Alice's & Dave's 1:1 Feishu participant verifications and dispatch deliveries!
    const ipc = new TenantIpcClient({
      socketPath,
      ingressId: 'replay-b-ingress',
      targetTenantId: 'tenant-a',
      workspaceId: 'workspace-a',
    })
    await ipc.connect()
    cleanups.push(() => ipc.close().catch(() => undefined))

    const grantFeishuDm = async (memberId: string, label: string, person: VerifiedPerson, dmChatId: string) => {
      const pBegin = await adminClient.beginParticipantVerification(firstAdmin.adminSession.sessionToken, {
        appId: APP_ID,
        projectCode: 'proj-b-replay',
        label,
        memberId,
      })
      const consumed = await ipc.consumeParticipantVerificationChallenge({
        appId: APP_ID,
        tenantId: FEISHU_TENANT,
        chatId: dmChatId,
        chatType: 'p2p',
        sender: person,
        text: pBegin.code,
        eventId: `evt_verify_${memberId}`,
      })
      expect(consumed.matched).toBe(true)
      await adminClient.confirmParticipantGrant(firstAdmin.adminSession.sessionToken, {
        challengeId: pBegin.challenge.challengeId,
      })
    }
    await grantFeishuDm('alice-b', 'Alice B', ALICE, 'oc_dm_alice_b')
    await grantFeishuDm('dave-b', 'Dave B', DAVE, 'oc_dm_dave_b')

    const waitDone = async (deliveryKey: string) => {
      for (let i = 0; i < 120; i++) {
        const res = await ipc.getDelivery(deliveryKey)
        if (res.reconciliation.state !== 'admitted') return res.reconciliation
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error(`Timed out waiting for ${deliveryKey}`)
    }

    // 3. Control revision WITHOUT enableProjectMaterialTools -> exact Phase A tool list (NO Phase B tools).
    const controlDerived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-b-replay',
          name: 'River Replay Employee',
          responsibility: 'Handle river guidelines and deliverables.',
          revision: 1,
          instructions: 'Cite approved files.',
        },
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-b-replay',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md', 'private-donors.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-b-replay',
      inventory: probed.capabilities,
      enableProjectMaterialTools: false,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE, DAVE], approvers: [ALICE] },
    })
    const subCtrl = await adminClient.submitPublicationRequest(firstAdmin.deviceToken, {
      submissionRequestId: 'replay-b-sub-ctrl',
      manifest: controlDerived.manifest,
      files: controlDerived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await adminClient.decidePublicationRequest(firstAdmin.adminSession.sessionToken, {
      requestId: subCtrl.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subCtrl.request.candidateRevisionId,
      expectedManifestDigest: subCtrl.request.manifestDigest,
      expectedAudienceDigest: subCtrl.request.requestedAudienceDigest,
      expectedAudienceScope: subCtrl.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })
    const genCtrl = (await adminClient.getCapabilityStatus(firstAdmin.deviceToken))!.activeRevision.generation

    const ctrlKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_dm_alice_b',
      chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'evt-ctrl-1',
    })
    await ipc.submitDelivery({
      deliveryKey: ctrlKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: 'Control check',
      sessionId: null,
      deploymentGeneration: genCtrl,
    })
    const ctrlRes = await waitDone(ctrlKey)
    expect(ctrlRes.state).toBe('completed')

    // 4. Phase B revision WITH enableProjectMaterialTools: true -> real IPC chunked PDF attachment + search + deliverable!
    const phaseBDerived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-b-replay',
          name: 'River Replay Employee',
          responsibility: 'Handle river guidelines and deliverables.',
          revision: 2,
          instructions: 'Cite approved files and produce reports.',
        },
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-b-replay',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md', 'private-donors.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-b-replay',
      inventory: probed.capabilities,
      enableProjectMaterialTools: true,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE, DAVE], approvers: [ALICE] },
    })
    const subB = await adminClient.submitPublicationRequest(firstAdmin.deviceToken, {
      submissionRequestId: 'replay-b-sub-2',
      manifest: phaseBDerived.manifest,
      files: phaseBDerived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await adminClient.decidePublicationRequest(firstAdmin.adminSession.sessionToken, {
      requestId: subB.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subB.request.candidateRevisionId,
      expectedManifestDigest: subB.request.manifestDigest,
      expectedAudienceDigest: subB.request.requestedAudienceDigest,
      expectedAudienceScope: subB.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })
    const genB = (await adminClient.getCapabilityStatus(firstAdmin.deviceToken))!.activeRevision.generation

    const phaseBKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: APP_ID, tenantId: FEISHU_TENANT, chatId: 'oc_dm_alice_b',
      chatType: 'p2p', senderFamily: 'open_id', senderId: ALICE.value, eventId: 'evt-phase-b-1',
    })
    const pdfBytes = buildSyntheticPdf('Station North pH 7.42 measured on 2026-12-14')
    const builtChunks = buildAttachmentChunks({
      deliveryKey: phaseBKey,
      attachmentId: 'att-replay-pdf-1',
      fileName: 'station-north.pdf',
      declaredKind: 'pdf',
      declaredMimeType: 'application/pdf',
      rawBytes: pdfBytes,
      maxChunkBytes: 512,
      maxAttachmentBytes: 5 * 1024 * 1024,
    })
    let lastAck: { complete: boolean; sha256: string } | undefined
    for (const chunk of builtChunks.chunks) {
      lastAck = await ipc.stageAttachmentChunk(chunk)
    }
    expect(lastAck?.complete).toBe(true)
    expect(lastAck?.sha256).toBe(builtChunks.ref.sha256)
    await ipc.submitDelivery({
      deliveryKey: phaseBKey,
      requestId: randomUUID(),
      operatorId: 'operator-feishu-a',
      prompt: 'Prepare water brief from the attached PDF and approved guidelines.',
      sessionId: null,
      deploymentGeneration: genB,
      attachments: [builtChunks.ref],
    })
    const phaseBRes = await waitDone(phaseBKey)
    expect(phaseBRes.state).toBe('completed')
    expect(phaseBRes.state === 'completed' ? phaseBRes.resultText : '').toContain('water-brief.md')

    // Verify scripted adapter observed the confined-worker-parsed PDF text in the prompt!
    const traceLines = (await readFile(replayTracePath, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as {
      turn: number
      toolNames: string[]
      hasPdfExtract: boolean
    })
    expect(traceLines.some(t => t.hasPdfExtract && t.toolNames.includes('project_material_search') && t.toolNames.includes('save_task_deliverable'))).toBe(true)

    // 5. Inspect real persisted Session JSONL logs to verify exact model-visible tool sets and durable tool results!
    const sessionFiles = await listJsonlFiles(sessionsDir)
    expect(sessionFiles.length).toBe(2)
    let sawControlTools: string[] | undefined
    let sawPhaseBTools: string[] | undefined
    let sawSearchResult = false
    let sawDeliverableResult = false
    for (const file of sessionFiles) {
      const events = parseSessionLog(await readFile(file, 'utf8'))
      const header = events.find(e => e.type === 'request/header')
      const toolNames = header?.type === 'request/header'
        ? (header.data.header.tools ?? []).map(t => t.name).sort()
        : []
      const serialized = JSON.stringify(events)
      if (serialized.includes('Control check')) {
        sawControlTools = toolNames
      } else {
        sawPhaseBTools = toolNames
        if (serialized.includes('guidelines.md#L1-L3') || serialized.includes('guidelines.md#L')) sawSearchResult = true
        if (serialized.includes('water-brief.md') && serialized.includes('versionLabel') && serialized.includes('artifactId')) {
          sawDeliverableResult = true
        }
      }
    }
    expect(sawControlTools).toEqual(['ask_user_question', 'edit', 'read', 'write'])
    expect(sawPhaseBTools).toEqual(['ask_user_question', 'edit', 'project_material_search', 'read', 'save_task_deliverable', 'write'])
    expect(sawSearchResult).toBe(true)
    expect(sawDeliverableResult).toBe(true)

    // 6. Verify private delivery gate & two-identity isolation over HTTPS, then download via real `octopus-cloud-cli`!
    // Before ipc.settleResult confirms private DM delivery, private resultText and artifacts stay HELD!
    const alicePendingTasks = await adminClient.listCloudTasks(alice.deviceToken, { projectCode: 'proj-b-replay' })
    const pendingBriefTask = alicePendingTasks.find(t => t.deliveryKey === phaseBKey)
    expect(pendingBriefTask).toBeDefined()
    expect(pendingBriefTask!.deliveryStatus).toBe('pending')
    expect(pendingBriefTask!.resultText).toBeNull()
    expect(pendingBriefTask!.artifacts).toHaveLength(0)
    expect(pendingBriefTask!.attachments).toHaveLength(1)
    expect(pendingBriefTask!.attachments[0]?.status).toBe('parsed')
    expect(pendingBriefTask!.attachments[0]?.verifiedKind).toBe('pdf')

    // Settle private delivery over real IPC!
    await ipc.settleResult({
      deliveryKey: phaseBKey,
      outcome: 'confirmed',
      messageId: 'om_dm_replay_confirmed_1',
    })

    // After settlement, Alice sees resultText and the immutable v1 artifact!
    const aliceTasks = await adminClient.listCloudTasks(alice.deviceToken, { projectCode: 'proj-b-replay' })
    const briefTask = aliceTasks.find(t => t.deliveryKey === phaseBKey)
    expect(briefTask).toBeDefined()
    expect(briefTask!.deliveryStatus).toBe('sent')
    expect(briefTask!.resultText).toContain('water-brief.md')
    const briefArt = briefTask!.artifacts.find(a => a.fileName === 'water-brief.md')
    expect(briefArt).toBeDefined()
    expect(briefArt!.version).toBe(1)

    // Dave (second identity in same project) sees ZERO tasks and gets 403 ACCESS_DENIED on exact artifactId!
    expect(await adminClient.listCloudTasks(dave.deviceToken, { projectCode: 'proj-b-replay' })).toHaveLength(0)
    await expect(adminClient.readCloudArtifactChunk(dave.deviceToken, {
      taskId: briefTask!.taskId,
      artifactId: briefArt!.artifactId,
      version: briefArt!.version,
      expectedSha256: briefArt!.sha256,
      offset: 0,
      length: 32_768,
    })).rejects.toMatchObject({ code: 'ACCESS_DENIED', statusCode: 403 })

    // Enroll Alice's CLI device & download verified artifact via real `dsh --profile octopus-cloud-cli`!
    const cliInvite = await adminClient.createInvitation(firstAdmin.adminSession.sessionToken, {
      intendedMemberId: 'alice-b',
      intendedDisplayName: 'Alice B',
      authorizedProjects: ['proj-b-replay'],
      intendedFeishuPerson: ALICE,
    })
    const cliStateDir = join(root, 'cli-state')
    await mkdir(cliStateDir, { recursive: true, mode: 0o700 })
    const runCli = async (args: readonly string[]) => {
      try {
        const res = await execFile(process.execPath, [
          '--import', TSX_IMPORT, CLI_BIN,
          '--profile', 'octopus-cloud-cli',
          ...args,
        ], {
          cwd: REPO_ROOT,
          env: {
            PATH: process.env.PATH,
            HOME: osHome,
            TMPDIR: process.env.TMPDIR,
            TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.base.json'),
            DSH_HOME: home,
            DSH_TELEMETRY_DISABLED: '1',
            NODE_USE_ENV_PROXY: '0',
            NO_PROXY: '*',
          },
          timeout: 45_000,
        })
        return { code: 0, stdout: res.stdout, stderr: res.stderr }
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string }
        return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
      }
    }

    const claimCli = await runCli([
      'enroll-claim',
      '--state-dir', cliStateDir,
      '--endpoint', endpointUrl,
      '--ca-file', cert.certPath,
      '--cert-sha256', cert.sha256,
      '--invite-code', cliInvite.inviteCode,
      '--device-label', 'alice-replay-cli',
    ])
    expect(claimCli.code, claimCli.stderr).toBe(0)
    const claimJson = JSON.parse(claimCli.stdout) as { enrollmentId: string; verificationCode: string }
    await adminClient.confirmMemberEnrollment(firstAdmin.adminSession.sessionToken, {
      enrollmentId: claimJson.enrollmentId,
      verificationCode: claimJson.verificationCode,
    })
    const completeCli = await runCli(['enroll-complete', '--state-dir', cliStateDir])
    expect(completeCli.code, completeCli.stderr).toBe(0)

    const dlCli = await runCli([
      'artifact-download',
      '--state-dir', cliStateDir,
      '--task-id', briefTask!.taskId,
      '--artifact-id', briefArt!.artifactId,
      '--version', String(briefArt!.version),
      '--expected-sha256', briefArt!.sha256,
      '--out', cliDownloadDir,
    ])
    expect(dlCli.code, dlCli.stderr).toBe(0)
    const dlJson = JSON.parse(dlCli.stdout) as { continuationReference: { importedPath: string; sha256: string } }
    expect(dlJson.continuationReference.sha256).toBe(briefArt!.sha256)
    expect(await readFile(dlJson.continuationReference.importedPath, 'utf8')).toContain('Station North reading 7.42')

    const deniedApprove = await runCli(['project-pub-approve', '--publication-id', randomUUID()])
    expect(deniedApprove.code).toBe(3)
    expect(deniedApprove.stderr).toContain('CLI_ROLE_RESTRICTED')
  }, 120_000)
})
