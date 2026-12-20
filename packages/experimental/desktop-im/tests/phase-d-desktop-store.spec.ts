/**
 * Desktop Host `CloudPublishStore` Phase D integration tests against a real
 * `ResidentAdminTlsServer`, `CloudDeploymentStore`, `CloudConnectorService`, and synthetic Feishu Base HTTP server:
 * - Manifest v5 negotiation, preflight, Linux validation, and reviewed publication submission with `connectorGrants`.
 * - Older server (`manifestVersions: [1, 2, 3, 4]`): returns `null` for `getPhaseDReadiness()` and loudly rejects
 *   connector grants without silently dropping them.
 * - Direct publish (`publishSharedEmployee`) rejects connector grants locally before calling the server.
 * - Live projected record preview, write preparation, `prepareConnectorWriteBroker` returning signed Ed25519
 *   `actionProof` (with ZERO device private key or bearer token exposure), real server acceptance of that Desktop
 *   proof via `decideConnectorWriteWithProof`, and approved single-PUT execution via `executeConnectorWrite`.
 */

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CLOUD_RELEASE_MANIFEST_V5,
  CloudConnectorService,
  CloudDeploymentStore,
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  FeishuBaseCredentialStore,
  FeishuBaseProvider,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  cloudConnectorsDomainSpec,
  cloudDeploymentDomainSpec,
  createLinuxCapabilityInventory,
  generateDeviceKeyPair,
  initAdminRegister,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type VerifiedPerson,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { CloudPublishStore, type CloudPublishStoreOwner } from '../src/cloud-publish-store.ts'
import type { ImSnapshot } from '../src/schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const
const FEISHU_APP_ID = 'cli_phase_d_desktop'
const FEISHU_TENANT_KEY = 'tenant_phase_d_desktop'
const BASE_APP_TOKEN = 'app_desktop_001'
const BASE_TABLE_ID = 'tbl_desktop_001'
const BASE_RECORD_ID = 'rec_desktop_d001'
const KEY_FIELD_ID = 'fld_key_desktop'
const KEY_FIELD_NAME = '记录编号'
const MARKER_FIELD_ID = 'fld_marker_desktop'
const MARKER_FIELD_NAME = '验收标记'
const SECRET_FIELD_NAME = '机密备注'
const CAROL_TOKEN = 'u-synthetic-carol-desktop-token-abcdef12'

const CAROL_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_KEY,
  family: 'open_id',
  value: 'ou_carol_desktop_d',
}

const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-phase-d-desktop-1',
  name: 'Phase D Desktop Employee',
  responsibility: 'Read and prepare updates on enrolled Feishu Base acceptance record.',
  instructions: 'Use enrolled Feishu Base tools only.',
  revision: 1,
  defaultModel: ROUTE,
  capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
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

async function createPhaseDDesktopFixture(options?: { manifestVersions?: readonly number[] }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-d-desktop-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  const credsDir = join(root, 'creds')
  const publishRoot = join(root, 'releases')
  const desktopDir = join(root, 'desktop')
  const wsDir = join(root, 'ws')
  await Promise.all([
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(credsDir, { recursive: true, mode: 0o700 }),
    mkdir(publishRoot, { recursive: true, mode: 0o700 }),
    mkdir(desktopDir, { recursive: true, mode: 0o700 }),
    mkdir(wsDir, { recursive: true, mode: 0o700 }),
  ])
  await writeFile(join(wsDir, 'guidelines.md'), '# Desktop Phase D Guidelines\n')

  const baseState = {
    fields: {
      [KEY_FIELD_NAME]: 'D-001',
      [MARKER_FIELD_NAME]: 'DESKTOP-INIT',
      [SECRET_FIELD_NAME]: 'TOP_SECRET_MUST_NOT_APPEAR',
    } as Record<string, string>,
    putCalls: 0,
  }
  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const c of req) {
      chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c as Uint8Array))
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    return raw ? JSON.parse(raw) as Record<string, unknown> : {}
  }
  const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(payload))
  }
  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
    if (token !== CAROL_TOKEN) {  sendJson(res, 401, { code: 99991663, msg: 'invalid token' }); return }
    if (url.pathname === '/open-apis/authen/v1/user_info') {
      sendJson(res, 200, { code: 0, data: { open_id: CAROL_PERSON.value, tenant_key: FEISHU_TENANT_KEY } }); return
    }
    if (url.pathname === `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/fields`) {
      sendJson(res, 200, {
        code: 0,
        data: {
          items: [
            { field_id: KEY_FIELD_ID, field_name: KEY_FIELD_NAME, type: 1 },
            { field_id: MARKER_FIELD_ID, field_name: MARKER_FIELD_NAME, type: 1 },
            { field_id: 'fld_sec', field_name: SECRET_FIELD_NAME, type: 1 },
          ],
          has_more: false,
        },
      }); return
    }
    if (url.pathname === `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/records/${BASE_RECORD_ID}`) {
      if (req.method === 'GET') {
        sendJson(res, 200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...baseState.fields } } } }); return
      }
      if (req.method === 'PUT') {
        baseState.putCalls += 1
        const body = await readJson(req)
        const fields = body.fields as Record<string, string>
        baseState.fields[MARKER_FIELD_NAME] = fields[MARKER_FIELD_NAME]!
        sendJson(res, 200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...baseState.fields } } } }); return
      }
    }
    sendJson(res, 404, { code: 1254043, msg: 'not found' })
  }
  const mockFeishu = createServer((req, res) => { void handleRequest(req, res) })
  await new Promise<void>(resolve => mockFeishu.listen(0, '127.0.0.1', () =>{  resolve() }))
  cleanups.push(() => new Promise<void>(resolve => mockFeishu.close(() =>{  resolve() })))
  const mockOrigin = `http://127.0.0.1:${(mockFeishu.address() as AddressInfo).port}`

  const registerPath = join(root, 'admin-register.json')
  await initAdminRegister({
    registerPath,
    tenantId: 'tenant-d-desktop',
    organizationName: 'Octopus Phase D Desktop Org',
    firstAdmin: {
      memberId: 'admin-carol',
      displayName: 'Carol Admin',
      sshPrincipal: 'carol@host',
      authorizedProjects: ['proj-phase-d'],
      feishuPerson: CAROL_PERSON,
    },
    hostActor: 'it-root',
  })

  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'store.sqlite'), journalMode: 'wal' })
  const unreg = ctx.storage.backend.register('sqlite:d-desk', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:d-desk', routes: {} })
  const deployDomain = await facility.open(cloudDeploymentDomainSpec)
  const connDomain = await facility.open(cloudConnectorsDomainSpec)
  cleanups.push(async () => {
    unreg()
    await sqlite.close().catch(() => undefined)
    await ctx.fiber.dispose().catch(() => undefined)
  })

  const manifestVersions = options?.manifestVersions ?? [1, 2, 3, 4, 5]
  const supportsV5 = manifestVersions.includes(5)

  const deploymentStore = await CloudDeploymentStore.open({
    domain: deployDomain,
    stateDirectory: stateDir,
    publishRoot,
    adminRegisterPath: registerPath,
    organizationName: 'Octopus Phase D Desktop Org',
    getInventory: () => {
      const base = createLinuxCapabilityInventory({
        tenantId: 'tenant-d-desktop',
        authorizedProjects: ['proj-phase-d'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        installedTools: [
          'ask_user_question', 'read', 'write', 'edit',
          ...(supportsV5 ? [FEISHU_BASE_GET_RECORD_TOOL, FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL] : []),
        ],
        workflowsQualified: true,
        connectorsQualified: supportsV5,
      })
      return { ...base, manifestVersions: [...manifestVersions] }
    },
    initialSeed: { projectCode: 'proj-phase-d', ingressEnabled: false },
  })

  const connectorService = new CloudConnectorService(connDomain, {
    deploymentStore,
    credentialStore: new FeishuBaseCredentialStore({ fallbackDir: credsDir }),
    provider: new FeishuBaseProvider({ domain: mockOrigin, allowCustomOriginForTest: true }),
  })
  if (supportsV5) {
    deploymentStore.setConnectorHooks({
      getConnectorReadiness: () => connectorService.buildReadinessSnapshot({
        readToolRegistered: true,
        prepareWriteToolRegistered: true,
      }),
      onRevisionApproved: async (revId) => { await connectorService.recordRevisionApproved(revId) },
    })
  }

  const cert = await generateCert(root)
  const tlsServer = new ResidentAdminTlsServer(
    { host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath },
    deploymentStore,
    Date.now,
    undefined,
    undefined,
    undefined,
    supportsV5
      ? {
        getPhaseDReadiness: opts => connectorService.buildReadinessSnapshot({
          readToolRegistered: true,
          prepareWriteToolRegistered: true,
          callerMemberId: opts.callerMemberId,
          authorizedProjects: opts.authorizedProjects,
        }),
        listResources: (dev, filter) => Promise.resolve(connectorService.listResources({
          ...(filter.projectCode ? { projectCode: filter.projectCode } : {}),
          authorizedProjects: dev.authorizedProjects,
        })),
        previewResource: (dev, resourceId) => connectorService.readConfiguredRecord({
          resourceId,
          memberId: dev.memberId,
          actorDeviceId: dev.deviceId,
        }),
        prepareWrite: (dev, input) => connectorService.prepareWrite({
          ...input,
          memberId: dev.memberId,
          actorDeviceId: dev.deviceId,
        }),
        listWrites: (dev, filter) => connectorService.listWrites({ ...filter, authorizedProjects: dev.authorizedProjects }),
        getWrite: async (_dev, writeId) => {
          const write = await connectorService.getWrite(writeId)
          if (!write) throw new Error('missing')
          return { write, audit: [] }
        },
        issueWriteChallenge: (dev, input) => connectorService.issueActionChallenge({
          ...input,
          deviceId: dev.deviceId,
          memberId: dev.memberId,
        }),
        decideWrite: (_dev, input) => connectorService.decideWrite(input),
        executeWrite: (dev, input) => connectorService.executeWrite({
          ...input,
          actorMemberId: dev.memberId,
          actorDeviceId: dev.deviceId,
        }),
        reconcileWrite: (_dev, input) => connectorService.reconcileWrite(input),
      }
      : undefined,
  )
  const addr = await tlsServer.listen()
  cleanups.push(() => tlsServer.close())
  const endpointUrl = `https://127.0.0.1:${addr.port}`

  const rawClient = new RemoteResidentAdminClient({
    endpointUrl,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
  })
  const keys = generateDeviceKeyPair()
  const begin = await rawClient.beginFirstAdminEnrollment({
    memberId: 'admin-carol',
    deviceLabel: 'Carol Mac',
    publicKeyPem: keys.publicKeyPem,
  })
  await deploymentStore.verifySshChallenge({
    tenantId: 'tenant-d-desktop',
    challengeId: begin.challengeId,
    nonce: begin.nonce,
    memberId: 'admin-carol',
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

  if (supportsV5) {
    await connectorService.enrollResource({
      resourceId: 'feishu-base-desktop-01',
      label: 'Octopus Phase D 验收',
      projectCode: 'proj-phase-d',
      feishuAppId: FEISHU_APP_ID,
      feishuTenantKey: FEISHU_TENANT_KEY,
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      readProjectionFields: [
        { fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME },
        { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME },
      ],
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      authMode: 'delegated_user_token',
      readEnabled: true,
      writeEnabled: true,
      allowedApproverMemberIds: ['admin-carol'],
    }, 'admin-carol')
    await connectorService.bindDelegatedUserCredential({
      resourceId: 'feishu-base-desktop-01',
      memberId: 'admin-carol',
      feishuOpenId: CAROL_PERSON.value,
      tokenType: 'user_access_token',
      accessToken: CAROL_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }, 'admin-carol')
  }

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
  await desktopStore.saveEnrolledFirstAdminDevice({
    source: 'native_ssh_bootstrap',
    endpointUrl,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
    tenantId: 'tenant-d-desktop',
    memberId: 'admin-carol',
    deviceId: completed.device.deviceId,
    publicKeyFingerprint: keys.publicKeyFingerprint,
    deviceToken: completed.deviceToken,
  })
  // Restore local Ed25519 device signing key (in real Desktop this lives in OS keychain / credentials).
  deviceKey = keys.privateKeyPem
  await desktopStore.getOrgConnectionStatus()

  return { desktopStore, rawClient, wsDir, baseState, completed, keys }
}

describe('Phase D Desktop Host CloudPublishStore', () => {
  it('negotiates manifest v5, blocks direct publish with connector grants, previews projected record, prepares broker Ed25519 proof without secrets, and settles execution', async () => {
    const fx = await createPhaseDDesktopFixture({ manifestVersions: [1, 2, 3, 4, 5] })

    // 1. Readiness & resource list
    const readiness = await fx.desktopStore.getPhaseDReadiness()
    expect(readiness?.tools.qualified).toBe(true)
    expect(readiness?.providerCapabilities.supportsIdempotencyKey).toBe(false)
    const resources = await fx.desktopStore.listConnectorResources()
    expect(resources).toHaveLength(1)

    // 2. Projected preview strips unprojected secret column
    const preview = await fx.desktopStore.previewConnectorResource('feishu-base-desktop-01')
    expect(preview.projectedFields).toEqual({ [KEY_FIELD_NAME]: 'D-001', [MARKER_FIELD_NAME]: 'DESKTOP-INIT' })
    expect(SECRET_FIELD_NAME in preview.projectedFields).toBe(false)

    // 3. Manifest v5 preflight, Linux validation & reviewed submission with connectorGrants
    const listed = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const guidelines = listed.files.find(f => f.relativePath === 'guidelines.md')!
    const releaseInput = {
      sourceKind: 'employee' as const,
      sourceId: EMPLOYEE.id,
      workspaceDir: listed.workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: [{ relativePath: guidelines.relativePath, bytes: guidelines.bytes, sha256: guidelines.sha256! }],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      connectorGrants: {
        private: {
          resources: [{ resourceId: 'feishu-base-desktop-01', connectorKind: 'feishu_base' as const, readRecord: true, updateField: true }],
        },
        group: { resources: [] },
      },
    }
    const preflight = await fx.desktopStore.preflightRelease(releaseInput)
    expect(preflight.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V5)
    expect(preflight.validation.ok).toBe(true)

    const validated = await fx.desktopStore.validateReleaseOnServer(releaseInput)
    expect(validated.desktopPreflight.ok).toBe(true)
    expect(validated.linuxValidation.ok).toBe(true)

    // Direct publish MUST fail locally whenever connectorGrants are present
    await expect(fx.desktopStore.publishSharedEmployee({
      ...releaseInput,
      submissionRequestId: 'direct-block-d-1',
      expectedManifestDigest: preflight.validation.manifestDigest,
      audienceScope: 'organization_wide',
      organizationWideConfirmed: true,
    })).rejects.toThrow(/connector/i)

    const submitted = await fx.desktopStore.submitPublicationRequest({
      ...releaseInput,
      submissionRequestId: 'review-d-1',
      expectedManifestDigest: preflight.validation.manifestDigest,
      audienceScope: 'narrow',
      organizationWideConfirmed: false,
    })
    expect(submitted.request.diffSummary.toolsAdded).toEqual(expect.arrayContaining([
      FEISHU_BASE_GET_RECORD_TOOL,
      FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
    ]))
    expect(submitted.request.diffSummary.connectorCapabilityDiffs?.private.added).toEqual([
      'feishu-base-desktop-01:read_record',
      'feishu-base-desktop-01:update_field',
    ])
    const listedV5 = await fx.desktopStore.listPublicationRequests()
    expect(listedV5.requests[0]?.diffSummary.connectorCapabilityDiffs?.private.added).toEqual([
      'feishu-base-desktop-01:read_record',
      'feishu-base-desktop-01:update_field',
    ])
    const fetchedV5 = await fx.desktopStore.getPublicationRequest(submitted.request.requestId)
    expect(fetchedV5.diffSummary.connectorCapabilityDiffs?.private.added).toEqual([
      'feishu-base-desktop-01:read_record',
      'feishu-base-desktop-01:update_field',
    ])

    // 4. Write prepare -> Host prepareConnectorWriteBroker signs Ed25519 actionProof WITHOUT exposing private key or bearer token!
    const prepared = await fx.desktopStore.prepareConnectorWrite({
      resourceId: 'feishu-base-desktop-01',
      proposedValue: 'DESKTOP-HOST-PASS-D001',
      reason: 'Desktop host broker proof test',
    })
    expect(prepared.state).toBe('prepared')
    expect(fx.baseState.putCalls).toBe(0)

    const brokerCtx = await fx.desktopStore.prepareConnectorWriteBroker({
      writeId: prepared.writeId,
      action: 'approve',
    })
    const serializedBrokerCtx = JSON.stringify(brokerCtx)
    expect(serializedBrokerCtx).not.toContain(fx.completed.deviceToken)
    expect(serializedBrokerCtx).not.toContain(fx.keys.privateKeyPem)
    expect(serializedBrokerCtx).not.toContain(CAROL_TOKEN)

    // Real server verifies the exact Ed25519 proof generated by Desktop Host!
    const decided = await fx.rawClient.decideConnectorWriteWithProof({
      writeId: brokerCtx.record.writeId,
      decision: 'approve',
      expectedBindingDigest: brokerCtx.record.bindingDigest,
      expectedResourceId: brokerCtx.record.resourceId,
      expectedRecordId: brokerCtx.record.recordId,
      expectedFieldId: brokerCtx.record.fieldId,
      expectedFieldName: brokerCtx.record.fieldName,
      expectedProposedValueSha256: brokerCtx.record.proposedValueSha256,
      expectedAudience: brokerCtx.record.audience,
      actionProof: {
        deviceId: brokerCtx.actionProof.deviceId,
        challengeId: brokerCtx.actionProof.challengeId,
        signatureBase64: brokerCtx.actionProof.signatureBase64,
      },
    })
    expect(decided.write.state).toBe('approved')

    // Execute approved write via Desktop Host -> exactly 1 provider PUT!
    const execRes = await fx.desktopStore.executeConnectorWrite({
      writeId: prepared.writeId,
      expectedBindingDigest: prepared.bindingDigest,
    })
    expect(execRes.write.state).toBe('settled')
    expect(execRes.idempotentReplay).toBe(false)
    expect(fx.baseState.putCalls).toBe(1)
    expect(fx.baseState.fields[MARKER_FIELD_NAME]).toBe('DESKTOP-HOST-PASS-D001')
  })

  it('rejects connector grants loudly against older v1-v4 Linux servers without silently dropping them', async () => {
    const fx = await createPhaseDDesktopFixture({ manifestVersions: [1, 2, 3, 4] })
    expect(await fx.desktopStore.getPhaseDReadiness()).toBeNull()
    // Older v1-v4 servers still serve listPublicationRequests cleanly without includeConnectorDetails
    expect((await fx.desktopStore.listPublicationRequests()).requests).toEqual([])

    const listed = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const guidelines = listed.files.find(f => f.relativePath === 'guidelines.md')!
    const oldPreflight = await fx.desktopStore.preflightRelease({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      workspaceDir: listed.workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: [{ relativePath: guidelines.relativePath, bytes: guidelines.bytes, sha256: guidelines.sha256! }],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      connectorGrants: {
        private: {
          resources: [{ resourceId: 'feishu-base-desktop-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }],
        },
        group: { resources: [] },
      },
    })
    // Never silently drops connector grants: keeps manifestVersion 5 and reports validation errors!
    expect(oldPreflight.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V5)
    expect(oldPreflight.validation.ok).toBe(false)
    expect(oldPreflight.validation.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toBe(true)
    await expect(fx.desktopStore.submitPublicationRequest({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      workspaceDir: listed.workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: [{ relativePath: guidelines.relativePath, bytes: guidelines.bytes, sha256: guidelines.sha256! }],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      connectorGrants: {
        private: {
          resources: [{ resourceId: 'feishu-base-desktop-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }],
        },
        group: { resources: [] },
      },
      submissionRequestId: 'old-server-d-reject-1',
      expectedManifestDigest: oldPreflight.validation.manifestDigest,
      audienceScope: 'narrow',
      organizationWideConfirmed: false,
    })).rejects.toThrow()
  })

  it('refuses missing older web grants explicitly on sparse v5 servers without dropping fields while keeping compatible v5 requests valid', async () => {
    const fx = await createPhaseDDesktopFixture({ manifestVersions: [1, 2, 5] })

    const listed = await fx.desktopStore.listWorkspaceReleaseFiles(fx.wsDir)
    const guidelines = listed.files.find(f => f.relativePath === 'guidelines.md')!
    const reviewed = [{ relativePath: guidelines.relativePath, bytes: guidelines.bytes, sha256: guidelines.sha256! }]
    const connectorGrants = {
      private: {
        resources: [{ resourceId: 'feishu-base-desktop-01', connectorKind: 'feishu_base' as const, readRecord: true, updateField: false }],
      },
      group: { resources: [] },
    }

    const sparseCombined = await fx.desktopStore.preflightRelease({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      workspaceDir: listed.workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
      connectorGrants,
    })
    expect(sparseCombined.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V5)
    expect(sparseCombined.manifest.seats[0]?.webGrants).toBeDefined()
    expect(sparseCombined.manifest.seats[0]?.connectorGrants).toBeDefined()
    expect(sparseCombined.validation.ok).toBe(false)
    expect(sparseCombined.validation.issues.map(i => ({ code: i.code, field: i.field }))).toEqual([
      { code: 'UNSUPPORTED_MANIFEST_VERSION', field: 'webGrants' },
    ])
    await expect(fx.desktopStore.submitPublicationRequest({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      workspaceDir: listed.workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
      connectorGrants,
      submissionRequestId: 'sparse-v5-web-reject-1',
      expectedManifestDigest: sparseCombined.validation.manifestDigest,
      audienceScope: 'narrow',
      organizationWideConfirmed: false,
    })).rejects.toMatchObject({ code: 'desktopIm/cloud-invalid-input' })

    const compatibleV5 = await fx.desktopStore.preflightRelease({
      sourceKind: 'employee',
      sourceId: EMPLOYEE.id,
      workspaceDir: listed.workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: reviewed,
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      connectorGrants,
    })
    expect(compatibleV5.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V5)
    expect(compatibleV5.validation.ok, JSON.stringify(compatibleV5.validation.issues)).toBe(true)
  })
})
