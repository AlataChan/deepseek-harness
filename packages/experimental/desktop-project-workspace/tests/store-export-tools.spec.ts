/**
 * Focused behavioral and negative-path unit tests for the local Project
 * Workspace SQLite store, opt-in `PROJECT_PLAN.md` exporter/reconciler, and
 * model-facing `project_plan_query` / `project_plan_mutate` tools.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Context } from '@deepseek-ai/cordis'
import {
  ProjectPlanCardId,
  ProjectWorkspaceError,
  projectSessionBindingProjectionDefinition,
  type ProjectPlanBoard,
  type ProjectPlanCard,
  type ProjectPlanPriority,
  type ProjectPlanStatus,
  type ProjectWorkspaceService,
} from '@deepseek-ai/dsh-experimental-project-workspace'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import ToolRegistry from '@deepseek-ai/dsh-tools'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  assertSafeExportPath,
  atomicWritePlanMarkdown,
  CLOUD_DISCLOSURE_SCHEMA_VERSION,
  digestPlanMarkdown,
  filterSharedPlanCards,
  parseProjectPlanMarkdown,
  PROJECT_PLAN_FILENAME,
  PROJECT_WORKSPACE_SCHEMA_VERSION,
  ProjectWorkspaceSqliteStore,
  registerProjectPlanTools,
  renderProjectPlanMarkdown,
  runProjectPlanExport,
  type ResolvedWorkspaceMeta,
} from '../src/index.ts'

let tempRoot: string

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-proj-unit-')))
})

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true })
})

function makeMeta(workspaceId: string, workspacePath: string, title = 'Unit Project'): ResolvedWorkspaceMeta {
  return {
    workspaceId: WorkspaceId(workspaceId),
    title,
    workspacePath,
  }
}

function makeCard(overrides: Partial<ProjectPlanCard> & { readonly cardId: ProjectPlanCardId }): ProjectPlanCard {
  return {
    workspaceId: WorkspaceId('ws-1'),
    revision: 1,
    title: 'Default Title',
    description: '',
    status: 'todo',
    priority: 'medium',
    position: 0,
    assigneeKind: 'unassigned',
    assigneeId: null,
    assigneeLabel: null,
    isPrivate: false,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  }
}

describe('plan-export behavioral & negative paths', () => {
  it('renders deterministic Markdown with tie-breaking, assignees, multiline blockquotes, and parses optional/malformed/duplicate lines', () => {
    const wsId = WorkspaceId('ws-export')
    const board: ProjectPlanBoard = {
      workspaceId: wsId,
      boardRevision: 4,
      audience: 'shared',
      planExportEnabled: true,
      planExportDigest: null,
      planExportRevision: 0,
      cards: [
        makeCard({
          cardId: ProjectPlanCardId('card-b'),
          workspaceId: wsId,
          title: 'Second lexically',
          position: 0,
          createdAt: 100,
          assigneeLabel: 'Alice',
          description: 'Line 1\nLine 2',
        }),
        makeCard({
          cardId: ProjectPlanCardId('card-a'),
          workspaceId: wsId,
          title: 'First lexically',
          position: 0,
          createdAt: 100,
        }),
        makeCard({
          cardId: ProjectPlanCardId('card-earlier'),
          workspaceId: wsId,
          title: 'Earlier timestamp',
          position: 0,
          createdAt: 50,
          status: 'todo',
        }),
        makeCard({
          cardId: ProjectPlanCardId('card-done'),
          workspaceId: wsId,
          title: 'Done card',
          status: 'done',
          priority: 'high',
        }),
        makeCard({
          cardId: ProjectPlanCardId('card-secret'),
          workspaceId: wsId,
          title: 'Secret card',
          isPrivate: true,
        }),
      ],
    }

    expect(filterSharedPlanCards(board.cards).map(c => c.cardId)).not.toContain(ProjectPlanCardId('card-secret'))
    const md = renderProjectPlanMarkdown('Demo\nTitle', board)
    expect(md).toContain('# Demo Title — Project Plan')
    expect(md).not.toContain('Secret card')
    expect(md).toContain('  - Assignee: Alice')
    expect(md).toContain('  > Line 1\n  > Line 2')
    const idxEarlier = md.indexOf('card-earlier')
    const idxA = md.indexOf('card-a')
    const idxB = md.indexOf('card-b')
    expect(idxEarlier).toBeLessThan(idxA)
    expect(idxA).toBeLessThan(idxB)

    // Parse card before any heading, card without priority tag, unchecked card in Done section, and trailing non-blockquote text.
    const parsed = parseProjectPlanMarkdown([
      '- [ ] No heading no priority <!-- dsh-card:card-orphan rev:1 -->',
      '  - Assignee: Bob',
      '  > Desc line',
      'Plain paragraph flushes active card',
      '## Done',
      '- [ ] Reopened from done <!-- dsh-card:card-reopen rev:2 -->',
      '- [x] [high] Completed task <!-- dsh-card:card-done rev:3 -->',
    ].join('\n'))
    expect(parsed).toEqual([
      {
        cardId: ProjectPlanCardId('card-orphan'),
        baseRevision: 1,
        title: 'No heading no priority',
        status: 'todo',
        description: 'Desc line',
      },
      {
        cardId: ProjectPlanCardId('card-reopen'),
        baseRevision: 2,
        title: 'Reopened from done',
        status: 'todo',
        description: '',
      },
      {
        cardId: ProjectPlanCardId('card-done'),
        baseRevision: 3,
        title: 'Completed task',
        status: 'done',
        priority: 'high',
        description: '',
      },
    ])

    // Duplicate cardId and malformed task bullet reject loudly.
    expect(() => parseProjectPlanMarkdown([
      '## Todo',
      '- [ ] One <!-- dsh-card:dup-1 rev:1 -->',
      '- [ ] Two <!-- dsh-card:dup-1 rev:1 -->',
    ].join('\n'))).toThrow(ProjectWorkspaceError)
    expect(() => parseProjectPlanMarkdown('- [ ] Missing marker')).toThrow(ProjectWorkspaceError)
  })

  it('rejects missing workspaces, non-file targets, symlinks, and non-ENOENT errors on export and atomic write', async () => {
    await expect(assertSafeExportPath(join(tempRoot, 'does-not-exist'))).rejects.toMatchObject({
      code: 'UNSAFE_EXPORT_PATH',
    })

    const wsDir = join(tempRoot, 'ws-dir')
    await mkdir(wsDir, { recursive: true })

    // Directory occupying PROJECT_PLAN.md is rejected by both assertSafeExportPath and atomicWritePlanMarkdown.
    const planPath = join(wsDir, PROJECT_PLAN_FILENAME)
    await mkdir(planPath)
    await expect(assertSafeExportPath(wsDir)).rejects.toMatchObject({ code: 'UNSAFE_EXPORT_PATH' })
    await expect(atomicWritePlanMarkdown(wsDir, planPath, '# hi\n')).rejects.toMatchObject({
      code: 'UNSAFE_EXPORT_PATH',
    })
    await rm(planPath, { recursive: true, force: true })

    // Symlink occupying PROJECT_PLAN.md is rejected by both.
    const outside = join(tempRoot, 'outside.md')
    await writeFile(outside, 'outside', 'utf8')
    await symlink(outside, planPath)
    await expect(assertSafeExportPath(wsDir)).rejects.toMatchObject({ code: 'UNSAFE_EXPORT_PATH' })
    await expect(atomicWritePlanMarkdown(wsDir, planPath, '# hi\n')).rejects.toMatchObject({
      code: 'UNSAFE_EXPORT_PATH',
    })
    await rm(planPath, { force: true })

    // Non-ENOENT error (ENOTDIR) propagates cleanly and cleans up temp file.
    const blockerFile = join(wsDir, 'not-a-dir')
    await writeFile(blockerFile, 'x', 'utf8')
    await expect(atomicWritePlanMarkdown(wsDir, join(blockerFile, 'PROJECT_PLAN.md'), '# hi\n')).rejects.toThrow()

    // Non-ENOENT read error in assertSafeExportPath propagates cleanly.
    await writeFile(planPath, 'unreadable', 'utf8')
    await chmod(planPath, 0o000)
    try {
      await expect(assertSafeExportPath(wsDir)).rejects.toThrow()
    } finally {
      await chmod(planPath, 0o600)
      await rm(planPath, { force: true })
    }

    // Disabled export rejects with EXPORT_DISABLED; overwrite replaces unmanaged file.
    const board: ProjectPlanBoard = {
      workspaceId: WorkspaceId('ws-1'),
      boardRevision: 1,
      audience: 'shared',
      planExportEnabled: false,
      planExportDigest: null,
      planExportRevision: 0,
      cards: [],
    }
    await expect(runProjectPlanExport({
      workspacePath: wsDir,
      title: 'Demo',
      mode: 'safe',
      readSharedBoard: () => board,
      applyReconciledEdits: () => ({ updatedCardIds: [], boardRevision: 1 }),
      recordExport: () => {},
    })).rejects.toMatchObject({ code: 'EXPORT_DISABLED' })

    await writeFile(planPath, 'unmanaged content\n', 'utf8')
    const enabledBoard: ProjectPlanBoard = { ...board, planExportEnabled: true }
    const detected = await runProjectPlanExport({
      workspacePath: wsDir,
      title: 'Demo',
      mode: 'safe',
      readSharedBoard: () => enabledBoard,
      applyReconciledEdits: () => ({ updatedCardIds: [], boardRevision: 1 }),
      recordExport: () => {},
    })
    expect(detected.status).toBe('external-edit-detected')
    expect(detected.externalDigest).toBe(digestPlanMarkdown('unmanaged content\n'))

    const overwritten = await runProjectPlanExport({
      workspacePath: wsDir,
      title: 'Demo',
      mode: 'overwrite',
      readSharedBoard: () => enabledBoard,
      applyReconciledEdits: () => ({ updatedCardIds: [], boardRevision: 1 }),
      recordExport: () => {},
    })
    expect(overwritten.status).toBe('exported')
  })
})

describe('ProjectWorkspaceSqliteStore behavioral & negative paths', () => {
  it('validates workspaceId, schema version, corrupted JSON rows, credentials, and optimistic revisions', async () => {
    const projectsRoot = join(tempRoot, 'projects')
    const wsPath = join(tempRoot, 'folder')
    await mkdir(wsPath, { recursive: true })
    // Exercise default Date.now clock constructor.
    const defaultClockStore = new ProjectWorkspaceSqliteStore(projectsRoot)
    try {
      expect(() => defaultClockStore.databasePathFor(WorkspaceId('../escape'))).toThrow(ProjectWorkspaceError)
      const meta = makeMeta('ws-store-1', wsPath)
      const b0 = defaultClockStore.getBundle(meta)
      expect(b0.revision).toBe(0)
      expect(b0.updatedAt).toBeGreaterThan(0)

      // Credential confirmation with and without label + invalid credential identifier.
      const keyBinding = defaultClockStore.confirmCredentialBinding(meta, {
        kind: 'key',
        identifier: 'openai/default',
      })
      expect(keyBinding.label).toBeUndefined()
      const refBinding = defaultClockStore.confirmCredentialBinding(meta, {
        kind: 'ref',
        identifier: 'GITHUB_TOKEN',
        label: 'GitHub',
      })
      expect(refBinding.label).toBe('GitHub')
      expect(() => defaultClockStore.confirmCredentialBinding(meta, {
        kind: 'ref',
        identifier: 'not valid ref!!',
      })).toThrow(ProjectWorkspaceError)

      // Bundle update: revision conflict, dedupe, inline confirmLocalUser (with/without label), standingTeamId trim/null.
      expect(() => defaultClockStore.updateBundle(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: 99,
        instructions: 'stale',
      })).toThrow(ProjectWorkspaceError)

      const b1 = defaultClockStore.updateBundle(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: 0,
        knowledgeLibraryIds: ['lib-a', '  ', 'lib-a', 'lib-b'],
        standingTeamId: '  team-1  ',
        skillNames: ['s1', '', 's1'],
        credentialRefs: [
          { kind: 'ref', identifier: 'GITHUB_TOKEN' },
          { kind: 'ref', identifier: 'GITHUB_TOKEN' },
          { kind: 'key', identifier: 'anthropic/work', confirmLocalUser: true },
          { kind: 'ref', identifier: 'SLACK_TOKEN', label: 'Slack', confirmLocalUser: true },
        ],
      })
      expect(b1.knowledgeLibraryIds).toEqual(['lib-a', 'lib-b'])
      expect(b1.standingTeamId).toBe('team-1')
      expect(b1.credentialRefs).toHaveLength(3)
      expect(b1.credentialRefs.find(c => c.identifier === 'GITHUB_TOKEN')?.label).toBe('GitHub')
      expect(b1.credentialRefs.find(c => c.identifier === 'anthropic/work')?.label).toBeUndefined()

      // Clear standingTeamId with blank string and verify unapproved credential fails.
      const b2 = defaultClockStore.updateBundle(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: 1,
        standingTeamId: '   ',
      })
      expect(b2.standingTeamId).toBeNull()
      expect(() => defaultClockStore.updateBundle(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: 2,
        credentialRefs: [{ kind: 'ref', identifier: 'UNCONFIRMED_VAR' }],
      })).toThrow(ProjectWorkspaceError)
    } finally {
      defaultClockStore.close()
    }

    // Corrupt JSON fields on disk and confirm graceful fallback reads.
    const dbPath = join(projectsRoot, 'ws-store-1.sqlite')
    const rawDb = new DatabaseSync(dbPath)
    rawDb.exec(`
      UPDATE project_bundle
      SET knowledge_library_ids_json = 'not-json',
          skill_names_json = '{"not":"array"}',
          credential_refs_json = '[null, {"kind":"bad"}, {"kind":"ref","identifier":"OK_REF","confirmedAt":123}]',
          plan_export_cards_json = 'not-json'
      WHERE workspace_id = 'ws-store-1';
    `)
    rawDb.close()

    const reloadStore = new ProjectWorkspaceSqliteStore(projectsRoot, () => 2000)
    try {
      const meta = makeMeta('ws-store-1', wsPath)
      const corrupted = reloadStore.getBundle(meta)
      expect(corrupted.knowledgeLibraryIds).toEqual([])
      expect(corrupted.skillNames).toEqual([])
      expect(corrupted.credentialRefs).toEqual([{ kind: 'ref', identifier: 'OK_REF', confirmedAt: 123 }])
    } finally {
      reloadStore.close()
    }

    // Also test non-array credential_refs_json and invalid JSON credential_refs_json.
    const rawDb2 = new DatabaseSync(dbPath)
    rawDb2.exec('UPDATE project_bundle SET credential_refs_json = \'{"bad":1}\' WHERE workspace_id = \'ws-store-1\'')
    rawDb2.close()
    const reloadStore2 = new ProjectWorkspaceSqliteStore(projectsRoot, () => 2000)
    expect(reloadStore2.getBundle(makeMeta('ws-store-1', wsPath)).credentialRefs).toEqual([])
    reloadStore2.close()

    const rawDb3 = new DatabaseSync(dbPath)
    rawDb3.exec('UPDATE project_bundle SET credential_refs_json = \'{broken\' WHERE workspace_id = \'ws-store-1\'')
    rawDb3.close()
    const reloadStore3 = new ProjectWorkspaceSqliteStore(projectsRoot, () => 2000)
    expect(reloadStore3.getBundle(makeMeta('ws-store-1', wsPath)).credentialRefs).toEqual([])
    reloadStore3.close()

    // Incompatible schema version rejects loudly and closes database handle.
    const badSchemaDb = new DatabaseSync(join(projectsRoot, 'ws-future.sqlite'))
    badSchemaDb.exec(`PRAGMA user_version = ${PROJECT_WORKSPACE_SCHEMA_VERSION + 5}`)
    badSchemaDb.close()
    const schemaStore = new ProjectWorkspaceSqliteStore(projectsRoot, () => 3000)
    try {
      expect(() => schemaStore.getBundle(makeMeta('ws-future', wsPath))).toThrow(ProjectWorkspaceError)
    } finally {
      schemaStore.close()
    }

    // Monotonic v1 -> v2 in-place SQLite upgrade preserves all v1 rows and initializes v2 collaboration/disclosure tables.
    const v1DbPath = join(projectsRoot, 'ws-v1-upgrade.sqlite')
    const v1Db = new DatabaseSync(v1DbPath)
    v1Db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE project_bundle (
        workspace_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        board_revision INTEGER NOT NULL,
        instructions TEXT NOT NULL,
        knowledge_library_ids_json TEXT NOT NULL,
        standing_team_id TEXT,
        skill_names_json TEXT NOT NULL,
        credential_refs_json TEXT NOT NULL,
        plan_export_enabled INTEGER NOT NULL,
        plan_export_digest TEXT,
        plan_export_revision INTEGER NOT NULL,
        plan_export_cards_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE plan_cards (
        card_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL,
        title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL,
        position INTEGER NOT NULL, assignee_kind TEXT NOT NULL, assignee_id TEXT, assignee_label TEXT,
        linked_session_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE project_activity (
        activity_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
        actor TEXT NOT NULL, entity_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE project_sessions (
        session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
        is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE confirmed_credentials (
        workspace_id TEXT NOT NULL, kind TEXT NOT NULL, identifier TEXT NOT NULL,
        label TEXT, confirmed_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, kind, identifier)
      );
      INSERT INTO meta (key, value) VALUES ('schema_version', '1');
      INSERT INTO project_bundle VALUES ('ws-v1-upgrade', 3, 1, 'Legacy v1 instructions', '[]', NULL, '[]', '[]', 0, NULL, 0, '{}', 1000);
      INSERT INTO project_sessions VALUES ('v1-sess-1', 'ws-v1-upgrade', 'Legacy Private Session', 1, 3, 1001);
      PRAGMA user_version = 1;
    `)
    v1Db.close()
    const upgradeStore = new ProjectWorkspaceSqliteStore(projectsRoot, () => 3500)
    try {
      const upMeta = makeMeta('ws-v1-upgrade', wsPath)
      const upgradedBundle = upgradeStore.getBundle(upMeta)
      expect(upgradedBundle.revision).toBe(3)
      expect(upgradedBundle.instructions).toBe('Legacy v1 instructions')
      expect(upgradeStore.listProjectSessions(upMeta, 'local-owner')).toHaveLength(1)
      expect(upgradeStore.listProjectSessions(upMeta, 'shared')).toHaveLength(0)

      upgradeStore.persistSessionCredentialScope(upMeta, {
        rootSessionId: SessionId('v1-sess-1'),
        mode: 'collaborative',
        epoch: 2,
        transitionedToCollaboration: true,
        personalCredentialTainted: true,
        approvedCredentialRefs: [],
        childSessionIds: [SessionId('v1-child-1')],
      })
      expect(upgradeStore.getSessionCredentialScope(upMeta, SessionId('v1-child-1'))).toMatchObject({
        sessionId: SessionId('v1-sess-1'),
        mode: 'collaborative',
        epoch: 2,
        transitionedToCollaboration: true,
        personalCredentialTainted: true,
      })
      expect(upgradeStore.isWorkspacePersonalTainted(upMeta)).toBe(true)
      // Persisted collaboration scope is monotonic and cannot be downgraded back to local_single_user.
      upgradeStore.persistSessionCredentialScope(upMeta, {
        rootSessionId: SessionId('v1-sess-1'),
        mode: 'local_single_user',
        epoch: 1,
        transitionedToCollaboration: false,
        personalCredentialTainted: false,
        approvedCredentialRefs: [],
      })
      expect(upgradeStore.getSessionCredentialScope(upMeta, SessionId('v1-sess-1'))).toMatchObject({
        sessionId: SessionId('v1-sess-1'),
        mode: 'collaborative',
        epoch: 2,
        transitionedToCollaboration: true,
        personalCredentialTainted: true,
      })
      // Private session stays private in shared projections after persisting collaboration scope.
      expect(upgradeStore.listProjectSessions(upMeta, 'shared')).toHaveLength(0)
    } finally {
      upgradeStore.close()
    }
    const checkV2Db = new DatabaseSync(v1DbPath)
    expect((checkV2Db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(PROJECT_WORKSPACE_SCHEMA_VERSION)
    checkV2Db.close()

    // Future cloud-disclosure schema version fails closed with SCHEMA_INCOMPATIBLE.
    const badDisclosureRoot = join(tempRoot, 'projects-bad-disclosure')
    await mkdir(join(badDisclosureRoot, '_meta'), { recursive: true })
    const badDisclosureDb = new DatabaseSync(join(badDisclosureRoot, '_meta', 'cloud-disclosure.sqlite'))
    badDisclosureDb.exec(`PRAGMA user_version = ${CLOUD_DISCLOSURE_SCHEMA_VERSION + 5}`)
    badDisclosureDb.close()
    const badDisclosureStore = new ProjectWorkspaceSqliteStore(badDisclosureRoot, () => 3600)
    try {
      expect(() => badDisclosureStore.getDownloadedCloudAsset('/tmp/nonexistent.md')).toThrow(ProjectWorkspaceError)
    } finally {
      badDisclosureStore.close()
    }

    // recordProjectSession + rollbackProjectSession deletes fresh rows and restores prior rows on overwrite.
    const rbStore = new ProjectWorkspaceSqliteStore(join(tempRoot, 'projects-rb'), () => 4000)
    try {
      const rbMeta = makeMeta('ws-rb', wsPath)
      const freshReceipt = rbStore.recordProjectSession(rbMeta, {
        sessionId: SessionId('rb-sess-1'),
        workspaceId: rbMeta.workspaceId,
        title: 'Fresh Row',
        isPrivate: true,
        bundleRevision: 0,
        createdAt: 4001,
      })
      expect(freshReceipt.previousSession).toBeNull()
      expect(rbStore.listProjectSessions(rbMeta)).toHaveLength(1)
      expect(rbStore.listActivity(rbMeta).some(a => a.activityId === freshReceipt.activityId)).toBe(true)
      rbStore.rollbackProjectSession(rbMeta, freshReceipt)
      expect(rbStore.listProjectSessions(rbMeta)).toEqual([])
      expect(rbStore.listActivity(rbMeta).some(a => a.activityId === freshReceipt.activityId)).toBe(false)

      const baseReceipt = rbStore.recordProjectSession(rbMeta, {
        sessionId: SessionId('rb-sess-2'),
        workspaceId: rbMeta.workspaceId,
        title: 'Original Shared Row',
        isPrivate: false,
        bundleRevision: 1,
        createdAt: 4002,
      })
      const overwriteReceipt = rbStore.recordProjectSession(rbMeta, {
        sessionId: SessionId('rb-sess-2'),
        workspaceId: rbMeta.workspaceId,
        title: 'Overwritten Private Row',
        isPrivate: true,
        bundleRevision: 2,
        createdAt: 4003,
      })
      expect(overwriteReceipt.activityId).toBeNull()
      expect(overwriteReceipt.previousSession).toEqual({
        sessionId: SessionId('rb-sess-2'),
        workspaceId: rbMeta.workspaceId,
        title: 'Original Shared Row',
        isPrivate: false,
        bundleRevision: 1,
        createdAt: 4002,
      })
      expect(rbStore.listActivity(rbMeta).filter(a => a.kind === 'session_created' && a.entityId === SessionId('rb-sess-2')))
        .toHaveLength(1)
      rbStore.rollbackProjectSession(rbMeta, overwriteReceipt)
      expect(rbStore.listProjectSessions(rbMeta)).toEqual([overwriteReceipt.previousSession])
      expect(rbStore.listActivity(rbMeta).some(a => a.activityId === baseReceipt.activityId)).toBe(true)

      // Also restore a private prior row on overwrite rollback.
      rbStore.recordProjectSession(rbMeta, {
        sessionId: SessionId('rb-sess-3'),
        workspaceId: rbMeta.workspaceId,
        title: 'Original Private Row',
        isPrivate: true,
        bundleRevision: 1,
        createdAt: 4004,
      })
      const privateOverwriteReceipt = rbStore.recordProjectSession(rbMeta, {
        sessionId: SessionId('rb-sess-3'),
        workspaceId: rbMeta.workspaceId,
        title: 'Overwritten Shared Row',
        isPrivate: false,
        bundleRevision: 2,
        createdAt: 4005,
      })
      rbStore.rollbackProjectSession(rbMeta, privateOverwriteReceipt)
      expect(rbStore.listProjectSessions(rbMeta).find(s => s.sessionId === SessionId('rb-sess-3'))?.isPrivate).toBe(true)

      // Staged project session CRUD: stage -> list -> commit / missing-null / delete.
      expect(rbStore.commitStagedProjectSession(rbMeta, SessionId('missing-staged'))).toBeNull()
      rbStore.stageProjectSession(rbMeta, {
        sessionId: SessionId('staged-1'),
        workspaceId: rbMeta.workspaceId,
        title: 'Staged Shared Task',
        isPrivate: false,
        bundleRevision: 1,
        createdAt: 4010,
        detachOnAbort: true,
        hasExplicitTitle: true,
      })
      rbStore.stageProjectSession(rbMeta, {
        sessionId: SessionId('staged-2'),
        workspaceId: rbMeta.workspaceId,
        title: 'Staged Private Task',
        isPrivate: true,
        bundleRevision: 1,
        createdAt: 4011,
        detachOnAbort: false,
        hasExplicitTitle: false,
      })
      expect(rbStore.listStagedProjectSessions(rbMeta)).toEqual([
        {
          sessionId: SessionId('staged-1'),
          workspaceId: rbMeta.workspaceId,
          title: 'Staged Shared Task',
          isPrivate: false,
          bundleRevision: 1,
          createdAt: 4010,
          detachOnAbort: true,
          hasExplicitTitle: true,
        },
        {
          sessionId: SessionId('staged-2'),
          workspaceId: rbMeta.workspaceId,
          title: 'Staged Private Task',
          isPrivate: true,
          bundleRevision: 1,
          createdAt: 4011,
          detachOnAbort: false,
          hasExplicitTitle: false,
        },
      ])
      expect(rbStore.listProjectSessions(rbMeta).some(s => s.sessionId === SessionId('staged-1'))).toBe(false)
      const committed = rbStore.commitStagedProjectSession(rbMeta, SessionId('staged-1'))
      expect(committed).toEqual({
        sessionId: SessionId('staged-1'),
        workspaceId: rbMeta.workspaceId,
        title: 'Staged Shared Task',
        isPrivate: false,
        bundleRevision: 1,
        createdAt: 4010,
      })
      expect(rbStore.listProjectSessions(rbMeta, 'shared').some(s => s.sessionId === SessionId('staged-1'))).toBe(true)
      expect(rbStore.listActivity(rbMeta, 'shared').some(a => a.kind === 'session_created' && a.entityId === SessionId('staged-1'))).toBe(true)
      rbStore.deleteStagedProjectSession(rbMeta, SessionId('staged-2'))
      expect(rbStore.listStagedProjectSessions(rbMeta)).toEqual([])
      expect(rbStore.listProjectSessions(rbMeta).some(s => s.sessionId === SessionId('staged-2'))).toBe(false)
    } finally {
      rbStore.close()
    }

    // Legacy v1 SQLite database upgrades seamlessly in place to PROJECT_WORKSPACE_SCHEMA_VERSION (v4).
    expect(PROJECT_WORKSPACE_SCHEMA_VERSION).toBe(4)
    const v1Root = join(tempRoot, 'projects-v1-upgrade')
    await mkdir(v1Root, { recursive: true })
    const v1StagedDbPath = join(v1Root, 'ws-v1.sqlite')
    const v1StagedDb = new DatabaseSync(v1StagedDbPath)
    v1StagedDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE project_bundle (
        workspace_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, board_revision INTEGER NOT NULL,
        instructions TEXT NOT NULL, knowledge_library_ids_json TEXT NOT NULL, standing_team_id TEXT,
        skill_names_json TEXT NOT NULL, credential_refs_json TEXT NOT NULL,
        plan_export_enabled INTEGER NOT NULL, plan_export_digest TEXT, plan_export_revision INTEGER NOT NULL,
        plan_export_cards_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE plan_cards (
        card_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL,
        title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL,
        position INTEGER NOT NULL, assignee_kind TEXT NOT NULL, assignee_id TEXT, assignee_label TEXT,
        linked_session_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE project_activity (
        activity_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
        actor TEXT NOT NULL, entity_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE project_sessions (
        session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
        is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE confirmed_credentials (
        workspace_id TEXT NOT NULL, kind TEXT NOT NULL, identifier TEXT NOT NULL, label TEXT,
        confirmed_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, kind, identifier)
      );
      INSERT INTO project_bundle VALUES ('ws-v1', 2, 0, 'Keep v1 instructions', '[]', NULL, '[]', '[]', 0, NULL, 0, '{}', 1234);
      INSERT INTO project_sessions VALUES ('v1-session-1', 'ws-v1', 'Legacy Session', 0, 2, 1235);
      INSERT INTO meta VALUES ('schema_version', '1');
      PRAGMA user_version = 1;
    `)
    v1StagedDb.close()
    const upgradedStore = new ProjectWorkspaceSqliteStore(v1Root, () => 5000)
    try {
      const v1Meta = makeMeta('ws-v1', wsPath)
      expect(upgradedStore.getBundle(v1Meta).instructions).toBe('Keep v1 instructions')
      expect(upgradedStore.listProjectSessions(v1Meta)).toHaveLength(1)
      expect(upgradedStore.listStagedProjectSessions(v1Meta)).toEqual([])
      upgradedStore.close()
      const verifyV3FromV1 = new DatabaseSync(v1StagedDbPath, { readOnly: true })
      try {
        expect((verifyV3FromV1.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
          .toBe(PROJECT_WORKSPACE_SCHEMA_VERSION)
      } finally {
        verifyV3FromV1.close()
      }
    } finally {
      upgradedStore.close()
    }

    // Legacy v2 SQLite database migrates staged_project_sessions in place to v3 atomically:
    // preexisting v2 staged rows retain their staged title verbatim (`has_explicit_title = 1`)
    // while the added column keeps `DEFAULT 0` identical to fresh v3 databases.
    const v2Root = join(tempRoot, 'projects-v2-upgrade')
    await mkdir(v2Root, { recursive: true })
    const v2DbPath = join(v2Root, 'ws-v2.sqlite')
    const v2Db = new DatabaseSync(v2DbPath)
    v2Db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE project_bundle (
        workspace_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, board_revision INTEGER NOT NULL,
        instructions TEXT NOT NULL, knowledge_library_ids_json TEXT NOT NULL, standing_team_id TEXT,
        skill_names_json TEXT NOT NULL, credential_refs_json TEXT NOT NULL,
        plan_export_enabled INTEGER NOT NULL, plan_export_digest TEXT, plan_export_revision INTEGER NOT NULL,
        plan_export_cards_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE plan_cards (
        card_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL,
        title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL,
        position INTEGER NOT NULL, assignee_kind TEXT NOT NULL, assignee_id TEXT, assignee_label TEXT,
        linked_session_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE project_activity (
        activity_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
        actor TEXT NOT NULL, entity_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE project_sessions (
        session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
        is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE staged_project_sessions (
        session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
        is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
        detach_on_abort INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE confirmed_credentials (
        workspace_id TEXT NOT NULL, kind TEXT NOT NULL, identifier TEXT NOT NULL, label TEXT,
        confirmed_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, kind, identifier)
      );
      INSERT INTO project_bundle VALUES ('ws-v2', 3, 0, 'Keep v2 instructions', '[]', NULL, '[]', '[]', 0, NULL, 0, '{}', 2234);
      INSERT INTO project_sessions VALUES ('v2-session-1', 'ws-v2', 'Committed v2 Session', 0, 3, 2235);
      INSERT INTO staged_project_sessions VALUES ('v2-staged-1', 'ws-v2', 'Legacy Staged v2 Session', 1, 3, 2236, 0);
      INSERT INTO meta VALUES ('schema_version', '2');
      PRAGMA user_version = 2;
    `)
    v2Db.close()
    const upgradedV2Store = new ProjectWorkspaceSqliteStore(v2Root, () => 6000)
    try {
      const v2Meta = makeMeta('ws-v2', wsPath)
      expect(upgradedV2Store.getBundle(v2Meta).instructions).toBe('Keep v2 instructions')
      expect(upgradedV2Store.listProjectSessions(v2Meta)).toHaveLength(1)
      expect(upgradedV2Store.listStagedProjectSessions(v2Meta)).toEqual([
        {
          sessionId: SessionId('v2-staged-1'),
          workspaceId: v2Meta.workspaceId,
          title: 'Legacy Staged v2 Session',
          isPrivate: true,
          bundleRevision: 3,
          createdAt: 2236,
          detachOnAbort: false,
          hasExplicitTitle: true,
        },
      ])
      upgradedV2Store.stageProjectSession(v2Meta, {
        sessionId: SessionId('v3-staged-explicit'),
        workspaceId: v2Meta.workspaceId,
        title: 'Explicit v3 Title',
        isPrivate: true,
        bundleRevision: 3,
        createdAt: 2237,
        detachOnAbort: false,
        hasExplicitTitle: true,
      })
      upgradedV2Store.stageProjectSession(v2Meta, {
        sessionId: SessionId('v3-staged-implicit'),
        workspaceId: v2Meta.workspaceId,
        title: 'Implicit v3 Title',
        isPrivate: true,
        bundleRevision: 3,
        createdAt: 2238,
        detachOnAbort: false,
        hasExplicitTitle: false,
      })
      upgradedV2Store.close()

      // Fresh v3, v1->v3, and v2->v3 databases share identical `staged_project_sessions` column definitions.
      const readStagedTableInfo = (path: string): unknown[] => {
        const reader = new DatabaseSync(path, { readOnly: true })
        try {
          return reader.prepare('PRAGMA table_info(staged_project_sessions)').all().map(row => ({ ...row }))
        } finally {
          reader.close()
        }
      }
      const freshCols = readStagedTableInfo(join(tempRoot, 'projects-rb', 'ws-rb.sqlite'))
      const v1Cols = readStagedTableInfo(v1StagedDbPath)
      const v2Cols = readStagedTableInfo(v2DbPath)
      expect(v1Cols).toEqual(freshCols)
      expect(v2Cols).toEqual(freshCols)
      expect(v2Cols).toContainEqual(expect.objectContaining({
        name: 'has_explicit_title',
        type: 'INTEGER',
        notnull: 1,
        dflt_value: '0',
      }))

      const verifyV3FromV2 = new DatabaseSync(v2DbPath, { readOnly: true })
      try {
        expect((verifyV3FromV2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
          .toBe(PROJECT_WORKSPACE_SCHEMA_VERSION)
        expect((verifyV3FromV2.prepare('SELECT value FROM meta WHERE key = \'schema_version\'').get() as { value: string }).value)
          .toBe(String(PROJECT_WORKSPACE_SCHEMA_VERSION))
      } finally {
        verifyV3FromV2.close()
      }

      // Re-opening an already upgraded v3 database is idempotent and preserves both explicit and false v3 intent.
      const reopenedV3Store = new ProjectWorkspaceSqliteStore(v2Root, () => 7000)
      try {
        expect(reopenedV3Store.listStagedProjectSessions(v2Meta).map(s => [s.sessionId, s.hasExplicitTitle])).toEqual([
          [SessionId('v2-staged-1'), true],
          [SessionId('v3-staged-explicit'), true],
          [SessionId('v3-staged-implicit'), false],
        ])
      } finally {
        reopenedV3Store.close()
      }

      // Opening an already initialized genuine v3 store for reads succeeds while another writer holds BEGIN IMMEDIATE.
      const writerLock = new DatabaseSync(v2DbPath)
      writerLock.exec('BEGIN IMMEDIATE')
      const concurrentReadStore = new ProjectWorkspaceSqliteStore(v2Root, () => 7500)
      try {
        expect(concurrentReadStore.getBundle(v2Meta).instructions).toBe('Keep v2 instructions')
        expect(concurrentReadStore.listStagedProjectSessions(v2Meta).map(s => [s.sessionId, s.hasExplicitTitle])).toEqual([
          [SessionId('v2-staged-1'), true],
          [SessionId('v3-staged-explicit'), true],
          [SessionId('v3-staged-implicit'), false],
        ])
      } finally {
        concurrentReadStore.close()
        writerLock.exec('ROLLBACK')
        writerLock.close()
      }
    } finally {
      upgradedV2Store.close()
    }
  })

  it('keeps v1/v2->v3 upgrades atomic on failure, preserves concurrent v3 false intent, and repairs incomplete v3 state without reclassifying rows', async () => {
    const wsPath = join(tempRoot, 'folder-atomic')
    await mkdir(wsPath, { recursive: true })

    const createLegacyV2Schema = (db: DatabaseSync, workspaceId: string): void => {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE project_bundle (
          workspace_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, board_revision INTEGER NOT NULL,
          instructions TEXT NOT NULL, knowledge_library_ids_json TEXT NOT NULL, standing_team_id TEXT,
          skill_names_json TEXT NOT NULL, credential_refs_json TEXT NOT NULL,
          plan_export_enabled INTEGER NOT NULL, plan_export_digest TEXT, plan_export_revision INTEGER NOT NULL,
          plan_export_cards_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
        );
        CREATE TABLE plan_cards (
          card_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL,
          title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL,
          position INTEGER NOT NULL, assignee_kind TEXT NOT NULL, assignee_id TEXT, assignee_label TEXT,
          linked_session_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE project_activity (
          activity_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
          actor TEXT NOT NULL, entity_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE project_sessions (
          session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
          is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE staged_project_sessions (
          session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
          is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
          detach_on_abort INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE confirmed_credentials (
          workspace_id TEXT NOT NULL, kind TEXT NOT NULL, identifier TEXT NOT NULL, label TEXT,
          confirmed_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, kind, identifier)
        );
        INSERT INTO project_bundle VALUES ('${workspaceId}', 2, 0, 'Atomic v2 instructions', '[]', NULL, '[]', '[]', 0, NULL, 0, '{}', 3000);
        INSERT INTO project_sessions VALUES ('committed-v2', '${workspaceId}', 'Committed v2 Title', 1, 2, 3001);
        INSERT INTO staged_project_sessions VALUES ('staged-v2', '${workspaceId}', 'Staged v2 Explicit Title', 1, 2, 3002, 0);
        INSERT INTO meta VALUES ('schema_version', '2');
        PRAGMA user_version = 2;
      `)
    }

    // 1. Interrupted metadata write (RAISE ABORT) during v2 -> v3 leaves the entire v2 store untouched;
    //    retrying after clearing the fault atomically upgrades to v3 and preserves v2 staged title retention.
    const abortRoot = join(tempRoot, 'projects-v2-abort')
    await mkdir(abortRoot, { recursive: true })
    const abortDbPath = join(abortRoot, 'ws-v2-abort.sqlite')
    const abortSeed = new DatabaseSync(abortDbPath)
    createLegacyV2Schema(abortSeed, 'ws-v2-abort')
    abortSeed.exec(
      `CREATE TRIGGER fail_meta_v4 BEFORE INSERT ON meta WHEN NEW.key = 'schema_version' AND NEW.value = '${PROJECT_WORKSPACE_SCHEMA_VERSION}' BEGIN SELECT RAISE(ABORT, 'simulated meta failure'); END;`,
    )
    abortSeed.close()

    const abortMeta = makeMeta('ws-v2-abort', wsPath)
    const failingV2Store = new ProjectWorkspaceSqliteStore(abortRoot, () => 8000)
    try {
      expect(() => failingV2Store.getBundle(abortMeta)).toThrow(/simulated meta failure/)
    } finally {
      failingV2Store.close()
    }
    const inspectAfterAbort = new DatabaseSync(abortDbPath)
    try {
      expect((inspectAfterAbort.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
      expect((inspectAfterAbort.prepare('SELECT value FROM meta WHERE key = \'schema_version\'').get() as { value: string }).value).toBe('2')
      expect((inspectAfterAbort.prepare('SELECT COUNT(*) AS n FROM pragma_table_info(\'staged_project_sessions\') WHERE name = \'has_explicit_title\'').get() as { n: number }).n).toBe(0)
      expect((inspectAfterAbort.prepare('SELECT title FROM staged_project_sessions WHERE session_id = \'staged-v2\'').get() as { title: string }).title).toBe('Staged v2 Explicit Title')
      expect((inspectAfterAbort.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok')
      inspectAfterAbort.exec('DROP TRIGGER fail_meta_v4')
    } finally {
      inspectAfterAbort.close()
    }
    const recoveredV2Store = new ProjectWorkspaceSqliteStore(abortRoot, () => 8001)
    try {
      expect(recoveredV2Store.listStagedProjectSessions(abortMeta)).toEqual([
        expect.objectContaining({
          sessionId: SessionId('staged-v2'),
          title: 'Staged v2 Explicit Title',
          hasExplicitTitle: true,
        }),
      ])
    } finally {
      recoveredV2Store.close()
    }

    // 2. Interrupted v1 -> v3 upgrade with SQLite auto-rollback (RAISE ROLLBACK) rolls back DDL cleanly
    //    without masking the original SQLite error when `db.isTransaction` is already false.
    const v1RollbackRoot = join(tempRoot, 'projects-v1-rollback')
    await mkdir(v1RollbackRoot, { recursive: true })
    const v1RollbackPath = join(v1RollbackRoot, 'ws-v1-rb.sqlite')
    const v1Seed = new DatabaseSync(v1RollbackPath)
    v1Seed.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE project_bundle (
        workspace_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, board_revision INTEGER NOT NULL,
        instructions TEXT NOT NULL, knowledge_library_ids_json TEXT NOT NULL, standing_team_id TEXT,
        skill_names_json TEXT NOT NULL, credential_refs_json TEXT NOT NULL,
        plan_export_enabled INTEGER NOT NULL, plan_export_digest TEXT, plan_export_revision INTEGER NOT NULL,
        plan_export_cards_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE TABLE plan_cards (
        card_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, revision INTEGER NOT NULL,
        title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL,
        position INTEGER NOT NULL, assignee_kind TEXT NOT NULL, assignee_id TEXT, assignee_label TEXT,
        linked_session_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE project_activity (
        activity_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
        actor TEXT NOT NULL, entity_id TEXT, is_private INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE project_sessions (
        session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
        is_private INTEGER NOT NULL, bundle_revision INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE confirmed_credentials (
        workspace_id TEXT NOT NULL, kind TEXT NOT NULL, identifier TEXT NOT NULL, label TEXT,
        confirmed_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, kind, identifier)
      );
      INSERT INTO project_bundle VALUES ('ws-v1-rb', 1, 0, 'Keep v1', '[]', NULL, '[]', '[]', 0, NULL, 0, '{}', 1000);
      INSERT INTO meta VALUES ('schema_version', '1');
      PRAGMA user_version = 1;
      CREATE TRIGGER fail_v1_rollback BEFORE INSERT ON meta WHEN NEW.key = 'schema_version' AND NEW.value = '${PROJECT_WORKSPACE_SCHEMA_VERSION}' BEGIN SELECT RAISE(ROLLBACK, 'simulated v1 rollback'); END;
    `)
    v1Seed.close()
    const v1RollbackStore = new ProjectWorkspaceSqliteStore(v1RollbackRoot, () => 8100)
    try {
      expect(() => v1RollbackStore.getBundle(makeMeta('ws-v1-rb', wsPath))).toThrow(/simulated v1 rollback/)
    } finally {
      v1RollbackStore.close()
    }
    const inspectV1 = new DatabaseSync(v1RollbackPath, { readOnly: true })
    try {
      expect((inspectV1.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
      expect((inspectV1.prepare('SELECT value FROM meta WHERE key = \'schema_version\'').get() as { value: string }).value).toBe('1')
      expect((inspectV1.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE type = \'table\' AND name = \'staged_project_sessions\'').get() as { n: number }).n).toBe(0)
    } finally {
      inspectV1.close()
    }

    // 3. Concurrent v2 -> v4 open: a second opener that observed `user_version = 2` before acquiring
    //    `BEGIN IMMEDIATE` rechecks `user_version` inside the write transaction and does NOT misclassify
    //    a newly inserted v4 pending row (`has_explicit_title = 0`).
    const raceRoot = join(tempRoot, 'projects-v2-race')
    await mkdir(raceRoot, { recursive: true })
    const raceDbPath = join(raceRoot, 'ws-v2-race.sqlite')
    const raceSeed = new DatabaseSync(raceDbPath)
    createLegacyV2Schema(raceSeed, 'ws-v2-race')
    raceSeed.close()

    const sab = new SharedArrayBuffer(16)
    const ctrl = new Int32Array(sab)
    const worker = new Worker(`
      const { workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const ctrl = new Int32Array(workerData.sab);
      const db = new DatabaseSync(workerData.dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec('BEGIN IMMEDIATE');
        Atomics.store(ctrl, 0, 1);
        Atomics.notify(ctrl, 0);
        Atomics.wait(ctrl, 1, 0, 5000);
        Atomics.wait(ctrl, 2, 0, 120);
        db.exec('ALTER TABLE staged_project_sessions ADD COLUMN has_explicit_title INTEGER NOT NULL DEFAULT 0');
        db.exec('UPDATE staged_project_sessions SET has_explicit_title = 1');
        db.exec("CREATE TABLE IF NOT EXISTS session_credential_scopes (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mode TEXT NOT NULL, epoch INTEGER NOT NULL, transitioned_to_collaboration INTEGER NOT NULL, personal_credential_tainted INTEGER NOT NULL, approved_credential_refs_json TEXT NOT NULL DEFAULT '[]', transition_reason TEXT, updated_at INTEGER NOT NULL)");
        db.exec("CREATE TABLE IF NOT EXISTS session_delegated_children (child_session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, root_session_id TEXT NOT NULL, created_at INTEGER NOT NULL)");
        db.exec("CREATE TABLE IF NOT EXISTS workspace_disclosure_state (workspace_id TEXT PRIMARY KEY, personal_credential_tainted INTEGER NOT NULL DEFAULT 0, tainted_at INTEGER, updated_at INTEGER NOT NULL)");
        db.exec('PRAGMA user_version = 4');
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '4')").run();
        db.prepare(
          'INSERT INTO staged_project_sessions (session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort, has_explicit_title) VALUES (?, ?, ?, 1, 2, 3003, 0, 0)',
        ).run('v4-concurrent-implicit', 'ws-v2-race', 'Concurrent v4 Implicit');
        db.exec('COMMIT');
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
        db.close();
      }
    `, { eval: true, workerData: { sab, dbPath: raceDbPath } })
    const workerDone = new Promise<void>((resolve, reject) => {
      worker.once('error', reject)
      worker.once('exit', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`concurrent migration worker exited with code ${code}`))
      })
    })
    const raceStore = new ProjectWorkspaceSqliteStore(raceRoot, () => 8200)
    try {
      while (Atomics.load(ctrl, 0) === 0) {
        Atomics.wait(ctrl, 0, 0, 50)
      }
      Atomics.store(ctrl, 1, 1)
      Atomics.notify(ctrl, 1)
      const rows = raceStore.listStagedProjectSessions(makeMeta('ws-v2-race', wsPath))
      expect(rows.map(r => [r.sessionId, r.hasExplicitTitle])).toEqual([
        [SessionId('staged-v2'), true],
        [SessionId('v4-concurrent-implicit'), false],
      ])
    } finally {
      raceStore.close()
      await workerDone
    }

    // 4. Incomplete v4 databases (missing table, missing column, stale meta, or missing bundle row)
    //    fall through the fast path and repair atomically without reclassifying existing v4 rows.
    const repairRoot = join(tempRoot, 'projects-v4-repair')
    await mkdir(repairRoot, { recursive: true })

    // 4a. user_version = 4 with missing tables.
    const emptyV4 = new DatabaseSync(join(repairRoot, 'ws-v4-notables.sqlite'))
    emptyV4.exec('PRAGMA user_version = 4')
    emptyV4.close()
    const repairStore = new ProjectWorkspaceSqliteStore(repairRoot, () => 8300)
    try {
      expect(repairStore.getBundle(makeMeta('ws-v4-notables', wsPath)).revision).toBe(0)

      // 4b. user_version = 4 with all tables except `has_explicit_title` column.
      const noColPath = join(repairRoot, 'ws-v4-nocol.sqlite')
      const noColDb = new DatabaseSync(noColPath)
      createLegacyV2Schema(noColDb, 'ws-v4-nocol')
      noColDb.exec('PRAGMA user_version = 4; INSERT OR REPLACE INTO meta VALUES (\'schema_version\', \'4\');')
      noColDb.close()
      expect(repairStore.listStagedProjectSessions(makeMeta('ws-v4-nocol', wsPath))).toEqual([
        expect.objectContaining({ sessionId: SessionId('staged-v2'), hasExplicitTitle: false }),
      ])

      // 4c. user_version = 4 with stale meta.schema_version = '2' and an implicit row.
      const staleMetaPath = join(repairRoot, 'ws-v4-stalemeta.sqlite')
      const staleMetaDb = new DatabaseSync(staleMetaPath)
      createLegacyV2Schema(staleMetaDb, 'ws-v4-stalemeta')
      staleMetaDb.exec(`
        ALTER TABLE staged_project_sessions ADD COLUMN has_explicit_title INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version = 4;
      `)
      staleMetaDb.close()
      expect(repairStore.listStagedProjectSessions(makeMeta('ws-v4-stalemeta', wsPath))).toEqual([
        expect.objectContaining({ sessionId: SessionId('staged-v2'), hasExplicitTitle: false }),
      ])
      const checkRepairedMeta = new DatabaseSync(staleMetaPath, { readOnly: true })
      try {
        expect((checkRepairedMeta.prepare('SELECT value FROM meta WHERE key = \'schema_version\'').get() as { value: string }).value)
          .toBe(String(PROJECT_WORKSPACE_SCHEMA_VERSION))
      } finally {
        checkRepairedMeta.close()
      }

      // 4d. user_version = 4, valid meta, missing project_bundle row for workspace.
      const noBundlePath = join(repairRoot, 'ws-v4-nobundle.sqlite')
      const noBundleDb = new DatabaseSync(noBundlePath)
      createLegacyV2Schema(noBundleDb, 'ws-v4-nobundle')
      noBundleDb.exec(`
        ALTER TABLE staged_project_sessions ADD COLUMN has_explicit_title INTEGER NOT NULL DEFAULT 0;
        DELETE FROM project_bundle;
        INSERT OR REPLACE INTO meta VALUES ('schema_version', '4');
        PRAGMA user_version = 4;
      `)
      noBundleDb.close()
      expect(repairStore.getBundle(makeMeta('ws-v4-nobundle', wsPath)).revision).toBe(0)
    } finally {
      repairStore.close()
    }
  })

  it('covers card CRUD validation, move ordering, private delete/move, and every 3-way reconcile conflict branch', async () => {
    const projectsRoot = join(tempRoot, 'projects-cards')
    const wsPath = join(tempRoot, 'folder-cards')
    await mkdir(wsPath, { recursive: true })
    let now = 10_000
    const store = new ProjectWorkspaceSqliteStore(projectsRoot, () => {
      now += 1
      return now
    })
    const meta = makeMeta('ws-cards', wsPath)

    try {
      // Create validation errors.
      expect(() => store.createPlanCard(meta, { workspaceId: meta.workspaceId, expectedRevision: 0, title: '   ' })).toThrow(ProjectWorkspaceError)
      expect(() => store.createPlanCard(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: 0,
        title: 'Bad status',
        status: 'bogus' as ProjectPlanStatus,
      })).toThrow(ProjectWorkspaceError)
      expect(() => store.createPlanCard(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: 0,
        title: 'Bad priority',
        priority: 'urgent' as ProjectPlanPriority,
      })).toThrow(ProjectWorkspaceError)

      const c1 = store.createPlanCard(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: 0,
        title: 'Card 1',
        assigneeKind: 'member',
        assigneeId: 'u-1',
        assigneeLabel: 'Alice',
      })
      const c2 = store.createPlanCard(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: c1.boardRevision,
        title: 'Card 2',
        status: 'in_progress',
      })
      const cPriv = store.createPlanCard(meta, {
        workspaceId: meta.workspaceId,
        expectedRevision: c2.boardRevision,
        title: 'Private Card',
        isPrivate: true,
      })

      // Status-filtered queryPlan & default audience calls.
      expect(store.queryPlan(meta).cards).toHaveLength(3)
      expect(store.queryPlan(meta, 'local-owner', 'in_progress').cards.map(c => c.cardId)).toEqual([c2.card.cardId])
      expect(store.listProjectSessions(meta)).toEqual([])
      expect(store.listActivity(meta).length).toBeGreaterThan(0)

      // Update validation errors + full optional fields.
      expect(() => store.updatePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: ProjectPlanCardId('missing'),
        expectedRevision: 1,
        title: 'x',
      })).toThrow(ProjectWorkspaceError)
      expect(() => store.updatePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: 99,
        title: 'x',
      })).toThrow(ProjectWorkspaceError)
      expect(() => store.updatePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: 1,
        title: '   ',
      })).toThrow(ProjectWorkspaceError)
      expect(() => store.updatePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: 1,
        status: 'bad' as ProjectPlanStatus,
      })).toThrow(ProjectWorkspaceError)
      expect(() => store.updatePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: 1,
        priority: 'bad' as ProjectPlanPriority,
      })).toThrow(ProjectWorkspaceError)

      const u1 = store.updatePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: 1,
        description: 'Updated desc',
        assigneeId: 'u-2',
        assigneeLabel: 'Bob',
        linkedSessionId: null,
      })
      expect(u1.card.assigneeId).toBe('u-2')

      // Move validation errors + explicit position with existing siblings + private card move.
      expect(() => store.movePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: u1.boardRevision,
        status: 'invalid' as ProjectPlanStatus,
      })).toThrow(ProjectWorkspaceError)
      expect(() => store.movePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: ProjectPlanCardId('missing'),
        expectedRevision: u1.boardRevision,
        status: 'in_progress',
      })).toThrow(ProjectWorkspaceError)

      const m1 = store.movePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: u1.boardRevision,
        status: 'in_progress',
        position: 0,
      })
      expect(m1.card.position).toBe(0)
      const mPriv = store.movePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: cPriv.card.cardId,
        expectedRevision: m1.boardRevision,
        status: 'review',
      })
      expect(mPriv.card.status).toBe('review')

      // Delete validation errors + private card delete.
      expect(() => store.deletePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: cPriv.card.cardId,
        expectedRevision: 999,
      })).toThrow(ProjectWorkspaceError)
      expect(() => store.deletePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: ProjectPlanCardId('missing'),
        expectedRevision: mPriv.boardRevision,
      })).toThrow(ProjectWorkspaceError)
      const dPriv = store.deletePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: cPriv.card.cardId,
        expectedRevision: mPriv.boardRevision,
      })

      // Reconcile without prior export baseline fails closed.
      expect(() => store.reconcilePlanCardEdits(meta, [])).toThrow(ProjectWorkspaceError)

      // Record export baseline for c1 and c2, then test every conflict reason & zero-change reconcile.
      store.recordPlanExport(meta, 'sha256:base', dPriv.boardRevision, false, {
        [c1.card.cardId]: {
          revision: m1.card.revision,
          title: m1.card.title,
          description: m1.card.description,
          status: m1.card.status,
          priority: m1.card.priority,
        },
        [c2.card.cardId]: {
          revision: c2.card.revision,
          title: c2.card.title,
          description: c2.card.description,
          status: c2.card.status,
          priority: c2.card.priority,
        },
      })

      // Zero-change reconcile with omitted optional fields returns 0 updates cleanly.
      const noop = store.reconcilePlanCardEdits(meta, [
        { cardId: c1.card.cardId },
        { cardId: c2.card.cardId },
      ])
      expect(noop.updatedCardIds).toEqual([])

      // Unknown card, stale baseRevision, empty title, invalid status, invalid priority.
      expect(() => store.reconcilePlanCardEdits(meta, [
        { cardId: ProjectPlanCardId('unknown'), title: 'x' },
        { cardId: c1.card.cardId, baseRevision: 999, title: 'x' },
        { cardId: c2.card.cardId, title: '   ' },
      ])).toThrow(/not-in-export-baseline.*stale-file-revision.*empty-title/)

      expect(() => store.reconcilePlanCardEdits(meta, [
        { cardId: c1.card.cardId, status: 'bad' as ProjectPlanStatus },
        { cardId: c2.card.cardId, priority: 'bad' as ProjectPlanPriority },
      ])).toThrow(/invalid-status.*invalid-priority/)

      // Delete c2 in store and reclassify c1 private -> edits fail with deleted-in-store & reclassified-private!
      const delC2 = store.deletePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c2.card.cardId,
        expectedRevision: dPriv.boardRevision,
      })
      store.updatePlanCard(meta, {
        workspaceId: meta.workspaceId,
        cardId: c1.card.cardId,
        expectedRevision: m1.card.revision,
        isPrivate: true,
      })
      expect(() => store.reconcilePlanCardEdits(meta, [
        { cardId: c2.card.cardId, title: 'Edited deleted card' },
        { cardId: c1.card.cardId, title: 'Edited now-private card' },
      ])).toThrow(/deleted-in-store.*reclassified-private/)

      // Omitting already-deleted or already-private cards from file does NOT trigger removed-in-file.
      const omitted = store.reconcilePlanCardEdits(meta, [])
      expect(omitted.updatedCardIds).toEqual([])
      expect(delC2.boardRevision).toBeGreaterThan(0)

      // Exercise recordPlanExport default exportedCards parameter and reading back planExportDigest.
      store.recordPlanExport(meta, 'sha256:empty', delC2.boardRevision, false)
      expect(store.getBundle(meta).planExportDigest).toBe('sha256:empty')
    } finally {
      store.close()
    }

    // Corrupt baseline JSON with non-object / malformed / invalid syntax entries -> ignored cleanly.
    const rawDb = new DatabaseSync(join(projectsRoot, 'ws-cards.sqlite'))
    rawDb.exec(`
      UPDATE project_bundle
      SET plan_export_cards_json = '[]'
      WHERE workspace_id = 'ws-cards';
    `)
    rawDb.close()
    const store2 = new ProjectWorkspaceSqliteStore(projectsRoot, () => 20_000)
    expect(store2.reconcilePlanCardEdits(meta, []).updatedCardIds).toEqual([])
    store2.close()

    const rawDb2 = new DatabaseSync(join(projectsRoot, 'ws-cards.sqlite'))
    rawDb2.exec(`
      UPDATE project_bundle
      SET plan_export_cards_json = '{"bad1":null,"bad2":{"revision":"no"},"good":{"revision":1,"title":"ok","description":"","status":"todo","priority":"low"}}'
      WHERE workspace_id = 'ws-cards';
    `)
    rawDb2.close()
    const store3 = new ProjectWorkspaceSqliteStore(projectsRoot, () => 20_001)
    expect(store3.reconcilePlanCardEdits(meta, []).updatedCardIds).toEqual([])
    store3.close()

    const rawDb3 = new DatabaseSync(join(projectsRoot, 'ws-cards.sqlite'))
    rawDb3.exec('UPDATE project_bundle SET plan_export_cards_json = \'{broken\' WHERE workspace_id = \'ws-cards\'')
    rawDb3.close()
    const store4 = new ProjectWorkspaceSqliteStore(projectsRoot, () => 20_002)
    expect(store4.reconcilePlanCardEdits(meta, []).updatedCardIds).toEqual([])
    store4.close()
  })
})

describe('registerProjectPlanTools behavioral & negative paths', () => {
  it('handles missing tools service, session scope resolution branches, presenters, and every mutate action & guard', async () => {
    const emptyCtx = new Context()
    const stubService = {} as ProjectWorkspaceService
    const noopDispose = registerProjectPlanTools(emptyCtx, stubService)
    noopDispose()

    const wsDir = join(tempRoot, 'tool-ws')
    await mkdir(wsDir, { recursive: true })
    const store = new ProjectWorkspaceSqliteStore(join(tempRoot, 'tool-projects'), () => 5000)
    const wsId = WorkspaceId('ws-tools')
    const meta = makeMeta(wsId, wsDir)

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPromptService)
    await ctx.plugin(ToolRegistry)

    const fakeService: Pick<
      ProjectWorkspaceService,
      'queryPlan' | 'listProjectSessions' | 'createPlanCard' | 'updatePlanCard' | 'movePlanCard' | 'deletePlanCard'
    > = {
      queryPlan: async req => store.queryPlan(meta, req.audience ?? 'local-owner', req.status),
      listProjectSessions: async req => store.listProjectSessions(meta, req.audience ?? 'local-owner'),
      createPlanCard: async req => store.createPlanCard(meta, req),
      updatePlanCard: async req => store.updatePlanCard(meta, req),
      movePlanCard: async req => store.movePlanCard(meta, req),
      deletePlanCard: async req => store.deletePlanCard(meta, req),
    }

    const dispose = registerProjectPlanTools(ctx, fakeService as ProjectWorkspaceService)
    const queryTool = ctx.tools.get('project_plan_query')
    const mutateTool = ctx.tools.get('project_plan_mutate')
    expect(queryTool).toBeDefined()
    expect(mutateTool).toBeDefined()
    if (queryTool === undefined || mutateTool === undefined) return

    // Exercise presenters & output renderers with valid schema-typed arguments.
    expect(queryTool.presentCall?.({})).toEqual({ card: 'generic', title: 'project_plan_query' })
    expect(queryTool.presentResult?.(
      {},
      { content: [{ type: 'text', text: '{}' }], isError: false },
    )).toEqual({ card: 'generic' })
    expect(mutateTool.presentCall?.({ action: 'create', expectedRevision: 0 })).toEqual({
      card: 'generic',
      title: 'project_plan_mutate',
    })
    expect(mutateTool.presentResult?.(
      { action: 'create', expectedRevision: 0 },
      { content: [{ type: 'text', text: '{}' }], isError: false },
    )).toEqual({ card: 'generic' })

    const execFor = (session?: Session) => ({
      signal: new AbortController().signal,
      ...session === undefined ? {} : { agent: { session } },
    } as never)

    // Missing session & missing workspaceRegistry fail loud.
    await expect(queryTool.execute({}, execFor())).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    const sAttached = ctx.sessions.prepare(SessionId('sess-attached'), { meta: { cwd: wsDir } })
    await expect(queryTool.execute({}, execFor(sAttached))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })

    // Provide workspaceRegistry without sessionProjections: require active non-archived membership and matching canonical cwd.
    const archivedSessionIds: SessionId[] = []
    const workspaceList = [
      { id: WorkspaceId('ws-other'), path: join(tempRoot, 'missing-ws'), title: 'Missing', sessionIds: [] as SessionId[] },
      { id: wsId, path: wsDir, title: 'Tools WS', sessionIds: [sAttached.id] as SessionId[] },
    ]
    ctx.provide('workspaceRegistry', {
      list: () => workspaceList,
      get: (id: WorkspaceId) => workspaceList.find(w => w.id === id),
      get archivedSessionIds() {
        return archivedSessionIds
      },
    } as never)

    // Record one shared session so shared-link check passes for it and rejects private/unknown sessions.
    const sharedSessId = SessionId('sess-shared-1')
    workspaceList[1]!.sessionIds.push(sharedSessId)
    store.recordProjectSession(meta, {
      sessionId: sharedSessId,
      workspaceId: wsId,
      title: 'Shared Task',
      isPrivate: false,
      bundleRevision: 0,
      createdAt: 5000,
    })

    // Query via active workspace sessionIds membership (no projections installed).
    const q1 = await queryTool.execute({ status: 'todo', audience: 'local-owner' }, execFor(sAttached)) as {
      cards: unknown[]
      boardRevision: number
    }
    expect(q1.boardRevision).toBe(0)

    // Unattached directory-only session MUST reject (same cwd alone cannot access workspace Plan tools).
    const sCwd = ctx.sessions.prepare(SessionId('sess-cwd'), { meta: { cwd: wsDir } })
    await expect(queryTool.execute({}, execFor(sCwd))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })

    // Archived session, detached session, absent cwd, and inaccessible cwd all reject loudly.
    archivedSessionIds.push(sAttached.id)
    await expect(queryTool.execute({}, execFor(sAttached))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    archivedSessionIds.pop()
    const sNoCwd = ctx.sessions.prepare(SessionId('sess-no-cwd'))
    await expect(queryTool.execute({}, execFor(sNoCwd))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    const sOutside = ctx.sessions.prepare(SessionId('sess-outside'), { meta: { cwd: join(tempRoot, 'missing-path') } })
    await expect(queryTool.execute({}, execFor(sOutside))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    // Delegated child with active originating owner succeeds; orphan, cyclic,
    // cold depth>1, wrong-cwd, and detached-owner children fail closed.
    ctx.sessions.enter(sAttached)
    const childD1 = ctx.sessions.prepare(SessionId('sess-child-d1'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: sAttached.id, delegationDepth: 1 },
    })
    ctx.sessions.enter(childD1)
    const childD2 = ctx.sessions.prepare(SessionId('sess-child-d2'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: childD1.id, delegationDepth: 2 },
    })
    await expect(queryTool.execute({}, execFor(childD2))).resolves.toMatchObject({ workspaceId: wsId })
    const childColdOwner = ctx.sessions.prepare(SessionId('sess-child-cold-owner'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: sharedSessId },
    })
    await expect(queryTool.execute({}, execFor(childColdOwner))).resolves.toMatchObject({ workspaceId: wsId })
    const childColdD2 = ctx.sessions.prepare(SessionId('sess-child-cold-d2'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: SessionId('cold-sub-mid'), delegationDepth: 2 },
    })
    await expect(queryTool.execute({}, execFor(childColdD2))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    const childOrphan = ctx.sessions.prepare(SessionId('sess-child-orphan'), {
      meta: { cwd: wsDir, origin: 'subagent', delegationDepth: 1 },
    })
    await expect(queryTool.execute({}, execFor(childOrphan))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    const altDir = join(tempRoot, 'alt-cwd-dir')
    await mkdir(altDir, { recursive: true })
    const childWrongCwd = ctx.sessions.prepare(SessionId('sess-child-wrong-cwd'), {
      meta: { cwd: altDir, origin: 'subagent', parentSession: sAttached.id, delegationDepth: 1 },
    })
    await expect(queryTool.execute({}, execFor(childWrongCwd))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    const childOfDetached = ctx.sessions.prepare(SessionId('sess-child-detached-parent'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: sCwd.id, delegationDepth: 1 },
    })
    await expect(queryTool.execute({}, execFor(childOfDetached))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })

    // Mutate validation errors: negative expectedRevision, missing cardId, missing move status, unsupported action.
    await expect(mutateTool.execute({ action: 'create', expectedRevision: -1 }, execFor(sAttached))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(mutateTool.execute({ action: 'update', expectedRevision: 0 }, execFor(sAttached))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })

    // Create minimal card, then create full-fields card, then query them back (hits every optional card spread).
    const createdMin = await mutateTool.execute(
      { action: 'create', expectedRevision: 0, title: 'Minimal Card' },
      execFor(sAttached),
    ) as { cardId: string; boardRevision: number }
    const createdFull = await mutateTool.execute(
      {
        action: 'create',
        expectedRevision: createdMin.boardRevision,
        title: 'Full Card',
        description: 'Desc',
        status: 'todo',
        priority: 'high',
        assigneeKind: 'member',
        assigneeId: 'member-1',
        assigneeLabel: 'Alice',
        linkedSessionId: sharedSessId,
        isPrivate: false,
      },
      execFor(sAttached),
    ) as { cardId: string; boardRevision: number; cardRevision: number }

    const qWithCards = await queryTool.execute({ audience: 'local-owner' }, execFor(sAttached)) as {
      cards: Array<{ cardId: string; assigneeLabel?: string; linkedSessionTitle?: string }>
    }
    expect(qWithCards.cards.find(c => c.cardId === createdFull.cardId)?.linkedSessionTitle).toBe('Shared Task')

    // Update minimal & full fields.
    const updMin = await mutateTool.execute(
      { action: 'update', expectedRevision: 1, cardId: createdMin.cardId },
      execFor(sAttached),
    ) as { cardRevision: number; boardRevision: number }
    expect(updMin.cardRevision).toBe(2)

    const updFull = await mutateTool.execute(
      {
        action: 'update',
        expectedRevision: createdFull.cardRevision,
        cardId: createdFull.cardId,
        title: 'Full Card v2',
        description: 'Desc 2',
        status: 'in_progress',
        priority: 'low',
        assigneeKind: 'team',
        assigneeId: 'team-1',
        assigneeLabel: 'Squad',
        linkedSessionId: sharedSessId,
        isPrivate: false,
      },
      execFor(sAttached),
    ) as { boardRevision: number }

    // Move without status -> INVALID_INPUT; move with position & without position; delete; unsupported action.
    await expect(mutateTool.execute(
      { action: 'move', expectedRevision: updFull.boardRevision, cardId: createdMin.cardId },
      execFor(sAttached),
    )).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    const moved = await mutateTool.execute(
      { action: 'move', expectedRevision: updFull.boardRevision, cardId: createdMin.cardId, status: 'in_progress', position: 0 },
      execFor(sAttached),
    ) as { boardRevision: number }
    const deleted = await mutateTool.execute(
      { action: 'delete', expectedRevision: moved.boardRevision, cardId: createdMin.cardId },
      execFor(sAttached),
    ) as { boardRevision: number }
    await expect(mutateTool.execute(
      { action: 'unknown', expectedRevision: deleted.boardRevision, cardId: createdFull.cardId },
      execFor(sAttached),
    )).rejects.toMatchObject({ code: 'INVALID_ARGS' })

    // Now install SessionProjectionRegistry to exercise shared-session tool guards (create/update private & link checks).
    await ctx.plugin(SessionProjectionRegistry)
    const bindingHandle = await ctx.sessionProjections.register(projectSessionBindingProjectionDefinition)
    const sharedSession = ctx.sessions.prepare(sharedSessId, { meta: { cwd: wsDir } })
    sharedSession.append('project/session-bound', {
      workspaceId: wsId,
      projectTitle: 'Tools WS',
      bundleRevision: 0,
      instructions: '',
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: false,
      boundAt: 5000,
    })

    // Shared session can link an explicitly shared session, but cannot link an unshared session or mark private.
    const sharedCreate = await mutateTool.execute(
      {
        action: 'create',
        expectedRevision: deleted.boardRevision,
        title: 'Shared Created',
        linkedSessionId: sharedSessId,
      },
      execFor(sharedSession),
    ) as { cardId: string; cardRevision: number; boardRevision: number }
    await expect(mutateTool.execute(
      {
        action: 'create',
        expectedRevision: sharedCreate.boardRevision,
        title: 'Bad Link',
        linkedSessionId: 'sess-private-unknown',
      },
      execFor(sharedSession),
    )).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(mutateTool.execute(
      {
        action: 'create',
        expectedRevision: sharedCreate.boardRevision,
      },
      execFor(sharedSession),
    )).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(mutateTool.execute(
      {
        action: 'update',
        expectedRevision: sharedCreate.cardRevision,
        cardId: sharedCreate.cardId,
        isPrivate: true,
      },
      execFor(sharedSession),
    )).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // Shared session update on visible shared card succeeds (assertSharedCardTargetAllowed pass branch).
    await expect(mutateTool.execute(
      {
        action: 'update',
        expectedRevision: sharedCreate.cardRevision,
        cardId: sharedCreate.cardId,
        title: 'Shared Created v2',
      },
      execFor(sharedSession),
    )).resolves.toMatchObject({ action: 'update' })

    // Attached unbound session when sessionProjections IS registered resolves via active membership;
    // unattached session and disagreeing child binding reject loudly.
    const unboundSession = ctx.sessions.prepare(SessionId('sess-unbound'), { meta: { cwd: wsDir } })
    await expect(queryTool.execute({}, execFor(unboundSession))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    workspaceList[1]!.sessionIds.push(unboundSession.id)
    await expect(queryTool.execute({}, execFor(unboundSession))).resolves.toMatchObject({ workspaceId: wsId })

    ctx.sessions.enter(sharedSession)
    const disagreeChild = ctx.sessions.prepare(SessionId('sess-child-disagree'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: sharedSessId, delegationDepth: 1 },
    })
    disagreeChild.append('project/session-bound', {
      workspaceId: WorkspaceId('ws-other'),
      projectTitle: 'Other WS',
      bundleRevision: 0,
      instructions: '',
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: true,
      boundAt: 5000,
    })
    await expect(queryTool.execute({}, execFor(disagreeChild))).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })

    const sharedChild = ctx.sessions.prepare(SessionId('sess-child-of-shared'), {
      meta: { cwd: wsDir, origin: 'subagent', parentSession: sharedSessId, delegationDepth: 1 },
    })
    await expect(queryTool.execute({ audience: 'local-owner' }, execFor(sharedChild))).resolves.toMatchObject({
      workspaceId: wsId,
      audience: 'shared',
    })

    // Re-register with awaitSessionBind spy to confirm both tools await it.
    dispose()
    const awaitSpy = vi.fn(async () => {})
    const dispose2 = registerProjectPlanTools(ctx, fakeService as ProjectWorkspaceService, {
      awaitSessionBind: awaitSpy,
    })
    const qTool2 = ctx.tools.get('project_plan_query')
    const mTool2 = ctx.tools.get('project_plan_mutate')
    await qTool2?.execute({}, execFor(unboundSession))
    await mTool2?.execute({ action: 'create', expectedRevision: sharedCreate.boardRevision + 1, title: 'With await' }, execFor(unboundSession))
    expect(awaitSpy).toHaveBeenCalledTimes(2)

    dispose2()
    await bindingHandle.dispose()
    await ctx.fiber.dispose()
    store.close()
  })
})
