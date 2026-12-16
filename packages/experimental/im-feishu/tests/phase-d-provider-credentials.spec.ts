/**
 * Exhaustive keyless behavior & branch tests for Phase D `FeishuBaseCredentialStore`
 * and `FeishuBaseProvider` (delegated user tokens, caller-scoped gateway, `ctx.credentials`
 * vs `0600` fallback file vs memory fallback, official origin & URL validation, rich-text
 * projection, schema verification, definitive refusal vs ambiguous/uncertain error classification).
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import CredentialProvider, { type CredentialKey, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import {
  ConnectorCredentialError,
  FeishuBaseCredentialStore,
  hasFeishuBaseReadScope,
  hasFeishuBaseWriteScope,
  redactConnectorSecrets,
} from '../src/feishu-base-credentials.ts'
import {
  computeProjectedRecordDigest,
  FeishuBaseProvider,
  projectFeishuBaseRecordFields,
  type FeishuBaseProviderAuth,
} from '../src/feishu-base-provider.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

const DELEGATED_AUTH: Extract<FeishuBaseProviderAuth, { readonly mode: 'delegated_user_token' }> = {
  mode: 'delegated_user_token',
  accessToken: 'u-valid-delegated-token-123456',
  expectedFeishuAppId: 'cli_test_app',
  expectedFeishuTenantKey: 'tenant_key_01',
  expectedFeishuOpenId: 'ou_alice_01',
  expectedFeishuUnionId: 'on_alice_01',
}

const GATEWAY_AUTH: Extract<FeishuBaseProviderAuth, { readonly mode: 'caller_scoped_gateway' }> = {
  mode: 'caller_scoped_gateway',
  gatewayUrl: 'https://gateway.institution.test/feishu-base',
  bearerToken: 'gw-secret-bearer-token-123456',
  expectedFeishuAppId: 'cli_test_app',
  expectedFeishuTenantKey: 'tenant_key_01',
  expectedFeishuOpenId: 'ou_alice_01',
  expectedFeishuUnionId: 'on_alice_01',
  callerMemberId: 'mem-alice',
  callerPersonKey: 'feishu:ou_alice_01',
}

const PROJECTION = [
  { fieldId: 'fld_key', fieldName: '记录编号' },
  { fieldId: 'fld_marker', fieldName: '验收标记' },
] as const

const WRITABLE_FIELD = {
  fieldId: 'fld_marker',
  fieldName: '验收标记',
  fieldType: 'text' as const,
  maxLength: 32,
}

describe('Phase D FeishuBaseCredentialStore exhaustive coverage', () => {
  it('supports ctx.credentials, 0600 fallbackDir, and memory fallback with full validation and redaction', async () => {
    expect(hasFeishuBaseReadScope(['bitable:app:readonly'])).toBe(true)
    expect(hasFeishuBaseReadScope(['other:scope'])).toBe(false)
    expect(hasFeishuBaseWriteScope(['base:record:update'])).toBe(true)
    expect(hasFeishuBaseWriteScope(['bitable:app:readonly'])).toBe(false)
    expect(redactConnectorSecrets('Bearer secret_tok_999 u-1234567890 access_token=abc123')).not.toContain('secret_tok_999')

    let nowMs = Date.parse('2026-12-16T00:00:00.000Z')
    const memStore = new FeishuBaseCredentialStore({ now: () => nowMs })

    // App/tenant token & Bearer prefix rejections + invalid schema
    await expect(memStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      tokenType: 'tenant_access_token',
      accessToken: 'u-valid-12345678',
      scopes: ['bitable:app:readonly'],
      expiresAt: '2026-12-16T02:00:00.000Z',
    })).rejects.toMatchObject({ code: 'APP_TOKEN_FORBIDDEN' })

    await expect(memStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      tokenType: 'user_access_token',
      accessToken: 't-tenant-secret-123456',
      scopes: ['bitable:app:readonly'],
      expiresAt: '2026-12-16T02:00:00.000Z',
    })).rejects.toMatchObject({ code: 'APP_TOKEN_FORBIDDEN' })

    await expect(memStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      tokenType: 'user_access_token',
      accessToken: 'Bearer u-raw-token-1234',
      scopes: ['bitable:app:readonly'],
      expiresAt: '2026-12-16T02:00:00.000Z',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })

    await expect(memStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      tokenType: 'user_access_token',
      accessToken: 'short',
      scopes: [],
      expiresAt: 'not-a-date',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })

    // Missing statuses & resolve errors
    expect((await memStore.getDelegatedCredentialStatus('res-1', 'mem-1')).configured).toBe(false)
    expect((await memStore.getGatewayCredentialStatus('res-1')).configured).toBe(false)
    await expect(memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'read_record',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_MISSING' })
    await expect(memStore.resolveGatewayCredential({
      resourceId: 'res-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_MISSING' })

    // Valid delegated bind (with unionId, read-only scope -> fails write scope; write-only -> fails read scope)
    const st = await memStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      feishuUnionId: 'on_1',
      tokenType: 'user_access_token',
      accessToken: 'u-valid-delegated-9999',
      scopes: ['bitable:app:readonly'],
      expiresAt: '2026-12-16T02:00:00.000Z',
    })
    expect(st.configured).toBe(true)
    expect(st.hasReadScope).toBe(true)
    expect(st.hasWriteScope).toBe(false)
    expect((await memStore.getDelegatedCredentialStatus('res-1', 'mem-1')).configured).toBe(true)

    const resolvedRead = await memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'read_record',
    })
    expect(resolvedRead.accessToken).toBe('u-valid-delegated-9999')

    await expect(memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_wrong',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'read_record',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_MISMATCH' })
    await expect(memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_wrong',
      expectedFeishuOpenId: 'ou_1',
      operation: 'read_record',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_MISMATCH' })
    await expect(memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_wrong',
      operation: 'read_record',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_MISMATCH' })
    await expect(memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'update_field',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_SCOPE_INSUFFICIENT' })

    // Write-only scope fails read_record, passes update_field
    await memStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      tokenType: 'user_access_token',
      accessToken: 'u-write-only-token-9999',
      scopes: ['base:record:update'],
      expiresAt: '2026-12-16T02:00:00.000Z',
    })
    await expect(memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'read_record',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_SCOPE_INSUFFICIENT' })
    expect((await memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'update_field',
    })).accessToken).toBe('u-write-only-token-9999')

    // Expired delegated token
    nowMs = Date.parse('2026-12-16T03:00:00.000Z')
    await expect(memStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'update_field',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_EXPIRED' })
    expect(await memStore.revokeDelegatedUserToken('res-1', 'mem-1')).toBe(true)
    expect(await memStore.revokeDelegatedUserToken('res-1', 'mem-1')).toBe(false)

    // Gateway credential bind, invalid schema, resolve, wrong scope, expiry, revoke
    nowMs = Date.parse('2026-12-16T00:00:00.000Z')
    await expect(memStore.bindGatewayCredential({
      resourceId: 'res-gw',
      gatewayUrl: 'not-a-url',
      bearerToken: 'short',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })

    const gwStatus = await memStore.bindGatewayCredential({
      resourceId: 'res-gw',
      gatewayUrl: 'https://gw.test/api',
      bearerToken: 'gw-bearer-12345678',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      expiresAt: '2026-12-16T01:00:00.000Z',
    })
    expect(gwStatus.gatewayOrigin).toBe('https://gw.test')
    expect((await memStore.getGatewayCredentialStatus('res-gw')).configured).toBe(true)
    expect((await memStore.resolveGatewayCredential({
      resourceId: 'res-gw',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
    })).bearerToken).toBe('gw-bearer-12345678')
    await expect(memStore.resolveGatewayCredential({
      resourceId: 'res-gw',
      expectedFeishuAppId: 'cli_other',
      expectedFeishuTenantKey: 'tk_1',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_MISMATCH' })
    nowMs = Date.parse('2026-12-16T02:00:00.000Z')
    await expect(memStore.resolveGatewayCredential({
      resourceId: 'res-gw',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_EXPIRED' })
    expect(await memStore.revokeGatewayCredential('res-gw')).toBe(true)
    expect(await memStore.revokeGatewayCredential('res-gw')).toBe(false)

    // ctx.credentials storage path (including grant, non-grant, corrupt payload, delete present/absent)
    const rawMap = new Map<string, CredentialRecord>()
    const rootCtx = new Context()
    class TestCredentialProvider extends CredentialProvider {
      async resolve() { return undefined }
      async describe() { return { configured: false, writable: true } }
      async set() {}
      async unset() {}
      async readRecord(key: CredentialKey) { return rawMap.get(key) }
      async describeRecord(key: CredentialKey) {
        const rec = rawMap.get(key)
        return rec === undefined
          ? { configured: false, writable: true }
          : { configured: true, kind: rec.kind, writable: true }
      }
      async listRecords() { return [] }
      async modifyRecord(key: CredentialKey, fn: (cur: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) {
        const next = await fn(rawMap.get(key))
        if (next !== undefined) rawMap.set(key, next)
        return next
      }
      async deleteRecord(key: CredentialKey) { rawMap.delete(key) }
    }
    new TestCredentialProvider(rootCtx)
    const ctxStore = new FeishuBaseCredentialStore({ ctx: rootCtx, now: () => Date.parse('2026-12-16T00:00:00.000Z') })
    await ctxStore.bindDelegatedUserToken({
      resourceId: 'res-ctx',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      tokenType: 'user_access_token',
      accessToken: 'u-ctx-token-123456',
      scopes: ['bitable:app'],
      expiresAt: '2026-12-16T02:00:00.000Z',
    })
    expect((await ctxStore.getDelegatedCredentialStatus('res-ctx', 'mem-1')).configured).toBe(true)
    expect(await ctxStore.revokeDelegatedUserToken('res-ctx', 'mem-1')).toBe(true)
    expect(await ctxStore.revokeDelegatedUserToken('res-ctx', 'mem-1')).toBe(false)
    // Non-grant record & corrupt grant records
    await ctxStore.bindGatewayCredential({
      resourceId: 'res-corrupt',
      gatewayUrl: 'https://gw.test/v1',
      bearerToken: 'gw-token-12345678',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
    })
    const [gwKey] = [...rawMap.keys()]
    if (gwKey === undefined) throw new Error('expected gwKey')
    rawMap.set(gwKey, { kind: 'api-key', key: 'raw-secret-record' })
    expect((await ctxStore.getGatewayCredentialStatus('res-corrupt')).configured).toBe(false)
    rawMap.set(gwKey, { kind: 'grant', payload: { broken: true } })
    expect((await ctxStore.getGatewayCredentialStatus('res-corrupt')).configured).toBe(false)
    await expect(ctxStore.resolveGatewayCredential({
      resourceId: 'res-corrupt',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })
    await ctxStore.bindDelegatedUserToken({
      resourceId: 'res-bad-del',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
      memberId: 'mem-1',
      feishuOpenId: 'ou_1',
      tokenType: 'user_access_token',
      accessToken: 'u-ctx-token-654321',
      scopes: ['bitable:app'],
      expiresAt: '2026-12-16T02:00:00.000Z',
    })
    const delKey = [...rawMap.keys()].find(k => k !== gwKey)!
    rawMap.set(delKey, { kind: 'grant', payload: { broken: true } })
    expect((await ctxStore.getDelegatedCredentialStatus('res-bad-del', 'mem-1')).configured).toBe(false)
    await expect(ctxStore.resolveDelegatedUserToken({
      resourceId: 'res-bad-del',
      memberId: 'mem-1',
      expectedFeishuAppId: 'cli_1',
      expectedFeishuTenantKey: 'tk_1',
      expectedFeishuOpenId: 'ou_1',
      operation: 'read_record',
    })).rejects.toMatchObject({ code: 'CREDENTIAL_INVALID' })

    // fallbackDir storage path: ENOENT, 0600 ok, insecure mode rejected, corrupt JSON rethrown, delete ENOENT & non-ENOENT
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-d-cred-'))
    tempDirs.push(dir)
    const fileStore = new FeishuBaseCredentialStore({ fallbackDir: dir })
    expect((await fileStore.getGatewayCredentialStatus('never-bound')).configured).toBe(false)
    await fileStore.bindGatewayCredential({
      resourceId: 'res-file',
      gatewayUrl: 'https://gw.test/v1',
      bearerToken: 'gw-file-token-123456',
      feishuAppId: 'cli_1',
      feishuTenantKey: 'tk_1',
    })
    expect((await fileStore.getGatewayCredentialStatus('res-file')).configured).toBe(true)
    const files = await import('node:fs/promises').then(m => m.readdir(dir))
    const grantFile = join(dir, files[0]!)
    await chmod(grantFile, 0o644)
    await expect(fileStore.getGatewayCredentialStatus('res-file')).rejects.toBeInstanceOf(ConnectorCredentialError)
    await chmod(grantFile, 0o600)
    await writeFile(grantFile, '{not-json', { mode: 0o600 })
    await expect(fileStore.getGatewayCredentialStatus('res-file')).rejects.toThrow()
    expect(await fileStore.revokeGatewayCredential('res-file')).toBe(true)
    expect(await fileStore.revokeGatewayCredential('res-file')).toBe(false)
    // Directory at grant path triggers non-ENOENT unlink error
    await mkdir(grantFile, { mode: 0o700 })
    await expect(fileStore.revokeGatewayCredential('res-file')).rejects.toThrow()
  })
})

describe('Phase D FeishuBaseProvider exhaustive coverage', () => {
  it('validates origins, scalar/rich-text projections, digest, and default config cleanly', () => {
    expect(() => new FeishuBaseProvider()).not.toThrow()
    expect(() => new FeishuBaseProvider({ domain: 'https://open.larksuite.com' })).not.toThrow()
    expect(() => new FeishuBaseProvider({ domain: 'https://evil.example.com' })).toThrow(TypeError)
    expect(() => new FeishuBaseProvider({ domain: 'ftp://127.0.0.1', allowCustomOriginForTest: true })).toThrow(TypeError)

    const projected = projectFeishuBaseRecordFields(
      {
        a: 'str',
        b: 42,
        c: true,
        d: undefined,
        e: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }],
        f: [{ type: 'mention' }],
        g: { nested: 1 },
        unprojected: 'SECRET',
      },
      [
        { fieldId: '1', fieldName: 'a' },
        { fieldId: '2', fieldName: 'b' },
        { fieldId: '3', fieldName: 'c' },
        { fieldId: '4', fieldName: 'd' },
        { fieldId: '5', fieldName: 'e' },
        { fieldId: '6', fieldName: 'f' },
        { fieldId: '7', fieldName: 'g' },
      ],
    )
    expect(projected).toEqual({ a: 'str', b: 42, c: true, d: null, e: 'hello world', f: null, g: null })
    expect(computeProjectedRecordDigest({ appToken: 'a', tableId: 't', recordId: 'r', projectedFields: projected })).toHaveLength(64)
  })

  it('exercises every delegated getRecord and updateRecord success, refusal, schema, timeout, and uncertain branch', async () => {
    const okUserInfo = () => jsonResponse({ code: 0, data: { open_id: 'ou_alice_01', union_id: 'on_alice_01', tenant_key: 'tenant_key_01' } }, 200, { 'x-request-id': 'req-ui' })
    const okFields = () => jsonResponse({
      code: 0,
      data: {
        items: [
          { field_id: 'fld_key', field_name: '记录编号', type: 1 },
          { field_id: 'fld_marker', field_name: '验收标记', type: 1 },
        ],
      },
    })
    const makeProvider = (handler: (url: string, init?: RequestInit) => Promise<Response>, timeoutMs = 500) =>
      new FeishuBaseProvider({ domain: 'http://127.0.0.1:9999', allowCustomOriginForTest: true, timeoutMs, fetchFn: handler as never })

    // Empty projection denied
    const emptyProj = await makeProvider(async () => okUserInfo()).getRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: [], auth: DELEGATED_AUTH,
    })
    expect(emptyProj).toMatchObject({ kind: 'denied', code: 'EMPTY_READ_PROJECTION' })

    // fetchJsonWithTimeout branches: malformed JSON, empty body, abort timeout, Error, non-Error
    const badJson = await makeProvider(async () => new Response('not-json', { status: 200, headers: { 'x-tt-logid': 'log-1' } })).getRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, auth: DELEGATED_AUTH,
    })
    expect(badJson).toMatchObject({ kind: 'unknown', code: 'PROVIDER_INVALID_JSON', providerRequestId: 'log-1' })

    const emptyBody = await makeProvider(async () => new Response('', { status: 200 })).getRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, auth: DELEGATED_AUTH,
    })
    expect(emptyBody).toMatchObject({ kind: 'unknown', code: 'DELEGATED_IDENTITY_MALFORMED' })

    const timedOut = await makeProvider((_u, init) => new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        rej(err)
      })
    }), 15).getRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, auth: DELEGATED_AUTH,
    })
    expect(timedOut).toMatchObject({ kind: 'unknown', code: 'PROVIDER_TIMEOUT' })

    const netErr = await makeProvider(async () => { throw new Error('ECONNRESET Bearer u-leak-123456') }).getRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, auth: DELEGATED_AUTH,
    })
    expect(netErr).toMatchObject({ kind: 'unknown', code: 'PROVIDER_NETWORK_ERROR' })
    if (netErr.kind !== 'ok') {
      expect(netErr.message).not.toContain('u-leak-123456')
    }

    const nonErr = await makeProvider(async () => { throw 'raw-network-drop' }).getRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, auth: DELEGATED_AUTH,
    })
    expect(nonErr).toMatchObject({ kind: 'unknown', code: 'PROVIDER_NETWORK_ERROR', message: 'raw-network-drop' })

    // verifyDelegatedUserIdentity branches: 401, 503, code!==0 denied & unknown (with/without msg), wrong tenant/open_id/union_id
    for (const [resp, expectedKind, expectedCode] of [
      [jsonResponse({}, 401), 'denied', 'DELEGATED_IDENTITY_UNAUTHORIZED'],
      [jsonResponse({}, 503), 'unknown', 'DELEGATED_IDENTITY_UNAVAILABLE'],
      [jsonResponse({ code: 99991668 }), 'denied', 'DELEGATED_IDENTITY_UNAUTHORIZED'],
      [jsonResponse({ code: 555555, msg: 'temp glitch' }), 'unknown', 'DELEGATED_IDENTITY_ERROR'],
      [jsonResponse({ code: 0, data: { open_id: 'ou_alice_01', tenant_key: 'wrong_tk' } }), 'denied', 'TENANT_SCOPE_MISMATCH'],
      [jsonResponse({ code: 0, data: { open_id: 'ou_other', tenant_key: 'tenant_key_01' } }), 'denied', 'ACTOR_IDENTITY_MISMATCH'],
      [jsonResponse({ code: 0, data: { open_id: 'ou_alice_01', union_id: 'on_wrong', tenant_key: 'tenant_key_01' } }), 'denied', 'ACTOR_IDENTITY_MISMATCH'],
    ] as const) {
      const r = await makeProvider(async () => resp.clone()).getRecord({
        appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, auth: DELEGATED_AUTH,
      })
      expect(r).toMatchObject({ kind: expectedKind, code: expectedCode })
    }

    // verifyTableFieldBindings branches during getRecord(verifyFieldSchema: true):
    // transport, 403, 500, malformed, code!==0 denied/unknown, mismatch, empty items
    for (const [fieldResp, expectedKind, expectedCode] of [
      [null, 'unknown', 'PROVIDER_NETWORK_ERROR'],
      [jsonResponse({}, 403), 'denied', 'FIELD_SCHEMA_ACCESS_DENIED'],
      [jsonResponse({}, 503), 'unknown', 'FIELD_SCHEMA_UNAVAILABLE'],
      [jsonResponse({ bad: true }), 'unknown', 'FIELD_SCHEMA_MALFORMED'],
      [jsonResponse({ code: 1254302 }), 'denied', 'FIELD_SCHEMA_ACCESS_DENIED'],
      [jsonResponse({ code: 777777, msg: 'upstream err' }), 'unknown', 'FIELD_SCHEMA_ERROR'],
      [jsonResponse({ code: 0, data: {} }), 'denied', 'FIELD_SCHEMA_MISMATCH'],
    ] as const) {
      const r = await makeProvider(async (url) => {
        if (url.includes('/user_info')) return okUserInfo()
        if (fieldResp === null) throw new Error('field fetch down')
        return fieldResp.clone()
      }).getRecord({
        appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, verifyFieldSchema: true, auth: DELEGATED_AUTH,
      })
      expect(r).toMatchObject({ kind: expectedKind, code: expectedCode })
    }

    // getRecord HTTP & Feishu code branches:
    // transport, 403, 404, 503, malformed, code!==0 perm/definitive/unknown, mismatch, ok with id & undefined fields
    for (const [recResp, expectedKind, expectedCode] of [
      [null, 'unknown', 'PROVIDER_NETWORK_ERROR'],
      [jsonResponse({}, 403), 'denied', 'RECORD_ACCESS_DENIED'],
      [jsonResponse({}, 404), 'denied', 'RECORD_NOT_FOUND'],
      [jsonResponse({}, 503), 'unknown', 'PROVIDER_UNAVAILABLE'],
      [jsonResponse({ bad: 1 }), 'unknown', 'PROVIDER_RESPONSE_MALFORMED'],
      [jsonResponse({ code: 1254302 }), 'denied', 'RECORD_ACCESS_DENIED'],
      [jsonResponse({ code: 1254043, msg: 'missing rec' }), 'denied', 'RECORD_REFUSED'],
      [jsonResponse({ code: 888888 }), 'unknown', 'PROVIDER_ERROR_UNKNOWN'],
      [jsonResponse({ code: 0, data: { record: { id: 'rec_wrong', fields: {} } } }), 'denied', 'RECORD_ID_MISMATCH'],
    ] as const) {
      const r = await makeProvider(async (url) => {
        if (url.includes('/user_info')) return okUserInfo()
        if (url.includes('/fields')) return okFields()
        if (recResp === null) throw new Error('get failed')
        return recResp.clone()
      }).getRecord({
        appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, verifyFieldSchema: true, auth: DELEGATED_AUTH,
      })
      expect(r).toMatchObject({ kind: expectedKind, code: expectedCode })
    }

    const okGetWithFallbackId = await makeProvider(async (url) => {
      if (url.includes('/user_info')) return okUserInfo()
      return jsonResponse({ code: 0, data: { record: { id: 'rec1' } } })
    }).getRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', readProjectionFields: PROJECTION, auth: DELEGATED_AUTH,
    })
    expect(okGetWithFallbackId).toMatchObject({ kind: 'ok', recordId: 'rec1', projectedFields: { '记录编号': null, '验收标记': null } })

    // updateRecord branches: value too long, identity fail, writable field schema mismatch,
    // skip schema check, transport, 404/403 (with/without msg/non-envelope), 500, malformed,
    // code!==0 perm/refusal/ambiguous, unverified settlement (wrong id / rich text / non-text), settled!
    const tooLong = await makeProvider(async () => okUserInfo()).updateRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', writableField: WRITABLE_FIELD, value: 'x'.repeat(40), auth: DELEGATED_AUTH,
    })
    expect(tooLong).toMatchObject({ kind: 'failed', code: 'VALUE_TOO_LONG' })

    // validateUpdatePreconditions runs read-only checks cleanly (including length limit), and
    // prevalidated: true skips redundant GETs while still enforcing maxLength unconditionally.
    const preTooLong = await makeProvider(async () => okUserInfo()).validateUpdatePreconditions({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', writableField: WRITABLE_FIELD, value: 'x'.repeat(40), auth: DELEGATED_AUTH,
    })
    expect(preTooLong).toMatchObject({ kind: 'failed', code: 'VALUE_TOO_LONG' })
    const prevalidatedTooLongCalls: string[] = []
    const prevalidatedTooLong = await makeProvider(async (_url, init) => {
      prevalidatedTooLongCalls.push(init?.method ?? 'GET')
      return okUserInfo()
    }).updateRecord({
      appToken: 'app1',
      tableId: 'tbl1',
      recordId: 'rec1',
      writableField: WRITABLE_FIELD,
      value: 'x'.repeat(40),
      prevalidated: true,
      auth: DELEGATED_AUTH,
    })
    expect(prevalidatedTooLong).toMatchObject({ kind: 'failed', code: 'VALUE_TOO_LONG' })
    expect(prevalidatedTooLongCalls).toHaveLength(0)

    const preOk = await makeProvider(async (url) => {
      if (url.includes('/user_info')) return okUserInfo()
      return okFields()
    }).validateUpdatePreconditions({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', writableField: WRITABLE_FIELD, value: 'OK', auth: DELEGATED_AUTH,
    })
    expect(preOk).toEqual({ ok: true })
    const prevalidatedMethods: string[] = []
    const prevalidatedPut = await makeProvider(async (_url, init) => {
      prevalidatedMethods.push(init?.method ?? 'GET')
      return jsonResponse({ code: 0, data: { record: { record_id: 'rec1', fields: { '验收标记': 'OK' } } } }, 200)
    }).updateRecord({
      appToken: 'app1',
      tableId: 'tbl1',
      recordId: 'rec1',
      writableField: WRITABLE_FIELD,
      value: 'OK',
      prevalidated: true,
      auth: DELEGATED_AUTH,
    })
    expect(prevalidatedPut).toMatchObject({ kind: 'settled', recordId: 'rec1', returnedValue: 'OK' })
    expect(prevalidatedMethods).toEqual(['PUT'])

    const idFailUpdate = await makeProvider(async () => jsonResponse({}, 401)).updateRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', writableField: WRITABLE_FIELD, value: 'OK', auth: DELEGATED_AUTH,
    })
    expect(idFailUpdate).toMatchObject({ kind: 'failed', code: 'DELEGATED_IDENTITY_UNAUTHORIZED' })

    const badWritableSchema = await makeProvider(async (url) => {
      if (url.includes('/user_info')) return okUserInfo()
      return jsonResponse({ code: 0, data: { items: [{ field_id: 'fld_marker', field_name: '验收标记', type: 2 }] } })
    }).updateRecord({
      appToken: 'app1', tableId: 'tbl1', recordId: 'rec1', writableField: WRITABLE_FIELD, value: 'OK', auth: DELEGATED_AUTH,
    })
    expect(badWritableSchema).toMatchObject({ kind: 'failed', code: 'WRITABLE_FIELD_SCHEMA_MISMATCH' })

    for (const [putResp, expectedKind, expectedCode] of [
      [null, 'uncertain', 'PROVIDER_NETWORK_ERROR'],
      [jsonResponse({ code: 1254043, msg: 'not found' }, 404), 'failed', 'RECORD_NOT_FOUND'],
      [jsonResponse({ invalid: true }, 403), 'failed', 'UPDATE_REFUSED'],
      [jsonResponse({}, 502), 'uncertain', 'PROVIDER_AMBIGUOUS_HTTP_STATUS'],
      [jsonResponse({ bad: true }, 200), 'uncertain', 'PROVIDER_RESPONSE_MALFORMED'],
      [jsonResponse({ code: 1254302 }, 200), 'failed', 'UPDATE_ACCESS_DENIED'],
      [jsonResponse({ code: 1254060, msg: 'bad text' }, 200), 'failed', 'UPDATE_REFUSED'],
      [jsonResponse({ code: 919191 }, 200), 'uncertain', 'PROVIDER_AMBIGUOUS_CODE'],
      [jsonResponse({ code: 0, data: {} }, 200), 'uncertain', 'PROVIDER_SETTLEMENT_UNVERIFIED'],
      [jsonResponse({ code: 0, data: { record: { id: 'rec1', fields: { '验收标记': 123 } } } }, 200), 'uncertain', 'PROVIDER_SETTLEMENT_UNVERIFIED'],
      [jsonResponse({ code: 0, data: { record: { id: 'rec1', fields: { '验收标记': [{ type: 'text', text: 'OK' }] } } } }, 200), 'settled', undefined],
    ] as const) {
      const r = await makeProvider(async (url) => {
        if (url.includes('/user_info')) return okUserInfo()
        if (url.includes('/fields')) return okFields()
        if (putResp === null) throw new Error('socket closed mid-put')
        return putResp.clone()
      }).updateRecord({
        appToken: 'app1',
        tableId: 'tbl1',
        recordId: 'rec1',
        writableField: WRITABLE_FIELD,
        value: 'OK',
        verifyFieldSchema: putResp === null ? false : true,
        auth: DELEGATED_AUTH,
      })
      expect(r.kind).toBe(expectedKind)
      if (expectedCode !== undefined && r.kind !== 'settled') expect(r.code).toBe(expectedCode)
    }
  })

  it('exercises every caller_scoped_gateway getRecord and updateRecord branch', async () => {
    const strictProvider = (handler: (url: string, init?: RequestInit) => Promise<Response>) =>
      new FeishuBaseProvider({ domain: 'https://open.feishu.cn', allowCustomOriginForTest: false, fetchFn: handler as never })

    // Invalid gateway URLs (malformed, embedded creds, non-HTTPS)
    for (const badUrl of ['not-a-url', 'https://user:pass@gw.test/v1', 'http://gw.test/v1']) {
      const g1 = await strictProvider(async () => jsonResponse({})).getRecord({
        appToken: 'a', tableId: 't', recordId: 'r', readProjectionFields: PROJECTION, auth: { ...GATEWAY_AUTH, gatewayUrl: badUrl },
      })
      expect(g1).toMatchObject({ kind: 'denied', code: 'GATEWAY_URL_INVALID' })
      const u1 = await strictProvider(async () => jsonResponse({})).updateRecord({
        appToken: 'a', tableId: 't', recordId: 'r', writableField: WRITABLE_FIELD, value: 'V', auth: { ...GATEWAY_AUTH, gatewayUrl: badUrl },
      })
      expect(u1).toMatchObject({ kind: 'failed', code: 'GATEWAY_URL_INVALID' })
    }

    // getRecordViaGateway branches
    for (const [resp, expectedKind, expectedCode] of [
      [null, 'unknown', 'PROVIDER_NETWORK_ERROR'],
      [jsonResponse({}, 403), 'denied', 'GATEWAY_ACCESS_DENIED'],
      [jsonResponse({}, 503), 'unknown', 'GATEWAY_UNAVAILABLE'],
      [jsonResponse({ bad: true }, 200), 'unknown', 'GATEWAY_RESPONSE_MALFORMED'],
      [jsonResponse({ authorized: false }, 200), 'denied', 'GATEWAY_ACCESS_DENIED'],
      [jsonResponse({ authorized: false, code: 'CUSTOM_DENY', message: 'nope', providerRequestId: 'gw-r1' }, 200), 'denied', 'CUSTOM_DENY'],
      [jsonResponse({ authorized: true, verifiedAppId: 'wrong', verifiedTenantKey: 'tenant_key_01', verifiedOpenId: 'ou_alice_01', record: { recordId: 'r', fields: {} } }, 200), 'denied', 'GATEWAY_SCOPE_MISMATCH'],
      [jsonResponse({ authorized: true, verifiedAppId: 'cli_test_app', verifiedTenantKey: 'tenant_key_01', verifiedOpenId: 'ou_alice_01', record: { recordId: 'r', fields: { '记录编号': 'D-001', '验收标记': 'OK' } } }, 200), 'ok', undefined],
    ] as const) {
      const res = await strictProvider(async () => {
        if (resp === null) throw new Error('gw down')
        return resp.clone()
      }).getRecord({
        appToken: 'a',
        tableId: 't',
        recordId: 'r',
        readProjectionFields: PROJECTION,
        auth: expectedKind === 'ok' ? { ...GATEWAY_AUTH, expectedFeishuUnionId: null } : GATEWAY_AUTH,
      })
      expect(res.kind).toBe(expectedKind)
      if (expectedCode !== undefined && res.kind !== 'ok') expect(res.code).toBe(expectedCode)
    }

    // updateRecordViaGateway branches
    for (const [resp, expectedKind, expectedCode] of [
      [null, 'uncertain', 'PROVIDER_NETWORK_ERROR'],
      [jsonResponse({}, 403), 'failed', 'GATEWAY_UPDATE_REFUSED'],
      [jsonResponse({}, 503), 'uncertain', 'GATEWAY_AMBIGUOUS_STATUS'],
      [jsonResponse({ bad: true }, 200), 'uncertain', 'GATEWAY_RESPONSE_MALFORMED'],
      [jsonResponse({ authorized: false }, 200), 'failed', 'GATEWAY_ACCESS_DENIED'],
      [jsonResponse({ authorized: false, code: 'GW_POLICY', message: 'denied', providerRequestId: 'gw-u1' }, 200), 'failed', 'GW_POLICY'],
      [jsonResponse({ authorized: true, verifiedAppId: 'cli_test_app', verifiedTenantKey: 'tenant_key_01', verifiedOpenId: 'ou_alice_01' }, 200), 'uncertain', 'GATEWAY_SETTLEMENT_UNVERIFIED'],
      [jsonResponse({ authorized: true, verifiedAppId: 'cli_test_app', verifiedTenantKey: 'tenant_key_01', verifiedOpenId: 'ou_alice_01', providerRequestId: 'gw-u2', record: { recordId: 'r', fields: { '验收标记': 'SET-1' } } }, 200), 'settled', undefined],
      [jsonResponse({ authorized: true, verifiedAppId: 'cli_test_app', verifiedTenantKey: 'tenant_key_01', verifiedOpenId: 'ou_alice_01', record: { recordId: 'r', fields: { '验收标记': 'SET-1' } } }, 200), 'settled', undefined],
    ] as const) {
      const res = await strictProvider(async () => {
        if (resp === null) throw new Error('gw drop')
        return resp.clone()
      }).updateRecord({
        appToken: 'a',
        tableId: 't',
        recordId: 'r',
        writableField: WRITABLE_FIELD,
        value: 'SET-1',
        auth: expectedKind === 'settled' ? { ...GATEWAY_AUTH, expectedFeishuUnionId: null } : GATEWAY_AUTH,
      })
      expect(res.kind).toBe(expectedKind)
      if (expectedCode !== undefined && res.kind !== 'settled') expect(res.code).toBe(expectedCode)
    }
  })
})
