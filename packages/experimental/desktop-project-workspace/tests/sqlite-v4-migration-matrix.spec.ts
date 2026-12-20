/**
 * Independent executable migration matrix for monotonic `PROJECT_WORKSPACE_SCHEMA_VERSION = 4`:
 * - Upgrades v1, v2 staged-titles, v2 disclosure-scopes, and v3 title-intent databases atomically
 *   to v4 with identical table/column schema parity against fresh v4 databases.
 * - Preserves v2 staged titles verbatim (`has_explicit_title = 1`), preserves v3 explicit vs
 *   implicit title intent (`0` vs `1`), preserves v2 disclosure scopes (mode, epoch, delegations,
 *   approved credential bindings, personal taint), and preserves private session/activity/grant rows.
 * - Proves atomic rollback on mid-migration failure followed by clean retry, no-write normal reopen
 *   under an external writer lock, future-version refusal unchanged, and host-level privacy &
 *   disclosure continuity including stale/removed workspace handling.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { ProjectWorkspaceError } from '@deepseek-ai/dsh-experimental-project-workspace'
import {
  CLOUD_DISCLOSURE_SCHEMA_VERSION,
  PROJECT_WORKSPACE_SCHEMA_VERSION,
  ProjectWorkspaceSqliteStore,
  type ResolvedWorkspaceMeta,
} from '../src/sqlite-store.ts'
import DesktopProjectWorkspaceProvider from '../src/index.ts'

type LegacyGeneration = 'v1' | 'v2_titles' | 'v2_disclosure' | 'v3_intent'

const tempDirs: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  while (contexts.length > 0) {
    await contexts.pop()?.fiber.dispose()
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const BASE_V1_DDL = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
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
    card_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL,
    priority TEXT NOT NULL,
    position INTEGER NOT NULL,
    assignee_kind TEXT NOT NULL,
    assignee_id TEXT,
    assignee_label TEXT,
    linked_session_id TEXT,
    is_private INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE project_activity (
    activity_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    actor TEXT NOT NULL,
    entity_id TEXT,
    is_private INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE project_sessions (
    session_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    is_private INTEGER NOT NULL,
    bundle_revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE confirmed_credentials (
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    identifier TEXT NOT NULL,
    label TEXT,
    confirmed_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, kind, identifier)
  );
`

const EXPECTED_V4_TABLES = [
  'confirmed_credentials',
  'meta',
  'plan_cards',
  'project_activity',
  'project_bundle',
  'project_sessions',
  'session_credential_scopes',
  'session_delegated_children',
  'staged_project_sessions',
  'workspace_disclosure_state',
] as const

interface DbSnapshot {
  readonly userVersion: number
  readonly metaVersion: string
  readonly tables: readonly string[]
  readonly columnsByTable: Readonly<Record<string, readonly unknown[]>>
  readonly rowsByTable: Readonly<Record<string, readonly unknown[]>>
}

function inspectDatabase(dbPath: string): DbSnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get() as { readonly integrity_check: string }
    expect(integrity.integrity_check).toBe('ok')
    const userVersion = (db.prepare('PRAGMA user_version').get() as { readonly user_version: number }).user_version
    const metaVersion = (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { readonly value: string }).value
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ readonly name: string }>
    ).map(row => row.name)
    const columnsByTable: Record<string, readonly unknown[]> = {}
    const rowsByTable: Record<string, readonly unknown[]> = {}
    for (const table of tables) {
      columnsByTable[table] = db.prepare(`PRAGMA table_info("${table}")`).all().map(row => ({ ...row }))
      rowsByTable[table] = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all().map(row => ({ ...row }))
    }
    return { userVersion, metaVersion, tables, columnsByTable, rowsByTable }
  } finally {
    db.close()
  }
}

function seedLegacyDatabase(dbPath: string, workspaceId: string, generation: LegacyGeneration): number {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(BASE_V1_DDL)
    db.prepare(`
      INSERT INTO project_bundle VALUES (?, 2, 1, 'Quarterly plan instructions', '[]', NULL, '[]', ?, 0, NULL, 0, '{}', 1000)
    `).run(
      workspaceId,
      JSON.stringify([{ kind: 'ref', identifier: 'SHARED_GRANT_TOKEN', label: 'Shared Grant', confirmedAt: 950 }]),
    )
    db.prepare(`
      INSERT INTO confirmed_credentials VALUES (?, 'ref', 'SHARED_GRANT_TOKEN', 'Shared Grant', 950)
    `).run(workspaceId)
    db.prepare(`
      INSERT INTO plan_cards VALUES ('card-shared-1', ?, 1, 'Public milestone', 'Shared detail', 'todo', 'medium', 0, 'unassigned', NULL, NULL, NULL, 0, 1001, 1001)
    `).run(workspaceId)
    db.prepare(`
      INSERT INTO plan_cards VALUES ('card-private-1', ?, 1, 'Private donor note', 'Secret detail', 'todo', 'high', 1, 'unassigned', NULL, NULL, 'old-project-task', 1, 1002, 1002)
    `).run(workspaceId)
    db.prepare(`
      INSERT INTO project_sessions VALUES ('old-project-task', ?, 'Private meeting', 1, 0, 100)
    `).run(workspaceId)
    db.prepare(`
      INSERT INTO project_activity VALUES ('act-priv-1', ?, 'session_created', 'Private meeting', 'user', 'old-project-task', 1, 100)
    `).run(workspaceId)

    if (generation === 'v1') {
      db.exec("INSERT INTO meta VALUES ('schema_version', '1'); PRAGMA user_version = 1;")
      return 1
    }

    if (generation === 'v2_titles') {
      db.exec(`
        CREATE TABLE staged_project_sessions (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_private INTEGER NOT NULL,
          bundle_revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          detach_on_abort INTEGER NOT NULL DEFAULT 0
        );
      `)
      db.prepare(`
        INSERT INTO staged_project_sessions VALUES ('staged-project-task', ?, 'Kept v2 name', 1, 0, 100, 0)
      `).run(workspaceId)
      db.exec("INSERT INTO meta VALUES ('schema_version', '2'); PRAGMA user_version = 2;")
      return 2
    }

    if (generation === 'v2_disclosure') {
      db.exec(`
        CREATE TABLE session_credential_scopes (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          transitioned_to_collaboration INTEGER NOT NULL,
          personal_credential_tainted INTEGER NOT NULL,
          approved_credential_refs_json TEXT NOT NULL DEFAULT '[]',
          transition_reason TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE session_delegated_children (
          child_session_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          root_session_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE workspace_disclosure_state (
          workspace_id TEXT PRIMARY KEY,
          personal_credential_tainted INTEGER NOT NULL DEFAULT 0,
          tainted_at INTEGER,
          updated_at INTEGER NOT NULL
        );
      `)
      db.prepare(`
        INSERT INTO session_credential_scopes VALUES ('old-project-task', ?, 'cloud_project', 2, 1, 1, ?, 'moved to cloud', 1200)
      `).run(
        workspaceId,
        JSON.stringify([{ kind: 'ref', identifier: 'SHARED_GRANT_TOKEN', label: 'Shared Grant', confirmedAt: 950 }]),
      )
      db.prepare(`
        INSERT INTO session_delegated_children VALUES ('existing-member', ?, 'old-project-task', 1201)
      `).run(workspaceId)
      db.prepare(`
        INSERT INTO workspace_disclosure_state VALUES (?, 1, 1200, 1200)
      `).run(workspaceId)
      db.exec("INSERT INTO meta VALUES ('schema_version', '2'); PRAGMA user_version = 2;")
      return 2
    }

    // v3_intent (explicit vs implicit title-intent layout)
    db.exec(`
      CREATE TABLE staged_project_sessions (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        is_private INTEGER NOT NULL,
        bundle_revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        detach_on_abort INTEGER NOT NULL DEFAULT 0,
        has_explicit_title INTEGER NOT NULL DEFAULT 0
      );
    `)
    db.prepare(`
      INSERT INTO staged_project_sessions VALUES ('staged-project-task', ?, 'Implicit v3 name', 1, 0, 100, 0, 0)
    `).run(workspaceId)
    db.prepare(`
      INSERT INTO staged_project_sessions VALUES ('kept-override', ?, 'Explicit v3 name', 1, 0, 101, 0, 1)
    `).run(workspaceId)
    db.exec("INSERT INTO meta VALUES ('schema_version', '3'); PRAGMA user_version = 3;")
    return 3
  } finally {
    db.close()
  }
}

describe('PROJECT_WORKSPACE_SCHEMA_VERSION v4 migration matrix', () => {
  it('migrates v1, both v2 variants, and v3 atomically to v4 with schema parity, rollback on abort, retry, no-write reopen, and future-version refusal', async () => {
    expect(PROJECT_WORKSPACE_SCHEMA_VERSION).toBe(4)
    expect(CLOUD_DISCLOSURE_SCHEMA_VERSION).toBe(1)

    const root = await mkdtemp(join(tmpdir(), 'dsh-pw-v4-matrix-'))
    tempDirs.push(root)

    // Reference fresh v4 store for exact schema parity verification across all 10 tables.
    const freshProjectsRoot = join(root, 'fresh', 'projects')
    const freshWsPath = join(root, 'fresh', 'folder')
    await mkdir(freshWsPath, { recursive: true })
    const freshMeta: ResolvedWorkspaceMeta = {
      workspaceId: WorkspaceId('ws-fresh-v4'),
      title: 'Fresh V4',
      workspacePath: freshWsPath,
    }
    const freshStore = new ProjectWorkspaceSqliteStore(freshProjectsRoot, () => 70_000)
    try {
      expect(freshStore.getBundle(freshMeta).revision).toBe(0)
    } finally {
      freshStore.close()
    }
    const freshSnap = inspectDatabase(freshStore.databasePathFor(freshMeta.workspaceId))
    expect(freshSnap.userVersion).toBe(4)
    expect(freshSnap.metaVersion).toBe('4')
    expect(freshSnap.tables).toEqual([...EXPECTED_V4_TABLES])

    const generations: readonly LegacyGeneration[] = ['v1', 'v2_titles', 'v2_disclosure', 'v3_intent']

    for (const generation of generations) {
      const genBase = join(root, generation)
      const projectsRoot = join(genBase, 'projects')
      const wsPath = join(genBase, 'folder')
      await mkdir(projectsRoot, { recursive: true })
      await mkdir(wsPath, { recursive: true })

      const meta: ResolvedWorkspaceMeta = {
        workspaceId: WorkspaceId(`project-tests-${generation}`),
        title: 'Quarterly plan',
        workspacePath: wsPath,
      }
      const dbPath = join(projectsRoot, `${meta.workspaceId}.sqlite`)
      const prevVersion = seedLegacyDatabase(dbPath, String(meta.workspaceId), generation)
      const before = inspectDatabase(dbPath)
      expect(before.userVersion).toBe(prevVersion)
      expect(before.metaVersion).toBe(String(prevVersion))

      // 1. Atomic abort test: injecting a failure on `meta` stamp rolls back EVERY table, column, row, and pragma.
      const triggerDb = new DatabaseSync(dbPath)
      try {
        triggerDb.exec(
          `CREATE TRIGGER inject_write_failure BEFORE INSERT ON meta WHEN NEW.key='schema_version' AND NEW.value<>'${prevVersion}' BEGIN SELECT RAISE(ABORT, 'fixture blocked stamp'); END;`,
        )
      } finally {
        triggerDb.close()
      }
      const failingStore = new ProjectWorkspaceSqliteStore(projectsRoot, () => 73_100)
      try {
        expect(() => failingStore.getBundle(meta)).toThrow(/fixture blocked stamp/)
      } finally {
        failingStore.close()
      }
      const dropTriggerDb = new DatabaseSync(dbPath)
      try {
        dropTriggerDb.exec('DROP TRIGGER inject_write_failure')
      } finally {
        dropTriggerDb.close()
      }
      expect(inspectDatabase(dbPath)).toEqual(before)

      // 2. Subsequent retry upgrades cleanly to v4 with exact schema parity and generation-specific data retention.
      const store = new ProjectWorkspaceSqliteStore(projectsRoot, () => 73_102)
      try {
        const bundle = store.getBundle(meta)
        expect(bundle.instructions).toBe('Quarterly plan instructions')
        expect(bundle.credentialRefs).toEqual([
          { kind: 'ref', identifier: 'SHARED_GRANT_TOKEN', label: 'Shared Grant', confirmedAt: 950 },
        ])
        expect(store.queryPlan(meta, 'shared').cards.map(c => c.title)).toEqual(['Public milestone'])
        expect(store.queryPlan(meta, 'local-owner').cards.map(c => c.title)).toEqual([
          'Public milestone',
          'Private donor note',
        ])
        expect(store.listActivity(meta, 'shared')).toEqual([])
        expect(store.listActivity(meta, 'local-owner').map(a => a.summary)).toEqual(['Private meeting'])

        const staged = store.listStagedProjectSessions(meta)
        const scopes = store.listSessionCredentialScopes(meta)
        if (generation === 'v1') {
          expect(staged).toEqual([])
          expect(scopes).toEqual([])
          expect(store.isWorkspacePersonalTainted(meta)).toBe(false)
        } else if (generation === 'v2_titles') {
          expect(staged).toEqual([
            expect.objectContaining({
              sessionId: SessionId('staged-project-task'),
              title: 'Kept v2 name',
              isPrivate: true,
              hasExplicitTitle: true,
            }),
          ])
          expect(scopes).toEqual([])
        } else if (generation === 'v2_disclosure') {
          expect(staged).toEqual([])
          expect(scopes).toHaveLength(1)
          const childResolved = store.getSessionCredentialScope(meta, SessionId('existing-member'))
          expect(childResolved).toEqual(expect.objectContaining({
            sessionId: SessionId('old-project-task'),
            mode: 'cloud_project',
            epoch: 2,
            transitionedToCollaboration: true,
            personalCredentialTainted: true,
            approvedCredentialRefs: [
              { kind: 'ref', identifier: 'SHARED_GRANT_TOKEN', label: 'Shared Grant', confirmedAt: 950 },
            ],
            transitionReason: 'moved to cloud',
          }))
          expect(store.isWorkspacePersonalTainted(meta)).toBe(true)
        } else {
          expect(staged.map(row => [row.sessionId, row.title, row.hasExplicitTitle])).toEqual([
            [SessionId('staged-project-task'), 'Implicit v3 name', false],
            [SessionId('kept-override'), 'Explicit v3 name', true],
          ])
          expect(scopes).toEqual([])
        }
      } finally {
        store.close()
      }

      const after = inspectDatabase(dbPath)
      expect(after.userVersion).toBe(4)
      expect(after.metaVersion).toBe('4')
      expect(after.tables).toEqual([...EXPECTED_V4_TABLES])
      expect(after.columnsByTable).toEqual(freshSnap.columnsByTable)
      for (const priorTable of before.tables) {
        if (priorTable === 'meta' || priorTable === 'staged_project_sessions') continue
        expect(after.rowsByTable[priorTable]).toEqual(before.rowsByTable[priorTable])
      }

      // 3. No-write normal reopen succeeds even while an external writer holds BEGIN IMMEDIATE.
      const writerLock = new DatabaseSync(dbPath)
      writerLock.exec('BEGIN IMMEDIATE')
      const readonlyReopen = new ProjectWorkspaceSqliteStore(projectsRoot, () => 73_200)
      try {
        expect(readonlyReopen.getBundle(meta).instructions).toBe('Quarterly plan instructions')
        expect(readonlyReopen.listProjectSessions(meta)).toHaveLength(1)
        expect(readonlyReopen.listStagedProjectSessions(meta)).toHaveLength(
          generation === 'v2_titles' ? 1 : generation === 'v3_intent' ? 2 : 0,
        )
        expect(readonlyReopen.listSessionCredentialScopes(meta)).toHaveLength(
          generation === 'v2_disclosure' ? 1 : 0,
        )
      } finally {
        readonlyReopen.close()
        writerLock.exec('ROLLBACK')
        writerLock.close()
      }
      expect(inspectDatabase(dbPath)).toEqual(after)
    }

    // 4. Unsupported future version (v5) is rejected unchanged with SCHEMA_INCOMPATIBLE.
    const futureRoot = join(root, 'future', 'projects')
    const futureWs = join(root, 'future', 'folder')
    await mkdir(futureRoot, { recursive: true })
    await mkdir(futureWs, { recursive: true })
    const futureMeta: ResolvedWorkspaceMeta = {
      workspaceId: WorkspaceId('ws-future-v5'),
      title: 'Future V5',
      workspacePath: futureWs,
    }
    const futureDbPath = join(futureRoot, `${futureMeta.workspaceId}.sqlite`)
    seedLegacyDatabase(futureDbPath, String(futureMeta.workspaceId), 'v3_intent')
    const bumpDb = new DatabaseSync(futureDbPath)
    try {
      bumpDb.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'; PRAGMA user_version = 5;")
    } finally {
      bumpDb.close()
    }
    const futureBefore = inspectDatabase(futureDbPath)
    const futureStore = new ProjectWorkspaceSqliteStore(futureRoot, () => 74_000)
    try {
      expect(() => futureStore.getBundle(futureMeta)).toThrow(ProjectWorkspaceError)
      expect(() => futureStore.getBundle(futureMeta)).toThrow(/schema version 5/)
    } finally {
      futureStore.close()
    }
    expect(inspectDatabase(futureDbPath)).toEqual(futureBefore)
  })

  it('preserves disclosure taint, delegated scope, private projection filtering, and removed-workspace refusal on upgraded v2-disclosure databases', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pw-v4-host-privacy-'))
    tempDirs.push(root)
    const projectsRoot = join(root, 'projects')
    const wsPath = join(root, 'workspace-a')
    await mkdir(projectsRoot, { recursive: true })
    await mkdir(wsPath, { recursive: true })

    const wsId = WorkspaceId('ws-upgraded-disclosure')
    seedLegacyDatabase(join(projectsRoot, `${wsId}.sqlite`), String(wsId), 'v2_disclosure')

    let liveRegistered = true
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('workspaceRegistry', {
      get: (id: WorkspaceId) => (liveRegistered && id === wsId
        ? {
          id: wsId,
          title: 'Quarterly plan',
          path: wsPath,
          sessions: [],
          sessionIds: [SessionId('old-project-task')],
          attachSession: async () => {},
          detachSession: async () => {},
        }
        : undefined),
      list: () => (liveRegistered
        ? [{
          id: wsId,
          title: 'Quarterly plan',
          path: wsPath,
          sessions: [],
          sessionIds: [SessionId('old-project-task')],
        }]
        : []),
      archivedSessionIds: [],
      findByPath: (candidate: string) => (liveRegistered && candidate === wsPath
        ? { id: wsId, title: 'Quarterly plan', path: wsPath }
        : undefined),
      workspaceOf: (sessionId: SessionId) => (
        liveRegistered && sessionId === SessionId('old-project-task')
          ? { id: wsId, title: 'Quarterly plan', path: wsPath }
          : undefined
      ),
    } as never)
    ctx.provide('sessions', {
      get: () => undefined,
      readHistory: async () => [],
      list: async () => [],
    } as never)
    ctx.provide('sessionProjections', {
      register: async () => ({
        stateOf: () => null,
        readerFor: () => ({ read: () => null }),
        dispose: () => {},
      }),
    } as never)
    ctx.provide('systemPrompt', {
      section: () => () => {},
      context: () => () => {},
    } as never)

    await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot })

    // Shared projections keep private cards/activity hidden; local disclosure preserves v2 taint & delegated child scope.
    const sharedPlan = await ctx.projectWorkspaces.queryPlan({ workspaceId: wsId, audience: 'shared' })
    expect(sharedPlan.cards.map(c => c.title)).toEqual(['Public milestone'])
    const ownerPlan = await ctx.projectWorkspaces.queryPlan({ workspaceId: wsId, audience: 'local-owner' })
    expect(ownerPlan.cards.map(c => c.title)).toEqual(['Public milestone', 'Private donor note'])
    const sharedActivity = await ctx.projectWorkspaces.listActivity({ workspaceId: wsId, audience: 'shared' })
    expect(sharedActivity).toEqual([])
    const disclosure = await ctx.projectWorkspaces.inspectLocalDisclosureEvidence({ workspaceId: wsId })
    expect(disclosure.workspacePersonalCredentialTainted).toBe(true)

    // Removing the workspace fails closed on workspace lookup without leaking prior private data.
    liveRegistered = false
    await expect(ctx.projectWorkspaces.queryPlan({ workspaceId: wsId, audience: 'local-owner' })).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    })
    await expect(ctx.projectWorkspaces.getBundle(wsId)).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    })
  })

  it('preserves v2 staged title retention and v3 explicit-vs-implicit promotion semantics through DesktopProjectWorkspaceProvider after v4 upgrade', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pw-v4-title-promotion-'))
    tempDirs.push(root)

    const runPromotionCase = async (
      generation: 'v2_titles' | 'v3_intent',
      workspaceId: WorkspaceId,
      sessionIds: readonly SessionId[],
      eventsBySession: ReadonlyMap<string, readonly Record<string, unknown>[]>,
    ) => {
      const caseRoot = join(root, generation)
      const projectsRoot = join(caseRoot, 'projects')
      const wsPath = join(caseRoot, 'folder')
      await mkdir(projectsRoot, { recursive: true })
      await mkdir(wsPath, { recursive: true })
      seedLegacyDatabase(join(projectsRoot, `${workspaceId}.sqlite`), String(workspaceId), generation)

      const workspace = {
        id: workspaceId,
        title: `Project ${generation}`,
        path: wsPath,
        sessions: [],
        sessionIds,
        attachSession: async () => {},
        detachSession: async () => {},
      }
      const ctx = new Context()
      contexts.push(ctx)
      ctx.provide('workspaceRegistry', {
        get: (id: WorkspaceId) => (id === workspaceId ? workspace : undefined),
        list: () => [workspace],
        archivedSessionIds: [],
        findByPath: (candidate: string) => (candidate === wsPath ? workspace : undefined),
        workspaceOf: (sessionId: SessionId) => (sessionIds.includes(sessionId) ? workspace : undefined),
      } as never)
      ctx.provide('sessions', {
        get: () => undefined,
        list: async () => [],
      } as never)
      ctx.provide('sessionPersistence', {
        open: async (sessionId: SessionId) => {
          const events = eventsBySession.get(String(sessionId))
          if (events === undefined) {
            const err = new Error(`not found: ${sessionId}`)
            err.name = 'SessionPersistenceNotFoundError'
            throw err
          }
          return {
            header: { cwd: wsPath, createdAt: 1000 },
            read: async () => ({ events }),
            close: async () => {},
          }
        },
      } as never)
      ctx.provide('sessionProjections', {
        register: async () => ({
          stateOf: () => null,
          readerFor: () => ({ read: () => null }),
          dispose: () => {},
        }),
      } as never)
      ctx.provide('systemPrompt', {
        section: () => () => {},
        context: () => () => {},
      } as never)

      await ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot })
      await ctx.projectWorkspaces.queryPlan({ workspaceId, audience: 'local-owner' })

      const verifyStore = new ProjectWorkspaceSqliteStore(projectsRoot, () => 75_000)
      try {
        return verifyStore.listProjectSessions({
          workspaceId,
          title: workspace.title,
          workspacePath: wsPath,
        })
      } finally {
        verifyStore.close()
      }
    }

    const wsV2 = WorkspaceId('ws-promote-v2')
    const v2Sessions = await runPromotionCase(
      'v2_titles',
      wsV2,
      [SessionId('old-project-task'), SessionId('staged-project-task')],
      new Map([
        ['staged-project-task', [
          { type: 'session/title', data: { title: 'Renamed before bind', source: { kind: 'user' } } },
          {
            type: 'project/session-bound',
            data: {
              workspaceId: String(wsV2),
              projectTitle: 'Project v2_titles',
              isPrivate: true,
              bundleRevision: 2,
              boundAt: 1100,
            },
          },
          { type: 'session/title', data: { title: 'Renamed after bind', source: { kind: 'user' } } },
        ]],
      ]),
    )
    const v2Promoted = v2Sessions.find(s => s.sessionId === SessionId('staged-project-task'))
    // v2 staged rows default conservatively to explicit title retention.
    expect(v2Promoted?.title).toBe('Kept v2 name')
    expect(v2Promoted?.isPrivate).toBe(true)

    const wsV3 = WorkspaceId('ws-promote-v3')
    const v3Sessions = await runPromotionCase(
      'v3_intent',
      wsV3,
      [SessionId('old-project-task'), SessionId('staged-project-task'), SessionId('kept-override')],
      new Map([
        ['staged-project-task', [
          { type: 'session/title', data: { title: 'Renamed before bind', source: { kind: 'user' } } },
          {
            type: 'project/session-bound',
            data: {
              workspaceId: String(wsV3),
              projectTitle: 'Project v3_intent',
              isPrivate: false,
              bundleRevision: 2,
              boundAt: 1100,
            },
          },
          { type: 'session/title', data: { title: 'Renamed after bind', source: { kind: 'user' } } },
        ]],
        ['kept-override', [
          { type: 'session/title', data: { title: 'Ignored rename', source: { kind: 'user' } } },
          {
            type: 'project/session-bound',
            data: {
              workspaceId: String(wsV3),
              projectTitle: 'Project v3_intent',
              isPrivate: true,
              bundleRevision: 2,
              boundAt: 1105,
            },
          },
        ]],
      ]),
    )
    // v3 implicit row adopts post-bind user title; explicit row retains its explicit title verbatim.
    expect(v3Sessions.find(s => s.sessionId === SessionId('staged-project-task'))?.title).toBe('Renamed after bind')
    expect(v3Sessions.find(s => s.sessionId === SessionId('kept-override'))?.title).toBe('Explicit v3 name')
  })
})
