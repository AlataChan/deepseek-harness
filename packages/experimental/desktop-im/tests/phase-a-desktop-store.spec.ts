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
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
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

async function createDesktopStoreFixture(
  manifestVersions?: readonly number[],
  options?: {
    readonly onWebReadinessProbe?: (() => Promise<void> | void) | undefined
    readonly observeProxyRequests?: boolean | undefined
  },
) {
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
    getWebReadiness: async () => {
      await options?.onWebReadinessProbe?.()
      return READY_READINESS
    },
    initialSeed: { projectCode: 'proj-desk', ingressEnabled: false },
  })
  const tlsServer = new ResidentAdminTlsServer({
    host: '127.0.0.1',
    port: 0,
    certPath: cert.certPath,
    keyPath: cert.keyPath,
  }, deploymentStore)
  const addr = await tlsServer.listen()
  let endpointUrl = `https://${addr.host}:${addr.port}`
  const observedRequests: Array<{ readonly url: string; readonly body: string }> = []
  let proxyServer: ReturnType<typeof createHttpsServer> | undefined
  if (options?.observeProxyRequests) {
    proxyServer = createHttpsServer({
      cert: await readFile(cert.certPath),
      key: await readFile(cert.keyPath),
      minVersion: 'TLSv1.3',
    }, (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      })
      req.on('end', () => {
        const bodyBuf = Buffer.concat(chunks)
        observedRequests.push({ url: req.url ?? '/', body: bodyBuf.toString('utf8') })
        const upstream = httpsRequest({
          host: addr.host,
          port: addr.port,
          method: req.method,
          path: req.url,
          headers: req.headers,
          ca: cert.certPem,
          minVersion: 'TLSv1.3',
        }, (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
        })
        upstream.on('error', () => {
          res.writeHead(502)
          res.end()
        })
        upstream.end(bodyBuf)
      })
    })
    const activeProxy = proxyServer
    await new Promise<void>((resolveListen) => {
      activeProxy.listen(0, '127.0.0.1', () => { resolveListen() })
    })
    const proxyAddr = activeProxy.address() as AddressInfo
    endpointUrl = `https://127.0.0.1:${proxyAddr.port}`
  }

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
    if (proxyServer !== undefined) {
      const closingProxy = proxyServer
      await new Promise<void>((resolveClose) => {
        closingProxy.close(() => { resolveClose() })
      })
    }
    await tlsServer.close().catch(() => undefined)
    await facility.closeAll().catch(() => undefined)
    await sqlite.close().catch(() => undefined)
    unreg()
    await ctx.fiber.dispose().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  return {
    root,
    desktopStore,
    deploymentStore,
    rawClient,
    wsDir,
    adminSessionToken: completed.adminSession.sessionToken,
    observedRequests,
  }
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

  it('enforces zero outbound bytes before readiness checks on post-preview file mutations and pins submission to pre-verified bytes across async lookups', async () => {
    let mutateDuringReadinessProbe = false
    const midFlightSentinel = 'MID_FLIGHT_MUTATION_SECRET_DO_NOT_UPLOAD_7777'
    let fixtureWsDir = ''
    const fx = await createDesktopStoreFixture([1, 2, 3], {
      observeProxyRequests: true,
      onWebReadinessProbe: async () => {
        if (mutateDuringReadinessProbe) {
          mutateDuringReadinessProbe = false
          await writeFile(join(fixtureWsDir, 'guidelines.md'), `# MUTATED MID-FLIGHT\n${midFlightSentinel}\n`)
        }
      },
    })
    fixtureWsDir = fx.wsDir
    const initialGuidelines = '# Desktop Store Guidelines\n'
    const scan = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const reviewed = scan.files.flatMap(f => (
      f.sha256 === null ? [] : [{ relativePath: f.relativePath, bytes: f.bytes, sha256: f.sha256 }]
    ))
    const webInput = {
      sourceKind: 'employee' as const,
      sourceId: EMPLOYEE.id,
      projectCode: 'proj-desk',
      workspaceDir: fx.wsDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
    }
    fx.observedRequests.length = 0

    // 1. Pre-call file mutation with optional webGrants enabled -> ZERO outbound HTTPS requests
    //    (not even /v1/org/capabilities/status or /v1/admin/capabilities/readiness)!
    await writeFile(join(fx.wsDir, 'guidelines.md'), '# MUTATED BEFORE CALL\nPRE_CALL_SECRET_8888\n')
    await expect(fx.desktopStore.preflightRelease(webInput)).rejects.toThrow(/changed since preview/i)
    await expect(fx.desktopStore.validateReleaseOnServer(webInput)).rejects.toThrow(/changed since preview/i)
    await expect(fx.desktopStore.submitPublicationRequest({ ...webInput, audienceScope: 'narrow' }))
      .rejects.toThrow(/changed since preview/i)
    expect(fx.observedRequests).toHaveLength(0)

    // 2. File replaced with symlink before call -> ZERO outbound HTTPS requests!
    await writeFile(join(fx.root, 'outside.txt'), 'OUTSIDE_SECRET_9999\n')
    await unlink(join(fx.wsDir, 'guidelines.md'))
    await symlink(join(fx.root, 'outside.txt'), join(fx.wsDir, 'guidelines.md'))
    await expect(fx.desktopStore.submitPublicationRequest({ ...webInput, audienceScope: 'narrow' }))
      .rejects.toThrow(/missing or unreadable/i)
    expect(fx.observedRequests).toHaveLength(0)

    // 3. Restore exact reviewed bytes, then mutate disk MID-FLIGHT while /v1/org/capabilities/status is awaiting!
    //    Submission must remain pinned to the exact pre-verified bytes and never upload the mid-flight mutation.
    await unlink(join(fx.wsDir, 'guidelines.md'))
    await writeFile(join(fx.wsDir, 'guidelines.md'), initialGuidelines)
    mutateDuringReadinessProbe = true
    const submitted = await fx.desktopStore.submitPublicationRequest({ ...webInput, audienceScope: 'narrow' })
    expect(submitted.request.status).toBe('pending')
    expect(submitted.request.fileDigests['guidelines.md']).toBe(reviewed[0]!.sha256)
    expect(fx.observedRequests.some(req => req.url === '/v1/org/capabilities/status')).toBe(true)
    const submitReq = fx.observedRequests.find(req => req.url === '/v1/org/requests/submit')
    expect(submitReq).toBeDefined()
    expect(submitReq!.body).not.toContain(midFlightSentinel)
    const parsedSubmit = JSON.parse(submitReq!.body) as { files: Array<{ relativePath: string; contentBase64: string }> }
    const uploadedText = Buffer.from(parsedSubmit.files[0]!.contentBase64, 'base64').toString('utf8')
    expect(uploadedText).toBe(initialGuidelines)
  })
})
