import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appendAssistRunLog, assistRunLogPath } from '../src/assist-teardown.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-run-log-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('appendAssistRunLog', () => {
  it('appends timestamped JSON lines, truncates detail, and rotates once the log exceeds the size limit', async () => {
    const dir = await makeTempDir()
    await appendAssistRunLog(dir, { stage: 'launch-refused', code: 'TASK_ALREADY_ACTIVE', detail: 'x'.repeat(5_000) }, () => 42)
    await appendAssistRunLog(dir, { stage: 'supervisor-exit', runId: 'assist_1', exitCode: 143 }, () => 43)
    const lines = (await readFile(assistRunLogPath(dir), 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ atMs: 42, stage: 'launch-refused', code: 'TASK_ALREADY_ACTIVE' })
    expect((lines[0]!.detail as string).length).toBe(1_200)
    expect(lines[1]).toEqual({ atMs: 43, stage: 'supervisor-exit', runId: 'assist_1', exitCode: 143 })
    expect((await stat(assistRunLogPath(dir))).mode & 0o777).toBe(0o600)

    await writeFile(assistRunLogPath(dir), 'y'.repeat(600 * 1024))
    await appendAssistRunLog(dir, { stage: 'terminal', outcome: 'completed' })
    expect((await readFile(join(dir, 'assist-runs', 'run-log.1.jsonl'), 'utf8')).length).toBe(600 * 1024)
    expect(JSON.parse((await readFile(assistRunLogPath(dir), 'utf8')).trim())).toMatchObject({ stage: 'terminal', outcome: 'completed' })
  })

  it('skips without app data and never throws when the log directory is unwritable', async () => {
    await expect(appendAssistRunLog(undefined, { stage: 'handshake-ready' })).resolves.toBeUndefined()
    const dir = await makeTempDir()
    await appendAssistRunLog(dir, { stage: 'handshake-ready' })
    await chmod(join(dir, 'assist-runs'), 0o500)
    cleanups.push(() => chmod(join(dir, 'assist-runs'), 0o700))
    await rm(assistRunLogPath(dir), { force: true }).catch(() => undefined)
    await expect(appendAssistRunLog(dir, { stage: 'handshake-failed', code: 'X' })).resolves.toBeUndefined()
  })
})
