/**
 * Regression suite verifying in-flight collaboration-transition cancellation and
 * late-completion containment in `LocalCredentials.modifyRecord`:
 * - Single-user local updates and no-op callbacks continue unchanged.
 * - Transitioning to collaboration while `mutate` is suspended aborts attached
 *   delegated controllers, rejects with `COLLABORATION_TRANSITION_CANCELLED`,
 *   returns neither existing nor updated personal records, and commits nothing
 *   to in-memory cache or disk across restart.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createCredentialTaskScope, credentialKey } from '@deepseek-ai/dsh-credentials'
import LocalCredentials from '../src/index.ts'

describe('LocalCredentials collaboration-transition in-flight cancellation and containment', () => {
  for (const update of [false, true]) {
    for (const transition of [false, true]) {
      it(`update=${String(update)} transition=${String(transition)}`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'dsh-cred-collab-transition-'))
        const config = {
          path: join(root, 'home', '.credentials.yaml'),
          dshHome: join(root, 'home'),
          watch: false,
        }
        await mkdir(config.dshHome, { recursive: true, mode: 0o700 })
        const ctx = new Context()
        const reopened = new Context()
        const queued = Promise.withResolvers<undefined>()
        const release = Promise.withResolvers<undefined>()
        const key = credentialKey('mock-connector', 'synthetic-count')
        const fixture = (generation: number) => ({ kind: 'grant' as const, payload: { generation } })
        const scope = createCredentialTaskScope({ taskId: 'fixture', mode: 'local_single_user' })
        const delegate = new AbortController()
        const detach = scope.attachChildAbortController(delegate)
        const epoch = scope.epoch
        try {
          await ctx.plugin(LocalCredentials, config)
          await ctx.credentials.modifyRecord(key, async () => fixture(1))
          const pending = scope.run(async () => {
            try {
              const result = await ctx.credentials.modifyRecord(key, async () => {
                queued.resolve(undefined)
                await release.promise
                return update ? fixture(2) : undefined
              })
              return {
                delivered: result !== undefined,
                cancelled: false,
                contained: !scope.isPersonalResultAdmissible(epoch),
              }
            } catch (error) {
              return {
                delivered: false,
                cancelled: error instanceof Error && 'code' in error && error.code === 'COLLABORATION_TRANSITION_CANCELLED',
                contained: !scope.isPersonalResultAdmissible(epoch),
              }
            }
          })
          await queued.promise
          if (transition) scope.transitionToCollaboration()
          release.resolve(undefined)
          const completed = await pending
          const after = await ctx.credentials.readRecord(key)
          await reopened.plugin(LocalCredentials, config)
          const persisted = await reopened.credentials.readRecord(key)
          const expected = fixture(update && !transition ? 2 : 1)
          const observed = {
            ...completed,
            aborted: delegate.signal.aborted,
            matchesCache: JSON.stringify(after) === JSON.stringify(expected),
            matchesDisk: JSON.stringify(persisted) === JSON.stringify(expected),
          }
          expect(observed).toEqual({
            delivered: !transition,
            cancelled: transition,
            contained: transition,
            aborted: transition,
            matchesCache: true,
            matchesDisk: true,
          })
        } finally {
          release.resolve(undefined)
          detach()
          await ctx.fiber.dispose()
          await reopened.fiber.dispose()
          await rm(root, { recursive: true, force: true })
        }
      })
    }
  }
})
