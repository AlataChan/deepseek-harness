/**
 * Local transactional SQLite store for Project Workspaces, rooted strictly
 * under `$DSH_HOME` and keyed by durable `WorkspaceId` (never beside arbitrary
 * user folders). Enforces monotonic `PROJECT_WORKSPACE_SCHEMA_VERSION`,
 * optimistic `expectedRevision` checks, explicit local confirmation of
 * credential references, and strict private-task projection isolation.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/sqlite-store
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { credentialRef, parseCredentialKey, type CredentialAccessMode } from '@deepseek-ai/dsh-credentials'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  ProjectActivityId,
  ProjectPlanCardId,
  ProjectWorkspaceError,
  type CloudAudienceScope,
  type CreateProjectPlanCardRequest,
  type DeleteProjectPlanCardRequest,
  type MoveProjectPlanCardRequest,
  type ProjectActivityEntry,
  type ProjectBundle,
  type ProjectCredentialBinding,
  type ProjectPlanBoard,
  type ProjectPlanCard,
  type ProjectPlanPriority,
  type ProjectPlanStatus,
  type ProjectProjectionAudience,
  type ProjectSessionSummary,
  type ProjectSnapshot,
  type UpdateProjectBundleRequest,
  type UpdateProjectPlanCardRequest,
} from '@deepseek-ai/dsh-experimental-project-workspace'

/** Monotonic schema version stored in SQLite `PRAGMA user_version`. */
export const PROJECT_WORKSPACE_SCHEMA_VERSION = 4

/** Monotonic schema version for the sibling cloud continuation disclosure SQLite database. */
export const CLOUD_DISCLOSURE_SCHEMA_VERSION = 1

const VALID_STATUSES: readonly ProjectPlanStatus[] = ['todo', 'in_progress', 'review', 'done']
const VALID_PRIORITIES: readonly ProjectPlanPriority[] = ['low', 'medium', 'high']
const VALID_CREDENTIAL_MODES: readonly CredentialAccessMode[] = ['local_single_user', 'collaborative', 'cloud_project']
const VALID_AUDIENCE_SCOPES: readonly CloudAudienceScope[] = ['narrow', 'project_members', 'organization_wide']
const REQUIRED_SCHEMA_TABLES = [
  'meta',
  'project_bundle',
  'plan_cards',
  'project_activity',
  'project_sessions',
  'staged_project_sessions',
  'confirmed_credentials',
  'session_credential_scopes',
  'session_delegated_children',
  'workspace_disclosure_state',
] as const

/** Durable credential restriction and personal-taint record persisted per root session in SQLite. */
export interface PersistedSessionCredentialScope {
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly mode: CredentialAccessMode
  readonly epoch: number
  readonly transitionedToCollaboration: boolean
  readonly personalCredentialTainted: boolean
  readonly approvedCredentialRefs: readonly ProjectCredentialBinding[]
  readonly transitionReason: string | null
  readonly updatedAt: number
}

/** Durable record of a downloaded cloud vault or continuation artifact digest surviving restarts. */
export interface PersistedDownloadedCloudAsset {
  readonly canonicalPath: string
  readonly projectCode: string
  readonly relativePath: string
  readonly downloadedDigest: string
  readonly sourceAudienceScope: CloudAudienceScope
  readonly downloadedAt: number
}

/** Live workspace metadata resolved through `ctx.workspaceRegistry`. */
export interface ResolvedWorkspaceMeta {
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly workspacePath: string
}

/** Snapshot of one shared card captured at the last `PROJECT_PLAN.md` export. */
export interface ExportedCardBaseline {
  readonly revision: number
  readonly title: string
  readonly description: string
  readonly status: ProjectPlanStatus
  readonly priority: ProjectPlanPriority
}

/** Committed project session row stored in SQLite (`bundleRevision` is non-null). */
export interface CommittedProjectSessionRecord extends ProjectSessionSummary {
  readonly bundleRevision: number
}

/** Write-ahead staged project session awaiting durable session log commit. */
export interface StagedProjectSessionRecord extends CommittedProjectSessionRecord {
  /** Whether recovery should detach an uncommitted empty session on abort. */
  readonly detachOnAbort: boolean
  /**
   * Whether promotion retains `title` verbatim rather than adopting
   * session-history titles (true for explicit composer `title` overrides and
   * migrated schema v2 rows).
   */
  readonly hasExplicitTitle: boolean
}

/** Compensating rollback receipt returned by {@link ProjectWorkspaceSqliteStore.recordProjectSession}. */
export interface RecordedProjectSessionReceipt {
  readonly sessionId: SessionId
  readonly activityId: ProjectActivityId | null
  readonly previousSession: CommittedProjectSessionRecord | null
}

/** One structured card update produced during `PROJECT_PLAN.md` reconciliation. */
export interface ReconciledCardEdit {
  readonly cardId: ProjectPlanCardId
  readonly baseRevision?: number
  readonly title?: string
  readonly status?: ProjectPlanStatus
  readonly priority?: ProjectPlanPriority
  readonly description?: string
}

function safeDatabaseFilename(workspaceId: WorkspaceId): string {
  const raw = String(workspaceId).trim()
  if (raw.length === 0 || !/^[A-Za-z0-9._-]+$/.test(raw)) {
    throw new ProjectWorkspaceError('INVALID_INPUT', `invalid workspaceId "${raw}"`)
  }
  return `${raw}.sqlite`
}

function validateCredentialIdentifier(kind: 'ref' | 'key', identifier: string): string {
  try {
    return kind === 'ref' ? String(credentialRef(identifier)) : String(parseCredentialKey(identifier))
  } catch (error: unknown) {
    throw new ProjectWorkspaceError('INVALID_CREDENTIAL', String(error))
  }
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    const trimmed = item.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch (error: unknown) {
    // Corrupted JSON falls back to empty array rather than throwing on read.
    void error
    return []
  }
}

function parseJsonCredentialArray(raw: string): ProjectCredentialBinding[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: ProjectCredentialBinding[] = []
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Record<string, unknown>
      if ((rec.kind !== 'ref' && rec.kind !== 'key') || typeof rec.identifier !== 'string' || typeof rec.confirmedAt !== 'number') {
        continue
      }
      out.push({
        kind: rec.kind,
        identifier: rec.identifier,
        ...typeof rec.label === 'string' && rec.label.length > 0 ? { label: rec.label } : {},
        confirmedAt: rec.confirmedAt,
      })
    }
    return out
  } catch (error: unknown) {
    // Corrupted JSON falls back to empty list rather than crashing bundle read.
    void error
    return []
  }
}

function parseExportedCardBaselineMap(raw: string): Record<string, ExportedCardBaseline> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, ExportedCardBaseline> = {}
    for (const [cardId, value] of Object.entries(parsed)) {
      if (typeof value !== 'object' || value === null) continue
      const rec = value as Record<string, unknown>
      if (
        typeof rec.revision !== 'number'
        || typeof rec.title !== 'string'
        || typeof rec.description !== 'string'
        || typeof rec.status !== 'string'
        || typeof rec.priority !== 'string'
        || !VALID_STATUSES.includes(rec.status as ProjectPlanStatus)
        || !VALID_PRIORITIES.includes(rec.priority as ProjectPlanPriority)
      ) {
        continue
      }
      out[cardId] = {
        revision: rec.revision,
        title: rec.title,
        description: rec.description,
        status: rec.status as ProjectPlanStatus,
        priority: rec.priority as ProjectPlanPriority,
      }
    }
    return out
  } catch (error: unknown) {
    // Corrupted baseline JSON is treated as empty so reconciliation fails closed.
    void error
    return {}
  }
}

/**
 * Owns per-`WorkspaceId` SQLite databases under `projectsRoot`.
 * One source of truth shared by UI RPCs and model-facing Plan tools.
 */
export class ProjectWorkspaceSqliteStore {
  private readonly databases = new Map<string, DatabaseSync>()
  private disclosureDb: DatabaseSync | undefined
  private clock: () => number

  /**
   * @param projectsRoot - Absolute directory under `$DSH_HOME` for per-workspace `.sqlite` files.
   * @param clock - Optional millisecond clock override for deterministic tests.
   */
  constructor(
    private readonly projectsRoot: string,
    clock: () => number = Date.now,
  ) {
    this.clock = clock
  }

  /**
   * Return the absolute SQLite file path for a workspace id.
   * @param workspaceId - Registered workspace identity.
   * @returns Absolute `.sqlite` path inside `projectsRoot`.
   */
  databasePathFor(workspaceId: WorkspaceId): string {
    return join(this.projectsRoot, safeDatabaseFilename(workspaceId))
  }

  /**
   * Return whether a workspace already has an open or on-disk SQLite database.
   * @param workspaceId - Registered workspace identity.
   * @returns True when the workspace database exists.
   */
  hasWorkspaceDatabase(workspaceId: WorkspaceId): boolean {
    const key = String(workspaceId)
    return this.databases.has(key) || existsSync(this.databasePathFor(workspaceId))
  }

  /**
   * Return the absolute SQLite path storing durable downloaded cloud-asset disclosure history.
   * @returns Absolute `.sqlite` path inside `projectsRoot/_meta`.
   */
  disclosureDatabasePath(): string {
    return join(this.projectsRoot, '_meta', 'cloud-disclosure.sqlite')
  }

  /** Close every open SQLite database cleanly. */
  close(): void {
    for (const db of this.databases.values()) {
      db.close()
    }
    this.databases.clear()
    if (this.disclosureDb !== undefined) {
      this.disclosureDb.close()
      this.disclosureDb = undefined
    }
  }

  private static assertSupportedSchemaVersion(dbPath: string, version: number): void {
    if (
      version !== 0
      && version !== 1
      && version !== 2
      && version !== 3
      && version !== PROJECT_WORKSPACE_SCHEMA_VERSION
    ) {
      throw new ProjectWorkspaceError(
        'SCHEMA_INCOMPATIBLE',
        `project workspace database "${dbPath}" has schema version ${version}; expected ${PROJECT_WORKSPACE_SCHEMA_VERSION}`,
      )
    }
  }

  private isInitializedCurrentSchema(db: DatabaseSync, workspaceKey: string): boolean {
    const tables = db.prepare(
      'SELECT name FROM sqlite_master WHERE type = \'table\'',
    ).all() as Array<{ readonly name: string }>
    const tableNames = new Set(tables.map(row => row.name))
    if (!REQUIRED_SCHEMA_TABLES.every(name => tableNames.has(name))) return false
    const stagedCols = db.prepare('PRAGMA table_info(staged_project_sessions)').all() as Array<{ readonly name: string }>
    if (!stagedCols.some(col => col.name === 'has_explicit_title')) return false
    const metaRow = db.prepare(
      'SELECT 1 FROM meta WHERE key = \'schema_version\' AND value = ?',
    ).get(String(PROJECT_WORKSPACE_SCHEMA_VERSION))
    if (metaRow === undefined) return false
    const bundleRow = db.prepare(
      'SELECT 1 FROM project_bundle WHERE workspace_id = ?',
    ).get(workspaceKey)
    return bundleRow !== undefined
  }

  /**
   * Ensure the workspace's SQLite database exists, runs any monotonic in-place
   * upgrade up to `PROJECT_WORKSPACE_SCHEMA_VERSION`, fails closed on future
   * schema versions, and contains an initialized `project_bundle` row.
   */
  private openDb(meta: ResolvedWorkspaceMeta): DatabaseSync {
    const key = String(meta.workspaceId)
    const existing = this.databases.get(key)
    if (existing !== undefined) return existing

    mkdirSync(this.projectsRoot, { recursive: true, mode: 0o700 })
    const dbPath = this.databasePathFor(meta.workspaceId)
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('PRAGMA foreign_keys = ON')
      const initialVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      ProjectWorkspaceSqliteStore.assertSupportedSchemaVersion(dbPath, initialVersion)

      if (initialVersion === PROJECT_WORKSPACE_SCHEMA_VERSION && this.isInitializedCurrentSchema(db, key)) {
        this.databases.set(key, db)
        return db
      }

      const journalRow = db.prepare('PRAGMA journal_mode').get() as { readonly journal_mode: string }
      if (journalRow.journal_mode.toLowerCase() !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL')
      }

      this.runTransaction(db, () => {
        const onDisk = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
        ProjectWorkspaceSqliteStore.assertSupportedSchemaVersion(dbPath, onDisk)
        if (onDisk === PROJECT_WORKSPACE_SCHEMA_VERSION && this.isInitializedCurrentSchema(db, key)) {
          return
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS project_bundle (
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
          CREATE TABLE IF NOT EXISTS plan_cards (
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
          CREATE TABLE IF NOT EXISTS project_activity (
            activity_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            summary TEXT NOT NULL,
            actor TEXT NOT NULL,
            entity_id TEXT,
            is_private INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS project_sessions (
            session_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            title TEXT NOT NULL,
            is_private INTEGER NOT NULL,
            bundle_revision INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS staged_project_sessions (
            session_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            title TEXT NOT NULL,
            is_private INTEGER NOT NULL,
            bundle_revision INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            detach_on_abort INTEGER NOT NULL DEFAULT 0,
            has_explicit_title INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE IF NOT EXISTS confirmed_credentials (
            workspace_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            identifier TEXT NOT NULL,
            label TEXT,
            confirmed_at INTEGER NOT NULL,
            PRIMARY KEY (workspace_id, kind, identifier)
          );
          CREATE TABLE IF NOT EXISTS session_credential_scopes (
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
          CREATE TABLE IF NOT EXISTS session_delegated_children (
            child_session_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            root_session_id TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS workspace_disclosure_state (
            workspace_id TEXT PRIMARY KEY,
            personal_credential_tainted INTEGER NOT NULL DEFAULT 0,
            tainted_at INTEGER,
            updated_at INTEGER NOT NULL
          );
        `)
        const stagedCols = db.prepare('PRAGMA table_info(staged_project_sessions)').all() as Array<{ readonly name: string }>
        const addedExplicitTitleCol = !stagedCols.some(col => col.name === 'has_explicit_title')
        if (addedExplicitTitleCol) {
          db.exec('ALTER TABLE staged_project_sessions ADD COLUMN has_explicit_title INTEGER NOT NULL DEFAULT 0')
        }
        if (onDisk === 2 && addedExplicitTitleCol) {
          // Schema v2 staged-title databases omitted explicit-title intent on staged rows;
          // mark preexisting v2 rows to retain their staged title verbatim on promotion.
          // Schema v2 disclosure-scope databases had no staged_project_sessions table (so
          // CREATE TABLE created it empty with `has_explicit_title` already present), and
          // schema v3 databases already recorded exact explicit/implicit intent.
          db.exec('UPDATE staged_project_sessions SET has_explicit_title = 1')
        }
        if (onDisk < PROJECT_WORKSPACE_SCHEMA_VERSION) {
          db.exec(`PRAGMA user_version = ${PROJECT_WORKSPACE_SCHEMA_VERSION}`)
        }
        const now = this.clock()
        db.prepare(`
          INSERT OR IGNORE INTO project_bundle (
            workspace_id, revision, board_revision, instructions,
            knowledge_library_ids_json, standing_team_id, skill_names_json,
            credential_refs_json, plan_export_enabled, plan_export_digest,
            plan_export_revision, plan_export_cards_json, updated_at
          ) VALUES (?, 0, 0, '', '[]', NULL, '[]', '[]', 0, NULL, 0, '{}', ?)
        `).run(key, now)
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (\'schema_version\', ?)').run(
          String(PROJECT_WORKSPACE_SCHEMA_VERSION),
        )
      })
      this.databases.set(key, db)
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  private openDisclosureDb(): DatabaseSync {
    if (this.disclosureDb !== undefined) return this.disclosureDb
    const metaDir = join(this.projectsRoot, '_meta')
    mkdirSync(metaDir, { recursive: true, mode: 0o700 })
    const dbPath = this.disclosureDatabasePath()
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA busy_timeout = 5000')
      const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number }
      const onDisk = versionRow.user_version
      if (onDisk < 0 || onDisk > CLOUD_DISCLOSURE_SCHEMA_VERSION) {
        throw new ProjectWorkspaceError(
          'SCHEMA_INCOMPATIBLE',
          `cloud disclosure database "${dbPath}" has schema version ${onDisk}; expected <= ${CLOUD_DISCLOSURE_SCHEMA_VERSION}`,
        )
      }
      if (onDisk === 0) {
        this.runTransaction(db, () => {
          db.exec(`
            CREATE TABLE IF NOT EXISTS downloaded_cloud_assets (
              canonical_path TEXT PRIMARY KEY,
              project_code TEXT NOT NULL,
              relative_path TEXT NOT NULL,
              downloaded_digest TEXT NOT NULL,
              source_audience_scope TEXT NOT NULL,
              downloaded_at INTEGER NOT NULL
            );
          `)
          db.exec(`PRAGMA user_version = ${CLOUD_DISCLOSURE_SCHEMA_VERSION}`)
        })
      }
      this.disclosureDb = db
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  private runTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
      throw error
    }
  }

  /**
   * Verify that this workspace's SQLite database can acquire an immediate write
   * transaction without modifying any rows. Used as a fail-fast guard before
   * creating new persisted session files so lock contention or read-only
   * databases reject cleanly with zero orphaned session state.
   * @param meta - Live resolved workspace metadata.
   */
  assertWritable(meta: ResolvedWorkspaceMeta): void {
    const db = this.openDb(meta)
    this.runTransaction(db, () => {})
  }

  /**
   * Read the current declarative bundle for a registered workspace.
   * @param meta - Live resolved workspace metadata.
   * @returns Current {@link ProjectBundle}.
   */
  getBundle(meta: ResolvedWorkspaceMeta): ProjectBundle {
    const db = this.openDb(meta)
    const row = db.prepare('SELECT * FROM project_bundle WHERE workspace_id = ?').get(String(meta.workspaceId)) as Record<string, unknown>
    return this.rowToBundle(meta, row)
  }

  /**
   * Record explicit local-user confirmation for a `CredentialRef` or `CredentialKey`.
   * @param meta - Live resolved workspace metadata.
   * @param input - Credential reference metadata (never a secret value).
   * @returns Confirmed {@link ProjectCredentialBinding}.
   */
  confirmCredentialBinding(
    meta: ResolvedWorkspaceMeta,
    input: { readonly kind: 'ref' | 'key'; readonly identifier: string; readonly label?: string },
  ): ProjectCredentialBinding {
    const normalizedId = validateCredentialIdentifier(input.kind, input.identifier)
    const db = this.openDb(meta)
    const now = this.clock()
    return this.runTransaction(db, () => {
      db.prepare(`
        INSERT OR REPLACE INTO confirmed_credentials (workspace_id, kind, identifier, label, confirmed_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(String(meta.workspaceId), input.kind, normalizedId, input.label ?? null, now)
      this.insertActivity(db, meta.workspaceId, {
        kind: 'credential_confirmed',
        summary: `Confirmed credential reference ${input.kind}:${normalizedId}`,
        actor: 'local-owner',
        entityId: `${input.kind}:${normalizedId}`,
        isPrivate: true,
        createdAt: now,
      })
      return {
        kind: input.kind,
        identifier: normalizedId,
        ...input.label !== undefined && input.label.trim().length > 0 ? { label: input.label.trim() } : {},
        confirmedAt: now,
      }
    })
  }

  /**
   * Update the project bundle transactionally under optimistic `expectedRevision`.
   * Rejects any local credential reference lacking explicit local confirmation.
   * @param meta - Live resolved workspace metadata.
   * @param request - Bundle mutations and expected revision.
   * @returns Updated {@link ProjectBundle}.
   */
  updateBundle(meta: ResolvedWorkspaceMeta, request: UpdateProjectBundleRequest): ProjectBundle {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    return this.runTransaction(db, () => {
      const currentRow = db.prepare('SELECT * FROM project_bundle WHERE workspace_id = ?').get(key) as Record<string, unknown>
      const actualRevision = Number(currentRow.revision)
      if (actualRevision !== request.expectedRevision) {
        throw new ProjectWorkspaceError(
          'REVISION_CONFLICT',
          `project bundle revision conflict: expected ${request.expectedRevision}, actual ${actualRevision}`,
          { expectedRevision: request.expectedRevision, actualRevision },
        )
      }
      const current = this.rowToBundle(meta, currentRow)
      const instructions = request.instructions !== undefined ? request.instructions : current.instructions
      const knowledgeLibraryIds = request.knowledgeLibraryIds !== undefined
        ? dedupeStrings(request.knowledgeLibraryIds)
        : [...current.knowledgeLibraryIds]
      const standingTeamId = request.standingTeamId !== undefined
        ? (request.standingTeamId === null || request.standingTeamId.trim().length === 0 ? null : request.standingTeamId.trim())
        : current.standingTeamId
      const skillNames = request.skillNames !== undefined
        ? dedupeStrings(request.skillNames)
        : [...current.skillNames]
      const planExportEnabled = request.planExportEnabled !== undefined
        ? request.planExportEnabled
        : current.planExportEnabled

      let credentialRefs: ProjectCredentialBinding[] = [...current.credentialRefs]
      if (request.credentialRefs !== undefined) {
        const nextCreds: ProjectCredentialBinding[] = []
        const seenCreds = new Set<string>()
        for (const item of request.credentialRefs) {
          const normalizedId = validateCredentialIdentifier(item.kind, item.identifier)
          const dedupeKey = `${item.kind}:${normalizedId}`
          if (seenCreds.has(dedupeKey)) continue
          seenCreds.add(dedupeKey)
          const confirmedRow = db.prepare(`
            SELECT confirmed_at, label FROM confirmed_credentials
            WHERE workspace_id = ? AND kind = ? AND identifier = ?
          `).get(key, item.kind, normalizedId) as { confirmed_at?: number; label?: string | null } | undefined
          if (confirmedRow === undefined) {
            if (item.confirmLocalUser !== true) {
              throw new ProjectWorkspaceError(
                'UNAPPROVED_CREDENTIAL',
                `credential ${item.kind} "${normalizedId}" requires explicit local user confirmation before binding to project configuration`,
              )
            }
            db.prepare(`
              INSERT OR REPLACE INTO confirmed_credentials (workspace_id, kind, identifier, label, confirmed_at)
              VALUES (?, ?, ?, ?, ?)
            `).run(key, item.kind, normalizedId, item.label ?? null, now)
          }
          const confirmedAt = confirmedRow?.confirmed_at ?? now
          const label = item.label?.trim() || confirmedRow?.label || undefined
          nextCreds.push({
            kind: item.kind,
            identifier: normalizedId,
            ...label !== undefined ? { label } : {},
            confirmedAt,
          })
        }
        credentialRefs = nextCreds
      }

      const nextRevision = actualRevision + 1
      db.prepare(`
        UPDATE project_bundle
        SET revision = ?,
            instructions = ?,
            knowledge_library_ids_json = ?,
            standing_team_id = ?,
            skill_names_json = ?,
            credential_refs_json = ?,
            plan_export_enabled = ?,
            updated_at = ?
        WHERE workspace_id = ?
      `).run(
        nextRevision,
        instructions,
        JSON.stringify(knowledgeLibraryIds),
        standingTeamId,
        JSON.stringify(skillNames),
        JSON.stringify(credentialRefs),
        planExportEnabled ? 1 : 0,
        now,
        key,
      )
      this.insertActivity(db, meta.workspaceId, {
        kind: 'bundle_updated',
        summary: `Updated project configuration (rev ${nextRevision})`,
        actor: 'local-owner',
        isPrivate: false,
        createdAt: now,
      })
      const updatedRow = db.prepare('SELECT * FROM project_bundle WHERE workspace_id = ?').get(key) as Record<string, unknown>
      return this.rowToBundle(meta, updatedRow)
    })
  }

  /**
   * Build a sanitized project snapshot that strictly excludes credentials,
   * permission grants, and private cards/session links.
   * @param meta - Live resolved workspace metadata.
   * @returns Sanitized {@link ProjectSnapshot}.
   */
  exportSnapshot(meta: ResolvedWorkspaceMeta): ProjectSnapshot {
    const bundle = this.getBundle(meta)
    const sharedPlan = this.queryPlan(meta, 'shared')
    return {
      workspaceId: bundle.workspaceId,
      title: bundle.title,
      revision: bundle.revision,
      instructions: bundle.instructions,
      knowledgeLibraryIds: [...bundle.knowledgeLibraryIds],
      standingTeamId: bundle.standingTeamId,
      skillNames: [...bundle.skillNames],
      planCards: sharedPlan.cards,
    }
  }

  /**
   * Query the Plan board for `audience`. Under `'shared'`, private cards are
   * omitted and links to private sessions are stripped so private task titles
   * and links never leak.
   * @param meta - Live resolved workspace metadata.
   * @param audience - Target audience (`'shared'` or `'local-owner'`).
   * @param statusFilter - Optional status column filter.
   * @returns Transactional {@link ProjectPlanBoard}.
   */
  queryPlan(
    meta: ResolvedWorkspaceMeta,
    audience: ProjectProjectionAudience = 'local-owner',
    statusFilter?: ProjectPlanStatus,
  ): ProjectPlanBoard {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const bundleRow = db.prepare(`
      SELECT board_revision, plan_export_enabled, plan_export_digest, plan_export_revision
      FROM project_bundle WHERE workspace_id = ?
    `).get(key) as Record<string, unknown>

    const sessionRows = db.prepare('SELECT session_id, title, is_private FROM project_sessions WHERE workspace_id = ?').all(key) as Array<Record<string, unknown>>
    const sessionsById = new Map<string, { title: string; isPrivate: boolean }>()
    for (const s of sessionRows) {
      sessionsById.set(String(s.session_id), { title: String(s.title), isPrivate: Number(s.is_private) === 1 })
    }

    const cardRows = statusFilter !== undefined
      ? db.prepare(`
          SELECT * FROM plan_cards WHERE workspace_id = ? AND status = ?
          ORDER BY position ASC, created_at ASC, card_id ASC
        `).all(key, statusFilter) as Array<Record<string, unknown>>
      : db.prepare(`
          SELECT * FROM plan_cards WHERE workspace_id = ?
          ORDER BY position ASC, created_at ASC, card_id ASC
        `).all(key) as Array<Record<string, unknown>>

    const cards: ProjectPlanCard[] = []
    for (const row of cardRows) {
      const card = this.rowToCard(meta.workspaceId, row, sessionsById, audience)
      if (audience === 'shared' && card.isPrivate) continue
      cards.push(card)
    }

    return {
      workspaceId: meta.workspaceId,
      boardRevision: Number(bundleRow.board_revision),
      audience,
      cards,
      planExportEnabled: Number(bundleRow.plan_export_enabled) === 1,
      planExportDigest: typeof bundleRow.plan_export_digest === 'string' ? bundleRow.plan_export_digest : null,
      planExportRevision: Number(bundleRow.plan_export_revision),
    }
  }

  /**
   * Create one transactional Plan card under optimistic `expectedRevision`.
   * @param meta - Live resolved workspace metadata.
   * @param request - Card fields and expected board revision.
   * @returns Created card and incremented board revision.
   */
  createPlanCard(
    meta: ResolvedWorkspaceMeta,
    request: CreateProjectPlanCardRequest,
  ): { readonly card: ProjectPlanCard; readonly boardRevision: number } {
    const title = request.title.trim()
    if (title.length === 0) {
      throw new ProjectWorkspaceError('INVALID_INPUT', 'plan card title must be non-empty')
    }
    const status = request.status ?? 'todo'
    if (!VALID_STATUSES.includes(status)) {
      throw new ProjectWorkspaceError('INVALID_INPUT', `invalid plan card status "${status}"`)
    }
    const priority = request.priority ?? 'medium'
    if (!VALID_PRIORITIES.includes(priority)) {
      throw new ProjectWorkspaceError('INVALID_INPUT', `invalid plan card priority "${priority}"`)
    }
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    return this.runTransaction(db, () => {
      const actualBoardRev = this.readBoardRevision(db, key)
      if (actualBoardRev !== request.expectedRevision) {
        throw new ProjectWorkspaceError(
          'REVISION_CONFLICT',
          `plan board revision conflict: expected ${request.expectedRevision}, actual ${actualBoardRev}`,
          { expectedRevision: request.expectedRevision, actualRevision: actualBoardRev },
        )
      }
      const posRow = db.prepare('SELECT COALESCE(MAX(position), -1) AS max_pos FROM plan_cards WHERE workspace_id = ? AND status = ?').get(key, status) as { max_pos: number }
      const position = posRow.max_pos + 1
      const cardId = ProjectPlanCardId(`card-${randomUUID()}`)
      const isPrivate = request.isPrivate === true
      db.prepare(`
        INSERT INTO plan_cards (
          card_id, workspace_id, revision, title, description, status, priority,
          position, assignee_kind, assignee_id, assignee_label, linked_session_id,
          is_private, created_at, updated_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cardId,
        key,
        title,
        request.description ?? '',
        status,
        priority,
        position,
        request.assigneeKind ?? 'unassigned',
        request.assigneeId ?? null,
        request.assigneeLabel ?? null,
        request.linkedSessionId ?? null,
        isPrivate ? 1 : 0,
        now,
        now,
      )
      const nextBoardRev = actualBoardRev + 1
      db.prepare('UPDATE project_bundle SET board_revision = ?, updated_at = ? WHERE workspace_id = ?').run(nextBoardRev, now, key)
      this.insertActivity(db, meta.workspaceId, {
        kind: 'plan_card_created',
        summary: isPrivate ? 'Created private plan card' : `Created plan card "${title}"`,
        actor: request.actor ?? 'local-owner',
        entityId: cardId,
        isPrivate,
        createdAt: now,
      })
      return { card: this.readCardById(db, meta.workspaceId, cardId), boardRevision: nextBoardRev }
    })
  }

  /**
   * Update one Plan card transactionally under optimistic `expectedRevision`
   * (checked against the card's current revision).
   * @param meta - Live resolved workspace metadata.
   * @param request - Card mutations and expected card revision.
   * @returns Updated card and board revision.
   */
  updatePlanCard(
    meta: ResolvedWorkspaceMeta,
    request: UpdateProjectPlanCardRequest,
  ): { readonly card: ProjectPlanCard; readonly boardRevision: number } {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    return this.runTransaction(db, () => {
      const existingRow = db.prepare('SELECT * FROM plan_cards WHERE workspace_id = ? AND card_id = ?').get(key, request.cardId) as Record<string, unknown> | undefined
      if (existingRow === undefined) {
        throw new ProjectWorkspaceError('CARD_NOT_FOUND', `plan card "${request.cardId}" not found`)
      }
      const actualCardRev = Number(existingRow.revision)
      if (actualCardRev !== request.expectedRevision) {
        throw new ProjectWorkspaceError(
          'REVISION_CONFLICT',
          `plan card "${request.cardId}" revision conflict: expected ${request.expectedRevision}, actual ${actualCardRev}`,
          { expectedRevision: request.expectedRevision, actualRevision: actualCardRev },
        )
      }
      const nextTitle = request.title !== undefined ? request.title.trim() : String(existingRow.title)
      if (nextTitle.length === 0) {
        throw new ProjectWorkspaceError('INVALID_INPUT', 'plan card title must be non-empty')
      }
      const nextStatus = request.status ?? (existingRow.status as ProjectPlanStatus)
      if (!VALID_STATUSES.includes(nextStatus)) {
        throw new ProjectWorkspaceError('INVALID_INPUT', `invalid plan card status "${nextStatus}"`)
      }
      const nextPriority = request.priority ?? (existingRow.priority as ProjectPlanPriority)
      if (!VALID_PRIORITIES.includes(nextPriority)) {
        throw new ProjectWorkspaceError('INVALID_INPUT', `invalid plan card priority "${nextPriority}"`)
      }
      const nextDescription = request.description !== undefined ? request.description : String(existingRow.description)
      const nextAssigneeKind = request.assigneeKind ?? (existingRow.assignee_kind as 'unassigned' | 'member' | 'team')
      const nextAssigneeId = request.assigneeId !== undefined ? request.assigneeId : (existingRow.assignee_id as string | null)
      const nextAssigneeLabel = request.assigneeLabel !== undefined ? request.assigneeLabel : (existingRow.assignee_label as string | null)
      const nextLinkedSessionId = request.linkedSessionId !== undefined
        ? request.linkedSessionId
        : (existingRow.linked_session_id as string | null)
      const nextPrivate = request.isPrivate !== undefined ? request.isPrivate : Number(existingRow.is_private) === 1
      const nextCardRev = actualCardRev + 1
      const nextBoardRev = this.readBoardRevision(db, key) + 1

      db.prepare(`
        UPDATE plan_cards
        SET revision = ?, title = ?, description = ?, status = ?, priority = ?,
            assignee_kind = ?, assignee_id = ?, assignee_label = ?,
            linked_session_id = ?, is_private = ?, updated_at = ?
        WHERE workspace_id = ? AND card_id = ?
      `).run(
        nextCardRev,
        nextTitle,
        nextDescription,
        nextStatus,
        nextPriority,
        nextAssigneeKind,
        nextAssigneeId,
        nextAssigneeLabel,
        nextLinkedSessionId,
        nextPrivate ? 1 : 0,
        now,
        key,
        request.cardId,
      )
      db.prepare('UPDATE project_bundle SET board_revision = ?, updated_at = ? WHERE workspace_id = ?').run(nextBoardRev, now, key)
      if (nextPrivate) {
        db.prepare('UPDATE project_activity SET is_private = 1 WHERE workspace_id = ? AND entity_id = ?').run(key, request.cardId)
      }
      this.insertActivity(db, meta.workspaceId, {
        kind: 'plan_card_updated',
        summary: nextPrivate ? 'Updated private plan card' : `Updated plan card "${nextTitle}"`,
        actor: request.actor ?? 'local-owner',
        entityId: request.cardId,
        isPrivate: nextPrivate,
        createdAt: now,
      })
      return { card: this.readCardById(db, meta.workspaceId, request.cardId), boardRevision: nextBoardRev }
    })
  }

  /**
   * Move one Plan card to a target status column and position under optimistic
   * `expectedRevision` (checked against board revision).
   * @param meta - Live resolved workspace metadata.
   * @param request - Move parameters and expected board revision.
   * @returns Moved card and updated board revision.
   */
  movePlanCard(
    meta: ResolvedWorkspaceMeta,
    request: MoveProjectPlanCardRequest,
  ): { readonly card: ProjectPlanCard; readonly boardRevision: number } {
    if (!VALID_STATUSES.includes(request.status)) {
      throw new ProjectWorkspaceError('INVALID_INPUT', `invalid plan card status "${request.status}"`)
    }
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    return this.runTransaction(db, () => {
      const actualBoardRev = this.readBoardRevision(db, key)
      if (actualBoardRev !== request.expectedRevision) {
        throw new ProjectWorkspaceError(
          'REVISION_CONFLICT',
          `plan board revision conflict: expected ${request.expectedRevision}, actual ${actualBoardRev}`,
          { expectedRevision: request.expectedRevision, actualRevision: actualBoardRev },
        )
      }
      const existingRow = db.prepare('SELECT * FROM plan_cards WHERE workspace_id = ? AND card_id = ?').get(key, request.cardId) as Record<string, unknown> | undefined
      if (existingRow === undefined) {
        throw new ProjectWorkspaceError('CARD_NOT_FOUND', `plan card "${request.cardId}" not found`)
      }
      const siblings = db.prepare(`
        SELECT card_id FROM plan_cards
        WHERE workspace_id = ? AND status = ? AND card_id != ?
        ORDER BY position ASC, created_at ASC, card_id ASC
      `).all(key, request.status, request.cardId) as Array<{ card_id: string }>
      const targetIndex = request.position === undefined
        ? siblings.length
        : Math.max(0, Math.min(request.position, siblings.length))
      const orderedIds = siblings.map(s => s.card_id)
      orderedIds.splice(targetIndex, 0, request.cardId)
      const nextCardRev = Number(existingRow.revision) + 1
      db.prepare('UPDATE plan_cards SET status = ?, revision = ?, updated_at = ? WHERE workspace_id = ? AND card_id = ?')
        .run(request.status, nextCardRev, now, key, request.cardId)
      const updatePos = db.prepare('UPDATE plan_cards SET position = ? WHERE workspace_id = ? AND card_id = ?')
      orderedIds.forEach((id, index) => { updatePos.run(index, key, id) })
      const nextBoardRev = actualBoardRev + 1
      db.prepare('UPDATE project_bundle SET board_revision = ?, updated_at = ? WHERE workspace_id = ?').run(nextBoardRev, now, key)
      const isPrivate = existingRow.is_private === 1
      this.insertActivity(db, meta.workspaceId, {
        kind: 'plan_card_moved',
        summary: isPrivate ? 'Moved private plan card' : `Moved "${String(existingRow.title)}" to ${request.status}`,
        actor: request.actor ?? 'local-owner',
        entityId: request.cardId,
        isPrivate,
        createdAt: now,
      })
      return { card: this.readCardById(db, meta.workspaceId, request.cardId), boardRevision: nextBoardRev }
    })
  }

  /**
   * Delete one Plan card transactionally under optimistic `expectedRevision`
   * (checked against board revision).
   * @param meta - Live resolved workspace metadata.
   * @param request - Target card id and expected board revision.
   * @returns Updated board revision.
   */
  deletePlanCard(
    meta: ResolvedWorkspaceMeta,
    request: DeleteProjectPlanCardRequest,
  ): { readonly boardRevision: number } {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    return this.runTransaction(db, () => {
      const actualBoardRev = this.readBoardRevision(db, key)
      if (actualBoardRev !== request.expectedRevision) {
        throw new ProjectWorkspaceError(
          'REVISION_CONFLICT',
          `plan board revision conflict: expected ${request.expectedRevision}, actual ${actualBoardRev}`,
          { expectedRevision: request.expectedRevision, actualRevision: actualBoardRev },
        )
      }
      const existingRow = db.prepare('SELECT title, is_private FROM plan_cards WHERE workspace_id = ? AND card_id = ?').get(key, request.cardId) as { title: string; is_private: number } | undefined
      if (existingRow === undefined) {
        throw new ProjectWorkspaceError('CARD_NOT_FOUND', `plan card "${request.cardId}" not found`)
      }
      db.prepare('DELETE FROM plan_cards WHERE workspace_id = ? AND card_id = ?').run(key, request.cardId)
      const nextBoardRev = actualBoardRev + 1
      db.prepare('UPDATE project_bundle SET board_revision = ?, updated_at = ? WHERE workspace_id = ?').run(nextBoardRev, now, key)
      const isPrivate = existingRow.is_private === 1
      this.insertActivity(db, meta.workspaceId, {
        kind: 'plan_card_deleted',
        summary: isPrivate ? 'Deleted private plan card' : `Deleted plan card "${existingRow.title}"`,
        actor: request.actor ?? 'local-owner',
        entityId: request.cardId,
        isPrivate,
        createdAt: now,
      })
      return { boardRevision: nextBoardRev }
    })
  }

  /**
   * Apply structured external edits parsed from `PROJECT_PLAN.md` using a
   * transactional 3-way merge against the last exported card baselines.
   * Non-overlapping SQLite edits on untouched cards are preserved, while
   * overlapping concurrent edits, deleted/reclassified cards, unknown cards, or
   * external removals reject atomically with `REVISION_CONFLICT`.
   * @param meta - Live resolved workspace metadata.
   * @param edits - Structured card edits parsed from Markdown.
   * @returns Updated card ids and resulting board revision.
   */
  reconcilePlanCardEdits(
    meta: ResolvedWorkspaceMeta,
    edits: readonly ReconciledCardEdit[],
  ): { readonly updatedCardIds: readonly ProjectPlanCardId[]; readonly boardRevision: number } {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    return this.runTransaction(db, () => {
      const bundleRow = db.prepare(`
        SELECT board_revision, plan_export_digest, plan_export_cards_json
        FROM project_bundle WHERE workspace_id = ?
      `).get(key) as Record<string, unknown>
      let boardRev = Number(bundleRow.board_revision)
      if (typeof bundleRow.plan_export_digest !== 'string') {
        throw new ProjectWorkspaceError(
          'REVISION_CONFLICT',
          'cannot reconcile PROJECT_PLAN.md without a prior exported baseline; use explicit overwrite mode instead',
          { actualRevision: boardRev },
        )
      }
      const baselineMap = parseExportedCardBaselineMap(String(bundleRow.plan_export_cards_json))
      const currentRows = db.prepare('SELECT * FROM plan_cards WHERE workspace_id = ?').all(key) as Array<Record<string, unknown>>
      const rowsById = new Map<string, Record<string, unknown>>()
      for (const row of currentRows) {
        rowsById.set(String(row.card_id), row)
      }

      const seenEditIds = new Set<string>()
      const conflicts: string[] = []
      const pendingUpdates: Array<{
        readonly cardId: ProjectPlanCardId
        readonly title: string
        readonly description: string
        readonly status: ProjectPlanStatus
        readonly priority: ProjectPlanPriority
      }> = []

      for (const edit of edits) {
        seenEditIds.add(edit.cardId)
        const base = baselineMap[edit.cardId]
        const dbRow = rowsById.get(edit.cardId)
        if (base === undefined) {
          conflicts.push(`${edit.cardId}:not-in-export-baseline`)
          continue
        }
        if (edit.baseRevision !== undefined && edit.baseRevision !== base.revision) {
          conflicts.push(`${edit.cardId}:stale-file-revision`)
          continue
        }
        const editTitle = edit.title !== undefined ? edit.title.trim() : base.title
        if (editTitle.length === 0) {
          conflicts.push(`${edit.cardId}:empty-title`)
          continue
        }
        const editStatus = edit.status ?? base.status
        if (!VALID_STATUSES.includes(editStatus)) {
          conflicts.push(`${edit.cardId}:invalid-status`)
          continue
        }
        const editPriority = edit.priority ?? base.priority
        if (!VALID_PRIORITIES.includes(editPriority)) {
          conflicts.push(`${edit.cardId}:invalid-priority`)
          continue
        }
        const editDescription = edit.description !== undefined
          ? edit.description.replaceAll('\r\n', '\n')
          : base.description
        const fileChanged = editTitle !== base.title
          || editStatus !== base.status
          || editPriority !== base.priority
          || editDescription !== base.description
        if (!fileChanged) continue

        if (dbRow === undefined) {
          conflicts.push(`${edit.cardId}:deleted-in-store`)
          continue
        }
        if (Number(dbRow.is_private) === 1) {
          conflicts.push(`${edit.cardId}:reclassified-private`)
          continue
        }
        if (Number(dbRow.revision) !== base.revision) {
          conflicts.push(`${edit.cardId}:concurrent-edit`)
          continue
        }
        pendingUpdates.push({
          cardId: edit.cardId,
          title: editTitle,
          description: editDescription,
          status: editStatus,
          priority: editPriority,
        })
      }

      for (const cardId of Object.keys(baselineMap)) {
        if (seenEditIds.has(cardId)) continue
        const dbRow = rowsById.get(cardId)
        if (dbRow !== undefined && Number(dbRow.is_private) === 0) {
          conflicts.push(`${cardId}:removed-in-file`)
        }
      }

      if (conflicts.length > 0) {
        throw new ProjectWorkspaceError(
          'REVISION_CONFLICT',
          `PROJECT_PLAN.md reconciliation conflict (${conflicts.join(', ')})`,
          { actualRevision: boardRev },
        )
      }

      const updatedCardIds: ProjectPlanCardId[] = []
      for (const update of pendingUpdates) {
        db.prepare(`
          UPDATE plan_cards
          SET revision = revision + 1, title = ?, description = ?, status = ?, priority = ?, updated_at = ?
          WHERE workspace_id = ? AND card_id = ?
        `).run(update.title, update.description, update.status, update.priority, now, key, update.cardId)
        updatedCardIds.push(update.cardId)
      }
      if (updatedCardIds.length > 0) {
        boardRev += 1
        db.prepare('UPDATE project_bundle SET board_revision = ?, updated_at = ? WHERE workspace_id = ?').run(boardRev, now, key)
        this.insertActivity(db, meta.workspaceId, {
          kind: 'plan_reconciled',
          summary: `Reconciled ${updatedCardIds.length} external edit(s) from PROJECT_PLAN.md`,
          actor: 'local-owner',
          isPrivate: false,
          createdAt: now,
        })
      }
      return { updatedCardIds, boardRevision: boardRev }
    })
  }

  /**
   * Record the latest exported `PROJECT_PLAN.md` content digest, board
   * revision, and per-card baselines for future 3-way reconciliation.
   * @param meta - Live resolved workspace metadata.
   * @param digest - SHA-256 digest of the written file.
   * @param boardRevision - Board revision exported.
   * @param reconciled - Whether reconciliation ran during this export.
   * @param exportedCards - Shared card snapshots written into the file.
   */
  recordPlanExport(
    meta: ResolvedWorkspaceMeta,
    digest: string,
    boardRevision: number,
    reconciled: boolean,
    exportedCards: Readonly<Record<string, ExportedCardBaseline>> = {},
  ): void {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    this.runTransaction(db, () => {
      db.prepare(`
        UPDATE project_bundle
        SET plan_export_digest = ?, plan_export_revision = ?, plan_export_cards_json = ?, updated_at = ?
        WHERE workspace_id = ?
      `).run(digest, boardRevision, JSON.stringify(exportedCards), now, key)
      this.insertActivity(db, meta.workspaceId, {
        kind: reconciled ? 'plan_reconciled' : 'plan_exported',
        summary: reconciled
          ? `Reconciled and exported PROJECT_PLAN.md (board rev ${boardRevision})`
          : `Exported PROJECT_PLAN.md (board rev ${boardRevision})`,
        actor: 'local-owner',
        isPrivate: false,
        createdAt: now,
      })
    })
  }

  /**
   * Stage a pending project session registration before durable session commit.
   * Staged rows are never visible in `project_sessions` or `project_activity`
   * until promoted by {@link commitStagedProjectSession}.
   * @param meta - Live resolved workspace metadata.
   * @param record - Staged session summary metadata.
   */
  stageProjectSession(meta: ResolvedWorkspaceMeta, record: StagedProjectSessionRecord): void {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    this.runTransaction(db, () => {
      db.prepare(`
        INSERT OR REPLACE INTO staged_project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at, detach_on_abort, has_explicit_title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.sessionId,
        key,
        record.title,
        record.isPrivate ? 1 : 0,
        record.bundleRevision,
        record.createdAt,
        record.detachOnAbort ? 1 : 0,
        record.hasExplicitTitle ? 1 : 0,
      )
    })
  }

  /**
   * List pending staged project session registrations for `meta.workspaceId`.
   * @param meta - Live resolved workspace metadata.
   * @returns Staged registrations ordered by creation time.
   */
  listStagedProjectSessions(meta: ResolvedWorkspaceMeta): readonly StagedProjectSessionRecord[] {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const rows = db.prepare(
      'SELECT * FROM staged_project_sessions WHERE workspace_id = ? ORDER BY created_at ASC, session_id ASC',
    ).all(key) as Array<Record<string, unknown>>
    return rows.map(row => ({
      ...this.rowToCommittedSession(meta.workspaceId, row),
      detachOnAbort: Number(row.detach_on_abort) === 1,
      hasExplicitTitle: Number(row.has_explicit_title) === 1,
    }))
  }

  /**
   * Atomically promote a staged registration into `project_sessions` and
   * `project_activity` and remove the staged row.
   * @param meta - Live resolved workspace metadata.
   * @param sessionId - Target staged session id.
   * @param overrideTitle - Optional updated title to persist during promotion.
   * @returns Promoted record, or `null` when no staged row exists.
   */
  commitStagedProjectSession(
    meta: ResolvedWorkspaceMeta,
    sessionId: SessionId,
    overrideTitle?: string,
  ): CommittedProjectSessionRecord | null {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    return this.runTransaction(db, () => {
      const row = db.prepare(
        'SELECT * FROM staged_project_sessions WHERE workspace_id = ? AND session_id = ?',
      ).get(key, sessionId) as Record<string, unknown> | undefined
      if (row === undefined) return null
      const baseRecord = this.rowToCommittedSession(meta.workspaceId, row)
      const record = overrideTitle === undefined ? baseRecord : { ...baseRecord, title: overrideTitle }
      this.upsertProjectSessionInTx(db, meta, record)
      db.prepare(
        'DELETE FROM staged_project_sessions WHERE workspace_id = ? AND session_id = ?',
      ).run(key, sessionId)
      return record
    })
  }

  /**
   * Delete one uncommitted staged project session registration.
   * @param meta - Live resolved workspace metadata.
   * @param sessionId - Target staged session id.
   */
  deleteStagedProjectSession(meta: ResolvedWorkspaceMeta, sessionId: SessionId): void {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    this.runTransaction(db, () => {
      db.prepare(
        'DELETE FROM staged_project_sessions WHERE workspace_id = ? AND session_id = ?',
      ).run(key, sessionId)
    })
  }

  /**
   * Record a project-bound session and safe activity entry inside one
   * synchronous transaction, returning a compensating rollback receipt.
   * When `options.preserveExisting` is true and a row already exists for
   * `record.sessionId`, existing committed metadata (such as an explicit
   * session title and original creation timestamp) is preserved.
   * @param meta - Live resolved workspace metadata.
   * @param record - Session summary metadata.
   * @param options - Optional upsert metadata preservation behavior.
   * @returns Receipt enabling exact compensating rollback if durable session commit fails.
   */
  recordProjectSession(
    meta: ResolvedWorkspaceMeta,
    record: CommittedProjectSessionRecord,
    options?: { readonly preserveExisting?: boolean },
  ): RecordedProjectSessionReceipt {
    const db = this.openDb(meta)
    return this.runTransaction(db, () => this.upsertProjectSessionInTx(db, meta, record, options))
  }

  private upsertProjectSessionInTx(
    db: DatabaseSync,
    meta: ResolvedWorkspaceMeta,
    record: CommittedProjectSessionRecord,
    options?: { readonly preserveExisting?: boolean },
  ): RecordedProjectSessionReceipt {
    const key = String(meta.workspaceId)
    const prior = db.prepare(
      'SELECT * FROM project_sessions WHERE workspace_id = ? AND session_id = ?',
    ).get(key, record.sessionId) as Record<string, unknown> | undefined
    const previousSession: CommittedProjectSessionRecord | null = prior === undefined
      ? null
      : this.rowToCommittedSession(meta.workspaceId, prior)
    const effectiveRecord = options?.preserveExisting && previousSession !== null
      ? previousSession
      : record
    if (effectiveRecord === record) {
      db.prepare(`
        INSERT OR REPLACE INTO project_sessions (
          session_id, workspace_id, title, is_private, bundle_revision, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        record.sessionId,
        key,
        record.title,
        record.isPrivate ? 1 : 0,
        record.bundleRevision,
        record.createdAt,
      )
    }
    const existingActivity = db.prepare(
      'SELECT activity_id FROM project_activity WHERE workspace_id = ? AND kind = \'session_created\' AND entity_id = ? LIMIT 1',
    ).get(key, record.sessionId) as { activity_id: string } | undefined
    const activityId = existingActivity === undefined
      ? this.insertActivity(db, meta.workspaceId, {
        kind: 'session_created',
        summary: effectiveRecord.isPrivate ? 'Started private session' : `Started project session "${effectiveRecord.title}"`,
        actor: 'local-owner',
        entityId: record.sessionId,
        isPrivate: effectiveRecord.isPrivate,
        createdAt: effectiveRecord.createdAt,
      })
      : null
    return {
      sessionId: record.sessionId,
      activityId,
      previousSession,
    }
  }

  /**
   * Compensate a prior {@link recordProjectSession} call when downstream durable
   * session log commit fails, restoring the exact prior `project_sessions` state
   * and removing any newly inserted activity entry.
   * @param meta - Live resolved workspace metadata.
   * @param receipt - Receipt returned by {@link recordProjectSession}.
   */
  rollbackProjectSession(meta: ResolvedWorkspaceMeta, receipt: RecordedProjectSessionReceipt): void {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    this.runTransaction(db, () => {
      if (receipt.activityId !== null) {
        db.prepare(
          'DELETE FROM project_activity WHERE workspace_id = ? AND activity_id = ?',
        ).run(key, receipt.activityId)
      }
      if (receipt.previousSession === null) {
        db.prepare(
          'DELETE FROM project_sessions WHERE workspace_id = ? AND session_id = ?',
        ).run(key, receipt.sessionId)
      } else {
        db.prepare(`
          INSERT OR REPLACE INTO project_sessions (
            session_id, workspace_id, title, is_private, bundle_revision, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          receipt.previousSession.sessionId,
          key,
          receipt.previousSession.title,
          receipt.previousSession.isPrivate ? 1 : 0,
          receipt.previousSession.bundleRevision,
          receipt.previousSession.createdAt,
        )
      }
    })
  }

  /**
   * List project-bound sessions for `audience`. Private session titles and ids
   * never appear in `'shared'` projections.
   * @param meta - Live resolved workspace metadata.
   * @param audience - Target audience.
   * @returns Ordered session summaries (newest first).
   */
  listProjectSessions(
    meta: ResolvedWorkspaceMeta,
    audience: ProjectProjectionAudience = 'local-owner',
  ): readonly CommittedProjectSessionRecord[] {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const rows = audience === 'shared'
      ? db.prepare('SELECT * FROM project_sessions WHERE workspace_id = ? AND is_private = 0 ORDER BY created_at DESC').all(key) as Array<Record<string, unknown>>
      : db.prepare('SELECT * FROM project_sessions WHERE workspace_id = ? ORDER BY created_at DESC').all(key) as Array<Record<string, unknown>>
    return rows.map(row => this.rowToCommittedSession(meta.workspaceId, row))
  }

  private rowToCommittedSession(
    workspaceId: WorkspaceId,
    row: Record<string, unknown>,
  ): CommittedProjectSessionRecord {
    return {
      sessionId: String(row.session_id) as SessionId,
      workspaceId,
      title: String(row.title),
      isPrivate: Number(row.is_private) === 1,
      bundleRevision: Number(row.bundle_revision),
      createdAt: Number(row.created_at),
    }
  }

  /**
   * List chronological Activity entries for `audience`. Private entries are
   * omitted from `'shared'` projections.
   * @param meta - Live resolved workspace metadata.
   * @param audience - Target audience.
   * @param limit - Maximum entries returned (default 100).
   * @returns Activity entries (newest first).
   */
  listActivity(
    meta: ResolvedWorkspaceMeta,
    audience: ProjectProjectionAudience = 'local-owner',
    limit = 100,
  ): readonly ProjectActivityEntry[] {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)))
    const rows = audience === 'shared'
      ? db.prepare(`
          SELECT * FROM project_activity
          WHERE workspace_id = ?
            AND is_private = 0
            AND (entity_id IS NULL OR (
              entity_id NOT IN (SELECT card_id FROM plan_cards WHERE workspace_id = ? AND is_private = 1)
              AND entity_id NOT IN (SELECT session_id FROM project_sessions WHERE workspace_id = ? AND is_private = 1)
            ))
          ORDER BY created_at DESC, rowid DESC LIMIT ?
        `).all(key, key, key, bounded) as Array<Record<string, unknown>>
      : db.prepare('SELECT * FROM project_activity WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(key, bounded) as Array<Record<string, unknown>>
    return rows.map(row => ({
      activityId: ProjectActivityId(String(row.activity_id)),
      workspaceId: meta.workspaceId,
      kind: row.kind as ProjectActivityEntry['kind'],
      summary: String(row.summary),
      actor: String(row.actor),
      ...typeof row.entity_id === 'string' && row.entity_id.length > 0 ? { entityId: row.entity_id } : {},
      isPrivate: Number(row.is_private) === 1,
      createdAt: Number(row.created_at),
    }))
  }

  /**
   * Durably persist a root session's credential restriction state, monotonic epoch,
   * personal-credential taint, non-secret approved credential references, and any
   * delegated child session links inside one SQLite transaction.
   * Never downgrades a transitioned session back to `local_single_user`, decreases
   * `epoch`, clears `personal_credential_tainted`, or modifies `project_sessions.is_private`.
   *
   * @param meta - Live resolved workspace metadata.
   * @param input - Session credential scope state and optional child session IDs.
   * @returns Committed durable scope snapshot.
   */
  persistSessionCredentialScope(
    meta: ResolvedWorkspaceMeta,
    input: {
      readonly rootSessionId: SessionId
      readonly mode: CredentialAccessMode
      readonly epoch: number
      readonly transitionedToCollaboration: boolean
      readonly personalCredentialTainted: boolean
      readonly approvedCredentialRefs: readonly ProjectCredentialBinding[]
      readonly transitionReason?: string | null | undefined
      readonly childSessionIds?: readonly SessionId[] | undefined
    },
  ): PersistedSessionCredentialScope {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    return this.runTransaction(db, () => {
      const priorRow = db.prepare(`
        SELECT * FROM session_credential_scopes WHERE workspace_id = ? AND session_id = ?
      `).get(key, input.rootSessionId) as Record<string, unknown> | undefined
      const prior = priorRow !== undefined ? this.rowToSessionCredentialScope(meta.workspaceId, priorRow) : null

      const nextTransitioned = (prior?.transitionedToCollaboration ?? false) || input.transitionedToCollaboration
      const modeRank = (mode: CredentialAccessMode): number => (
        mode === 'cloud_project' ? 2 : (mode === 'collaborative' ? 1 : 0)
      )
      const priorMode: CredentialAccessMode = prior?.mode ?? 'local_single_user'
      const candidateMode: CredentialAccessMode = nextTransitioned && input.mode === 'local_single_user'
        ? 'collaborative'
        : input.mode
      const nextMode: CredentialAccessMode = modeRank(priorMode) >= modeRank(candidateMode)
        ? priorMode
        : candidateMode
      const requestedEpoch = Math.max(1, Math.floor(input.epoch))
      const nextEpoch = Math.max(prior?.epoch ?? 1, requestedEpoch, nextTransitioned ? 2 : 1)
      const nextTainted = (prior?.personalCredentialTainted ?? false) || input.personalCredentialTainted
      const nextApprovedRefs = input.approvedCredentialRefs.length > 0
        ? input.approvedCredentialRefs
        : (prior?.approvedCredentialRefs ?? [])
      const nextReason = input.transitionReason !== undefined && input.transitionReason !== null
        ? input.transitionReason
        : (prior?.transitionReason ?? null)

      db.prepare(`
        INSERT OR REPLACE INTO session_credential_scopes (
          session_id, workspace_id, mode, epoch, transitioned_to_collaboration,
          personal_credential_tainted, approved_credential_refs_json,
          transition_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.rootSessionId,
        key,
        nextMode,
        nextEpoch,
        nextTransitioned ? 1 : 0,
        nextTainted ? 1 : 0,
        JSON.stringify(nextApprovedRefs),
        nextReason,
        now,
      )

      if (input.childSessionIds !== undefined) {
        const insertChild = db.prepare(`
          INSERT OR REPLACE INTO session_delegated_children (
            child_session_id, workspace_id, root_session_id, created_at
          ) VALUES (?, ?, ?, ?)
        `)
        for (const childId of input.childSessionIds) {
          if (childId === input.rootSessionId) continue
          insertChild.run(childId, key, input.rootSessionId, now)
        }
      }

      if (nextTainted) {
        db.prepare(`
          INSERT INTO workspace_disclosure_state (workspace_id, personal_credential_tainted, tainted_at, updated_at)
          VALUES (?, 1, ?, ?)
          ON CONFLICT(workspace_id) DO UPDATE SET
            personal_credential_tainted = 1,
            tainted_at = COALESCE(workspace_disclosure_state.tainted_at, excluded.tainted_at),
            updated_at = excluded.updated_at
        `).run(key, now, now)
      }

      return {
        sessionId: input.rootSessionId,
        workspaceId: meta.workspaceId,
        mode: nextMode,
        epoch: nextEpoch,
        transitionedToCollaboration: nextTransitioned,
        personalCredentialTainted: nextTainted,
        approvedCredentialRefs: [...nextApprovedRefs],
        transitionReason: nextReason,
        updatedAt: now,
      }
    })
  }

  /**
   * Durably map a delegated child session to its root session within this workspace.
   *
   * @param meta - Live resolved workspace metadata.
   * @param rootSessionId - Owning root session identifier.
   * @param childSessionId - Delegated child or seat session identifier.
   */
  recordDelegatedChildSession(
    meta: ResolvedWorkspaceMeta,
    rootSessionId: SessionId,
    childSessionId: SessionId,
  ): void {
    if (childSessionId === rootSessionId) return
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    this.runTransaction(db, () => {
      db.prepare(`
        INSERT OR REPLACE INTO session_delegated_children (
          child_session_id, workspace_id, root_session_id, created_at
        ) VALUES (?, ?, ?, ?)
      `).run(childSessionId, key, rootSessionId, now)
    })
  }

  /**
   * Read the persisted credential scope for a root session or any delegated child mapped to it.
   *
   * @param meta - Live resolved workspace metadata.
   * @param sessionId - Root or delegated child session identifier.
   * @returns Persisted root scope or null when none has been recorded.
   */
  getSessionCredentialScope(
    meta: ResolvedWorkspaceMeta,
    sessionId: SessionId,
  ): PersistedSessionCredentialScope | null {
    if (!this.hasWorkspaceDatabase(meta.workspaceId)) return null
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const childRow = db.prepare(`
      SELECT root_session_id FROM session_delegated_children
      WHERE workspace_id = ? AND child_session_id = ?
    `).get(key, sessionId) as { root_session_id?: string } | undefined
    const effectiveRootId = typeof childRow?.root_session_id === 'string' && childRow.root_session_id.length > 0
      ? (childRow.root_session_id as SessionId)
      : sessionId
    const row = db.prepare(`
      SELECT * FROM session_credential_scopes WHERE workspace_id = ? AND session_id = ?
    `).get(key, effectiveRootId) as Record<string, unknown> | undefined
    if (row === undefined) return null
    return this.rowToSessionCredentialScope(meta.workspaceId, row)
  }

  /**
   * List every persisted root session credential scope recorded in this workspace.
   *
   * @param meta - Live resolved workspace metadata.
   * @returns Persisted session credential scopes.
   */
  listSessionCredentialScopes(meta: ResolvedWorkspaceMeta): readonly PersistedSessionCredentialScope[] {
    if (!this.hasWorkspaceDatabase(meta.workspaceId)) return []
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const rows = db.prepare(`
      SELECT * FROM session_credential_scopes WHERE workspace_id = ?
    `).all(key) as Array<Record<string, unknown>>
    return rows.map(row => this.rowToSessionCredentialScope(meta.workspaceId, row))
  }

  /**
   * List every persisted delegated child session ID linked to `rootSessionId`.
   *
   * @param meta - Live resolved workspace metadata.
   * @param rootSessionId - Owning root session identifier.
   * @returns Delegated child session identifiers.
   */
  listDelegatedChildren(meta: ResolvedWorkspaceMeta, rootSessionId: SessionId): readonly SessionId[] {
    if (!this.hasWorkspaceDatabase(meta.workspaceId)) return []
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const rows = db.prepare(`
      SELECT child_session_id FROM session_delegated_children
      WHERE workspace_id = ? AND root_session_id = ?
    `).all(key, rootSessionId) as Array<{ child_session_id: string }>
    return rows.map(row => row.child_session_id as SessionId)
  }

  /**
   * Durably record that a workspace (and optionally one root session) accessed a personal
   * credential so pre-transfer disclosure checks remain fail-closed across restarts.
   *
   * @param meta - Live resolved workspace metadata.
   * @param rootSessionId - Optional owning root session identifier.
   * @param approvedCredentialRefs - Optional non-secret approved credential refs for that session.
   */
  markWorkspacePersonalTainted(
    meta: ResolvedWorkspaceMeta,
    rootSessionId?: SessionId,
    approvedCredentialRefs?: readonly ProjectCredentialBinding[],
  ): void {
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const now = this.clock()
    this.runTransaction(db, () => {
      db.prepare(`
        INSERT INTO workspace_disclosure_state (workspace_id, personal_credential_tainted, tainted_at, updated_at)
        VALUES (?, 1, ?, ?)
        ON CONFLICT(workspace_id) DO UPDATE SET
          personal_credential_tainted = 1,
          tainted_at = COALESCE(workspace_disclosure_state.tainted_at, excluded.tainted_at),
          updated_at = excluded.updated_at
      `).run(key, now, now)
      if (rootSessionId !== undefined) {
        const priorRow = db.prepare(`
          SELECT * FROM session_credential_scopes WHERE workspace_id = ? AND session_id = ?
        `).get(key, rootSessionId) as Record<string, unknown> | undefined
        if (priorRow !== undefined) {
          db.prepare(`
            UPDATE session_credential_scopes
            SET personal_credential_tainted = 1, updated_at = ?
            WHERE workspace_id = ? AND session_id = ?
          `).run(now, key, rootSessionId)
        } else {
          db.prepare(`
            INSERT INTO session_credential_scopes (
              session_id, workspace_id, mode, epoch, transitioned_to_collaboration,
              personal_credential_tainted, approved_credential_refs_json,
              transition_reason, updated_at
            ) VALUES (?, ?, 'local_single_user', 1, 0, 1, ?, NULL, ?)
          `).run(rootSessionId, key, JSON.stringify(approvedCredentialRefs ?? []), now)
        }
      }
    })
  }

  /**
   * Report whether this workspace has durable personal-credential taint recorded on disk.
   *
   * @param meta - Live resolved workspace metadata.
   * @returns True when personal-credential taint was recorded for this workspace.
   */
  isWorkspacePersonalTainted(meta: ResolvedWorkspaceMeta): boolean {
    if (!this.hasWorkspaceDatabase(meta.workspaceId)) return false
    const db = this.openDb(meta)
    const key = String(meta.workspaceId)
    const wsRow = db.prepare(`
      SELECT personal_credential_tainted FROM workspace_disclosure_state WHERE workspace_id = ?
    `).get(key) as { personal_credential_tainted?: number } | undefined
    if (wsRow?.personal_credential_tainted === 1) return true
    const sessionRow = db.prepare(`
      SELECT 1 AS tainted FROM session_credential_scopes
      WHERE workspace_id = ? AND personal_credential_tainted = 1 LIMIT 1
    `).get(key) as { tainted?: number } | undefined
    return sessionRow?.tainted === 1
  }

  /**
   * Durably record a downloaded cloud vault or continuation artifact digest so local modifications
   * are detected by pre-transfer disclosure checks even after Desktop restarts.
   *
   * @param record - Canonical local path, cloud origin project/path, digest, and audience scope.
   */
  recordDownloadedCloudAsset(record: {
    readonly canonicalPath: string
    readonly projectCode: string
    readonly relativePath: string
    readonly downloadedDigest: string
    readonly sourceAudienceScope: CloudAudienceScope
  }): void {
    const db = this.openDisclosureDb()
    const now = this.clock()
    this.runTransaction(db, () => {
      db.prepare(`
        INSERT OR REPLACE INTO downloaded_cloud_assets (
          canonical_path, project_code, relative_path,
          downloaded_digest, source_audience_scope, downloaded_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        record.canonicalPath,
        record.projectCode,
        record.relativePath,
        record.downloadedDigest,
        record.sourceAudienceScope,
        now,
      )
    })
  }

  /**
   * Look up a durably recorded downloaded cloud artifact by its canonical local filesystem path.
   *
   * @param canonicalPath - Canonical absolute local file path.
   * @returns Persisted download disclosure record or null when absent.
   */
  getDownloadedCloudAsset(canonicalPath: string): PersistedDownloadedCloudAsset | null {
    if (this.disclosureDb === undefined && !existsSync(this.disclosureDatabasePath())) {
      return null
    }
    const db = this.openDisclosureDb()
    const row = db.prepare(`
      SELECT * FROM downloaded_cloud_assets WHERE canonical_path = ?
    `).get(canonicalPath) as Record<string, unknown> | undefined
    if (row === undefined) return null
    const rawScope = String(row.source_audience_scope)
    const sourceAudienceScope: CloudAudienceScope = VALID_AUDIENCE_SCOPES.includes(rawScope as CloudAudienceScope)
      ? (rawScope as CloudAudienceScope)
      : 'project_members'
    return {
      canonicalPath: String(row.canonical_path),
      projectCode: String(row.project_code),
      relativePath: String(row.relative_path),
      downloadedDigest: String(row.downloaded_digest),
      sourceAudienceScope,
      downloadedAt: Number(row.downloaded_at),
    }
  }

  /**
   * List all durably recorded downloaded cloud artifacts ordered by most recent download first.
   *
   * @returns Persisted download disclosure records (empty when no downloads have been recorded).
   */
  listDownloadedCloudAssets(): readonly PersistedDownloadedCloudAsset[] {
    if (this.disclosureDb === undefined && !existsSync(this.disclosureDatabasePath())) {
      return []
    }
    const db = this.openDisclosureDb()
    const rows = db.prepare(`
      SELECT * FROM downloaded_cloud_assets
      ORDER BY downloaded_at DESC, canonical_path ASC
    `).all() as Record<string, unknown>[]
    return rows.map((row) => {
      const rawScope = String(row.source_audience_scope)
      const sourceAudienceScope: CloudAudienceScope = VALID_AUDIENCE_SCOPES.includes(rawScope as CloudAudienceScope)
        ? (rawScope as CloudAudienceScope)
        : 'project_members'
      return {
        canonicalPath: String(row.canonical_path),
        projectCode: String(row.project_code),
        relativePath: String(row.relative_path),
        downloadedDigest: String(row.downloaded_digest),
        sourceAudienceScope,
        downloadedAt: Number(row.downloaded_at),
      }
    })
  }

  private rowToSessionCredentialScope(
    workspaceId: WorkspaceId,
    row: Record<string, unknown>,
  ): PersistedSessionCredentialScope {
    const rawMode = String(row.mode)
    const transitioned = Number(row.transitioned_to_collaboration) === 1
    const parsedMode: CredentialAccessMode = VALID_CREDENTIAL_MODES.includes(rawMode as CredentialAccessMode)
      ? (rawMode as CredentialAccessMode)
      : (transitioned ? 'collaborative' : 'local_single_user')
    return {
      sessionId: String(row.session_id) as SessionId,
      workspaceId,
      mode: transitioned && parsedMode === 'local_single_user' ? 'collaborative' : parsedMode,
      epoch: Math.max(1, Number(row.epoch)),
      transitionedToCollaboration: transitioned,
      personalCredentialTainted: Number(row.personal_credential_tainted) === 1,
      approvedCredentialRefs: parseJsonCredentialArray(
        typeof row.approved_credential_refs_json === 'string' ? row.approved_credential_refs_json : '[]',
      ),
      transitionReason: typeof row.transition_reason === 'string' && row.transition_reason.length > 0
        ? row.transition_reason
        : null,
      updatedAt: Number(row.updated_at),
    }
  }

  private readBoardRevision(db: DatabaseSync, workspaceKey: string): number {
    const row = db.prepare('SELECT board_revision FROM project_bundle WHERE workspace_id = ?').get(workspaceKey) as { board_revision: number }
    return row.board_revision
  }

  private readCardById(db: DatabaseSync, workspaceId: WorkspaceId, cardId: ProjectPlanCardId): ProjectPlanCard {
    const key = String(workspaceId)
    const row = db.prepare('SELECT * FROM plan_cards WHERE workspace_id = ? AND card_id = ?').get(key, cardId) as Record<string, unknown>
    const sessionsById = new Map<string, { title: string; isPrivate: boolean }>()
    if (typeof row.linked_session_id === 'string' && row.linked_session_id.length > 0) {
      const s = db.prepare('SELECT title, is_private FROM project_sessions WHERE workspace_id = ? AND session_id = ?').get(key, row.linked_session_id) as { title: string; is_private: number } | undefined
      if (s !== undefined) {
        sessionsById.set(row.linked_session_id, { title: s.title, isPrivate: s.is_private === 1 })
      }
    }
    return this.rowToCard(workspaceId, row, sessionsById, 'local-owner')
  }

  private insertActivity(
    db: DatabaseSync,
    workspaceId: WorkspaceId,
    entry: {
      readonly kind: ProjectActivityEntry['kind']
      readonly summary: string
      readonly actor: string
      readonly entityId?: string
      readonly isPrivate: boolean
      readonly createdAt: number
    },
  ): ProjectActivityId {
    const activityId = ProjectActivityId(`act-${randomUUID()}`)
    db.prepare(`
      INSERT INTO project_activity (
        activity_id, workspace_id, kind, summary, actor, entity_id, is_private, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      activityId,
      String(workspaceId),
      entry.kind,
      entry.summary,
      entry.actor,
      entry.entityId ?? null,
      entry.isPrivate ? 1 : 0,
      entry.createdAt,
    )
    return activityId
  }

  private rowToBundle(meta: ResolvedWorkspaceMeta, row: Record<string, unknown>): ProjectBundle {
    return {
      workspaceId: meta.workspaceId,
      title: meta.title,
      workspacePath: meta.workspacePath,
      revision: Number(row.revision),
      instructions: String(row.instructions),
      knowledgeLibraryIds: parseJsonStringArray(String(row.knowledge_library_ids_json)),
      standingTeamId: typeof row.standing_team_id === 'string' && row.standing_team_id.length > 0 ? row.standing_team_id : null,
      skillNames: parseJsonStringArray(String(row.skill_names_json)),
      credentialRefs: parseJsonCredentialArray(String(row.credential_refs_json)),
      planExportEnabled: Number(row.plan_export_enabled) === 1,
      planExportDigest: typeof row.plan_export_digest === 'string' ? row.plan_export_digest : null,
      planExportRevision: Number(row.plan_export_revision),
      updatedAt: Number(row.updated_at),
    }
  }

  private rowToCard(
    workspaceId: WorkspaceId,
    row: Record<string, unknown>,
    sessionsById: ReadonlyMap<string, { title: string; isPrivate: boolean }>,
    audience: ProjectProjectionAudience,
  ): ProjectPlanCard {
    const rawLinked = typeof row.linked_session_id === 'string' && row.linked_session_id.length > 0
      ? (row.linked_session_id as SessionId)
      : undefined
    const linkedInfo = rawLinked !== undefined ? sessionsById.get(rawLinked) : undefined
    const hidePrivateLink = audience === 'shared' && (linkedInfo === undefined || linkedInfo.isPrivate)
    return {
      cardId: ProjectPlanCardId(String(row.card_id)),
      workspaceId,
      revision: Number(row.revision),
      title: String(row.title),
      description: String(row.description),
      status: row.status as ProjectPlanStatus,
      priority: row.priority as ProjectPlanPriority,
      position: Number(row.position),
      assigneeKind: row.assignee_kind as 'unassigned' | 'member' | 'team',
      assigneeId: typeof row.assignee_id === 'string' ? row.assignee_id : null,
      assigneeLabel: typeof row.assignee_label === 'string' ? row.assignee_label : null,
      ...rawLinked !== undefined && !hidePrivateLink ? { linkedSessionId: rawLinked } : {},
      ...linkedInfo !== undefined && !hidePrivateLink ? { linkedSessionTitle: linkedInfo.title } : {},
      isPrivate: Number(row.is_private) === 1,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }
}
