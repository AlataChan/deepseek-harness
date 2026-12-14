/**
 * Host-side Phase A verification for Desktop `CloudPublishStore`:
 * - Direct publish (`publishSharedEmployee`) rejects optional web grants locally before staging.
 * - Reviewed publication (`submitPublicationRequest`) forwards `webGrants`, checks readiness,
 *   sends `includeCapabilityDetails: true` on v3 servers, and returns per-audience capability diffs.
 * - `getCapabilityStatus()` returns live readiness, active effective capabilities, and disabled state.
 * - Old v1/v2 server compatibility: refuses optional web grants without silently dropping them,
 *   and omits `includeCapabilityDetails` on plain v2 submissions.
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CloudDeploymentStore,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  cloudDeploymentDomainSpec,
  createLinuxCapabilityInventory,
  generateDeviceKeyPair,
  initAdminRegister,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type CloudWebReadinessSnapshot,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { CloudPublishStore, type CloudPublishStoreOwner } from '../src/cloud-publish-store.ts'
import type { ImSnapshot } from '../src/schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-desktop-web-1',
  name: 'Desktop Public Web Employee',
  responsibility: 'Summarize verified public web documents.',
  instructions: 'Follow explicit public web command rules.',
  revision: 1,
  defaultModel: ROUTE,
  capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
}

const READY_READINESS: CloudWebReadinessSnapshot = {
  search: {
    capability: 'search',
    toolRegistered: true,
    ready: true,
    providerId: 'deepseek-search-api',
    configuredProviderId: 'deepseek-search-api',
    registered: true,
    configured: true,
    credentialRequired: true,
    credentialPresent: true,
    credentialRef: 'DEEPSEEK_WEB_SEARCH_API_KEY',
    code: null,
    reason: null,
    lastProbe: { ok: true, checkedAt: '2026-12-13T00:00:00Z', providerId: 'deepseek-search-api', code: 'OK' },
  },
  fetch: {
    capability: 'fetch',
    toolRegistered: true,
    ready: true,
    providerId: 'http',
    configuredProviderId: 'http',
    registered: true,
    configured: true,
    credentialRequired: false,
    credentialPresent: true,
    credentialRef: null,
    code: null,
    reason: null,
    lastProbe: null,
  },
  groupWebGrantsSupported: true,
}

const EMPTY_IM_SNAPSHOT: ImSnapshot = {
  channel: 'feishu',
  enabled: false,
  phase: 'off',
  secretConfigured: false,
  config: null,
  error: null,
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
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

async function createDesktopStoreFixture(manifestVersions?: readonly number[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-a-desktop-store-')))
  const stateDir = join(root, 'state')
  const publishRoot = join(root, 'publish')
  const desktopDir = join(root, 'desktop')
  const wsDir = join(root, 'ws')
  await Promise.all([
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(publishRoot, { recursive: true, mode: 0o700 }),
    mkdir(desktopDir, { recursive: true, mode: 0o700 }),
    mkdir(wsDir, { recursive: true, mode: 0o700 }),
  ])
  await writeFile(join(wsDir, 'guidelines.md'), '# Desktop Store Guidelines\n')
  const registerPath = join(root, 'admin-register.json')
  await initAdminRegister({
    registerPath,
    tenantId: 'tenant-desk',
    organizationName: 'Desktop Test Org',
    firstAdmin: {
      memberId: 'admin-desk',
      displayName: 'Desktop Admin',
      sshPrincipal: 'admin-desk@host',
      authorizedProjects: ['proj-desk'],
    },
    hostActor: 'it-root',
  })

  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'store.sqlite'), journalMode: 'wal' })
  const unreg = ctx.storage.backend.register('sqlite:desk', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:desk', routes: {} })
  const domain = await facility.open(cloudDeploymentDomainSpec)
  const cert = await generateCert(root)

  const deploymentStore = await CloudDeploymentStore.open({
    domain,
    stateDirectory: stateDir,
    publishRoot,
    adminRegisterPath: registerPath,
    organizationName: 'Desktop Test Org',
    getInventory: () => {
      const base = createLinuxCapabilityInventory({
        tenantId: 'tenant-desk',
        authorizedProjects: ['proj-desk'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        installedTools: ['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
      })
      return manifestVersions !== undefined ? { ...base, manifestVersions: [...manifestVersions] } : base
    },
    getWebReadiness: () => Promise.resolve(READY_READINESS),
    initialSeed: { projectCode: 'proj-desk', ingressEnabled: false },
  })
  const tlsServer = new ResidentAdminTlsServer({
    host: '127.0.0.1',
    port: 0,
    certPath: cert.certPath,
    keyPath: cert.keyPath,
  }, deploymentStore)
  const addr = await tlsServer.listen()
  const endpointUrl = `https://${addr.host}:${addr.port}`

  const rawClient = new RemoteResidentAdminClient({
    endpointUrl,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
  })
  const keys = generateDeviceKeyPair()
  const begin = await rawClient.beginFirstAdminEnrollment({
    memberId: 'admin-desk',
    deviceLabel: 'Admin Mac',
    publicKeyPem: keys.publicKeyPem,
  })
  await deploymentStore.verifySshChallenge({
    tenantId: 'tenant-desk',
    challengeId: begin.challengeId,
    nonce: begin.nonce,
    memberId: 'admin-desk',
    deviceId: begin.deviceId,
    publicKeyFingerprint: keys.publicKeyFingerprint,
    verifiedSshPrincipal: 'admin-desk@host',
    sshKeyKind: 'admin_personal',
  })
  const completed = await rawClient.completeFirstAdminEnrollment({
    enrollmentId: begin.enrollmentId,
    challengeId: begin.challengeId,
    signatureBase64: signDeviceProof(keys.privateKeyPem, begin.proofChallenge),
  })

  let orgDeviceToken: string | undefined = completed.deviceToken
  let adminToken: string | undefined
  let deviceKey: string | undefined = keys.privateKeyPem
  const owner: CloudPublishStoreOwner = {
    getAdminToken: () => Promise.resolve(adminToken),
    setAdminToken: (t) => { adminToken = t; return Promise.resolve() },
    clearAdminToken: () => { adminToken = undefined; return Promise.resolve() },
    getOrgDeviceToken: () => Promise.resolve(orgDeviceToken),
    setOrgDeviceToken: (t) => { orgDeviceToken = t; return Promise.resolve() },
    clearOrgDeviceToken: () => { orgDeviceToken = undefined; return Promise.resolve() },
    getOrgDevicePrivateKey: () => Promise.resolve(deviceKey),
    setOrgDevicePrivateKey: (k) => { deviceKey = k; return Promise.resolve() },
    clearOrgDevicePrivateKey: () => { deviceKey = undefined; return Promise.resolve() },
    getAssistants: () => ({
      listProfiles: () => Promise.resolve([EMPLOYEE]),
      getProfile: id => Promise.resolve(id === EMPLOYEE.id ? EMPLOYEE : undefined),
      listTeams: () => Promise.resolve([]),
      getTeam: () => Promise.resolve(undefined),
      listSeats: () => Promise.resolve([]),
    }),
    listLocalProviders: () => ['deepseek-official'],
    getLocalFeishuSnapshot: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    disableLocalFeishu: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
    cancelLocalFeishuPairing: () => Promise.resolve(EMPTY_IM_SNAPSHOT),
  }

  const desktopStore = new CloudPublishStore(desktopDir, owner)
  await desktopStore.load()
  await desktopStore.saveEnrolledFirstAdminDevice({
    source: 'native_ssh_bootstrap',
    endpointUrl,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
    tenantId: 'tenant-desk',
    memberId: 'admin-desk',
    deviceId: completed.device.deviceId,
    publicKeyFingerprint: keys.publicKeyFingerprint,
    deviceToken: completed.deviceToken,
  })

  cleanups.push(async () => {
    await desktopStore.close().catch(() => undefined)
    await tlsServer.close().catch(() => undefined)
    await facility.closeAll().catch(() => undefined)
    await sqlite.close().catch(() => undefined)
    unreg()
    await ctx.fiber.dispose().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  return { desktopStore, deploymentStore, rawClient, wsDir, adminSessionToken: completed.adminSession.sessionToken }
}

describe('Phase A Desktop Host CloudPublishStore', () => {
  it('blocks direct publish with web grants locally, submits v3 drafts with capability diffs, and reads live capability status', async () => {
    const fx = await createDesktopStoreFixture()
    const files = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const reviewed = files.files.flatMap(f => (
      f.sha256 === null ? [] : [{ relativePath: f.relativePath, bytes: f.bytes, sha256: f.sha256 }]
    ))

    // 1. Direct publish rejects optional web grants locally before calling Linux server!
    let directError: unknown
    try {
      await fx.desktopStore.publishSharedEmployee({
        sourceKind: 'employee',
        sourceId: EMPLOYEE.id,
        projectCode: 'proj-desk',
        workspaceDir: fx.wsDir,
        selectedRelativePaths: ['guidelines.md'],
        reviewedFiles: reviewed,
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-prod',
        audienceScope: 'narrow',
        webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
      })
    } catch (error) {
      directError = error
    }
    expect(directError).toMatchObject({ code: 'desktopIm/cloud-invalid-input' })
    expect(directError instanceof Error ? directError.message : '').toMatch(/Optional public web capabilities/i)

    // 2. Reviewed publication submits manifest v3 and returns per-audience capabilityDiffs!
    const submitted = await fx.desktopStore.submitPublicationRequest({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      projectCode: 'proj-desk',
      workspaceDir: fx.wsDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      audienceScope: 'narrow',
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
    })
    expect(submitted.request.diffSummary.capabilityDiffs?.private.effective).toEqual(['web_search'])
    expect(submitted.request.diffSummary.capabilityDiffs?.group.effective).toEqual([])

    // 3. Approve & activate via admin session, then verify getCapabilityStatus() reflects live state!
    await fx.rawClient.decidePublicationRequest(fx.adminSessionToken, {
      requestId: submitted.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: submitted.request.candidateRevisionId,
      expectedManifestDigest: submitted.request.manifestDigest,
      expectedAudienceDigest: submitted.request.requestedAudienceDigest,
      expectedAudienceScope: submitted.request.audienceScope,
      autoActivate: true,
      includeCapabilityDetails: true,
    })
    const status = await fx.desktopStore.getCapabilityStatus()
    expect(status?.webReadiness.search.ready).toBe(true)
    expect(status?.activeRevision.targetId).toBe(EMPLOYEE.id)
    expect(status?.activeRevision.effectiveCapabilities.private.effective).toEqual(['web_search'])
  })

  it('refuses optional web grants on old v1/v2 servers without dropping them while preserving plain v2 submissions', async () => {
    const fx = await createDesktopStoreFixture([1, 2])
    const files = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const reviewed = files.files.flatMap(f => (
      f.sha256 === null ? [] : [{ relativePath: f.relativePath, bytes: f.bytes, sha256: f.sha256 }]
    ))

    let oldServerError: unknown
    try {
      await fx.desktopStore.submitPublicationRequest({
        sourceKind: 'employee',
        sourceId: EMPLOYEE.id,
        projectCode: 'proj-desk',
        workspaceDir: fx.wsDir,
        selectedRelativePaths: ['guidelines.md'],
        reviewedFiles: reviewed,
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-prod',
        audienceScope: 'narrow',
        webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
      })
    } catch (error) {
      oldServerError = error
    }
    expect(oldServerError).toMatchObject({ code: 'desktopIm/cloud-invalid-input' })
    expect(oldServerError instanceof Error ? oldServerError.message : '').toMatch(/Desktop preflight found 1 blocking issue/i)

    // Plain v2 candidate without optional web grants still submits cleanly without capabilityDiffs!
    const plain = await fx.desktopStore.submitPublicationRequest({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      projectCode: 'proj-desk',
      workspaceDir: fx.wsDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      audienceScope: 'narrow',
    })
    expect(plain.request.status).toBe('pending')
    expect(plain.request.diffSummary.capabilityDiffs).toBeUndefined()
  })
})
