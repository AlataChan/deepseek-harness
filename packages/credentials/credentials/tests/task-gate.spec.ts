import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  CredentialAccessDeniedError,
  createCredentialTaskScope,
  credentialKey,
  credentialRef,
  currentCredentialTaskId,
  isModelProviderAuthContext,
  runAsModelProviderAuth,
} from '../src/index.ts'
import { MemoryCredentials } from './memory.ts'

describe('task-scoped pre-resolution credential gate', () => {
  it('blocks personal refs and records in collaborative and cloud tasks unless explicitly locally confirmed', async () => {
    const ctx = new Context()
    const creds = new MemoryCredentials(ctx, {
      PERSONAL_API_KEY: 'secret-personal',
      SHARED_APPROVED_REF: 'secret-confirmed',
      SHARED_UNCONFIRMED_REF: 'secret-unconfirmed',
    })
    const personalKey = credentialKey('connector', 'personal-feishu')
    const confirmedKey = credentialKey('connector', 'project-confirmed')
    const unconfirmedKey = credentialKey('connector', 'project-unconfirmed')
    await creds.modifyRecord(personalKey, () => Promise.resolve({ kind: 'grant', payload: { accessToken: 'tok-p' } }))
    await creds.modifyRecord(confirmedKey, () => Promise.resolve({ kind: 'grant', payload: { accessToken: 'tok-c' } }))
    await creds.modifyRecord(unconfirmedKey, () => Promise.resolve({ kind: 'grant', payload: { accessToken: 'tok-u' } }))

    expect(currentCredentialTaskId()).toBeNull()

    const cloudScope = createCredentialTaskScope({
      taskId: 'task-cloud-1',
      mode: 'cloud_project',
      allowedRefs: ['SHARED_APPROVED_REF', 'SHARED_UNCONFIRMED_REF'],
      explicitLocalConfirmedRefs: new Set(['SHARED_APPROVED_REF']),
      allowedKeys: [confirmedKey, unconfirmedKey],
      explicitLocalConfirmedKeys: [confirmedKey],
    })
    expect(cloudScope.taskId).toBe('task-cloud-1')
    expect(cloudScope.mode).toBe('cloud_project')
    expect(cloudScope.transitionedToCollaboration).toBe(false)
    expect(cloudScope.epoch).toBe(1)

    await cloudScope.run(async () => {
      expect(currentCredentialTaskId()).toBe('task-cloud-1')

      // Confirmed shared ref & record succeed.
      expect((await creds.resolve(credentialRef('SHARED_APPROVED_REF')))?.value).toBe('secret-confirmed')
      expect(await creds.readRecord(confirmedKey)).toEqual({ kind: 'grant', payload: { accessToken: 'tok-c' } })
      await creds.modifyRecord(confirmedKey, () => Promise.resolve({ kind: 'grant', payload: { accessToken: 'tok-c2' } }))

      // Unconfirmed shared project ref & record fail closed.
      await expect(creds.resolve(credentialRef('SHARED_UNCONFIRMED_REF'))).rejects.toMatchObject({
        name: 'CredentialAccessDeniedError',
        code: 'UNCONFIRMED_SHARED_CREDENTIAL',
        operation: 'resolve',
        target: 'SHARED_UNCONFIRMED_REF',
        taskId: 'task-cloud-1',
      })
      await expect(creds.readRecord(unconfirmedKey)).rejects.toMatchObject({
        code: 'UNCONFIRMED_SHARED_CREDENTIAL',
        operation: 'readRecord',
      })
      await expect(creds.modifyRecord(unconfirmedKey, () => Promise.resolve(undefined))).rejects.toMatchObject({
        code: 'UNCONFIRMED_SHARED_CREDENTIAL',
        operation: 'modifyRecord',
      })

      // Personal ref & record fail closed.
      await expect(creds.resolve(credentialRef('PERSONAL_API_KEY'))).rejects.toMatchObject({
        code: 'PERSONAL_CREDENTIAL_BLOCKED',
      })
      await expect(creds.readRecord(personalKey)).rejects.toMatchObject({
        code: 'PERSONAL_CREDENTIAL_BLOCKED',
      })
      await expect(creds.modifyRecord(personalKey, () => Promise.resolve(undefined))).rejects.toMatchObject({
        code: 'PERSONAL_CREDENTIAL_BLOCKED',
      })

      // Non-local task personal results are never admissible.
      expect(cloudScope.isPersonalResultAdmissible(1)).toBe(false)
      expect(cloudScope.containPersonalResult(1, 'leaked')).toEqual({
        admitted: false,
        code: 'PERSONAL_CREDENTIAL_BLOCKED',
      })
    })
  })

  it('aborts in-flight personal calls and delegated seats on collaboration transition and contains late completions', async () => {
    const ctx = new Context()
    const creds = new MemoryCredentials(ctx, {
      PERSONAL_TOKEN: 'tok-local',
      CONFIRMED_SHARED_REF: 'tok-shared-confirmed',
      UNCONFIRMED_SHARED_REF: 'tok-shared-unconfirmed',
    })
    const grantKey = credentialKey('connector', 'personal-mail')
    await creds.modifyRecord(grantKey, () => Promise.resolve({ kind: 'grant', payload: { token: 'r1' } }))

    const localScope = createCredentialTaskScope({
      taskId: 'task-local-1',
      mode: 'local_single_user',
      allowedRefs: ['CONFIRMED_SHARED_REF', 'UNCONFIRMED_SHARED_REF'],
      explicitLocalConfirmedRefs: ['CONFIRMED_SHARED_REF'],
    })
    const startedEpoch = localScope.epoch
    const inFlightController = new AbortController()
    const delegatedSeatController = new AbortController()
    const detachedController = new AbortController()
    const detachUnused = localScope.attachChildAbortController(detachedController)
    detachUnused()
    localScope.attachChildAbortController(inFlightController)
    localScope.attachChildAbortController(delegatedSeatController)

    await localScope.run(async () => {
      // Single-user local task resolves & admits personal results cleanly before transition.
      expect((await creds.resolve(credentialRef('PERSONAL_TOKEN')))?.value).toBe('tok-local')
      expect(await creds.readRecord(grantKey)).toEqual({ kind: 'grant', payload: { token: 'r1' } })
      expect(localScope.isPersonalResultAdmissible(startedEpoch)).toBe(true)
      expect(localScope.containPersonalResult(startedEpoch, 'private-ok')).toEqual({
        admitted: true,
        value: 'private-ok',
      })

      // Transition into collaboration cancels root signal + attached calls/delegated seats.
      const nextEpoch = localScope.transitionToCollaboration('Shared with team')
      expect(nextEpoch).toBe(startedEpoch + 1)
      expect(localScope.transitionToCollaboration()).toBe(nextEpoch)
      expect(localScope.signal.aborted).toBe(true)
      expect(inFlightController.signal.aborted).toBe(true)
      expect(delegatedSeatController.signal.aborted).toBe(true)
      expect(detachedController.signal.aborted).toBe(false)

      // Late child controller attached after transition aborts immediately.
      const lateChild = new AbortController()
      const detachLate = localScope.attachChildAbortController(lateChild)
      expect(lateChild.signal.aborted).toBe(true)
      detachLate()

      // Late completion from pre-transition call is contained and never admitted.
      expect(localScope.isPersonalResultAdmissible(startedEpoch)).toBe(false)
      expect(localScope.containPersonalResult(startedEpoch, 'late-personal-secret')).toEqual({
        admitted: false,
        code: 'COLLABORATION_TRANSITION_CANCELLED',
      })

      // Subsequent resolution/read/modify of unconfirmed or personal credentials fails closed immediately,
      // while explicitly locally confirmed shared references remain usable in the collaborative epoch.
      expect((await creds.resolve(credentialRef('CONFIRMED_SHARED_REF')))?.value).toBe('tok-shared-confirmed')
      await expect(creds.resolve(credentialRef('UNCONFIRMED_SHARED_REF'))).rejects.toMatchObject({
        code: 'COLLABORATION_TRANSITION_CANCELLED',
      })
      await expect(creds.resolve(credentialRef('PERSONAL_TOKEN'))).rejects.toBeInstanceOf(CredentialAccessDeniedError)
      await expect(creds.readRecord(grantKey)).rejects.toMatchObject({
        code: 'COLLABORATION_TRANSITION_CANCELLED',
      })
      await expect(creds.modifyRecord(grantKey, () => Promise.resolve(undefined))).rejects.toMatchObject({
        code: 'COLLABORATION_TRANSITION_CANCELLED',
      })
    })
  })

  it('supports registered external access gates via disposer', async () => {
    const ctx = new Context()
    const creds = new MemoryCredentials(ctx, { API_KEY: 'abc' })
    const dispose = creds.registerAccessGate((op, target, taskId) => {
      throw new CredentialAccessDeniedError(
        'PERSONAL_CREDENTIAL_BLOCKED',
        op,
        target,
        taskId,
        'External gate denied access',
      )
    })

    await expect(creds.resolve(credentialRef('API_KEY'))).rejects.toMatchObject({
      code: 'PERSONAL_CREDENTIAL_BLOCKED',
      taskId: null,
    })

    dispose()
    expect((await creds.resolve(credentialRef('API_KEY')))?.value).toBe('abc')
  })

  it('restores persisted collaboration transition state and epoch while keeping explicitly confirmed shared refs usable', async () => {
    const ctx = new Context()
    const creds = new MemoryCredentials(ctx, {
      PERSONAL_TOKEN: 'secret-personal',
      SHARED_CONFIRMED_REF: 'secret-shared-ok',
    })

    const restoredExplicit = createCredentialTaskScope({
      taskId: 'task-restored-1',
      mode: 'collaborative',
      initialEpoch: 3,
      initialTransitionedToCollaboration: true,
      allowedRefs: ['SHARED_CONFIRMED_REF'],
      explicitLocalConfirmedRefs: ['SHARED_CONFIRMED_REF'],
    })
    expect(restoredExplicit.mode).toBe('collaborative')
    expect(restoredExplicit.transitionedToCollaboration).toBe(true)
    expect(restoredExplicit.epoch).toBe(3)
    expect(restoredExplicit.isPersonalResultAdmissible(3)).toBe(false)
    expect(restoredExplicit.transitionToCollaboration()).toBe(3)

    await restoredExplicit.run(async () => {
      expect((await creds.resolve(credentialRef('SHARED_CONFIRMED_REF')))?.value).toBe('secret-shared-ok')
      await expect(creds.resolve(credentialRef('PERSONAL_TOKEN'))).rejects.toMatchObject({
        code: 'COLLABORATION_TRANSITION_CANCELLED',
      })
    })

    const restoredDefaultEpoch = createCredentialTaskScope({
      taskId: 'task-restored-2',
      mode: 'local_single_user',
      initialTransitionedToCollaboration: true,
    })
    expect(restoredDefaultEpoch.mode).toBe('collaborative')
    expect(restoredDefaultEpoch.transitionedToCollaboration).toBe(true)
    expect(restoredDefaultEpoch.epoch).toBe(2)

    // Upgrading collaborative -> cloud_project monotonically updates mode without altering epoch.
    expect(restoredDefaultEpoch.transitionToCollaboration('Moved to cloud project', 'cloud_project')).toBe(2)
    expect(restoredDefaultEpoch.mode).toBe('cloud_project')
    expect(restoredDefaultEpoch.transitionToCollaboration('Repeat cloud project', 'cloud_project')).toBe(2)
    expect(restoredDefaultEpoch.mode).toBe('cloud_project')

    // Host LLM provider auth runs outside personal-connector blocking while keeping personal creds blocked.
    expect(isModelProviderAuthContext()).toBe(false)
    await restoredDefaultEpoch.run(async () => {
      expect(isModelProviderAuthContext()).toBe(false)
      const apiKey = await runAsModelProviderAuth(async () => {
        expect(isModelProviderAuthContext()).toBe(true)
        return creds.resolve(credentialRef('PERSONAL_TOKEN'))
      })
      expect(apiKey?.value).toBe('secret-personal')
      expect(isModelProviderAuthContext()).toBe(false)
      await expect(creds.resolve(credentialRef('PERSONAL_TOKEN'))).rejects.toMatchObject({
        code: 'COLLABORATION_TRANSITION_CANCELLED',
      })
    })
  })
})
