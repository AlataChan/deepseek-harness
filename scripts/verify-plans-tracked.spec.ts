import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyPlansTracked } from './verify-plans-tracked.ts'

const tempDirs: string[] = []

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-verify-plans-tracked-'))
  tempDirs.push(dir)
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  mkdirSync(join(dir, 'docs', 'plans'), { recursive: true })
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('verifyPlansTracked', () => {
  it('rejects untracked files under docs/plans and passes once staged or committed', () => {
    const repo = makeGitRepo()
    const planPath = join(repo, 'docs', 'plans', '2026-11-30-sample.md')
    writeFileSync(planPath, '# Sample plan\n', 'utf8')

    expect(() => { verifyPlansTracked({ cwd: repo }) }).toThrow(
      /Untracked file\(s\) under docs\/plans\/.*docs\/plans\/2026-11-30-sample\.md/s,
    )

    execFileSync('git', ['add', 'docs/plans/2026-11-30-sample.md'], { cwd: repo, stdio: 'ignore' })
    expect(() => { verifyPlansTracked({ cwd: repo }) }).not.toThrow()

    execFileSync('git', ['commit', '-m', 'docs: add sample plan'], { cwd: repo, stdio: 'ignore' })
    expect(() => { verifyPlansTracked({ cwd: repo }) }).not.toThrow()
  })

  it('rejects deleting committed docs/plans files unless explicitly permitted', () => {
    const repo = makeGitRepo()
    const planPath = join(repo, 'docs', 'plans', '2026-11-28-committed.md')
    writeFileSync(planPath, '# Committed plan\n', 'utf8')
    execFileSync('git', ['add', 'docs/plans/2026-11-28-committed.md'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'docs: add committed plan'], { cwd: repo, stdio: 'ignore' })

    unlinkSync(planPath)
    expect(() => { verifyPlansTracked({ cwd: repo }) }).toThrow(
      /Committed file\(s\) under docs\/plans\/ were deleted relative to HEAD.*docs\/plans\/2026-11-28-committed\.md/s,
    )
    expect(() => { verifyPlansTracked({ cwd: repo, allowPlanDeletion: true }) }).not.toThrow()
  })
})
