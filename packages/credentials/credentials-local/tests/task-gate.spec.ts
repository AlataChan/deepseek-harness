import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createCredentialTaskScope,
  credentialKey,
  credentialRef,
} from '@deepseek-ai/dsh-credentials'
import LocalCredentials from '../src/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LocalCredentials pre-resolution personal credential gate', () => {
  it('blocks stored file, inherited env, dotenv fallbacks, and queued token refreshes across collaboration transition', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cred-gate-'))
    tempDirs.push(root)
    const dshHome = join(root, 'home')
    const credPath = join(dshHome, '.credentials.yaml')
    await mkdir(dshHome, { recursive: true, mode: 0o700 })
    await writeFile(join(dshHome, '.env'), 'DOTENV_PERSONAL_SECRET=from-dotenv\n', { mode: 0o600 })

    const prevEnv = process.env['ENV_PERSONAL_SECRET']
    process.env['ENV_PERSONAL_SECRET'] = 'from-inherited-env'

    const ctx = new Context()
    await ctx.plugin(LocalCredentials, { path: credPath, dshHome, watch: false })
    try {
      const fileRef = credentialRef('FILE_PERSONAL_SECRET')
      const envRef = credentialRef('ENV_PERSONAL_SECRET')
      const dotenvRef = credentialRef('DOTENV_PERSONAL_SECRET')
      const grantKey = credentialKey('feishu-personal', 'oauth-grant')

      await ctx.credentials.set(fileRef, 'from-managed-file')
      await ctx.credentials.modifyRecord(grantKey, () => Promise.resolve({
        kind: 'grant',
        payload: { refreshToken: 'refresh-1' },
      }))

      // Collaborative scope blocks ALL four layers ahead of resolution and record access.
      const collabScope = createCredentialTaskScope({
        taskId: 'task-collab-local',
        mode: 'collaborative',
      })
      await collabScope.run(async () => {
        await expect(ctx.credentials.resolve(fileRef)).rejects.toMatchObject({ code: 'PERSONAL_CREDENTIAL_BLOCKED' })
        await expect(ctx.credentials.resolve(envRef)).rejects.toMatchObject({ code: 'PERSONAL_CREDENTIAL_BLOCKED' })
        await expect(ctx.credentials.resolve(dotenvRef)).rejects.toMatchObject({ code: 'PERSONAL_CREDENTIAL_BLOCKED' })
        await expect(ctx.credentials.readRecord(grantKey)).rejects.toMatchObject({ code: 'PERSONAL_CREDENTIAL_BLOCKED' })
        await expect(ctx.credentials.modifyRecord(grantKey, () => Promise.resolve({
          kind: 'grant',
          payload: { refreshToken: 'should-never-run' },
        }))).rejects.toMatchObject({ code: 'PERSONAL_CREDENTIAL_BLOCKED' })
      })

      // Single-user local task transitioning mid-queue aborts queued modifyRecord before mutate runs!
      const transitionScope = createCredentialTaskScope({
        taskId: 'task-transition-queue',
        mode: 'local_single_user',
      })
      let releaseHolder!: () => void
      const holderGate = new Promise<void>((resolve) => { releaseHolder = resolve })
      let holderEntered!: () => void
      const holderStarted = new Promise<void>((resolve) => { holderEntered = resolve })
      let mutateRan = false

      const firstWrite = ctx.credentials.modifyRecord(grantKey, async (current) => {
        holderEntered()
        await holderGate
        return current
      })
      await holderStarted

      const queuedRefresh = transitionScope.run(() => ctx.credentials.modifyRecord(grantKey, () => {
        mutateRan = true
        return Promise.resolve({ kind: 'grant', payload: { refreshToken: 'rotated-after-collab' } })
      }))

      // Transition while queuedRefresh is waiting on the queue/lock!
      transitionScope.transitionToCollaboration('Promoted to project workspace')
      releaseHolder()
      await firstWrite
      await expect(queuedRefresh).rejects.toMatchObject({ code: 'COLLABORATION_TRANSITION_CANCELLED' })
      expect(mutateRan).toBe(false)

      // Also verify transition inside lock before mutate (when queue was empty but scope transitions during reconcile).
      const lockScope = createCredentialTaskScope({
        taskId: 'task-transition-lock',
        mode: 'local_single_user',
      })
      let lockMutateRan = false
      const disposeGate = ctx.credentials.registerAccessGate((op, _target, taskId) => {
        if (op === 'modifyRecord' && taskId === 'task-transition-lock') {
          // Allow entry + enqueue check, trigger transition right before lock check on 3rd call.
          lockCheckCount += 1
          if (lockCheckCount === 2) {
            lockScope.transitionToCollaboration('Transitioned before lock mutate')
          }
        }
      })
      let lockCheckCount = 0
      try {
        await expect(lockScope.run(() => ctx.credentials.modifyRecord(grantKey, () => {
          lockMutateRan = true
          return Promise.resolve({ kind: 'grant', payload: { refreshToken: 'never' } })
        }))).rejects.toMatchObject({ code: 'COLLABORATION_TRANSITION_CANCELLED' })
        expect(lockMutateRan).toBe(false)
      } finally {
        disposeGate()
      }
    } finally {
      if (prevEnv === undefined) delete process.env['ENV_PERSONAL_SECRET']
      else process.env['ENV_PERSONAL_SECRET'] = prevEnv
      await ctx.fiber.dispose()
    }
  })
})
