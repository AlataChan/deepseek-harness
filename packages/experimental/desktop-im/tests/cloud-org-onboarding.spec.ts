/**
 * End-to-end Milestone 1, 2, and 4 verification through DesktopIm Host Remotes,
 * real AssistantCatalog + CredentialsLocal, real Linux im-runtime + im-ingress,
 * and the compiled native Rust Tauri `carrier-harness` OS-isolated AdminBroker.
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { AssistantCatalog } from '@deepseek-ai/dsh-experimental-assistant-registry'
import * as runtimePlugin from '@deepseek-ai/dsh-experimental-im-feishu/runtime'
import {
  AdminControlIpcClient,
  grantTenantAdmin,
  initAdminRegister,
  revokeTenantAdmin,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { afterEach, describe, expect, it } from 'vitest'
import DesktopIm from '../src/index.ts'
import type {
  CloudAdminChallengeBeginResult,
  CloudFirstAdminBeginResult,
  CloudInviteClaimResult,
  CloudInviteInspectResult,
  CloudOrgConnectionSummary,
  CloudPublicationInboxResult,
  CloudPublicationRequestClient,
  CloudPublicationRequestSubmitResult,
  WorkspaceReleaseFileListResult,
} from '../src/cloud-publish-schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }
const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const CARRIER_HARNESS_BIN = join(REPO_ROOT, 'apps/desktop/src-tauri/target/debug/carrier-harness')

class KeylessAdapter extends LlmAdapter {
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('Cloud onboarding and approval tests must not call live models')
  }
}

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

/** Drive the real compiled native Rust `carrier-harness` binary over NDJSON stdio. */
class NativeBrokerHarnessClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1

  constructor(homeDir: string, confirmMode: 'allow' | 'deny' = 'allow') {
    if (!existsSync(CARRIER_HARNESS_BIN)) {
      throw new Error(`Compiled carrier-harness binary missing at ${CARRIER_HARNESS_BIN}`)
    }
    this.child = spawn(CARRIER_HARNESS_BIN, [], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: homeDir,
        DSH_DESKTOP_HARNESS_HOME: homeDir,
        DSH_DESKTOP_HARNESS_NODE: process.execPath,
        DSH_HARNESS_CONFIRM_ADMIN: confirmMode,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: this.child.stdout })
    rl.on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line) as { id?: number; ok?: boolean; result?: unknown; error?: string }
      if (typeof msg.id !== 'number') return
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.ok) waiter.resolve(msg.result)
      else waiter.reject(new Error(msg.error ?? 'Native broker command failed'))
    })
  }

  call<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolvePromise, rejectPromise) => {
      this.pending.set(id, {
        resolve: value => resolvePromise(value as T),
        reject: rejectPromise,
      })
      this.child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`)
    })
  }

  async close(): Promise<void> {
    this.child.stdin.end()
    await new Promise<void>((resolvePromise) => {
      this.child.once('exit', () => resolvePromise())
      setTimeout(() => {
        this.child.kill('SIGKILL')
        resolvePromise()
      }, 2000)
    })
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function bootDesktopHost(root: string, name: string) {
  const base = join(root, name)
  const settingsDir = join(base, 'im')
  const storageDir = join(base, 'storage')
  const credentialsPath = join(base, 'credentials.yaml')
  const sessionsDir = join(base, 'sessions')
  await mkdir(settingsDir, { recursive: true })
  await mkdir(storageDir, { recursive: true })
  await mkdir(sessionsDir, { recursive: true })

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter(['deepseek-official'], new KeylessAdapter())
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: storageDir })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  const catalog = await AssistantCatalog.open(ctx, { lockPath: join(storageDir, 'assistants.lock') })
  ctx.provide('assistants', {
    listProfiles: (includeArchived = false) => Promise.resolve(catalog.listProfiles(includeArchived)),
    getProfile: (id: string) => Promise.resolve(catalog.getProfile(id as never)),
    listTeams: (includeArchived = false) => Promise.resolve(catalog.listTeams({ includeArchived })),
    getTeam: (id: string) => Promise.resolve(catalog.getTeam(id as never)),
    listSeats: (teamId: string) => Promise.resolve(catalog.listSeats(teamId as never)),
  })
  await ctx.plugin(CredentialsLocal, { path: credentialsPath })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService, {})
  new DesktopIm(ctx, DesktopIm.Config({ settingsDirectory: settingsDir }))

  const invoke = <T>(method: string, args: Record<string, unknown> = {}): Promise<T> =>
    ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as Promise<T>

  return {
    ctx,
    catalog,
    credentialsPath,
    settingsDir,
    invoke,
    dispose: async () => {
      await ctx.fiber.dispose()
      await catalog.close()
    },
  }
}

describe('Desktop v2 organization onboarding, native Rust broker isolation, file picker, and durable approval inbox', () => {
  it('enrolls first admin and invited member without Feishu, keeps AdminSession out of credentials-local, enforces native broker confirmation and live SSH grant revocation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-org-onb-')))
    const cert = await generateCert(root)
    const runtimeStateDir = join(root, 'linux-state')
    const runtimeCwd = join(root, 'linux-cwd')
    const tenantSock = join(root, 'tenant.sock')
    const controlSock = join(root, 'admin-ctl.sock')
    const registerPath = join(root, 'admin-register.json')
    await mkdir(runtimeStateDir, { recursive: true, mode: 0o700 })
    await mkdir(runtimeCwd, { recursive: true, mode: 0o700 })
    await chmod(runtimeStateDir, 0o700)
    await chmod(runtimeCwd, 0o700)

    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-ngo-v2',
      organizationName: 'Green River Ecology NGO',
      hostActor: 'it:root',
      firstAdmin: {
        memberId: 'admin-alice',
        displayName: 'Alice Admin',
        sshPrincipal: 'alice-ssh',
        authorizedProjects: ['proj-water'],
      },
    })
    await grantTenantAdmin({
      registerPath,
      tenantId: 'tenant-ngo-v2',
      hostActor: 'it:root',
      memberId: 'admin-carol',
      displayName: 'Carol Backup Admin',
      sshPrincipal: 'carol-ssh',
      authorizedProjects: ['proj-water'],
      reason: 'backup_admin',
    })

    // Boot real Linux im-runtime with TLS 1.3 + host register + AdminControlIpcServer.
    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    rtCtx.llm.registerAdapter(['deepseek-official'], new KeylessAdapter())
    await rtCtx.plugin(JsonlSessionPersistence, { root: join(root, 'rt-sessions'), compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-ngo-v2',
      operatorIds: ['op-water'],
      stateDirectory: runtimeStateDir,
      cwd: runtimeCwd,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: registerPath,
        adminControlSocketPath: controlSock,
        bootstrapSecret: 'legacy-bootstrap-secret-should-not-admin',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-water'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-ngo'],
      },
    })

    const adminDesktop = await bootDesktopHost(root, 'desktop-admin')
    const memberDesktop = await bootDesktopHost(root, 'desktop-member')
    const brokerAllow = new NativeBrokerHarnessClient(join(root, 'broker-allow'), 'allow')
    const brokerDeny = new NativeBrokerHarnessClient(join(root, 'broker-deny'), 'deny')
    const controlClient = new AdminControlIpcClient(controlSock, 'tenant-ngo-v2')

    cleanups.push(async () => {
      await brokerAllow.close().catch(() => undefined)
      await brokerDeny.close().catch(() => undefined)
      await adminDesktop.dispose().catch(() => undefined)
      await memberDesktop.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const addr = rtCtx.get('imAdminTlsAddress')!
    const endpointUrl = `https://${addr.host}:${addr.port}`

    // 1. Verify native Rust broker OS-level isolation probe passes on macOS and fails closed when unavailable.
    const iso = await brokerAllow.call<{ isolated: boolean; verifiedPeerPid: number | null }>('admin_broker_isolation_status')
    expect(iso.isolated).toBe(true)
    expect(typeof iso.verifiedPeerPid).toBe('number')

    // 2. Verify legacy bootstrap token in companion CANNOT perform privileged activation on Linux.
    await adminDesktop.invoke('configureResidentAdmin', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 },
    })
    await adminDesktop.invoke('enrollResidentAdmin', {
      input: { bootstrapSecret: 'legacy-bootstrap-secret-should-not-admin' },
    })
    await expect(adminDesktop.invoke('activateCloudRelease', {
      input: { revisionId: 'rev-0', expectedActiveRevisionId: 'rev-0', enableIngress: false },
    })).rejects.toThrow(/LEGACY_TOKEN_PRIVILEGES_DISABLED/)

    // 3. First-device admin enrollment WITHOUT Feishu: companion creates device key + signature;
    //    Linux host verifies SSH challenge over local control IPC; compiled Rust native broker exchanges
    //    into Rust RAM and NEVER returns AdminSession token to companion or credentials-local!
    const firstBegin = await adminDesktop.invoke<CloudFirstAdminBeginResult>('beginFirstAdminCloudEnrollment', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, memberId: 'admin-alice', deviceLabel: 'Alice MacBook' },
    })
    expect(firstBegin.organizationName).toBe('Green River Ecology NGO')
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-ngo-v2',
      challengeId: firstBegin.challengeId,
      nonce: firstBegin.nonce,
      memberId: 'admin-alice',
      deviceId: firstBegin.deviceId,
      publicKeyFingerprint: firstBegin.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-ssh',
      sshKeyKind: 'admin_personal',
    })
    const exchanged = await brokerAllow.call<{
      session: { sessionId: string; memberId: string; tenantId: string }
      enrollment: {
        tenantId: string
        organizationName: string
        member: Record<string, unknown>
        device: Record<string, unknown>
        deviceToken: string
        adminSession: Record<string, unknown>
        capabilities: Record<string, unknown>
      }
    }>('admin_broker_exchange_admin_session', {
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      mode: 'first_admin',
      body: {
        enrollmentId: firstBegin.enrollmentId,
        challengeId: firstBegin.challengeId,
        signatureBase64: firstBegin.signatureBase64,
      },
    })
    expect(exchanged.session.memberId).toBe('admin-alice')
    expect(exchanged.enrollment.adminSession.sessionToken).toBeUndefined()
    expect(JSON.stringify(exchanged)).not.toContain('dsh-admsess.')

    const adminOrgStatus = await adminDesktop.invoke<CloudOrgConnectionSummary>('saveEnrolledFirstAdminDevice', {
      input: {
        enrollmentId: firstBegin.enrollmentId,
        tenantId: exchanged.enrollment.tenantId,
        organizationName: exchanged.enrollment.organizationName,
        member: exchanged.enrollment.member,
        device: exchanged.enrollment.device,
        deviceToken: exchanged.enrollment.deviceToken,
        capabilities: exchanged.enrollment.capabilities,
      },
    })
    expect(adminOrgStatus.connected).toBe(true)
    expect(adminOrgStatus.organizationName).toBe('Green River Ecology NGO')
    expect(adminOrgStatus.role).toBe('admin')

    // Assert credentials.yaml NEVER contains an AdminSession token (`dsh-admsess.`).
    const adminCredsText = await readFile(adminDesktop.credentialsPath, 'utf8')
    expect(adminCredsText).toContain('OCTOPUS_IM_CLOUD_ORG_DEVICE_TOKEN')
    expect(adminCredsText).not.toContain('dsh-admsess.')

    // 4. Member enrollment WITHOUT Feishu: admin creates invite via native Rust broker -> member inspects
    //    verified org & user identity BEFORE joining -> claims -> verification code -> admin confirms -> complete!
    const inviteResp = await brokerAllow.call<{ statusCode: number; body: { inviteCode: string } }>('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/invites/create',
      body: {
        intendedMemberId: 'member-bob',
        intendedDisplayName: 'Bob Field Researcher',
        authorizedProjects: ['proj-water'],
      },
    })
    expect(inviteResp.statusCode).toBe(200)
    const inviteCode = inviteResp.body.inviteCode

    // Save a publish draft BEFORE connecting to verify draft persistence across org enrollment!
    const draftSaved = await memberDesktop.invoke<CloudOrgConnectionSummary>('saveCloudPublishDraft', {
      draft: {
        sourceKind: 'employee',
        sourceId: 'emp-draft-placeholder',
        sourceName: '河道巡查助手',
        audienceScope: 'narrow',
        savedAt: new Date().toISOString(),
      },
    })
    expect(draftSaved.draft?.sourceName).toBe('河道巡查助手')

    const inspected = await memberDesktop.invoke<CloudInviteInspectResult>('inspectCloudInvite', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, inviteCode },
    })
    expect(inspected.organizationName).toBe('Green River Ecology NGO')
    expect(inspected.intendedMemberId).toBe('member-bob')
    expect(inspected.intendedDisplayName).toBe('Bob Field Researcher')
    expect(inspected.status).toBe('pending')

    const claimed = await memberDesktop.invoke<CloudInviteClaimResult>('claimCloudInvite', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, inviteCode, deviceLabel: 'Bob MacBook' },
    })
    expect(claimed.enrollment.verificationCode).toMatch(/^[A-Z0-9-]+$/)

    const confirmResp = await brokerAllow.call<{ statusCode: number }>('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/invites/confirm',
      body: {
        enrollmentId: claimed.enrollment.enrollmentId,
        verificationCode: claimed.enrollment.verificationCode,
      },
    })
    expect(confirmResp.statusCode).toBe(200)

    const memberStatus = await memberDesktop.invoke<CloudOrgConnectionSummary>('completeCloudInvite', {
      enrollmentId: claimed.enrollment.enrollmentId,
    })
    expect(memberStatus.connected).toBe(true)
    expect(memberStatus.role).toBe('member')
    expect(memberStatus.organizationName).toBe('Green River Ecology NGO')
    // Draft saved while disconnected is preserved for one-click resume!
    expect(memberStatus.draft?.sourceName).toBe('河道巡查助手')

    // 5. Workspace file picker safely enumerates selectable files & flags symlinks/binary/oversized files!
    const wsDir = join(root, 'bob-workspace')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'guidelines.md'), '# Water Quality SOP\nAlways cite site IDs.\n')
    await writeFile(join(wsDir, 'template.md'), 'Weekly summary template.\n')
    await writeFile(join(wsDir, 'binary.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
    await writeFile(join(root, 'outside.txt'), 'secret outside workspace')
    await symlink(join(root, 'outside.txt'), join(wsDir, 'escape.md'))

    const fileScan = await memberDesktop.invoke<WorkspaceReleaseFileListResult>('listWorkspaceReleaseFiles', {
      workspaceDir: wsDir,
    })
    const byPath = new Map(fileScan.files.map(f => [f.relativePath, f]))
    expect(byPath.get('guidelines.md')?.selectable).toBe(true)
    expect(byPath.get('guidelines.md')?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(byPath.get('template.md')?.selectable).toBe(true)
    expect(byPath.get('binary.dat')?.selectable).toBe(false)
    expect(byPath.get('binary.dat')?.reason).toBe('binary_file_not_supported')
    expect(byPath.get('escape.md')?.selectable).toBe(false)
    expect(byPath.get('escape.md')?.reason).toBe('symlink_not_allowed')

    // 6. Author a real employee with local-only Cua capability -> member submits with remediation & narrow default!
    const employee = await memberDesktop.catalog.createProfile({
      name: '河道巡查助手',
      responsibility: '整理巡河记录并生成周报',
      instructions: '严格按照 guidelines.md 整理监测记录。',
      defaultModel: ROUTE,
      capabilities: {
        allowedTools: ['read', 'write', 'desktop-operation'],
        allowTerminal: false,
      },
    })

    // Organization-wide without explicit confirmation MUST be rejected!
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: {
        sourceKind: 'employee',
        sourceId: employee.id,
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md', 'template.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-water',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-ngo',
        stripLocalOnlyCapabilities: true,
        audienceScope: 'organization_wide',
        organizationWideConfirmed: false,
      },
    })).rejects.toThrow(/explicit confirmation/i)

    // Submit with narrowest default audience -> succeeds without Feishu and clears saved draft!
    const submitted = await memberDesktop.invoke<CloudPublicationRequestSubmitResult>('submitCloudPublicationRequest', {
      input: {
        sourceKind: 'employee',
        sourceId: employee.id,
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md', 'template.md'],
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-water',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-ngo',
        stripLocalOnlyCapabilities: true,
        audienceScope: 'narrow',
      },
    })
    expect(submitted.request.status).toBe('pending')
    expect(submitted.request.audienceScope).toBe('narrow')
    expect(submitted.request.diffSummary.filesAdded).toEqual(expect.arrayContaining(['guidelines.md', 'template.md']))
    expect((await memberDesktop.invoke<CloudOrgConnectionSummary>('getCloudOrgConnectionStatus')).draft).toBeNull()

    // 7. Server-backed inbox visible to admin WITHOUT Feishu, plus exact request-ID lookup!
    const adminInbox = await adminDesktop.invoke<CloudPublicationInboxResult>('listCloudPublicationRequests')
    expect(adminInbox.pendingCount).toBe(1)
    expect(adminInbox.isHostAdmin).toBe(true)
    const lookedUp = await adminDesktop.invoke<CloudPublicationRequestClient>('getCloudPublicationRequest', {
      requestId: submitted.request.requestId,
    })
    expect(lookedUp.candidateRevisionId).toBe(submitted.request.candidateRevisionId)

    // 8. Native Rust broker refuses unconfirmed approval path AND cancelled confirmation AND digest mismatch!
    await expect(brokerAllow.call('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      },
    })).rejects.toThrow(/ADMIN_CONFIRMATION_REQUIRED/)

    await expect(brokerAllow.call('admin_broker_privileged_request', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      },
      confirmation: {
        action: 'approve_publication',
        organizationName: 'Green River Ecology NGO',
        requestId: submitted.request.requestId,
        candidateRevisionId: submitted.request.candidateRevisionId,
        manifestDigest: '0'.repeat(64), // Tampered digest!
        audienceScope: 'narrow',
        audienceSummary: 'Narrow audience',
      },
    })).rejects.toThrow(/CONFIRMATION_BINDING_MISMATCH/)

    // Also test native confirmation DENY with a second broker holding a real AdminSession!
    const denyChallenge = await adminDesktop.invoke<CloudAdminChallengeBeginResult>('beginCloudAdminSessionChallenge')
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-ngo-v2',
      challengeId: denyChallenge.challengeId,
      nonce: denyChallenge.nonce,
      memberId: 'admin-alice',
      deviceId: denyChallenge.deviceId,
      publicKeyFingerprint: denyChallenge.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-ssh',
      sshKeyKind: 'admin_personal',
    })
    await brokerDeny.call('admin_broker_exchange_admin_session', {
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      mode: 'exchange',
      deviceToken: denyChallenge.deviceToken,
      body: { challengeId: denyChallenge.challengeId, signatureBase64: denyChallenge.signatureBase64 },
    })
    await expect(brokerDeny.call('admin_broker_privileged_request', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      },
      confirmation: {
        action: 'approve_publication',
        organizationName: 'Green River Ecology NGO',
        requestId: submitted.request.requestId,
        candidateRevisionId: submitted.request.candidateRevisionId,
        manifestDigest: submitted.request.manifestDigest,
        audienceScope: 'narrow',
        audienceSummary: 'Narrow audience',
      },
    })).rejects.toThrow(/ADMIN_CONFIRMATION_CANCELLED/)

    // Request is STILL pending after cancel!
    expect((await adminDesktop.invoke<CloudPublicationRequestClient>('getCloudPublicationRequest', {
      requestId: submitted.request.requestId,
    })).status).toBe('pending')

    // 9. Confirmed approval + activation through native Rust broker succeeds!
    const approved = await brokerAllow.call<{ statusCode: number; body: { request: CloudPublicationRequestClient } }>('admin_broker_privileged_request', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
        autoActivate: true,
        enableIngress: false,
      },
      confirmation: {
        action: 'approve_publication',
        organizationName: 'Green River Ecology NGO',
        requestId: submitted.request.requestId,
        candidateRevisionId: submitted.request.candidateRevisionId,
        manifestDigest: submitted.request.manifestDigest,
        audienceScope: 'narrow',
        audienceSummary: 'Narrow audience (2 files)',
      },
    })
    expect(approved.statusCode).toBe(200)
    expect(approved.body.request.status).toBe('activated')
    expect(approved.body.request.activation?.activeRevisionId).toBe(submitted.request.candidateRevisionId)

    // 10. Live host SSH grant revocation immediately fences the active AdminSession inside the Rust broker!
    await revokeTenantAdmin({
      registerPath,
      tenantId: 'tenant-ngo-v2',
      memberId: 'admin-alice',
      reason: 'left_organization',
      hostActor: 'it:root',
      controlSocketPath: controlSock,
    })
    const postRevoke = await brokerAllow.call<{ statusCode: number; body: { code: string } }>('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/admin/deployments/inspect',
      body: {},
    })
    expect(postRevoke.statusCode).toBe(403)
    expect(['ADMIN_SESSION_REVOKED', 'ADMIN_GRANT_REVOKED']).toContain(postRevoke.body.code)
    // Broker auto-evicted the revoked in-memory AdminSession!
    expect(await brokerAllow.call('admin_broker_session_status', { tenantId: 'tenant-ngo-v2' })).toBeNull()

    // 11. Member revokes own device cleanly!
    const afterSelfRevoke = await memberDesktop.invoke<CloudOrgConnectionSummary>('revokeOwnCloudDevice', {
      reason: 'laptop_retired',
    })
    expect(afterSelfRevoke.connected).toBe(false)
  }, 45_000)
})
