/**
 * Comprehensive unit coverage for every authorization, validation, credential, gateway,
 * concurrency-recheck, expiry, proof-verification, reconciliation, and delivery-recheck branch
 * of {@link CloudConnectorService} and {@link parseConnectorSourceRef}.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  CloudConnectorService,
  CloudDeploymentStore,
  ConnectorCredentialError,
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  FeishuBaseCredentialStore,
  FeishuBaseProvider,
  IngressDeploymentRouteStore,
  cloudConnectorsDomainSpec,
  cloudDeploymentDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  initAdminRegister,
  parseConnectorSourceRef,
  personKey,
  signDeviceProof,
  type CloudConnectorWriteRecord,
  type VerifiedPerson,
} from '../src/index.ts'

const FEISHU_APP_ID = 'cli_cov_app_01'
const FEISHU_TENANT_KEY = 'tenant_cov_01'
const BASE_APP_TOKEN = 'bascnCovApp01'
const BASE_TABLE_ID = 'tblCov01'
const BASE_RECORD_ID = 'recCov01'
const KEY_FIELD_ID = 'fldCovKey'
const KEY_FIELD_NAME = '编号'
const MARKER_FIELD_ID = 'fldCovMarker'
const MARKER_FIELD_NAME = '验收标记'

const ALICE: VerifiedPerson = { provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY, family: 'open_id', value: 'ou_alice_cov' }
const BOB: VerifiedPerson = { provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY, family: 'open_id', value: 'ou_bob_cov' }
const CAROL: VerifiedPerson = { provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY, family: 'open_id', value: 'ou_carol_cov' }
const ALICE_TOKEN = 'u-cov-alice-token-secret'
const BOB_TOKEN = 'u-cov-bob-token-secret'
const BOB_TOKEN_ROTATED = 'u-cov-bob-token-rotated-secret'
const GW_TOKEN = 'gw-cov-bearer-secret'
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn().catch(() => undefined)
  }
})

const signProof = signDeviceProof

function mkProof(deviceId: string, privateKeyPem: string, ch: { readonly challengeId: string; readonly canonicalMessage: string }) {
  return {
    deviceId,
    challengeId: ch.challengeId,
    signatureBase64: signProof(privateKeyPem, ch.canonicalMessage),
  }
}

async function startMockProviderServer() {
  const state = {
    recordFields: {
      [KEY_FIELD_NAME]: 'D-001',
      [MARKER_FIELD_NAME]: 'INIT-COV',
    } as Record<string, string | number | boolean | null>,
    getMode: 'ok' as 'ok' | 'denied_403' | 'unavailable_503',
    fieldsMode: 'ok' as 'ok' | 'mismatch',
    putMode: 'settled' as 'settled' | 'failed_400' | 'uncertain_503',
    putCalls: 0,
    onGet: undefined as (() => Promise<void> | void) | undefined,
    onUserInfo: undefined as (() => Promise<void> | void) | undefined,
    onFields: undefined as (() => Promise<void> | void) | undefined,
  }
  const tokens = new Map<string, { open_id: string; union_id: string; tenant_key: string }>([
    [ALICE_TOKEN, { open_id: ALICE.value, union_id: 'on_alice_cov', tenant_key: FEISHU_TENANT_KEY }],
    [BOB_TOKEN, { open_id: BOB.value, union_id: 'on_bob_cov', tenant_key: FEISHU_TENANT_KEY }],
    [BOB_TOKEN_ROTATED, { open_id: BOB.value, union_id: 'on_bob_cov', tenant_key: FEISHU_TENANT_KEY }],
  ])

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json', 'x-tt-logid': 'log-cov-1' })
        res.end(JSON.stringify(body))
      }

      // Caller-scoped gateway endpoint (`POST /gw`)
      if (url.pathname === '/gw') {
        if (bearer !== GW_TOKEN) {
          send(401, { authorized: false, code: 'UNAUTHORIZED', message: 'bad gateway token' })
          return
        }
        const gwReq = JSON.parse(rawBody) as {
          operation: string
          feishuAppId: string
          feishuTenantKey: string
          actor: { feishuOpenId: string }
          target: { recordId: string; writableField?: { fieldName: string }; value?: string }
        }
        if (gwReq.operation === 'feishu_base_get_record') {
          if (state.onGet) await state.onGet()
          if (state.getMode === 'denied_403') {
            send(403, { authorized: false, code: 'GATEWAY_DENIED', message: 'caller forbidden' })
            return
          }
          if (state.getMode === 'unavailable_503') {
            send(503, { authorized: false, code: 'GATEWAY_DOWN', message: 'gateway unavailable' })
            return
          }
          send(200, {
            authorized: true,
            verifiedAppId: gwReq.feishuAppId,
            verifiedTenantKey: gwReq.feishuTenantKey,
            verifiedOpenId: gwReq.actor.feishuOpenId,
            record: { recordId: BASE_RECORD_ID, fields: { ...state.recordFields } },
            providerRequestId: 'gw-req-get',
          })
          return
        }
        if (state.putMode === 'failed_400') {
          send(400, { authorized: false, code: 'GATEWAY_BAD_VALUE', message: 'rejected field value' })
          return
        }
        if (state.putMode === 'uncertain_503') {
          send(503, { authorized: false, code: 'GATEWAY_TIMEOUT', message: 'ambiguous gateway response' })
          return
        }
        if (gwReq.target.writableField !== undefined && gwReq.target.value !== undefined) {
          state.recordFields[gwReq.target.writableField.fieldName] = gwReq.target.value
        }
        send(200, {
          authorized: true,
          verifiedAppId: gwReq.feishuAppId,
          verifiedTenantKey: gwReq.feishuTenantKey,
          verifiedOpenId: gwReq.actor.feishuOpenId,
          record: { recordId: BASE_RECORD_ID, fields: { ...state.recordFields } },
          providerRequestId: 'gw-req-put',
        })
        return
      }

      // Direct delegated Feishu Base endpoints
      const ident = tokens.get(bearer)
      if (url.pathname === '/open-apis/authen/v1/user_info') {
        if (state.onUserInfo) await state.onUserInfo()
        if (!ident) {
          send(401, { code: 99991668, msg: 'invalid token' })
          return
        }
        send(200, { code: 0, data: ident })
        return
      }
      if (url.pathname.endsWith('/fields')) {
        if (state.onFields) await state.onFields()
        if (!ident) {
          send(401, { code: 99991668, msg: 'invalid token' })
          return
        }
        send(200, {
          code: 0,
          data: {
            items: state.fieldsMode === 'mismatch'
              ? [
                { field_id: KEY_FIELD_ID, field_name: KEY_FIELD_NAME, type: 1 },
                { field_id: MARKER_FIELD_ID, field_name: MARKER_FIELD_NAME, type: 2 },
              ]
              : [
                { field_id: KEY_FIELD_ID, field_name: KEY_FIELD_NAME, type: 1 },
                { field_id: MARKER_FIELD_ID, field_name: MARKER_FIELD_NAME, type: 1 },
              ],
          },
        })
        return
      }
      if (url.pathname.includes('/records/')) {
        if (!ident) {
          send(401, { code: 99991668, msg: 'invalid token' })
          return
        }
        if (req.method === 'GET') {
          if (state.onGet) await state.onGet()
          if (state.getMode === 'denied_403') {
            send(403, { code: 1254302, msg: 'RolePermNotAllow' })
            return
          }
          if (state.getMode === 'unavailable_503') {
            send(503, { code: 503, msg: 'upstream down' })
            return
          }
          send(200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...state.recordFields } } } })
          return
        }
        if (req.method === 'PUT') {
          state.putCalls += 1
          if (state.putMode === 'failed_400') {
            send(400, { code: 1254060, msg: 'FieldConvFail' })
            return
          }
          if (state.putMode === 'uncertain_503') {
            send(503, { code: 503, msg: 'timeout' })
            return
          }
          const body = JSON.parse(rawBody) as { fields: Record<string, string> }
          Object.assign(state.recordFields, body.fields)
          send(200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...state.recordFields } } } })
          return
        }
      }
      send(404, { code: 404, msg: 'not found' })
    })()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const close = () => new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  cleanups.push(close)
  return { origin: `http://127.0.0.1:${port}`, state, close }
}

async function createCovHarness(opts?: {
  readonly onBeforeProviderUpdate?: (w: CloudConnectorWriteRecord) => Promise<void> | void
  readonly onAfterProviderUpdateBeforeSettle?: (w: CloudConnectorWriteRecord) => Promise<void> | void
}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-d-svc-cov-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const sqlitePath = join(dir, 'tenant.sqlite')
  const credDir = join(dir, 'creds')
  const publishDir = join(dir, 'deployments')
  const wsDir = join(dir, 'ws')
  const adminRegisterPath = join(dir, 'admin-register.json')
  await Promise.all([
    mkdir(credDir, { recursive: true, mode: 0o700 }),
    mkdir(publishDir, { recursive: true, mode: 0o700 }),
    mkdir(wsDir, { recursive: true, mode: 0o700 }),
  ])
  await writeFile(join(wsDir, 'guidelines.md'), '# Cov guidelines\nTest.', 'utf8')
  const mock = await startMockProviderServer()

  await initAdminRegister({
    registerPath: adminRegisterPath,
    tenantId: 'tenant-cov',
    organizationName: 'Cov Org',
    firstAdmin: {
      memberId: 'mem-alice',
      displayName: 'Alice Admin',
      sshPrincipal: 'alice-cov@host',
      authorizedProjects: ['proj-cov', 'proj-other'],
      feishuPerson: ALICE,
    },
    hostActor: 'test',
  })

  const inventory = createLinuxCapabilityInventory({
    tenantId: 'tenant-cov',
    authorizedProjects: ['proj-cov', 'proj-other'],
    availableModelRoutes: [ROUTE],
    provisionedModelCredentialRefs: ['cred-deepseek'],
    installedTools: ['ask_user_question', 'read', 'write', 'edit', FEISHU_BASE_GET_RECORD_TOOL, FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL],
    workflowsQualified: true,
    connectorsQualified: true,
  })

  let nowMs = Date.parse('2026-12-16T00:00:00.000Z')
  const ctx = new Context()
  new Storage(ctx)
  const sqlite = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
  const unreg = ctx.storage.backend.register('sqlite:cov', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:cov', routes: {} })
  const ingressStore = new IngressDeploymentRouteStore(await facility.open(ingressDeploymentRouteDomainSpec))
  await ingressStore.ensureTenantSeed({ tenantId: 'tenant-cov', revisionId: 'rev-0', ingressEnabled: false })
  ingressStore.setDmBindingHooks({
    activateParticipantDmBinding: async cmd => ({
      status: 'activated',
      bindingKey: `${cmd.provider}:${cmd.appId}:${cmd.tenantId}:${cmd.dmChatId}:${cmd.senderId}`,
    }),
    revokeParticipantDmBinding: async () => ({ revoked: true }),
  })
  const deploymentStore = await CloudDeploymentStore.open({
    domain: await facility.open(cloudDeploymentDomainSpec),
    stateDirectory: dir,
    publishRoot: publishDir,
    adminRegisterPath,
    organizationName: 'Cov Org',
    getInventory: () => inventory,
    ingressCoordinator: ingressStore,
    initialSeed: { projectCode: 'proj-cov', ingressEnabled: false },
  })
  const credStore = new FeishuBaseCredentialStore({ fallbackDir: credDir, now: () => nowMs })
  const provider = new FeishuBaseProvider({ domain: mock.origin, allowCustomOriginForTest: true })
  const connectorDomain = await facility.open(cloudConnectorsDomainSpec)
  const svc = new CloudConnectorService(connectorDomain, {
    deploymentStore,
    credentialStore: credStore,
    provider,
    now: () => nowMs,
    hooks: {
      ...(opts?.onBeforeProviderUpdate !== undefined
        ? { onBeforeProviderUpdate: opts.onBeforeProviderUpdate }
        : {}),
      ...(opts?.onAfterProviderUpdateBeforeSettle !== undefined
        ? { onAfterProviderUpdateBeforeSettle: opts.onAfterProviderUpdateBeforeSettle }
        : {}),
    },
  })
  deploymentStore.setConnectorHooks({
    getConnectorReadiness: () => svc.buildReadinessSnapshot({ readToolRegistered: true, prepareWriteToolRegistered: true }),
    onRevisionApproved: async (revId) => { await svc.recordRevisionApproved(revId) },
    listDisabledConnectorCapabilities: empId => svc.listDisabledConnectorCapabilities(empId),
    getRevisionApprovedAtConnectorSeq: revId => svc.getRevisionApprovedAtConnectorSeq(revId),
    getConnectorAuthSeq: () => svc.getConnectorAuthSeq(),
  })

  cleanups.push(async () => {
    await facility.closeAll().catch(() => undefined)
    unreg()
    await sqlite.close().catch(() => undefined)
    await ctx.fiber.dispose().catch(() => undefined)
  })

  const aliceKeys = generateDeviceKeyPair()
  const beginA = await deploymentStore.beginFirstAdminEnrollment({
    memberId: 'mem-alice',
    deviceLabel: 'Alice Mac',
    publicKeyPem: aliceKeys.publicKeyPem,
  })
  await deploymentStore.verifySshChallenge({
    tenantId: 'tenant-cov',
    challengeId: beginA.challengeId,
    nonce: beginA.nonce,
    memberId: 'mem-alice',
    deviceId: beginA.deviceId,
    publicKeyFingerprint: beginA.publicKeyFingerprint,
    verifiedSshPrincipal: 'alice-cov@host',
    sshKeyKind: 'admin_personal',
  })
  const aliceReg = await deploymentStore.completeFirstAdminEnrollment({
    enrollmentId: beginA.enrollmentId,
    challengeId: beginA.challengeId,
    signatureBase64: signProof(aliceKeys.privateKeyPem, beginA.proofChallenge),
  })
  const adminActor = {
    authKind: 'ssh_session' as const,
    memberId: 'mem-alice',
    deviceId: aliceReg.device.deviceId,
    sessionId: aliceReg.adminSession.sessionId,
    tokenId: `ssh-session:${aliceReg.adminSession.sessionId}`,
    tenantId: 'tenant-cov',
    label: 'Alice Admin',
    authorizedProjects: ['proj-cov', 'proj-other'],
  }

  const enrollMember = async (memberId: string, projects: string[], person?: VerifiedPerson) => {
    const keys = generateDeviceKeyPair()
    const inv = await deploymentStore.createInvitation(adminActor, {
      intendedMemberId: memberId,
      intendedDisplayName: memberId,
      authorizedProjects: projects,
      ...(person !== undefined ? { intendedFeishuPerson: person } : {}),
    })
    const claim = await deploymentStore.claimInvitation({
      inviteCode: inv.inviteCode,
      deviceLabel: `${memberId}-mac`,
      publicKeyPem: keys.publicKeyPem,
    })
    await deploymentStore.confirmMemberEnrollment(adminActor, {
      enrollmentId: claim.enrollmentId,
      verificationCode: claim.verificationCode,
    })
    const done = await deploymentStore.completeMemberEnrollment({
      enrollmentId: claim.enrollmentId,
      signatureBase64: signProof(keys.privateKeyPem, claim.proofChallenge),
    })
    return { keys, deviceId: done.device.deviceId, deviceToken: done.deviceToken }
  }

  const bob = await enrollMember('mem-bob', ['proj-cov'], BOB)
  const carol = await enrollMember('mem-carol', ['proj-cov'], CAROL)
  const daveNoProj = await enrollMember('mem-dave', ['proj-other'], {
    provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY, family: 'open_id', value: 'ou_dave_cov',
  })
  const eveNoFeishu = await enrollMember('mem-eve', ['proj-cov'])

  const baseResourceInput = (resourceId = 'res-cov-1', overrides?: Partial<Parameters<CloudConnectorService['enrollResource']>[0]>) => ({
    resourceId,
    label: `Label ${resourceId}`,
    projectCode: 'proj-cov',
    feishuAppId: FEISHU_APP_ID,
    feishuTenantKey: FEISHU_TENANT_KEY,
    appToken: BASE_APP_TOKEN,
    tableId: BASE_TABLE_ID,
    recordId: BASE_RECORD_ID,
    readProjectionFields: [
      { fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME },
      { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME },
    ],
    writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text' as const, maxLength: 32 },
    authMode: 'delegated_user_token' as const,
    readEnabled: true,
    writeEnabled: true,
    allowedApproverMemberIds: ['mem-alice'],
    ...overrides,
  })

  const publishEmployee = async (optsPub: {
    readonly id: string
    readonly rev: number
    readonly readRecord: boolean
    readonly updateField: boolean
    readonly restoreRead?: boolean
    readonly restoreWrite?: boolean
    readonly v4?: boolean
    readonly activate?: boolean
  }) => {
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: optsPub.id,
          name: `Emp ${optsPub.id}`,
          responsibility: 'Coverage test',
          revision: optsPub.rev,
          instructions: 'Check Base.',
        },
      },
      tenantId: 'tenant-cov',
      projectCode: 'proj-cov',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek',
      inventory,
      ...(optsPub.v4
        ? {}
        : {
          connectorGrants: {
            private: {
              resources: [{ resourceId: 'res-cov-1', connectorKind: 'feishu_base', readRecord: optsPub.readRecord, updateField: optsPub.updateField }],
            },
            group: { resources: [] },
            ...(optsPub.restoreRead || optsPub.restoreWrite
              ? {
                restore: {
                  private: {
                    resources: [{
                      resourceId: 'res-cov-1',
                      connectorKind: 'feishu_base',
                      readRecord: optsPub.restoreRead === true,
                      updateField: optsPub.restoreWrite === true,
                    }],
                  },
                  group: { resources: [] },
                },
              }
              : {}),
          },
        }),
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        approvers: [ALICE],
        readers: [ALICE, BOB, CAROL],
      },
    })
    const bobActor = {
      tenantId: 'tenant-cov',
      organizationName: 'Cov Org',
      memberId: 'mem-bob',
      displayName: 'Bob',
      role: 'member' as const,
      deviceId: bob.deviceId,
      deviceLabel: 'mem-bob-mac',
      publicKeyFingerprint: 'fp-bob',
      authorizedProjects: ['proj-cov'],
      feishuPerson: BOB,
    }
    const sub = await deploymentStore.submitPublicationRequest(bobActor, {
      submissionRequestId: `sub-${optsPub.id}-${optsPub.rev}-${Math.random()}`,
      manifest: derived.manifest,
      files: [...derived.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
      audienceScope: 'narrow',
    })
    const dec = await deploymentStore.decidePublicationRequest(adminActor, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: sub.request.audienceScope,
      expectedBaseActiveRevisionId: sub.request.baseActiveRevisionId,
      autoActivate: optsPub.activate ?? true,
    })
    return { revisionId: sub.request.candidateRevisionId, generation: dec.request.activation?.generation ?? 1 }
  }

  return {
    dir,
    mock,
    deploymentStore,
    credStore,
    connectorDomain,
    svc,
    aliceKeys,
    aliceDeviceId: aliceReg.device.deviceId,
    adminActor,
    bob,
    carol,
    daveNoProj,
    eveNoFeishu,
    enrollMember,
    baseResourceInput,
    publishEmployee,
    getNow: () => nowMs,
    advanceMs: (delta: number) => { nowMs += delta },
  }
}

describe('CloudConnectorService full branch coverage', () => {
  it('covers parseConnectorSourceRef, enrollResource/revokeResource/listResources validations, gateway mode, and credential revocation', async () => {
    // 1. parseConnectorSourceRef edge cases
    expect(parseConnectorSourceRef('file:guidelines.md')).toBeNull()
    expect(parseConnectorSourceRef('connector:no_separator')).toBeNull()
    expect(parseConnectorSourceRef('connector::rec1')).toBeNull()
    expect(parseConnectorSourceRef('connector:res1:')).toBeNull()
    expect(parseConnectorSourceRef('connector:res1:rec1:extra')).toBeNull()
    expect(parseConnectorSourceRef('connector:res1:rec1')).toEqual({ resourceId: 'res1', recordId: 'rec1' })

    const h = await createCovHarness()
    const { svc } = h

    // 2. enrollResource validation branches
    await expect(svc.enrollResource(h.baseResourceInput('res-secret', {
      label: 'Bearer u-secret-token-leak',
    }), 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_INVALID' })

    await expect(svc.enrollResource(h.baseResourceInput('res-dup-field', {
      readProjectionFields: [
        { fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME },
        { fieldId: KEY_FIELD_ID, fieldName: 'OtherName' },
      ],
    }), 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_INVALID' })

    await expect(svc.enrollResource(h.baseResourceInput('res-gw-missing', {
      authMode: 'caller_scoped_gateway',
    }), 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_INVALID' })

    await expect(svc.enrollResource(h.baseResourceInput('res-del-with-gw', {
      authMode: 'delegated_user_token',
      gatewayUrl: `${h.mock.origin}/gw`,
    }), 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_INVALID' })

    await expect(svc.enrollResource(h.baseResourceInput('res-no-approvers', {
      allowedApproverMemberIds: ['   '],
    }), 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_INVALID' })

    await expect(svc.enrollResource(h.baseResourceInput('INVALID ID WITH SPACES!!'), 'mem-alice'))
      .rejects.toMatchObject({ code: 'RESOURCE_INVALID' })

    // 3. Enroll 2 delegated resources + 1 gateway resource across projects, test listResources filters & revokeResource branches
    await svc.enrollResource(h.baseResourceInput('res-cov-1'), 'mem-alice')
    await svc.enrollResource(h.baseResourceInput('res-cov-other', { projectCode: 'proj-other' }), 'mem-alice')
    await svc.enrollResource(h.baseResourceInput('res-gw-1', {
      authMode: 'caller_scoped_gateway',
      gatewayUrl: `${h.mock.origin}/gw`,
    }), 'mem-alice')

    expect(svc.listResources({ projectCode: 'proj-cov' }).map(r => r.resourceId)).toEqual(['res-cov-1', 'res-gw-1'])
    expect(svc.listResources({ authorizedProjects: ['proj-other'] }).map(r => r.resourceId)).toEqual(['res-cov-other'])
    await expect(svc.revokeResource('res-does-not-exist', 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' })
    await svc.revokeResource('res-cov-other', 'mem-alice') // no reason -> reasonCode null
    expect(svc.listResources({ activeOnly: true }).map(r => r.resourceId)).toEqual(['res-cov-1', 'res-gw-1'])

    // 4. bindDelegatedUserCredential denial branches & mapCredentialError variants
    await expect(svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-alice',
      feishuAppId: 'cli_wrong_app',
      feishuOpenId: ALICE.value,
      tokenType: 'user_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app:readonly'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_MISMATCH' })

    await expect(svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-alice',
      feishuOpenId: BOB.value, // wrong open_id for mem-alice
      tokenType: 'user_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app:readonly'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_MISMATCH' })

    // Invalid tokenType -> APP_TOKEN_FORBIDDEN mapped via mapCredentialError (403)
    await expect(svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-alice',
      feishuOpenId: ALICE.value,
      tokenType: 'tenant_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app:readonly'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')).rejects.toMatchObject({ statusCode: 403, code: 'APP_TOKEN_FORBIDDEN' })

    // Empty token -> CREDENTIAL_INVALID (400)
    await expect(svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-alice',
      feishuOpenId: ALICE.value,
      tokenType: 'user_access_token',
      accessToken: '',
      scopes: ['bitable:app:readonly'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')).rejects.toMatchObject({ statusCode: 400, code: 'CREDENTIAL_INVALID' })

    // 5. bindGatewayCredential + gateway read/prepare/execute + buildReadinessSnapshot gateway branch + revokeCredential
    await expect(svc.bindGatewayCredential({
      resourceId: 'res-cov-1', // delegated mode, not gateway!
      bearerToken: GW_TOKEN,
    }, 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_INVALID' })

    await expect(svc.bindGatewayCredential({
      resourceId: 'res-gw-1',
      gatewayUrl: 'http://127.0.0.1:9/wrong',
      bearerToken: GW_TOKEN,
    }, 'mem-alice')).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_MISMATCH' })

    await expect(svc.bindGatewayCredential({
      resourceId: 'res-gw-1',
      bearerToken: '', // triggers mapCredentialError in bindGatewayCredential catch
    }, 'mem-alice')).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })

    // Missing gateway credential on read -> CREDENTIAL_MISSING mapped via resolveProviderAuth catch
    await expect(svc.readConfiguredRecord({ resourceId: 'res-gw-1', memberId: 'mem-alice' }))
      .rejects.toMatchObject({ statusCode: 401, code: 'CREDENTIAL_MISSING' })

    const gwStatus = await svc.bindGatewayCredential({
      resourceId: 'res-gw-1',
      bearerToken: GW_TOKEN,
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')
    expect(gwStatus.configured).toBe(true)

    const gwRead = await svc.readConfiguredRecord({ resourceId: 'res-gw-1', memberId: 'mem-alice' })
    expect(gwRead.projectedFields[MARKER_FIELD_NAME]).toBe('INIT-COV')

    // Readiness snapshot exercises caller_scoped_gateway branch (configured && !expired)
    const snapGw = await svc.buildReadinessSnapshot({
      readToolRegistered: true,
      prepareWriteToolRegistered: true,
      callerMemberId: 'mem-alice',
      authorizedProjects: ['proj-cov'],
    })
    const gwView = snapGw.resources.find(r => r.resourceId === 'res-gw-1')
    expect(gwView?.callerHasReadScope).toBe(true)
    expect(gwView?.callerHasWriteScope).toBe(true)

    // revokeCredential: missing resource, gateway revoke (present + absent), delegated revoke (present + absent)
    await expect(svc.revokeCredential({ resourceId: 'res-nope' }, 'mem-alice'))
      .rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' })
    expect((await svc.revokeCredential({ resourceId: 'res-gw-1' }, 'mem-alice')).removed).toBe(true)
    expect((await svc.revokeCredential({ resourceId: 'res-gw-1' }, 'mem-alice')).removed).toBe(false)

    await svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-alice',
      feishuOpenId: ALICE.value,
      tokenType: 'user_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')
    expect((await svc.revokeCredential({ resourceId: 'res-cov-1', memberId: 'mem-alice' }, 'mem-alice')).removed).toBe(true)
    expect((await svc.revokeCredential({ resourceId: 'res-cov-1', memberId: 'mem-alice' }, 'mem-alice')).removed).toBe(false)
  })

  it('covers member/identity resolution, disable/restore masking, task grants, read/prepare/write/challenge/reconcile/expiry denials, and delivery recheck', async () => {
    let beforeUpdateHookCalls = 0
    let afterUpdateHookCalls = 0
    const h = await createCovHarness({
      onBeforeProviderUpdate: () => { beforeUpdateHookCalls += 1 },
      onAfterProviderUpdateBeforeSettle: () => { afterUpdateHookCalls += 1 },
    })
    const { svc } = h

    await svc.enrollResource(h.baseResourceInput('res-cov-1'), 'mem-alice')
    await svc.enrollResource(h.baseResourceInput('res-ro', { writeEnabled: false }), 'mem-alice')
    await svc.enrollResource(h.baseResourceInput('res-wo', { readEnabled: false }), 'mem-alice')
    await svc.enrollResource(h.baseResourceInput('res-rev'), 'mem-alice')
    await svc.revokeResource('res-rev', 'mem-alice', 'revoked for coverage')

    // Bind credentials for Alice, Bob, Carol
    for (const [memberId, person, token] of [
      ['mem-alice', ALICE, ALICE_TOKEN],
      ['mem-bob', BOB, BOB_TOKEN],
    ] as const) {
      await svc.bindDelegatedUserCredential({
        resourceId: 'res-cov-1',
        memberId,
        feishuOpenId: person.value,
        tokenType: 'user_access_token',
        accessToken: token,
        scopes: ['bitable:app:readonly', 'bitable:app'],
        expiresAt: '2099-01-01T00:00:00.000Z',
      }, 'mem-alice')
    }
    await svc.bindDelegatedUserCredential({
      resourceId: 'res-wo',
      memberId: 'mem-bob',
      feishuOpenId: BOB.value,
      tokenType: 'user_access_token',
      accessToken: BOB_TOKEN,
      scopes: ['bitable:app'], // write-only scope -> preview read hits catch branch
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')

    // 1. requireActiveResource & resolveVerifiedMemberFeishuIdentity branches
    await expect(svc.readConfiguredRecord({ resourceId: 'res-missing', memberId: 'mem-alice' }))
      .rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' })
    await expect(svc.readConfiguredRecord({ resourceId: 'res-rev', memberId: 'mem-alice' }))
      .rejects.toMatchObject({ code: 'RESOURCE_REVOKED' })
    await expect(svc.readConfiguredRecord({ resourceId: 'res-wo', memberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'READ_NOT_ENABLED' })
    await expect(svc.readConfiguredRecord({ resourceId: 'res-cov-1', memberId: 'mem-ghost' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })
    await expect(svc.readConfiguredRecord({ resourceId: 'res-cov-1', memberId: 'mem-dave' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })
    await expect(svc.readConfiguredRecord({ resourceId: 'res-cov-1', memberId: 'mem-eve' }))
      .rejects.toMatchObject({ code: 'MISSING_VERIFIED_FEISHU_BINDING' })

    // Revoke all devices of mem-eve -> hasAllDevicesRevoked branch
    await h.deploymentStore.revokeDeviceAsAdmin(h.adminActor, h.eveNoFeishu.deviceId, 'revoke all')
    await expect(svc.readConfiguredRecord({ resourceId: 'res-cov-1', memberId: 'mem-eve' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })

    // 2. disableConnectorCapability branches + listDisabledConnectorCapabilities filter + explicit restore
    await expect(svc.disableConnectorCapability({
      employeeId: 'emp-cov',
      resourceId: 'res-missing',
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: svc.getConnectorAuthSeq(),
      operationId: 'op-missing-res',
    }, 'mem-alice')).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' })

    const dis1 = await svc.disableConnectorCapability({
      employeeId: 'emp-cov',
      resourceId: 'res-cov-1',
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: svc.getConnectorAuthSeq(),
      operationId: 'op-cov-dis-1',
    }, 'mem-alice')
    expect(svc.listDisabledConnectorCapabilities('emp-other-emp')).toEqual([])
    expect(svc.listDisabledConnectorCapabilities('emp-cov')).toHaveLength(1)
    // Same operationId with DIFFERENT target -> WRITE_DUPLICATE_CONFLICT
    await expect(svc.disableConnectorCapability({
      employeeId: 'emp-cov',
      resourceId: 'res-cov-1',
      operation: 'update_field',
      audience: 'private',
      expectedConnectorAuthSeq: svc.getConnectorAuthSeq(),
      operationId: 'op-cov-dis-1',
    }, 'mem-alice')).rejects.toMatchObject({ code: 'WRITE_DUPLICATE_CONFLICT' })
    expect(dis1.disabled.disabledAtSeq).toBeGreaterThan(0)

    // Publish v4 revision (no connector grants), v5 read-only, then v5 with restore
    const revV4 = await h.publishEmployee({ id: 'emp-cov', rev: 1, readRecord: false, updateField: false, v4: true })
    const revNoGrant = await h.publishEmployee({ id: 'emp-cov', rev: 2, readRecord: false, updateField: true })
    const revMasked = await h.publishEmployee({ id: 'emp-cov', rev: 3, readRecord: true, updateField: true })
    const revRestored = await h.publishEmployee({ id: 'emp-cov', rev: 4, readRecord: true, updateField: true, restoreRead: true })

    // Task context grant errors on readConfiguredRecord
    const mkTc = (revisionId: string, overrides?: Partial<Parameters<CloudConnectorService['readConfiguredRecord']>[0]['taskContext']>) => ({
      deliveryKey: 'dk-cov-1',
      taskId: 'task-cov-1',
      revisionId,
      generation: 1,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private' as const,
      memberId: 'mem-bob',
      personKey: personKey(BOB),
      ...overrides,
    })
    await expect(svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: mkTc(revRestored.revisionId, { projectCode: 'proj-other' }),
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })
    await expect(svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: mkTc('rev-nonexistent'),
    })).rejects.toMatchObject({ code: 'REVISION_REVOKED' })
    await expect(svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: mkTc(revV4.revisionId),
    })).rejects.toMatchObject({ code: 'CAPABILITY_NOT_GRANTED' })
    await expect(svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: mkTc(revNoGrant.revisionId),
    })).rejects.toMatchObject({ code: 'CAPABILITY_NOT_GRANTED' })
    await expect(svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: mkTc(revMasked.revisionId),
    })).rejects.toMatchObject({ code: 'CAPABILITY_DISABLED' })
    await expect(svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: mkTc(revRestored.revisionId, { personKey: personKey(ALICE) }),
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })

    // Provider denied (403) and unavailable (503) on readConfiguredRecord
    h.mock.state.getMode = 'denied_403'
    await expect(svc.readConfiguredRecord({ resourceId: 'res-cov-1', memberId: 'mem-bob' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'PROVIDER_DENIED' })
    h.mock.state.getMode = 'unavailable_503'
    await expect(svc.readConfiguredRecord({ resourceId: 'res-cov-1', memberId: 'mem-bob' }))
      .rejects.toMatchObject({ statusCode: 503, code: 'PROVIDER_UNAVAILABLE' })
    h.mock.state.getMode = 'ok'

    // Restored revision succeeds and creates a task record ref!
    const okRead = await svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: mkTc(revRestored.revisionId),
    })
    expect(okRead.recordRef).not.toBeNull()

    // 3. prepareWrite validation, preview fallback, and mid-I/O recheck branches
    await expect(svc.prepareWrite({ resourceId: 'res-ro', memberId: 'mem-bob', proposedValue: 'X' }))
      .rejects.toMatchObject({ code: 'WRITE_NOT_ENABLED' })
    await expect(svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'bad\0nul' }))
      .rejects.toMatchObject({ code: 'VALUE_INVALID' })
    await expect(svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'x'.repeat(40) }))
      .rejects.toMatchObject({ code: 'VALUE_INVALID' })
    await expect(svc.prepareWrite({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      proposedValue: 'OK',
      taskContext: mkTc(revRestored.revisionId, { projectCode: 'proj-other' }),
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })
    await expect(svc.prepareWrite({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      proposedValue: 'OK',
      taskContext: mkTc(revRestored.revisionId, { personKey: personKey(ALICE) }),
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })

    // Preview read: non-string field value (number & null), provider unavailable (read_unavailable), and write-only catch branch
    h.mock.state.recordFields[MARKER_FIELD_NAME] = 42
    const prepNum = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-NUM', clientRequestId: 'cid-dup-test' })
    expect(prepNum.preview.currentFieldValue).toBe('42')
    // Duplicate clientRequestId with different proposedValue -> WRITE_DUPLICATE_CONFLICT
    await expect(svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-DIFF', clientRequestId: 'cid-dup-test' }))
      .rejects.toMatchObject({ code: 'WRITE_DUPLICATE_CONFLICT' })

    h.mock.state.recordFields[MARKER_FIELD_NAME] = null
    const prepNull = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-NULL' })
    expect(prepNull.preview.currentFieldValue).toBeNull()
    h.mock.state.recordFields[MARKER_FIELD_NAME] = 'INIT-COV'

    h.mock.state.getMode = 'unavailable_503'
    const prepUnavail = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-UNAVAIL' })
    expect(prepUnavail.preview.previewReadStatus).toBe('read_unavailable')
    h.mock.state.getMode = 'ok'

    // Write-only resource (readEnabled: false) skips preview read, and resource with readEnabled: true + missing read scope hits catch
    const prepWo = await svc.prepareWrite({ resourceId: 'res-wo', memberId: 'mem-bob', proposedValue: 'V-WO' })
    expect(prepWo.preview.previewReadStatus).toBe('write_only_no_read_preview')
    await svc.enrollResource(h.baseResourceInput('res-wo-read-on', { readEnabled: true, writeEnabled: true }), 'mem-alice')
    await svc.bindDelegatedUserCredential({
      resourceId: 'res-wo-read-on',
      memberId: 'mem-bob',
      feishuOpenId: BOB.value,
      tokenType: 'user_access_token',
      accessToken: BOB_TOKEN,
      scopes: ['base:record:update'], // write-only -> resolveProviderAuth('read_record') throws -> catch sets read_unavailable
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')
    const prepCatch = await svc.prepareWrite({ resourceId: 'res-wo-read-on', memberId: 'mem-bob', proposedValue: 'V-CATCH' })
    expect(prepCatch.preview.previewReadStatus).toBe('read_unavailable')

    // Disable write mid-preview I/O -> post-I/O liveResource.writeEnabled check rejects!
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await svc.enrollResource(h.baseResourceInput('res-cov-1', { writeEnabled: false }), 'mem-alice')
    }
    await expect(svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-RACE-DIS' }))
      .rejects.toMatchObject({ code: 'WRITE_NOT_ENABLED' })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { writeEnabled: true }), 'mem-alice')

    // 4. issueActionChallenge / verifyActionProofLocked / decideWrite / reject / expiry / reconcile / executeWrite branches
    expect(await svc.getWrite('nonexistent-write-id')).toBeUndefined()
    await expect(svc.issueActionChallenge({
      writeId: 'nonexistent-write-id',
      action: 'approve',
      expectedBindingDigest: 'a'.repeat(64),
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })).rejects.toMatchObject({ code: 'WRITE_NOT_FOUND' })

    const wReject = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-REJ' })
    await expect(svc.issueActionChallenge({
      writeId: wReject.writeId,
      action: 'approve',
      expectedBindingDigest: '0'.repeat(64),
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })).rejects.toMatchObject({ code: 'BINDING_MISMATCH' })
    await expect(svc.issueActionChallenge({
      writeId: wReject.writeId,
      action: 'reconcile',
      expectedBindingDigest: wReject.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' })

    // Reject path + challenge error branches (unknown, wrong binding, wrong signature, replayed, expired)
    const chRej = await svc.issueActionChallenge({
      writeId: wReject.writeId,
      action: 'reject',
      expectedBindingDigest: wReject.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    await expect(svc.decideWrite({
      writeId: wReject.writeId,
      decision: 'reject',
      expectedBindingDigest: wReject.bindingDigest,
      actionProof: { deviceId: h.aliceDeviceId, challengeId: 'unknown-ch', signatureBase64: 'AA==' },
    })).rejects.toMatchObject({ code: 'PROOF_INVALID' })
    await expect(svc.decideWrite({
      writeId: wReject.writeId,
      decision: 'approve', // action mismatch vs 'reject' challenge!
      expectedBindingDigest: wReject.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chRej),
    })).rejects.toMatchObject({ code: 'BINDING_MISMATCH' })
    await expect(svc.decideWrite({
      writeId: wReject.writeId,
      decision: 'reject',
      expectedBindingDigest: wReject.bindingDigest,
      actionProof: { deviceId: h.aliceDeviceId, challengeId: chRej.challengeId, signatureBase64: Buffer.alloc(64).toString('base64') },
    })).rejects.toMatchObject({ code: 'PROOF_INVALID' })
    const rejectedRec = await svc.decideWrite({
      writeId: wReject.writeId,
      decision: 'reject',
      expectedBindingDigest: wReject.bindingDigest,
      reason: 'Not needed',
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chRej),
    })
    expect(rejectedRec.state).toBe('rejected')
    // Cannot issue approve challenge on rejected write
    await expect(svc.issueActionChallenge({
      writeId: wReject.writeId,
      action: 'approve',
      expectedBindingDigest: wReject.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' })
    // Replaying consumed challenge on another write fails with PROOF_REPLAYED
    const w2 = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-W2' })
    await expect(svc.decideWrite({
      writeId: w2.writeId,
      decision: 'reject',
      expectedBindingDigest: w2.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chRej),
    })).rejects.toMatchObject({ code: 'PROOF_REPLAYED' })

    // Challenge issued for revoked/mismatched device
    const chBob = await svc.issueActionChallenge({
      writeId: w2.writeId,
      action: 'reject',
      expectedBindingDigest: w2.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    // Advance clock past challenge TTL (10 minutes) -> PROOF_EXPIRED (write still unexpired at 15 min)
    h.advanceMs(6 * 60_000)
    await expect(svc.decideWrite({
      writeId: w2.writeId,
      decision: 'reject',
      expectedBindingDigest: w2.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chBob),
    })).rejects.toMatchObject({ code: 'PROOF_EXPIRED' })

    // Test listWrites with all filters + prepared write expiry via recoverInterruptedWrites & getWrite
    const wExpPrep = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-EXP-PREP' })
    const wExpAppr = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-EXP-APPR' })
    const chExpAppr = await svc.issueActionChallenge({
      writeId: wExpAppr.writeId,
      action: 'approve',
      expectedBindingDigest: wExpAppr.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    await svc.decideWrite({
      writeId: wExpAppr.writeId,
      decision: 'approve',
      expectedBindingDigest: wExpAppr.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chExpAppr),
    })
    const allFiltered = await svc.listWrites({
      projectCode: 'proj-cov',
      authorizedProjects: ['proj-cov'],
      resourceId: 'res-cov-1',
      state: 'approved',
    })
    expect(allFiltered.some(w => w.writeId === wExpAppr.writeId)).toBe(true)
    expect(await svc.listWrites({ projectCode: 'proj-other' })).toEqual([])
    expect(await svc.listWrites({ authorizedProjects: ['proj-other'] })).toEqual([])
    expect(await svc.listWrites({ resourceId: 'res-ro' })).toEqual([])
    expect(await svc.listWrites({ taskId: 'task-none' })).toEqual([])
    expect(await svc.listWrites({ state: 'settled' })).toEqual([])

    // Advance past BOTH prepared TTL & approval TTL -> recoverInterruptedWrites expires both,
    // and getWrite/executeWrite/decideWrite report expired.
    const wExpGet = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-EXP-GET' })
    h.advanceMs(30 * 60_000)
    expect((await svc.getWrite(wExpGet.writeId))?.state).toBe('expired')
    const recov = await svc.recoverInterruptedWrites()
    expect(recov.expiredWriteIds).toContain(wExpPrep.writeId)
    expect(recov.expiredWriteIds).toContain(wExpAppr.writeId)
    await expect(svc.decideWrite({
      writeId: wExpPrep.writeId,
      decision: 'approve',
      expectedBindingDigest: wExpPrep.bindingDigest,
      actionProof: { deviceId: h.aliceDeviceId, challengeId: 'any', signatureBase64: 'AA==' },
    })).rejects.toMatchObject({ code: 'WRITE_EXPIRED' })
    await expect(svc.executeWrite({ writeId: wExpAppr.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' })

    // 5. executeWrite: failed (400), hooks (onBefore/onAfter), unauthorized caller, wrong digest, non-approved state,
    //    target drift, approver removal, submitted->uncertain recovery, and uncertain reconcile edge cases!
    const wFail = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-FAIL-400' })
    // Cannot execute while still 'prepared'
    await expect(svc.executeWrite({ writeId: wFail.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' })
    await expect(svc.executeWrite({ writeId: wFail.writeId, actorMemberId: 'mem-bob', expectedBindingDigest: '0'.repeat(64) }))
      .rejects.toMatchObject({ code: 'BINDING_MISMATCH' })
    await expect(svc.executeWrite({ writeId: wFail.writeId, actorMemberId: 'mem-dave' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })
    await expect(svc.executeWrite({ writeId: wFail.writeId, actorMemberId: 'mem-carol' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })

    const chFail = await svc.issueActionChallenge({
      writeId: wFail.writeId,
      action: 'approve',
      expectedBindingDigest: wFail.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    await svc.decideWrite({
      writeId: wFail.writeId,
      decision: 'approve',
      expectedBindingDigest: wFail.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chFail),
    })
    h.mock.state.putMode = 'failed_400'
    const resFail = await svc.executeWrite({ writeId: wFail.writeId, actorMemberId: 'mem-bob' })
    expect(resFail.record.state).toBe('failed')
    expect(beforeUpdateHookCalls).toBe(1)
    expect(afterUpdateHookCalls).toBe(1)
    h.mock.state.putMode = 'settled'

    // Write goes uncertain (503) -> test reconcileWrite denials (wrong state, wrong digest,
    // empty reason, non-approver) & confirmed_applied without observedValue!
    const wUnc = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-UNC-REC' })
    await expect(svc.reconcileWrite({
      writeId: wUnc.writeId,
      outcome: 'confirmed_applied',
      reason: 'not uncertain yet',
      expectedBindingDigest: wUnc.bindingDigest,
      actionProof: { deviceId: h.aliceDeviceId, challengeId: 'any', signatureBase64: 'AA==' },
    })).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' })
    const chUncAppr = await svc.issueActionChallenge({
      writeId: wUnc.writeId,
      action: 'approve',
      expectedBindingDigest: wUnc.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    await svc.decideWrite({
      writeId: wUnc.writeId,
      decision: 'approve',
      expectedBindingDigest: wUnc.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chUncAppr),
    })
    h.mock.state.putMode = 'uncertain_503'
    expect((await svc.executeWrite({ writeId: wUnc.writeId, actorMemberId: 'mem-bob' })).record.state).toBe('uncertain')
    h.mock.state.putMode = 'settled'

    await expect(svc.issueActionChallenge({
      writeId: wUnc.writeId,
      action: 'reconcile',
      expectedBindingDigest: wUnc.bindingDigest,
      deviceId: h.carol.deviceId,
      memberId: 'mem-carol', // neither designated approver nor admin
    })).rejects.toMatchObject({ code: 'NOT_DESIGNATED_APPROVER' })

    const chRec = await svc.issueActionChallenge({
      writeId: wUnc.writeId,
      action: 'reconcile',
      expectedBindingDigest: wUnc.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    await expect(svc.reconcileWrite({
      writeId: wUnc.writeId,
      outcome: 'confirmed_applied',
      reason: 'ok',
      expectedBindingDigest: '0'.repeat(64),
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chRec),
    })).rejects.toMatchObject({ code: 'BINDING_MISMATCH' })
    await expect(svc.reconcileWrite({
      writeId: wUnc.writeId,
      outcome: 'confirmed_applied',
      reason: '   ',
      expectedBindingDigest: wUnc.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chRec),
    })).rejects.toMatchObject({ code: 'VALUE_INVALID' })

    const reconciled = await svc.reconcileWrite({
      writeId: wUnc.writeId,
      outcome: 'confirmed_applied',
      reason: 'Verified directly in Base',
      expectedBindingDigest: wUnc.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chRec),
    })
    expect(reconciled.state).toBe('settled')
    expect(reconciled.observedWrittenValue).toBe('V-UNC-REC')

    // 6. Submitted write directly encountered by executeWrite -> transitions to uncertain idempotently
    const wSub = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-SUB' })
    const writesTable = h.connectorDomain.table('write_intents')
    await writesTable.put(wSub.writeId, { ...wSub, state: 'submitted' })
    const subReplay = await svc.executeWrite({ writeId: wSub.writeId, actorMemberId: 'mem-bob' })
    expect(subReplay.idempotentReplay).toBe(true)
    expect(subReplay.record.state).toBe('uncertain')

    // Target/approver/writeEnabled drift checks in decideWrite & executeWrite
    const wDrift = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-DRIFT' })
    const chDrift = await svc.issueActionChallenge({
      writeId: wDrift.writeId,
      action: 'approve',
      expectedBindingDigest: wDrift.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { writeEnabled: false }), 'mem-alice')
    await expect(svc.issueActionChallenge({
      writeId: wDrift.writeId,
      action: 'approve',
      expectedBindingDigest: wDrift.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })).rejects.toMatchObject({ code: 'RESOURCE_REVOKED' })
    await expect(svc.decideWrite({
      writeId: wDrift.writeId,
      decision: 'approve',
      expectedBindingDigest: wDrift.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chDrift),
    })).rejects.toMatchObject({ code: 'WRITE_NOT_ENABLED' })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { writeEnabled: true, allowedApproverMemberIds: ['mem-bob'] }), 'mem-alice')
    await expect(svc.decideWrite({
      writeId: wDrift.writeId,
      decision: 'approve',
      expectedBindingDigest: wDrift.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chDrift),
    })).rejects.toMatchObject({ code: 'NOT_DESIGNATED_APPROVER' })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { writeEnabled: true, allowedApproverMemberIds: ['mem-alice'] }), 'mem-alice')
    await svc.decideWrite({
      writeId: wDrift.writeId,
      decision: 'approve',
      expectedBindingDigest: wDrift.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chDrift),
    })
    // Now drift writeEnabled, recordId, and allowedApproverMemberIds before executeWrite!
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { writeEnabled: false }), 'mem-alice')
    await expect(svc.executeWrite({ writeId: wDrift.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'WRITE_NOT_ENABLED' })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { recordId: 'recOther99' }), 'mem-alice')
    await expect(svc.executeWrite({ writeId: wDrift.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'BINDING_MISMATCH' })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { allowedApproverMemberIds: ['mem-bob'] }), 'mem-alice')
    await expect(svc.executeWrite({ writeId: wDrift.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'NOT_DESIGNATED_APPROVER' })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { allowedApproverMemberIds: ['mem-alice'] }), 'mem-alice')

    // 7. recordCarriedConnectorRecordRefs & verifyTaskRecordRefsForDelivery edge branches
    await svc.recordCarriedConnectorRecordRefs({
      deliveryKey: 'dk-empty',
      taskId: 'task-empty',
      revisionId: revRestored.revisionId,
      generation: 1,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      retrievedByMemberId: 'mem-bob',
      retrievedByPersonKey: personKey(BOB),
      sourceRefs: ['guidelines.md'], // zero connector refs -> early return
    })
    await svc.recordCarriedConnectorRecordRefs({
      deliveryKey: 'dk-unknown',
      taskId: 'task-unknown',
      revisionId: revRestored.revisionId,
      generation: 1,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      retrievedByMemberId: 'mem-bob',
      retrievedByPersonKey: personKey(BOB),
      sourceRefs: ['connector:res-unknown:rec1', `connector:res-cov-1:${BASE_RECORD_ID}`],
    })
    expect(svc.listTaskRecordRefs({ deliveryKey: 'dk-unknown' })).toHaveLength(1)

    // No refs -> allowed (checkedRefs: 0)
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: ['guidelines.md'],
    })).toEqual({ allowed: true, checkedRefs: 0 })

    // Malformed connector ref -> CONNECTOR_RESOURCE_REVOKED
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: ['connector:malformed_only'],
    })).toMatchObject({ allowed: false, code: 'CONNECTOR_RESOURCE_REVOKED' })

    // Empty recipients -> RECIPIENT_SCOPE_UNVERIFIABLE
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'group',
      recipients: [],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'RECIPIENT_SCOPE_UNVERIFIABLE' })

    // Revoked resource -> CONNECTOR_RESOURCE_REVOKED
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: [`connector:res-rev:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'CONNECTOR_RESOURCE_REVOKED' })

    // Live grant masked -> CAPABILITY_DISABLED
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revMasked.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'CAPABILITY_DISABLED' })

    // Unknown recipient (memberId: null, unknown personKey) -> RECIPIENT_UNVERIFIED
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: null, personKey: 'feishu:unknown:person' }],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'RECIPIENT_UNVERIFIED' })

    // Carol has org membership (resolved via memberMatch with memberId: null) but NO delegated credential -> CREDENTIAL_MISSING
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: null, personKey: personKey(CAROL) }],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'CREDENTIAL_MISSING' })

    // Unknown/non-ConnectorCredentialError mapping sanity check via direct throw simulation
    const origResolve = h.credStore.resolveDelegatedUserToken.bind(h.credStore)
    h.credStore.resolveDelegatedUserToken = async () => {
      throw new ConnectorCredentialError('CREDENTIAL_STORAGE_INSECURE', 'insecure fallback')
    }
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'CREDENTIAL_INVALID' })
    h.credStore.resolveDelegatedUserToken = async () => {
      throw new Error('unexpected io boom')
    }
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'CREDENTIAL_INVALID' })
    h.credStore.resolveDelegatedUserToken = async () => {
      throw 'raw-non-error-string'
    }
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revRestored.revisionId,
      employeeId: 'emp-cov',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'CREDENTIAL_INVALID' })
    h.credStore.resolveDelegatedUserToken = origResolve
  })

  it('covers mid-flight races, tamper detection, revoked grants/revisions, approval expiry refresh, and write-count aggregation', async () => {
    const h = await createCovHarness()
    const { svc } = h
    await svc.enrollResource(h.baseResourceInput('res-cov-1'), 'mem-alice')
    await svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      feishuOpenId: BOB.value,
      tokenType: 'user_access_token',
      accessToken: BOB_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')

    // 1. Write-only task grant skips preview read during prepareWrite (L1879) + revoked revision check (L1529)
    const revWriteOnly = await h.publishEmployee({ id: 'emp-cov-2', rev: 1, readRecord: false, updateField: true })
    const revToRevoke = await h.publishEmployee({ id: 'emp-cov-2', rev: 2, readRecord: true, updateField: true })
    const prepTaskWo = await svc.prepareWrite({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      proposedValue: 'V-TASK-WO',
      taskContext: {
        deliveryKey: 'dk-wo-1',
        taskId: 'task-wo-1',
        revisionId: revWriteOnly.revisionId,
        generation: 1,
        employeeId: 'emp-cov-2',
        projectCode: 'proj-cov',
        audience: 'private',
        memberId: 'mem-bob',
        personKey: personKey(BOB),
      },
    })
    expect(prepTaskWo.preview.previewReadStatus).toBe('write_only_no_read_preview')

    await h.deploymentStore.revokeRevision(h.adminActor, revToRevoke.revisionId, 'revoked for test')
    await expect(svc.readConfiguredRecord({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      taskContext: {
        deliveryKey: 'dk-rev-1',
        taskId: 'task-rev-1',
        revisionId: revToRevoke.revisionId,
        generation: 1,
        employeeId: 'emp-cov-2',
        projectCode: 'proj-cov',
        audience: 'private',
        memberId: 'mem-bob',
        personKey: personKey(BOB),
      },
    })).rejects.toMatchObject({ code: 'REVISION_REVOKED' })

    // 2. Post-I/O clientRequestId dedup inside prepareWrite (L1927-1928)
    const writesTable = h.connectorDomain.table('write_intents')
    const baseTemplate = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-DEDUP-IO', clientRequestId: 'cid-seed-io' })
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await writesTable.put('w-injected-dedup', {
        ...baseTemplate,
        writeId: 'w-injected-dedup',
        clientRequestId: 'cid-race-io',
      })
    }
    const dedupedAfterIo = await svc.prepareWrite({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      proposedValue: 'V-DEDUP-IO',
      clientRequestId: 'cid-race-io',
    })
    expect(dedupedAfterIo.writeId).toBe('w-injected-dedup')

    // 3. listWrites sorting (>= 2 writes, L2897) & buildReadinessSnapshot writeCounts loop (L3452)
    const allWrites = await svc.listWrites()
    expect(allWrites.length).toBeGreaterThanOrEqual(2)
    const readyWithWrites = await svc.buildReadinessSnapshot({
      readToolRegistered: true,
      prepareWriteToolRegistered: true,
      callerMemberId: 'mem-bob',
    })
    expect(readyWithWrites.writeCounts.prepared).toBeGreaterThanOrEqual(2)

    // 4. Reject without reason (L2263) + device member mismatch & revoked device on proof verification (L2140-2146)
    const wRejNoReason = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-REJ-NULL' })
    const chRejNull = await svc.issueActionChallenge({
      writeId: wRejNoReason.writeId,
      action: 'reject',
      expectedBindingDigest: wRejNoReason.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    const rejNull = await svc.decideWrite({
      writeId: wRejNoReason.writeId,
      decision: 'reject',
      expectedBindingDigest: wRejNoReason.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chRejNull),
    })
    expect(rejNull.decisionReason).toBeNull()

    const wProof = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'V-PROOF' })
    const chMismatch = await svc.issueActionChallenge({
      writeId: wProof.writeId,
      action: 'approve',
      expectedBindingDigest: wProof.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    const challengesTable = h.connectorDomain.table('action_challenges')
    const storedCh = challengesTable.get(chMismatch.challengeId)
    if (storedCh === undefined) throw new Error('expected challenge to exist')
    await challengesTable.put(chMismatch.challengeId, { ...storedCh, memberId: 'mem-bob' })
    await expect(svc.decideWrite({
      writeId: wProof.writeId,
      decision: 'approve',
      expectedBindingDigest: wProof.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chMismatch),
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })

    // 5. executeWrite tamper detection (L2499-2509), requester Feishu identity mismatch (L2388-2389),
    //    and Phase 3 post-credential-I/O expiry (L2533-2534) & state change (L2552-2553)
    const approveWrite = async (val: string) => {
      const w = await svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: val })
      const ch = await svc.issueActionChallenge({
        writeId: w.writeId,
        action: 'approve',
        expectedBindingDigest: w.bindingDigest,
        deviceId: h.aliceDeviceId,
        memberId: 'mem-alice',
      })
      return svc.decideWrite({
        writeId: w.writeId,
        decision: 'approve',
        expectedBindingDigest: w.bindingDigest,
        actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, ch),
      })
    }

    const wTamper = await approveWrite('V-TAMPER')
    await writesTable.put(wTamper.writeId, { ...wTamper, proposedValue: 'V-MODIFIED-AFTER-APPROVAL' })
    await expect(svc.executeWrite({ writeId: wTamper.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'BINDING_MISMATCH' })

    const wIdMismatch = await approveWrite('V-ID-MISMATCH')
    await writesTable.put(wIdMismatch.writeId, { ...wIdMismatch, requesterFeishuOpenId: 'ou_different_person' })
    // requesterFeishuOpenId is checked against live member identity in verifyLiveWriteDispatchAuthorityLocked.
    await expect(svc.executeWrite({ writeId: wIdMismatch.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })

    // Phase 3 expiry during resolveProviderAuth (L2533-2534)
    const wPhase3Exp = await approveWrite('V-P3-EXP')
    const origResolve = h.credStore.resolveDelegatedUserToken.bind(h.credStore)
    h.credStore.resolveDelegatedUserToken = async (req) => {
      const res = await origResolve(req)
      h.advanceMs(20 * 60_000)
      return res
    }
    await expect(svc.executeWrite({ writeId: wPhase3Exp.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' })
    h.credStore.resolveDelegatedUserToken = origResolve

    // Phase 3 state drift during resolveProviderAuth (L2552-2553)
    const wPhase3Drift = await approveWrite('V-P3-DRIFT')
    h.credStore.resolveDelegatedUserToken = async (req) => {
      const res = await origResolve(req)
      await writesTable.put(wPhase3Drift.writeId, { ...wPhase3Drift, state: 'cancelled' })
      return res
    }
    await expect(svc.executeWrite({ writeId: wPhase3Drift.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' })
    h.credStore.resolveDelegatedUserToken = origResolve

    // 6. getWrite lazy approval expiry refresh (L2840-2849)
    const wLazyApprExp = await approveWrite('V-LAZY-APPR')
    h.advanceMs(20 * 60_000)
    const refreshedAppr = await svc.getWrite(wLazyApprExp.writeId)
    expect(refreshedAppr?.state).toBe('expired')
    expect(refreshedAppr?.lastErrorCode).toBe('APPROVAL_EXPIRED')

    // 7. reconcileWrite: non-approver after challenge (L2746-2747), retry denied when write disabled (L2782-2783),
    //    and missing resource on issueActionChallenge (L2038-2039) & reconcileWrite (L2737-2738)
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { allowedApproverMemberIds: ['mem-alice', 'mem-carol'] }), 'mem-alice')
    const wRec = await approveWrite('V-REC-EDGE')
    h.mock.state.putMode = 'uncertain_503'
    expect((await svc.executeWrite({ writeId: wRec.writeId, actorMemberId: 'mem-bob' })).record.state).toBe('uncertain')
    h.mock.state.putMode = 'settled'

    const chCarolRec = await svc.issueActionChallenge({
      writeId: wRec.writeId,
      action: 'reconcile',
      expectedBindingDigest: wRec.bindingDigest,
      deviceId: h.carol.deviceId,
      memberId: 'mem-carol',
    })
    // Remove Carol from allowedApproverMemberIds before reconcileWrite -> NOT_DESIGNATED_APPROVER (L2746-2747)
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { allowedApproverMemberIds: ['mem-alice'] }), 'mem-alice')
    await expect(svc.reconcileWrite({
      writeId: wRec.writeId,
      outcome: 'confirmed_not_applied_cancel',
      reason: 'carol removed',
      expectedBindingDigest: wRec.bindingDigest,
      actionProof: mkProof(h.carol.deviceId, h.carol.keys.privateKeyPem, chCarolRec),
    })).rejects.toMatchObject({ code: 'NOT_DESIGNATED_APPROVER' })

    // Disable writeEnabled -> confirmed_not_applied_retry rejected with RECONCILE_RETRY_DENIED (L2782-2783)
    const chAliceRec = await svc.issueActionChallenge({
      writeId: wRec.writeId,
      action: 'reconcile',
      expectedBindingDigest: wRec.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    await svc.enrollResource(h.baseResourceInput('res-cov-1', { writeEnabled: false }), 'mem-alice')
    await expect(svc.reconcileWrite({
      writeId: wRec.writeId,
      outcome: 'confirmed_not_applied_retry',
      reason: 'retry while write disabled',
      expectedBindingDigest: wRec.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chAliceRec),
    })).rejects.toMatchObject({ code: 'RECONCILE_RETRY_DENIED' })

    // Delete resource directly (simulating rollback to pre-enrollment backup) and verify:
    // - approve challenge rejects RESOURCE_NOT_FOUND
    // - reconcile retry rejects RECONCILE_RETRY_DENIED when resource is missing
    // - active org admin can still issue reconcile challenge & settle/cancel carried-forward uncertain writes!
    const resourcesTable = h.connectorDomain.table('resources')
    await resourcesTable.delete('res-cov-1')
    await expect(svc.issueActionChallenge({
      writeId: wRec.writeId,
      action: 'approve',
      expectedBindingDigest: wRec.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' })
    await expect(svc.reconcileWrite({
      writeId: wRec.writeId,
      outcome: 'confirmed_not_applied_retry',
      reason: 'retry while resource deleted',
      expectedBindingDigest: wRec.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chAliceRec),
    })).rejects.toMatchObject({ code: 'RECONCILE_RETRY_DENIED' })
    const chAliceRecDeleted = await svc.issueActionChallenge({
      writeId: wRec.writeId,
      action: 'reconcile',
      expectedBindingDigest: wRec.bindingDigest,
      deviceId: h.aliceDeviceId,
      memberId: 'mem-alice',
    })
    const cancelledMissingRes = await svc.reconcileWrite({
      writeId: wRec.writeId,
      outcome: 'confirmed_not_applied_cancel',
      reason: 'carried-forward uncertain write cancelled after rollback without active resource',
      expectedBindingDigest: wRec.bindingDigest,
      actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, chAliceRecDeleted),
    })
    expect(cancelledMissingRes.state).toBe('cancelled')

    // 8. Revoked Feishu participant grant blocks org fallback (L1453) + memberless grant in delivery recheck (L3171)
    await svc.enrollResource(h.baseResourceInput('res-cov-1'), 'mem-alice')
    const revReadOk = await h.publishEmployee({ id: 'emp-cov-2', rev: 3, readRecord: true, updateField: true })
    const pBob = await h.deploymentStore.beginParticipantVerification(h.adminActor, {
      appId: FEISHU_APP_ID, projectCode: 'proj-cov', label: 'Bob Grant', memberId: 'mem-bob',
    })
    await h.deploymentStore.consumeParticipantVerificationChallenge({
      appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY, chatId: 'oc_dm_bob_cov', chatType: 'p2p',
      sender: BOB, text: pBob.code, eventId: 'evt-cov-pbob',
    })
    const confirmedBob = await h.deploymentStore.confirmParticipantGrant(h.adminActor, { challengeId: pBob.challenge.challengeId })
    await h.deploymentStore.revokeParticipantGrant(h.adminActor, { grantId: confirmedBob.participant.grantId, reason: 'revoked' })
    await expect(svc.readConfiguredRecord({ resourceId: 'res-cov-1', memberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'MISSING_VERIFIED_FEISHU_BINDING' })

    // Active participant grant WITHOUT memberId -> verifyTaskRecordRefsForDelivery hits activeGrant.memberId ?? null (L3171)
    const pAnon = await h.deploymentStore.beginParticipantVerification(h.adminActor, {
      appId: FEISHU_APP_ID, projectCode: 'proj-cov', label: 'Anon Guest',
    })
    const guestPerson: VerifiedPerson = {
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY, family: 'open_id', value: 'ou_guest_no_member',
    }
    await h.deploymentStore.consumeParticipantVerificationChallenge({
      appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY, chatId: 'oc_dm_guest_cov', chatType: 'p2p',
      sender: guestPerson, text: pAnon.code, eventId: 'evt-cov-pguest',
    })
    await h.deploymentStore.confirmParticipantGrant(h.adminActor, { challengeId: pAnon.challenge.challengeId })
    expect(await svc.verifyTaskRecordRefsForDelivery({
      revisionId: revReadOk.revisionId,
      employeeId: 'emp-cov-2',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: null, personKey: personKey(guestPerson) }],
      extraSourceRefs: [`connector:res-cov-1:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'RECIPIENT_UNVERIFIED' })

    // 9. Stale/missing meta.singleton auditSeq derives floor from stored audit_log seq (R3)
    const maxAuditBefore = Math.max(...svc.listAuditEntries(200).map(entry => entry.seq))
    const metaTable = h.connectorDomain.table('meta')
    await metaTable.put('singleton', { connectorAuthSeq: svc.getConnectorAuthSeq(), auditSeq: 0 })
    await svc.enrollResource(h.baseResourceInput('res-cov-r3'), 'mem-alice')
    const maxAuditAfterStale = Math.max(...svc.listAuditEntries(200).map(entry => entry.seq))
    expect(maxAuditAfterStale).toBe(maxAuditBefore + 1)
  })

  it('revalidates post-I/O read acceptance, prepareWrite preview scrubbing, pre-PUT write reservation, and delivery recheck under mid-flight revocation', async () => {
    const h = await createCovHarness()
    const svc = h.svc
    const resId = 'res-cov-1'
    await svc.enrollResource(h.baseResourceInput(resId), 'mem-alice')
    const bindBobToken = async (accessToken = BOB_TOKEN) => {
      await svc.bindDelegatedUserCredential({
        resourceId: resId,
        memberId: 'mem-bob',
        feishuOpenId: BOB.value,
        tokenType: 'user_access_token',
        accessToken,
        scopes: ['bitable:app:readonly', 'bitable:app'],
        expiresAt: new Date(h.getNow() + 60 * 60_000).toISOString(),
      }, 'mem-alice')
    }
    await bindBobToken()
    const rev = await h.publishEmployee({ id: 'emp-toctou-1', rev: 1, readRecord: true, updateField: true })
    const taskCtx = (deliveryKey: string) => ({
      deliveryKey,
      taskId: `task-${deliveryKey}`,
      revisionId: rev.revisionId,
      generation: 1,
      employeeId: 'emp-toctou-1',
      projectCode: 'proj-cov',
      audience: 'private' as const,
      memberId: 'mem-bob',
      personKey: personKey(BOB),
    })

    // 1. readConfiguredRecord mid-GET revocation / drift branches:
    //    (a) readEnabled flipped false mid-GET -> READ_NOT_ENABLED, zero ref persisted
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await svc.enrollResource(h.baseResourceInput(resId, { readEnabled: false }), 'mem-alice')
    }
    await expect(svc.readConfiguredRecord({
      resourceId: resId, memberId: 'mem-bob', taskContext: taskCtx('dk-read-disabled'),
    })).rejects.toMatchObject({ code: 'READ_NOT_ENABLED' })
    expect(svc.listTaskRecordRefs({ deliveryKey: 'dk-read-disabled' })).toHaveLength(0)

    //    (b) readProjectionFields narrowed mid-GET -> BINDING_MISMATCH, zero ref persisted
    await svc.enrollResource(h.baseResourceInput(resId), 'mem-alice')
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await svc.enrollResource(h.baseResourceInput(resId, {
        readProjectionFields: [{ fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME }],
      }), 'mem-alice')
    }
    await expect(svc.readConfiguredRecord({
      resourceId: resId, memberId: 'mem-bob', taskContext: taskCtx('dk-read-proj-drift'),
    })).rejects.toMatchObject({ code: 'BINDING_MISMATCH' })
    expect(svc.listTaskRecordRefs({ deliveryKey: 'dk-read-proj-drift' })).toHaveLength(0)

    //    (c) member Feishu binding changed mid-GET -> UNAUTHORIZED_MEMBER
    await svc.enrollResource(h.baseResourceInput(resId), 'mem-alice')
    const origResolveId = svc.resolveVerifiedMemberFeishuIdentity.bind(svc)
    let idCalls = 0
    h.mock.state.onGet = () => {
      h.mock.state.onGet = undefined
      svc.resolveVerifiedMemberFeishuIdentity = (...args) => {
        idCalls += 1
        const base = origResolveId(...args)
        return idCalls === 1 ? { ...base, openId: 'ou_bob_changed' } : base
      }
    }
    await expect(svc.readConfiguredRecord({
      resourceId: resId, memberId: 'mem-bob', taskContext: taskCtx('dk-read-id-drift'),
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })
    svc.resolveVerifiedMemberFeishuIdentity = origResolveId
    expect(svc.listTaskRecordRefs({ deliveryKey: 'dk-read-id-drift' })).toHaveLength(0)

    //    (d) credential rotated mid-GET -> CREDENTIAL_INVALID
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await bindBobToken(BOB_TOKEN_ROTATED)
    }
    await expect(svc.readConfiguredRecord({
      resourceId: resId, memberId: 'mem-bob', taskContext: taskCtx('dk-read-cred-rot'),
    })).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })
    expect(svc.listTaskRecordRefs({ deliveryKey: 'dk-read-cred-rot' })).toHaveLength(0)
    await bindBobToken(BOB_TOKEN)

    //    (e) assertBeforeAccept rejects with non-CloudConnectorError (e.g. TaskAdmissionError) -> audited TASK_ACCESS_REVOKED
    await expect(svc.readConfiguredRecord({
      resourceId: resId,
      memberId: 'mem-bob',
      taskContext: taskCtx('dk-read-hook-deny'),
      assertBeforeAccept: () => {
        throw new Error('pinned task revoked mid-read')
      },
    })).rejects.toThrow('pinned task revoked mid-read')
    expect(svc.listTaskRecordRefs({ deliveryKey: 'dk-read-hook-deny' })).toHaveLength(0)
    expect(svc.listAuditEntries(5).some(e => e.deliveryKey === 'dk-read-hook-deny' && e.outcome === 'denied' && e.reasonCode === 'TASK_ACCESS_REVOKED')).toBe(true)

    // 2. prepareWrite mid-preview-GET hardening:
    //    (a) writableField / target drifted mid-preview -> BINDING_MISMATCH
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await svc.enrollResource(h.baseResourceInput(resId, {
        writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 64 },
      }), 'mem-alice')
    }
    await expect(svc.prepareWrite({
      resourceId: resId, memberId: 'mem-bob', proposedValue: 'PREP-DRIFT', taskContext: taskCtx('dk-prep-drift'),
    })).rejects.toMatchObject({ code: 'BINDING_MISMATCH' })

    //    (b) member Feishu identity drifted mid-preview -> UNAUTHORIZED_MEMBER
    await svc.enrollResource(h.baseResourceInput(resId), 'mem-alice')
    let prepIdDrift = false
    h.mock.state.onGet = () => {
      h.mock.state.onGet = undefined
      prepIdDrift = true
      svc.resolveVerifiedMemberFeishuIdentity = (...args) => {
        const base = origResolveId(...args)
        return prepIdDrift ? { ...base, openId: 'ou_bob_changed_prep' } : base
      }
    }
    await expect(svc.prepareWrite({
      resourceId: resId, memberId: 'mem-bob', proposedValue: 'PREP-ID-DRIFT',
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED_MEMBER' })
    prepIdDrift = false
    svc.resolveVerifiedMemberFeishuIdentity = origResolveId

    //    (c) write credential rotated mid-preview -> CREDENTIAL_INVALID
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await bindBobToken(BOB_TOKEN_ROTATED)
    }
    await expect(svc.prepareWrite({
      resourceId: resId, memberId: 'mem-bob', proposedValue: 'PREP-CRED-ROT',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })
    await bindBobToken(BOB_TOKEN)

    //    (d) assertBeforeAccept rejects mid-preview -> throws without persisting write
    await expect(svc.prepareWrite({
      resourceId: resId,
      memberId: 'mem-bob',
      proposedValue: 'PREP-HOOK-DENY',
      assertBeforeAccept: () => {
        throw new Error('pinned task revoked mid-prepare')
      },
    })).rejects.toThrow('pinned task revoked mid-prepare')

    //    (e) readEnabled revoked mid-preview while writeEnabled stays true -> preview fields scrubbed!
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await svc.enrollResource(h.baseResourceInput(resId, { readEnabled: false, writeEnabled: true }), 'mem-alice')
    }
    const scrubbedPrep = await svc.prepareWrite({
      resourceId: resId, memberId: 'mem-bob', proposedValue: 'PREP-SCRUBBED', taskContext: taskCtx('dk-prep-scrub'),
    })
    expect(scrubbedPrep.preview.previewReadStatus).toBe('read_unavailable')
    expect(scrubbedPrep.preview.projectedFields).toBeNull()
    expect(scrubbedPrep.preview.currentFieldValue).toBeNull()
    expect(scrubbedPrep.preview.recordDigest).toBeNull()

    // 3. executeWrite Phase 2 (read-only prevalidation) vs Phase 3 (atomic reservation before PUT):
    await svc.enrollResource(h.baseResourceInput(resId), 'mem-alice')
    const approveValue = async (val: string) => {
      const w = await svc.prepareWrite({ resourceId: resId, memberId: 'mem-bob', proposedValue: val })
      const ch = await svc.issueActionChallenge({
        writeId: w.writeId, action: 'approve', expectedBindingDigest: w.bindingDigest, deviceId: h.aliceDeviceId, memberId: 'mem-alice',
      })
      return svc.decideWrite({
        writeId: w.writeId, decision: 'approve', expectedBindingDigest: w.bindingDigest,
        actionProof: mkProof(h.aliceDeviceId, h.aliceKeys.privateKeyPem, ch),
      })
    }

    //    (a) Field schema mismatch in Phase 2 -> failed with ZERO PUTs and dispatchAttemptCount === 0!
    const wSchemaFail = await approveValue('V-SCHEMA-FAIL')
    h.mock.state.putCalls = 0
    h.mock.state.fieldsMode = 'mismatch'
    const schemaFailRes = await svc.executeWrite({ writeId: wSchemaFail.writeId, actorMemberId: 'mem-bob' })
    h.mock.state.fieldsMode = 'ok'
    expect(schemaFailRes.idempotentReplay).toBe(false)
    expect(schemaFailRes.record.state).toBe('failed')
    expect(schemaFailRes.record.lastErrorCode).toBe('WRITABLE_FIELD_SCHEMA_MISMATCH')
    expect(schemaFailRes.record.dispatchAttemptCount).toBe(0)
    expect(h.mock.state.putCalls).toBe(0)

    //    (b) Resource revoked during Phase 2 GET /fields -> RESOURCE_REVOKED, ZERO PUTs, NOT stuck in submitted/uncertain!
    const wRevFields = await approveValue('V-REV-FIELDS')
    h.mock.state.onFields = async () => {
      h.mock.state.onFields = undefined
      await svc.revokeResource(resId, 'mem-alice', 'revoked during schema GET')
    }
    await expect(svc.executeWrite({ writeId: wRevFields.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'RESOURCE_REVOKED' })
    expect(h.mock.state.putCalls).toBe(0)
    expect((await svc.getWrite(wRevFields.writeId))?.state).toBe('approved')
    expect((await svc.getWrite(wRevFields.writeId))?.dispatchAttemptCount).toBe(0)

    //    (c) Credential rotated during Phase 2 GET /fields -> CREDENTIAL_INVALID, ZERO PUTs!
    await svc.enrollResource(h.baseResourceInput(resId), 'mem-alice')
    const wCredRot = await approveValue('V-CRED-ROT')
    h.mock.state.onFields = async () => {
      h.mock.state.onFields = undefined
      await bindBobToken(BOB_TOKEN_ROTATED)
    }
    await expect(svc.executeWrite({ writeId: wCredRot.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })
    expect(h.mock.state.putCalls).toBe(0)
    expect((await svc.getWrite(wCredRot.writeId))?.dispatchAttemptCount).toBe(0)
    await bindBobToken(BOB_TOKEN)

    //    (d) Credential revoked during Phase 2 GET /user_info -> CREDENTIAL_MISSING, ZERO PUTs!
    const wCredRev = await approveValue('V-CRED-REV')
    h.mock.state.onUserInfo = async () => {
      h.mock.state.onUserInfo = undefined
      await svc.revokeCredential({ resourceId: resId, memberId: 'mem-bob' }, 'mem-alice')
    }
    await expect(svc.executeWrite({ writeId: wCredRev.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'CREDENTIAL_MISSING' })
    expect(h.mock.state.putCalls).toBe(0)
    await bindBobToken(BOB_TOKEN)

    //    (e) Approval expires during Phase 2 GET /fields -> APPROVAL_EXPIRED, ZERO PUTs!
    const wFieldsExp = await approveValue('V-FIELDS-EXP')
    h.mock.state.onFields = () => {
      h.mock.state.onFields = undefined
      h.advanceMs(20 * 60_000)
    }
    await expect(svc.executeWrite({ writeId: wFieldsExp.writeId, actorMemberId: 'mem-bob' }))
      .rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' })
    expect(h.mock.state.putCalls).toBe(0)
    expect((await svc.getWrite(wFieldsExp.writeId))?.state).toBe('expired')

    //    (f) Positive control: valid approved write settles with exactly 1 PUT
    await bindBobToken(BOB_TOKEN)
    const wValid = await approveValue('V-VALID-OK')
    const validRes = await svc.executeWrite({ writeId: wValid.writeId, actorMemberId: 'mem-bob' })
    expect(validRes.record.state).toBe('settled')
    expect(validRes.record.observedWrittenValue).toBe('V-VALID-OK')
    expect(h.mock.state.putCalls).toBe(1)

    // 4. verifyTaskRecordRefsForDelivery mid-GET revocation -> suppressed!
    const goodRead = await svc.readConfiguredRecord({
      resourceId: resId, memberId: 'mem-bob', taskContext: taskCtx('dk-deliv-mid-revoke'),
    })
    expect(goodRead.recordRef).not.toBeNull()
    h.mock.state.onGet = async () => {
      h.mock.state.onGet = undefined
      await svc.revokeResource(resId, 'mem-alice', 'revoked during delivery GET')
    }
    const delivMidRev = await svc.verifyTaskRecordRefsForDelivery({
      deliveryKey: 'dk-deliv-mid-revoke',
      taskId: 'task-dk-deliv-mid-revoke',
      revisionId: rev.revisionId,
      employeeId: 'emp-toctou-1',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
    })
    expect(delivMidRev).toMatchObject({ allowed: false, code: 'RESOURCE_REVOKED' })

    // 4b. Multi-recipient delivery recheck: revoking recipient #1's credential while recipient #2's GET runs suppresses delivery!
    await svc.enrollResource(h.baseResourceInput(resId), 'mem-alice')
    await svc.bindDelegatedUserCredential({
      resourceId: resId,
      memberId: 'mem-alice',
      feishuOpenId: ALICE.value,
      tokenType: 'user_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: new Date(h.getNow() + 60 * 60_000).toISOString(),
    }, 'mem-alice')
    let delivGetCount = 0
    h.mock.state.onGet = async () => {
      delivGetCount += 1
      if (delivGetCount === 2) {
        h.mock.state.onGet = undefined
        await svc.revokeCredential({ resourceId: resId, memberId: 'mem-alice' }, 'mem-alice')
      }
    }
    const multiDelivRev = await svc.verifyTaskRecordRefsForDelivery({
      deliveryKey: 'dk-deliv-mid-revoke',
      taskId: 'task-dk-deliv-mid-revoke',
      revisionId: rev.revisionId,
      employeeId: 'emp-toctou-1',
      projectCode: 'proj-cov',
      audience: 'private',
      recipients: [
        { memberId: 'mem-alice', personKey: personKey(ALICE) },
        { memberId: 'mem-bob', personKey: personKey(BOB) },
      ],
    })
    expect(multiDelivRev).toMatchObject({ allowed: false, code: 'CREDENTIAL_MISSING' })

    // 5. Already-dispatched write revoked/interrupted after Phase 3 submitted reservation remains
    //    durably trackable as uncertain without unsafe duplicate retries, and can be operator-reconciled.
    let revokeOnDispatch = false
    const h2 = await createCovHarness({
      onBeforeProviderUpdate: async () => {
        if (revokeOnDispatch) {
          revokeOnDispatch = false
          await h2.svc.revokeResource('res-cov-1', 'mem-alice', 'revoked after submitted reservation')
        }
      },
    })
    await h2.svc.enrollResource(h2.baseResourceInput('res-cov-1'), 'mem-alice')
    await h2.svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      feishuOpenId: BOB.value,
      tokenType: 'user_access_token',
      accessToken: BOB_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: new Date(h2.getNow() + 60 * 60_000).toISOString(),
    }, 'mem-alice')
    const wPostSub = await h2.svc.prepareWrite({ resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'POST-SUBMIT-REV' })
    const chPostSub = await h2.svc.issueActionChallenge({
      writeId: wPostSub.writeId, action: 'approve', expectedBindingDigest: wPostSub.bindingDigest, deviceId: h2.aliceDeviceId, memberId: 'mem-alice',
    })
    await h2.svc.decideWrite({
      writeId: wPostSub.writeId, decision: 'approve', expectedBindingDigest: wPostSub.bindingDigest,
      actionProof: mkProof(h2.aliceDeviceId, h2.aliceKeys.privateKeyPem, chPostSub),
    })
    h2.mock.state.putMode = 'uncertain_503'
    revokeOnDispatch = true
    const postSubRes = await h2.svc.executeWrite({ writeId: wPostSub.writeId, actorMemberId: 'mem-bob' })
    expect(postSubRes.record.state).toBe('uncertain')
    expect(postSubRes.record.dispatchAttemptCount).toBe(1)
    expect(h2.mock.state.putCalls).toBe(1)
    // Retry on uncertain returns idempotentReplay with ZERO extra PUTs even after resource revocation
    const postSubRetry = await h2.svc.executeWrite({ writeId: wPostSub.writeId, actorMemberId: 'mem-bob' })
    expect(postSubRetry.idempotentReplay).toBe(true)
    expect(postSubRetry.record.state).toBe('uncertain')
    expect(h2.mock.state.putCalls).toBe(1)
    // Operator can still reconcile cancelled cleanly
    const recCh2 = await h2.svc.issueActionChallenge({
      writeId: wPostSub.writeId, action: 'reconcile', expectedBindingDigest: wPostSub.bindingDigest, deviceId: h2.aliceDeviceId, memberId: 'mem-alice',
    })
    const recDone2 = await h2.svc.reconcileWrite({
      writeId: wPostSub.writeId, outcome: 'confirmed_not_applied_cancel', reason: 'Verified untouched after post-dispatch revocation',
      expectedBindingDigest: wPostSub.bindingDigest, actionProof: mkProof(h2.aliceDeviceId, h2.aliceKeys.privateKeyPem, recCh2),
    })
    expect(recDone2.state).toBe('cancelled')

    // 6. D-Auth-1 & D-Auth-2 service boundaries:
    //    - Calling device revocation on readConfiguredRecord / prepareWrite / executeWrite / issueActionChallenge
    //    - Admin with all devices revoked executing without actorDeviceId (non-device internal entry path)
    //    - Approving device revocation + approver/requester Feishu identity drift at decideWrite
    //    - projectCode drift & writableField.maxLength tightening across challenge/decide/execute/reconcile
    const h3 = await createCovHarness()
    await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1', { allowedApproverMemberIds: ['mem-alice'] }), 'mem-alice')
    await h3.svc.bindDelegatedUserCredential({
      resourceId: 'res-cov-1',
      memberId: 'mem-bob',
      feishuOpenId: BOB.value,
      tokenType: 'user_access_token',
      accessToken: BOB_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: new Date(h3.getNow() + 60 * 60_000).toISOString(),
    }, 'mem-alice')

    // Enroll a 2nd active device for Bob so revoking bob.deviceId leaves Bob with an active 2nd device!
    const bobDev2 = await h3.enrollMember('mem-bob', ['proj-cov'], BOB)
    const bobDev1Id = h3.bob.deviceId

    // Pre-I/O and post-I/O revoked calling device on readConfiguredRecord & prepareWrite (1-of-2 revoked)
    h3.mock.state.onGet = async () => {
      h3.mock.state.onGet = undefined
      await h3.deploymentStore.revokeDeviceAsAdmin(h3.adminActor, bobDev1Id, 'revoke bob dev1 mid-read')
    }
    await expect(h3.svc.readConfiguredRecord({
      resourceId: 'res-cov-1', memberId: 'mem-bob', actorDeviceId: bobDev1Id,
    })).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORIZED_MEMBER' })
    await expect(h3.svc.readConfiguredRecord({
      resourceId: 'res-cov-1', memberId: 'mem-bob', actorDeviceId: bobDev1Id,
    })).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORIZED_MEMBER' })
    // Unaffected 2nd device still reads cleanly!
    expect((await h3.svc.readConfiguredRecord({
      resourceId: 'res-cov-1', memberId: 'mem-bob', actorDeviceId: bobDev2.deviceId,
    })).recordId).toBe(BASE_RECORD_ID)

    const bobDev3 = await h3.enrollMember('mem-bob', ['proj-cov'], BOB)
    await expect(h3.svc.prepareWrite({
      resourceId: 'res-cov-1', memberId: 'mem-bob', actorDeviceId: bobDev1Id, proposedValue: 'PRE-IO-REV-DEV',
    })).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORIZED_MEMBER' })
    h3.mock.state.onGet = async () => {
      h3.mock.state.onGet = undefined
      await h3.deploymentStore.revokeDeviceAsAdmin(h3.adminActor, bobDev2.deviceId, 'revoke bob dev2 mid-prepare')
    }
    await expect(h3.svc.prepareWrite({
      resourceId: 'res-cov-1', memberId: 'mem-bob', actorDeviceId: bobDev2.deviceId, proposedValue: 'POST-IO-REV-DEV',
    })).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORIZED_MEMBER' })

    // Prepare with unaffected bobDev3; verify decideWrite rejects requester Feishu drift and maxLength/projectCode drift
    const wDAuth = await h3.svc.prepareWrite({
      resourceId: 'res-cov-1', memberId: 'mem-bob', actorDeviceId: bobDev3.deviceId, proposedValue: 'DAUTH-LONG-VALUE-1234',
    })
    const chDAuth = await h3.svc.issueActionChallenge({
      writeId: wDAuth.writeId, action: 'approve', expectedBindingDigest: wDAuth.bindingDigest,
      deviceId: h3.aliceDeviceId, memberId: 'mem-alice',
    })
    // Project drift blocks both issueActionChallenge and decideWrite
    await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1', { projectCode: 'proj-other' }), 'mem-alice')
    await expect(h3.svc.issueActionChallenge({
      writeId: wDAuth.writeId, action: 'approve', expectedBindingDigest: wDAuth.bindingDigest,
      deviceId: h3.aliceDeviceId, memberId: 'mem-alice',
    })).rejects.toMatchObject({ statusCode: 409, code: 'BINDING_MISMATCH' })
    await expect(h3.svc.decideWrite({
      writeId: wDAuth.writeId, decision: 'approve', expectedBindingDigest: wDAuth.bindingDigest,
      actionProof: mkProof(h3.aliceDeviceId, h3.aliceKeys.privateKeyPem, chDAuth),
    })).rejects.toMatchObject({ statusCode: 409, code: 'BINDING_MISMATCH' })

    // maxLength tightening blocks decideWrite
    await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1', {
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 5 },
    }), 'mem-alice')
    await expect(h3.svc.decideWrite({
      writeId: wDAuth.writeId, decision: 'approve', expectedBindingDigest: wDAuth.bindingDigest,
      actionProof: mkProof(h3.aliceDeviceId, h3.aliceKeys.privateKeyPem, chDAuth),
    })).rejects.toMatchObject({ statusCode: 409, code: 'BINDING_MISMATCH' })
    await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1'), 'mem-alice')

    // Requester Feishu identity drift blocks decideWrite
    const wReqDrift = await h3.svc.prepareWrite({
      resourceId: 'res-cov-1', memberId: 'mem-bob', proposedValue: 'REQ-DRIFT-VAL',
    })
    const chReqDrift = await h3.svc.issueActionChallenge({
      writeId: wReqDrift.writeId, action: 'approve', expectedBindingDigest: wReqDrift.bindingDigest,
      deviceId: h3.aliceDeviceId, memberId: 'mem-alice',
    })
    const writesTable3 = h3.connectorDomain.table('write_intents')
    await writesTable3.put(wReqDrift.writeId, { ...wReqDrift, requesterFeishuOpenId: 'ou_bob_old_open' })
    await expect(h3.svc.decideWrite({
      writeId: wReqDrift.writeId, decision: 'approve', expectedBindingDigest: wReqDrift.bindingDigest,
      actionProof: mkProof(h3.aliceDeviceId, h3.aliceKeys.privateKeyPem, chReqDrift),
    })).rejects.toMatchObject({ statusCode: 403, code: 'UNAUTHORIZED_MEMBER' })

    // Approve wDAuth cleanly; test D-Auth-2 mid-GET-/fields projectCode & maxLength drift -> 0 PUTs!
    await h3.svc.decideWrite({
      writeId: wDAuth.writeId, decision: 'approve', expectedBindingDigest: wDAuth.bindingDigest,
      actionProof: mkProof(h3.aliceDeviceId, h3.aliceKeys.privateKeyPem, chDAuth),
    })
    h3.mock.state.putCalls = 0
    h3.mock.state.onFields = async () => {
      h3.mock.state.onFields = undefined
      await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1', { projectCode: 'proj-other' }), 'mem-alice')
    }
    await expect(h3.svc.executeWrite({
      writeId: wDAuth.writeId, actorMemberId: 'mem-bob', actorDeviceId: bobDev3.deviceId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'BINDING_MISMATCH' })
    expect(h3.mock.state.putCalls).toBe(0)

    await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1'), 'mem-alice')
    h3.mock.state.onFields = async () => {
      h3.mock.state.onFields = undefined
      await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1', {
        writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 5 },
      }), 'mem-alice')
    }
    await expect(h3.svc.executeWrite({
      writeId: wDAuth.writeId, actorMemberId: 'mem-bob', actorDeviceId: bobDev3.deviceId,
    })).rejects.toMatchObject({ statusCode: 409, code: 'BINDING_MISMATCH' })
    expect(h3.mock.state.putCalls).toBe(0)

    // Approver personKey mismatch after approval blocks executeWrite with 0 PUTs
    await h3.svc.enrollResource(h3.baseResourceInput('res-cov-1'), 'mem-alice')
    const storedApproved = writesTable3.get(wDAuth.writeId)!
    await writesTable3.put(wDAuth.writeId, {
      ...storedApproved,
      approval: { ...storedApproved.approval!, approvedByPersonKey: 'feishu:cli_cov_app_01:tenant_cov_01:open_id:ou_other_appr' },
    })
    await expect(h3.svc.executeWrite({
      writeId: wDAuth.writeId, actorMemberId: 'mem-bob', actorDeviceId: bobDev3.deviceId,
    })).rejects.toMatchObject({ statusCode: 403, code: 'UNAUTHORIZED_MEMBER' })
    expect(h3.mock.state.putCalls).toBe(0)
    await writesTable3.put(wDAuth.writeId, storedApproved)

    // Revoking executing admin's ALL devices blocks non-device executeWrite (no actorDeviceId) with 0 PUTs!
    const aliceDev2 = await h3.enrollMember('mem-alice', ['proj-cov', 'proj-other'], ALICE)
    await h3.deploymentStore.revokeDeviceAsAdmin(h3.adminActor, h3.aliceDeviceId, 'revoke alice dev1')
    // Approving device (h3.aliceDeviceId) revoked even though aliceDev2 is active -> blocks executeWrite!
    await expect(h3.svc.executeWrite({
      writeId: wDAuth.writeId, actorMemberId: 'mem-bob', actorDeviceId: bobDev3.deviceId,
    })).rejects.toMatchObject({ statusCode: 403, code: 'UNAUTHORIZED_MEMBER' })
    expect(h3.mock.state.putCalls).toBe(0)

    // Revoke aliceDev2 as well via aliceDev2 itself -> hasAllDevicesRevoked('mem-alice') === true
    // -> blocks non-device executeWrite (no actorDeviceId) by admin!
    await h3.deploymentStore.revokeOwnDevice({
      tenantId: 'tenant-cov',
      organizationName: 'Cov Org',
      memberId: 'mem-alice',
      displayName: 'Alice Admin',
      role: 'admin',
      deviceId: aliceDev2.deviceId,
      deviceLabel: 'mem-alice-mac',
      publicKeyFingerprint: aliceDev2.keys.publicKeyFingerprint,
      authorizedProjects: ['proj-cov', 'proj-other'],
      feishuPerson: ALICE,
    }, aliceDev2.deviceId, 'revoke alice dev2')
    await expect(h3.svc.executeWrite({
      writeId: wDAuth.writeId, actorMemberId: 'mem-alice',
    })).rejects.toMatchObject({ statusCode: 403, code: 'UNAUTHORIZED_MEMBER' })
    expect(h3.mock.state.putCalls).toBe(0)
  })
})
