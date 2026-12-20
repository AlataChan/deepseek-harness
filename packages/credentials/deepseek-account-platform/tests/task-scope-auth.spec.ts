/**
 * Task-scope credential ownership tests for `PlatformAccount` covering
 * `resolveToken`, `getState`, `getDeviceIdentity`, and `rejectToken` (`expireCredential`
 * on HTTP 401) inside active `local_single_user` and `collaborative` task scopes.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import {
  CredentialAccessDeniedError,
  createCredentialTaskScope,
  credentialKey,
  credentialRef,
  isModelProviderAuthContext,
} from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { PlatformAccount } from '../src/index.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

async function bootAccountWithGrant() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-account-task-scope-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  await ctx.plugin(AuthorizationService)

  const origin = 'http://127.0.0.1:41999'
  const deviceUuid = '11111111-1111-4111-8111-111111111111'
  await ctx.credentials.modifyRecord(
    credentialKey('deepseek-account-platform', 'default'),
    () => Promise.resolve({
      kind: 'grant',
      payload: { version: 1, token: 'tok-host-account-1', issuer: origin },
    }),
  )
  await ctx.credentials.modifyRecord(
    credentialKey('deepseek-account-platform', 'device'),
    () => Promise.resolve({
      kind: 'grant',
      payload: { id: deviceUuid },
    }),
  )
  await ctx.credentials.set(credentialRef('PERSONAL_CRM_TOKEN'), 'sk-personal-crm-secret')

  await ctx.plugin(PlatformAccount, {
    platformOrigin: origin,
    inferenceOrigin: origin,
    allowLoopbackHttp: true,
  })
  return { ctx, origin, deviceUuid }
}

describe('PlatformAccount task-scope credential ownership', () => {
  it('runs resolveToken, getState, getDeviceIdentity, and 401 rejectToken without taint in local_single_user scopes', async () => {
    const { ctx, origin, deviceUuid } = await bootAccountWithGrant()
    const personalAccesses: string[] = []
    ctx.credentials.registerAccessGate((_operation, target, activeTaskId) => {
      if (activeTaskId !== null && !isModelProviderAuthContext()) {
        personalAccesses.push(target)
      }
    })

    const localScope = createCredentialTaskScope({ taskId: 'task-account-local', mode: 'local_single_user' })

    const resolved = await localScope.run(() => ctx.deepseekAccount.resolveToken(`${origin}/v1/chat/completions`))
    expect(resolved).toBe('tok-host-account-1')

    const stateBefore = await localScope.run(() => ctx.deepseekAccount.getState())
    expect(stateBefore.status).toBe('credential-stored')

    const deviceIdentity = await localScope.run(() => ctx.deepseekAccount.getDeviceIdentity())
    expect(deviceIdentity.deviceId).toBe(deviceUuid)

    await localScope.run(() => ctx.deepseekAccount.rejectToken('tok-host-account-1'))
    const stateAfter = await localScope.run(() => ctx.deepseekAccount.getState())
    expect(stateAfter.status).toBe('signed-out')
    expect(personalAccesses).toEqual([])
  })

  it('allows resolveToken, getState, getDeviceIdentity, and 401 rejectToken in collaborative scopes while still blocking personal secrets', async () => {
    const { ctx, origin, deviceUuid } = await bootAccountWithGrant()
    const personalAccesses: string[] = []
    ctx.credentials.registerAccessGate((_operation, target, activeTaskId) => {
      if (activeTaskId !== null && !isModelProviderAuthContext()) {
        personalAccesses.push(target)
      }
    })

    const collabScope = createCredentialTaskScope({ taskId: 'task-account-collab', mode: 'collaborative' })

    const resolved = await collabScope.run(() => ctx.deepseekAccount.resolveToken(`${origin}/v1/chat/completions`))
    expect(resolved).toBe('tok-host-account-1')

    const deviceIdentity = await collabScope.run(() => ctx.deepseekAccount.getDeviceIdentity())
    expect(deviceIdentity.deviceId).toBe(deviceUuid)

    await collabScope.run(() => ctx.deepseekAccount.rejectToken('tok-host-account-1'))
    const stateAfter = await collabScope.run(() => ctx.deepseekAccount.getState())
    expect(stateAfter.status).toBe('signed-out')
    expect(personalAccesses).toEqual([])

    await expect(
      collabScope.run(() => ctx.credentials.resolve(credentialRef('PERSONAL_CRM_TOKEN'))),
    ).rejects.toBeInstanceOf(CredentialAccessDeniedError)
  })
})
