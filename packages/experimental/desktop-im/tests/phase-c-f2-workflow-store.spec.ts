/**
 * Host-side Phase C Finding F2 regression tests:
 * - Complete Desktop Host `CloudPublishStore` <-> real `ResidentAdminTlsServer` / `CloudDeploymentStore`
 *   manifest v4 declarative workflow release flow: preflight, server validation, reviewed publication
 *   submission, admin approval & activation, and negotiated active `getCapabilityStatus()` reporting
 *   `sourceKind: 'workflow'` with exact `workflowTarget`.
 * - Backward compatibility: legacy Phase A/B clients posting `{}` to `/v1/org/capabilities/status` and
 *   `/v1/admin/capabilities/status` still receive strict Phase A fields without `workflowTarget`.
 * - Incompatible older servers (`manifestVersions: [1, 2, 3]`): Desktop omits `includeWorkflowDetails`,
 *   refuses workflow preflight/validation/staging/submission loudly without silently degrading to `employee`,
 *   and preserves ordinary v1–v3 single-employee publishing.
 * - Live v4 server-advertised `supportedWorkflows` enforcement rejects mismatched workflow versions.
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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
  SUPPORTED_CLOUD_WORKFLOWS,
  cloudDeploymentDomainSpec,
  createLinuxCapabilityInventory,
  generateDeviceKeyPair,
  initAdminRegister,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type CloudPhaseCReadinessSnapshot,
  type CloudWebReadinessSnapshot,
  type CloudWorkflowDescriptor,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { CloudPublishStore, type CloudPublishStoreOwner } from '../src/cloud-publish-store.ts'
import type { ImSnapshot } from '../src/schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-qinghe-workflow-1',
  name: 'Qinghe Checklist Coordinator',
  responsibility: 'Run the Qinghe application checklist declarative workflow.',
  instructions: 'Guide applicants through the versioned checklist and ask clarifying questions.',
  revision: 2,
  defaultModel: ROUTE,
  capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
}

const WEB_READINESS: CloudWebReadinessSnapshot = {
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
    lastProbe: null,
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
  groupWebGrantsSupported: false,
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

async function createWorkflowFixture(options?: {
  readonly manifestVersions?: readonly number[]
  readonly workflowsQualified?: boolean
  readonly supportedWorkflows?: readonly CloudWorkflowDescriptor[]
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-f2-wf-store-')))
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
  await writeFile(join(wsDir, 'guidelines.md'), '# Qinghe Checklist Guidelines\n')

  const registerPath = join(root, 'admin-register.json')
  await initAdminRegister({
    registerPath,
    tenantId: 'tenant-f2',
    organizationName: 'Qinghe F2 Org',
    firstAdmin: {
      memberId: 'admin-f2',
      displayName: 'Carol Admin',
      sshPrincipal: 'carol@host',
      authorizedProjects: ['proj-qinghe'],
    },
    hostActor: 'it-root',
  })

  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'store.sqlite'), journalMode: 'wal' })
  const unreg = ctx.storage.backend.register('sqlite:f2', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:f2', routes: {} })
  const domain = await facility.open(cloudDeploymentDomainSpec)
  const cert = await generateCert(root)

  const workflowsQualified = options?.workflowsQualified ?? true
  const supportedWorkflows = options?.supportedWorkflows ?? (workflowsQualified ? SUPPORTED_CLOUD_WORKFLOWS : [])
  const manifestVersions = options?.manifestVersions ?? (workflowsQualified ? [1, 2, 3, 4] : [1, 2, 3])
  const supportsV4 = manifestVersions.includes(4)

  const deploymentStore = await CloudDeploymentStore.open({
    domain,
    stateDirectory: stateDir,
    publishRoot,
    adminRegisterPath: registerPath,
    organizationName: 'Qinghe F2 Org',
    getInventory: () => {
      const base = createLinuxCapabilityInventory({
        tenantId: 'tenant-f2',
        authorizedProjects: ['proj-qinghe'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        installedTools: ['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
        workflowsQualified: supportsV4,
      })
      return { ...base, manifestVersions: [...manifestVersions] }
    },
    getWebReadiness: () => Promise.resolve(WEB_READINESS),
    initialSeed: { projectCode: 'proj-qinghe', ingressEnabled: false },
  })

  const buildReadiness = (): Promise<CloudPhaseCReadinessSnapshot> => {
    const activeState = deploymentStore.currentActiveState()
    const activeRev = deploymentStore.currentActiveRevision()
    const dt = activeRev.manifest?.dispatchTarget
    return Promise.resolve({
      version: 1,
      tenantId: 'tenant-f2',
      scheduling: {
        mounted: true,
        qualified: true,
        dispatcherId: 'im-cloud-schedule',
        activeScheduleCount: 0,
        uncertainOccurrenceCount: 0,
      },
      standingTeams: {
        provisionerMounted: true,
        toolsMounted: true,
        qualified: true,
        supportedTeams: ['document', 'case', 'comms'],
      },
      workflows: {
        mounted: workflowsQualified,
        qualified: workflowsQualified,
        supportedWorkflows: [...supportedWorkflows],
      },
      channels: {
        feishu: {
          configured: false,
          listenerState: 'not_configured',
          textDmQualified: false,
          groupReplyQualified: false,
          proactiveDeliveryQualified: false,
          attachmentsQualified: false,
          approvalCardsQualified: false,
        },
        dingtalk: {
          configured: false,
          clientId: null,
          corpId: null,
          listenerState: 'not_configured',
          textDmQualified: false,
          groupOriginalReplyQualified: false,
          proactiveDeliveryQualified: false,
          attachmentsStatus: 'pending_qualification',
          approvalCardsStatus: 'desktop_fallback_only',
          activeParticipantCount: 0,
          boundGroupCount: 0,
        },
      },
      activeTarget: {
        revisionId: activeState.activeRevisionId,
        generation: activeState.generation,
        sourceKind: activeRev.manifest?.sourceKind ?? null,
        dispatchKind: dt?.kind ?? null,
        targetId: activeRev.manifest?.target.id ?? null,
        targetName: activeRev.manifest?.target.name ?? null,
        workflowId: dt?.kind === 'flow' ? dt.workflowId : null,
        workflowVersion: dt?.kind === 'flow' ? dt.workflowVersion : null,
      },
    })
  }

  const tlsServer = new ResidentAdminTlsServer(
    { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
    deploymentStore,
    undefined,
    undefined,
    undefined,
    supportsV4 ? { getPhaseCReadiness: buildReadiness } : undefined,
  )
  const addr = await tlsServer.listen()

  const observedRequests: Array<{ readonly url: string; readonly body: string }> = []
  const proxyServer = createHttpsServer({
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
  await new Promise<void>((resolveListen) => {
    proxyServer.listen(0, '127.0.0.1', () => { resolveListen() })
  })
  const proxyAddr = proxyServer.address() as AddressInfo
  const endpointUrl = `https://127.0.0.1:${proxyAddr.port}`

  const rawClient = new RemoteResidentAdminClient({
    endpointUrl,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
  })
  const keys = generateDeviceKeyPair()
  const begin = await rawClient.beginFirstAdminEnrollment({
    memberId: 'admin-f2',
    deviceLabel: 'Carol Mac',
    publicKeyPem: keys.publicKeyPem,
  })
  await deploymentStore.verifySshChallenge({
    tenantId: 'tenant-f2',
    challengeId: begin.challengeId,
    nonce: begin.nonce,
    memberId: 'admin-f2',
    deviceId: begin.deviceId,
    publicKeyFingerprint: keys.publicKeyFingerprint,
    verifiedSshPrincipal: 'carol@host',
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
    tenantId: 'tenant-f2',
    memberId: 'admin-f2',
    deviceId: completed.device.deviceId,
    publicKeyFingerprint: keys.publicKeyFingerprint,
    deviceToken: completed.deviceToken,
  })

  cleanups.push(async () => {
    await desktopStore.close().catch(() => undefined)
    await new Promise<void>(resolveClose => proxyServer.close(() => { resolveClose() }))
    await tlsServer.close().catch(() => undefined)
    await facility.closeAll().catch(() => undefined)
    await sqlite.close().catch(() => undefined)
    unreg()
    await ctx.fiber.dispose().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  return {
    desktopStore,
    rawClient,
    deviceToken: completed.deviceToken,
    adminSessionToken: completed.adminSession.sessionToken,
    wsDir,
    observedRequests,
  }
}

describe('Phase C Finding F2: Desktop Host v4 workflow release flow & legacy compatibility', () => {
  it('preflights, validates, submits, approves, activates v4 workflow and preserves strict legacy capability status', async () => {
    const fx = await createWorkflowFixture({ manifestVersions: [1, 2, 3, 4], workflowsQualified: true })
    const files = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const reviewed = files.files.flatMap(f => (
      f.sha256 === null ? [] : [{ relativePath: f.relativePath, bytes: f.bytes, sha256: f.sha256 }]
    ))

    const wfInput = {
      sourceKind: 'workflow' as const,
      sourceId: EMPLOYEE.id,
      workflowTarget: { workflowId: 'qinghe-application-checklist', workflowVersion: '1.0.0' },
      projectCode: 'proj-qinghe',
      workspaceDir: fx.wsDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
    }

    const preflight = await fx.desktopStore.preflightRelease(wfInput)
    expect(preflight.manifest.manifestVersion).toBe(4)
    expect(preflight.manifest.sourceKind).toBe('workflow')
    expect(preflight.manifest.dispatchTarget).toEqual({
      kind: 'flow',
      workflowId: 'qinghe-application-checklist',
      workflowVersion: '1.0.0',
    })
    expect(preflight.validation.ok).toBe(true)

    const validated = await fx.desktopStore.validateReleaseOnServer(wfInput)
    expect(validated.desktopPreflight.ok).toBe(true)
    expect(validated.linuxValidation.ok).toBe(true)

    const submitted = await fx.desktopStore.submitPublicationRequest({
      ...wfInput,
      audienceScope: 'narrow',
      expectedManifestDigest: preflight.validation.manifestDigest,
    })
    expect(submitted.request.status).toBe('pending')
    expect(submitted.request.sourceKind).toBe('workflow')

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

    // Negotiated v4 Desktop status returns accurate workflow sourceKind and exact workflowTarget.
    const activeV4 = await fx.desktopStore.getCapabilityStatus()
    expect(activeV4?.activeRevision.sourceKind).toBe('workflow')
    expect(activeV4?.activeRevision.workflowTarget).toEqual({
      workflowId: 'qinghe-application-checklist',
      workflowVersion: '1.0.0',
    })

    // Legacy Phase A/B clients posting {} still receive strict Phase A fields without workflowTarget.
    const legacyOrg = await fx.rawClient.getCapabilityStatus(fx.deviceToken)
    expect(legacyOrg?.activeRevision.sourceKind).toBeNull()
    expect(legacyOrg !== null && 'workflowTarget' in legacyOrg.activeRevision).toBe(false)
    const legacyAdmin = await fx.rawClient.getAdminCapabilityStatus(fx.adminSessionToken)
    expect(legacyAdmin?.activeRevision.sourceKind).toBeNull()
    expect(legacyAdmin !== null && 'workflowTarget' in legacyAdmin.activeRevision).toBe(false)
  })

  it('refuses workflow targets on incompatible v1-v3 servers without dropping workflow scope and preserves v1-v3 employee releases', async () => {
    const fx = await createWorkflowFixture({ manifestVersions: [1, 2, 3], workflowsQualified: false })
    const files = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const reviewed = files.files.flatMap(f => (
      f.sha256 === null ? [] : [{ relativePath: f.relativePath, bytes: f.bytes, sha256: f.sha256 }]
    ))

    // Desktop omits includeWorkflowDetails when talking to older v1-v3 servers!
    fx.observedRequests.length = 0
    const capStatus = await fx.desktopStore.getCapabilityStatus()
    expect(capStatus).not.toBeNull()
    const capReq = fx.observedRequests.find(r => r.url === '/v1/org/capabilities/status')
    expect(capReq?.body).toBe('{}')

    const wfInput = {
      sourceKind: 'workflow' as const,
      sourceId: EMPLOYEE.id,
      workflowTarget: { workflowId: 'qinghe-application-checklist', workflowVersion: '1.0.0' },
      projectCode: 'proj-qinghe',
      workspaceDir: fx.wsDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
    }
    const preflight = await fx.desktopStore.preflightRelease(wfInput)
    expect(preflight.manifest.manifestVersion).toBe(4)
    expect(preflight.manifest.sourceKind).toBe('workflow')
    expect(preflight.validation.ok).toBe(false)
    expect(preflight.validation.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toBe(true)

    fx.observedRequests.length = 0
    await expect(fx.desktopStore.validateReleaseOnServer(wfInput)).rejects.toThrow(/manifest v4/i)
    await expect(fx.desktopStore.submitPublicationRequest({
      ...wfInput,
      audienceScope: 'narrow',
    })).rejects.toThrow(/Desktop preflight found/i)
    await expect(fx.desktopStore.publishSharedEmployee({
      ...wfInput,
      audienceScope: 'organization_wide',
      organizationWideConfirmed: true,
      expectedManifestDigest: preflight.validation.manifestDigest,
    })).rejects.toThrow(/Confirm the reviewed employee release/i)
    expect(
      fx.observedRequests.some(r => r.url === '/v1/org/deployments/validate' || r.url === '/v1/org/requests/submit'),
    ).toBe(false)

    // Ordinary v1-v3 single-employee submission on the same older server still succeeds cleanly.
    const plain = await fx.desktopStore.submitPublicationRequest({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      projectCode: 'proj-qinghe',
      workspaceDir: fx.wsDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      audienceScope: 'narrow',
    })
    expect(plain.request.status).toBe('pending')
    expect(plain.request.sourceKind).toBe('employee')
  })

  it('rejects mismatched or unadvertised workflow versions on a v4 server using server-advertised supportedWorkflows', async () => {
    const fx = await createWorkflowFixture({ manifestVersions: [1, 2, 3, 4], workflowsQualified: true })
    const badVersion = await fx.desktopStore.preflightRelease({
      sourceKind: 'workflow',
      sourceId: EMPLOYEE.id,
      workflowTarget: { workflowId: 'qinghe-application-checklist', workflowVersion: '9.9.9' },
      projectCode: 'proj-qinghe',
      workspaceDir: '',
      selectedRelativePaths: [],
      guidelinesFile: '',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
    })
    expect(badVersion.validation.ok).toBe(false)
    expect(badVersion.validation.issues.some(i => i.code === 'UNSUPPORTED_WORKFLOW')).toBe(true)
  })
})
