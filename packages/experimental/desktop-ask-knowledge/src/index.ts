/**
 * octopus_DSH desktop ask-knowledge Provider: `ctx.askKnowledge` over a
 * system-directory catalog plus a Python sidecar.
 * @module @deepseek-ai/dsh-experimental-desktop-ask-knowledge
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  AskKnowledge,
  AskKnowledgeError,
  appendAskKnowledgeBinding,
  askKnowledgeBindingProjectionDefinition,
  askKnowledgeBindingsProjectionDefinition,
  removeAskKnowledgeBinding,
  reorderAskKnowledgeBindings,
  type AskKnowledgeBinding,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {
  AskKnowledgeAttachLease, AskKnowledgeBundle, AskKnowledgeExtractResult, AskKnowledgeIngestHandle,
  AskKnowledgeIngestResult, AskKnowledgeLibrary, AskKnowledgeLibraryId, AskKnowledgeLookup,
  AskKnowledgeStatus,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import {
  createCatalogLibrary, listCatalog, readCatalog, renameCatalogLibrary, requireLibrary,
  resumeDeleting, touchLastUsed, writeCatalog, catalogPath, assertVaultDir, isNotFound,
} from './catalog.ts'
import { CATALOG_VERSION } from './catalog.ts'
import { resolveKnowledgeHome, type AskKnowledgeHomeConfig } from './knowledge-home.ts'
import {
  withCatalogLock, withLibraryLock, withSessionLock, withSessionLocks,
} from './library-lock.ts'
import { renderAskKnowledgeRetrievePrompt } from './prompt-retrieve.ts'
import { healRejectedProposals, pendingAuditCount, recoverPendingAudits } from './ingest.ts'
import { lookupLibraryTerm, retrieveLibraryBundle } from './retrieve.ts'
import { resolveResultBounds, type ResultBounds } from './result-bounds.ts'
import { placeLibraryShortcut, revealLibraryVault } from './shortcut.ts'
import { registerAskKnowledgeTools } from './tools.ts'
import { findAuthorizedSessionAttachmentsSync, renderSessionAttachmentsPrompt } from './session-attachments.ts'
import { listBoundSessionIds, unbindSession } from './unbind.ts'
import { convertUploadToText, CONVERT_FILE_TIMEOUT_MS } from './extract.ts'
import { DEFAULT_MAX_DOCX_ENTRY_BYTES, isDocxExtractFilename } from './extract-docx.ts'
import {
  appendUpload, beginExtractUpload, beginUpload, decodeIngestChunk, DEFAULT_MAX_INGEST_BYTES,
  disposeUpload, materializeUpload, recoverUploadTemp, type IngestUpload,
} from './upload-temp.ts'
import { resolveSidecarHome } from './knowledge-home.ts'
import { runSidecar, KnowledgeProcessRunner, setKnowledgeProcessRunner } from './sidecar.ts'
import { bindTypertRemote, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { createReadStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { DocumentView, DocumentListView, DocumentActionRequest, DocumentLibraryId, DocumentIngestHandle } from './document-view.ts'
import { type DocumentId, RevisionId } from './document-types.ts'
import { resolveProposeEnv } from './credentials-bridge.ts'
import { canOpenNativePath, openNativeAssociatedPath, openNativeTextFile } from '@deepseek-ai/dsh-native-command'
import { searchLibraryPassages, readLibraryPassage } from './document-retrieve.ts'
import { mkdir, readFile, readdir, rm, realpath, lstat, open, link, unlink } from 'node:fs/promises'
import { join, relative, isAbsolute } from 'node:path'
import { convertSourceFile, MAX_CONVERT_OUTPUT_BYTES, type ConversionResult } from './conversion.ts'
import {
  DocumentsServiceImpl,
  registerDocumentsService,
  type AskKnowledgeDocumentsService,
} from './documents-service.ts'
import {
  readSourceOriginal,
  createDocumentViewFile, removeDocumentViewFiles,
  recoverSourceRegistrations,
  storeSourceOriginal,
  verifySourceRevision,
} from './source-store.ts'
import {
  initLibraryStartupAttempt,
  createTrackedJob,
  getLibraryStartupAttempt,
  recoverLibraryJobs,
} from './document-jobs.ts'
import { indexLibraryVault } from './document-retrieve.ts'
export * from './document-types.ts'
export type { DocumentView, DocumentListView, DocumentActionRequest, DocumentLibraryId, DocumentIngestHandle } from './document-view.ts'
export {
  DocumentsServiceImpl,
  registerDocumentsService,
  type AskKnowledgeDocumentsService,
  readSourceOriginal,
  storeSourceOriginal,
  verifySourceRevision,
}
export {
  initLibraryStartupAttempt,
  createTrackedJob,
  updateJobCheckpoint,
  finishTrackedJob,
  markJobUncertain,
  cancelTrackedJob,
  getTrackedJob,
  listTrackedJobs,
  validateFileResult,
  runFileResultCommand,
  recoverLibraryJobs,
  MAX_FILE_RESULT_BYTES,
} from './document-jobs.ts'
export { MISSING_API_KEY_MESSAGE, resolveProposeEnv } from './credentials-bridge.ts'
export { runSidecar, resolveSidecarExecutable, packagePythonDir } from './sidecar.ts'
export { boundRetrieveResult, resolveResultBounds, tokenEstimate, clipItemText } from './result-bounds.ts'
export { parseAskKnowledgeTerms, parseAskKnowledgeLookupTerm } from '@deepseek-ai/dsh-host-ask-knowledge'
export { withSessionLock, withLibraryLock, withCatalogLock, withSessionLocks } from './library-lock.ts'
export { renderAskKnowledgeRetrievePrompt } from './prompt-retrieve.ts'
export { registerAskKnowledgeTools } from './tools.ts'
export {
  searchLibraryPassages,
  readLibraryPassage,
  lookupLibraryWiki,
  indexLibraryVault,
  checkSqliteRuntime,
  type PassageSearchItem,
  type PassageSearchResult,
  type PassageSearchRequest,
  type WikiLookupRequest,
  type WikiLookupResult,
} from './document-retrieve.ts'
export { recoverUploadTemp } from './upload-temp.ts'

/** Validated plugin configuration. */
export interface Config extends AskKnowledgeHomeConfig {
  /** Maximum source characters included in one extraction request. */
  readonly extractionChunkChars?: number
  /** Maximum serialized wiki-context characters, including paths and JSON framing, per extraction request. */
  readonly extractionContextChars?: number
  /** Deadline in milliseconds for one explicitly approved extraction chunk, not the whole document. */
  readonly extractionTimeoutMs?: number
  /** Reserved maximum output tokens per extraction request. */
  readonly extractionOutputTokens?: number
  /** Deadline in milliseconds for document or file conversion subprocesses. */
  readonly conversionTimeoutMs?: number
  /** Maximum converted markdown or file-result payload size in bytes. */
  readonly maxConvertedBytes?: number
  /** Maximum uncompressed `word/document.xml` size in bytes when extracting `.docx` files. */
  readonly maxDocxXmlBytes?: number
  /** Maximum accepted source file size in bytes. */
  readonly maxIngestBytes?: number
  /** Maximum retrieve items kept in the full tool result. */
  readonly maxResultItems?: number
  /** Maximum retrieve characters kept in the full tool result. */
  readonly maxResultChars?: number
  /** Maximum retrieve tokens kept in the full tool result. */
  readonly maxResultTokens?: number
}

export {
  parseLibraryNavigation,
  parseLibraryNeighbors,
  type AskKnowledgeNavWikiPage,
  type AskKnowledgeNavHeading,
  type AskKnowledgeNavDocument,
  type AskKnowledgeNavigation,
  type AskKnowledgeNeighbors,
} from './document-retrieve.ts'

/** The `ctx.askKnowledge` desktop implementation. */
export default class DesktopAskKnowledge extends AskKnowledge {
  static inject = ['sessionProjections', 'systemPrompt']

  /**
   * Optional overrides for the system knowledge home and sidecar runtime.
   * Empty strings fall through to `OCTOPUS_APP_DATA` / `OCTOPUS_SIDECAR_HOME`.
   */
  static Config: z<Config> = z.object({
    knowledgeHome: z.string().default(''),
    sidecarRuntimePath: z.string().default(''),
    extractionChunkChars: z.number().step(1).min(128).max(8000).default(6000),
    extractionContextChars: z.number().step(1).min(0).max(8000).default(2000),
    extractionTimeoutMs: z.number().step(1).min(1000).max(3600000).default(1800000),
    extractionOutputTokens: z.number().step(1).min(128).max(8192).default(4096),
    conversionTimeoutMs: z.number().step(1).min(1000).max(3600000).default(CONVERT_FILE_TIMEOUT_MS),
    maxConvertedBytes: z.natural().min(1024).default(MAX_CONVERT_OUTPUT_BYTES),
    maxDocxXmlBytes: z.natural().min(1024).default(DEFAULT_MAX_DOCX_ENTRY_BYTES),
    maxIngestBytes: z.natural().default(DEFAULT_MAX_INGEST_BYTES),
    maxResultItems: z.natural().default(12),
    maxResultChars: z.natural().default(24_000),
    maxResultTokens: z.natural().default(6000),
  })

  /** Generated Gateway binding for desktop document operations. */
  readonly typertRemote = bindTypertRemote(this, 'askKnowledge')
  private readonly ready: Promise<void>
  private readonly lifetime = new AbortController()
  private readonly documentMigrations = new Map<string, Promise<string | undefined>>()
  private readonly documentRuns = new Map<string, { controller: AbortController; done: Promise<unknown> }>()
  private readonly deletingDocuments = new Set<string>()
  private readonly config: Config
  private readonly projectionReady: Promise<void>
  private askKnowledgeBinding: ProjectionHandle<AskKnowledgeBinding | null> | undefined
  private askKnowledgeBindings: ProjectionHandle<readonly AskKnowledgeBinding[]> | undefined
  private readonly uploads = new Map<string, IngestUpload>()
  private readonly cancelledHandles = new Set<string>()
  private readonly bounds: ResultBounds

  /**
   * @param ctx - Host context that registers this service.
   * @param config - validated knowledge-home override.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx)
    const runner = new KnowledgeProcessRunner(ctx.get('subprocess'))
    this.config = { ...config }
    setKnowledgeProcessRunner(this.config, runner)
    this.bounds = resolveResultBounds({
      maxItems: config.maxResultItems,
      maxChars: config.maxResultChars,
      maxTokens: config.maxResultTokens,
    })
    this.projectionReady = this.openProjection()
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'ask-knowledge:retrieve',
      order: 91,
      text: (context) => {
        const session = context.agent?.session
        if (session === undefined) return ''
        const bindings = this.currentBindingsOf(session)
        const parts: string[] = []
        if (bindings.length > 0 && sessionPreset(ctx, session) !== 'data-agent') {
          parts.push(renderAskKnowledgeRetrievePrompt())
        }
        const attachments = findAuthorizedSessionAttachmentsSync(session)
        if (attachments.size > 0) {
          parts.push(renderSessionAttachmentsPrompt(attachments))
        }
        return parts.join('\n\n')
      },
    }), 'desktop-ask-knowledge.prompt')
    if (ctx.get('tools') !== undefined) {
      ctx.effect(() => registerAskKnowledgeTools(ctx, {
        search: (request, signal) => searchLibraryPassages(this.config, this.home(), request, signal),
        read: (request, signal) => readLibraryPassage(this.config, this.home(), request, signal),
      }, undefined, this.config), 'desktop-ask-knowledge.tools')
    }
    ctx.effect(
      () => registerDocumentsService(ctx, this.config, {
        deleteDocument: (libraryId, documentId, signal) => this.deleteDocumentFenced(libraryId, documentId, signal),
      }),
      'desktop-ask-knowledge.documents-service',
    )
    this.ready = this.projectionReady.then(() => this.initialize())
    // Preserve the failure for callers while observing it until first use.
    void this.ready.catch((error: unknown) => { ctx.logger('ask-knowledge').warn(error) })
    ctx.effect(() => async () => {
      this.lifetime.abort()
      for (const upload of this.uploads.values()) {
        upload.cancelled = true
        upload.controller.abort(new AskKnowledgeError('ingest-failed', 'upload was cancelled'))
      }
      for (const run of this.documentRuns.values()) run.controller.abort()
      await Promise.allSettled([...this.documentRuns.values()].map(run => run.done))
      await Promise.allSettled([...this.documentMigrations.values()])
      await runner.dispose()
      await this.ready.catch((error: unknown) => { ctx.logger('ask-knowledge').warn(error) })
      await Promise.all([...this.uploads.values()].map(disposeUpload))
    })
  }

  /** Await the binding projection before the sidecar becomes ready. */
  protected async [Service.init](): Promise<void> {
    await this.projectionReady
  }

  /** Register the legacy and ordered binding projections and release them with this service. */
  private async openProjection(): Promise<void> {
    await this.ctx.effect(async () => {
      const legacyHandle = await this.ctx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
      const orderedHandle = await this.ctx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
      this.askKnowledgeBinding = legacyHandle
      this.askKnowledgeBindings = orderedHandle
      return async () => {
        await orderedHandle.dispose()
        await legacyHandle.dispose()
      }
    }, 'ask-knowledge binding projection')
  }

  private currentBindingsOf(session: Session): readonly AskKnowledgeBinding[] {
    const ordered: readonly AskKnowledgeBinding[] | undefined = this.askKnowledgeBindings?.stateOf(session)
    if (Array.isArray(ordered)) return [...(ordered as readonly AskKnowledgeBinding[])]
    const legacy = this.askKnowledgeBinding?.stateOf(session)
    return legacy == null ? [] : [legacy]
  }

  /**
   * Hold the overlay session mutex. Prompt and retrieve wrap this so remove
   * cannot take the library lock during an in-flight turn.
   * @param sessionId - Session identity.
   * @param fn - exclusive work.
   * @returns the work result.
   */
  override withSessionLock<T>(sessionId: SessionId, fn: () => Promise<T>): Promise<T> {
    return withSessionLock(sessionId, fn)
  }

  /**
   * List catalog rows. Does not run recover.
   * @param signal - caller lifetime.
   * @returns catalog rows.
   */
  override async listLibraries(signal?: AbortSignal): Promise<AskKnowledgeLibrary[]> {
    signal?.throwIfAborted()
    return listCatalog(this.home())
  }

  /**
   * List ingested raw documents for a vault.
   * @param request - library identity.
   * @param signal - caller lifetime.
   * @returns document file paths (e.g., `raw/sample.md`).
   */
  override async listLibraryDocuments(
    request: { libraryId: AskKnowledgeLibraryId },
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    signal?.throwIfAborted()
    const home = this.home()
    const row = await requireLibrary(home, request.libraryId)
    const vault = await assertVaultDir(home, row)
    let entries: string[]
    try {
      entries = await readdir(join(vault, 'raw'), { recursive: true })
    } catch (error: unknown) {
      /* v8 ignore next -- a vault without raw/ is an empty document set */
      if (isNotFound(error)) return []
      throw error
    }
    return entries.filter(entry => entry.toLowerCase().endsWith('.md')).sort()
  }

  /**
   * Create an empty vault and catalog row.
   * @param request - display name.
   * @param signal - caller lifetime.
   * @returns the new row.
   */
  override async createLibrary(
    request: { displayName: string; workspaceId?: WorkspaceId },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeLibrary> {
    signal?.throwIfAborted()
    const created = await createCatalogLibrary(this.home(), request.displayName)
    if (request.workspaceId !== undefined) {
      await placeLibraryShortcut(this.ctx, this.home(), created.id, request.workspaceId)
    }
    return created
  }

  /**
   * Rename a catalog row.
   * @param request - library id and new name.
   * @param signal - caller lifetime.
   * @returns the updated row.
   */
  override async renameLibrary(
    request: { libraryId: AskKnowledgeLibraryId; displayName: string },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeLibrary> {
    signal?.throwIfAborted()
    return renameCatalogLibrary(this.home(), request.libraryId, request.displayName)
  }

  /**
   * Remove a library: catalog → session mutexes → library.
   * @param request - library id.
   * @param signal - caller lifetime.
   */
  override async removeLibrary(
    request: { libraryId: AskKnowledgeLibraryId },
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    const home = this.home()
    await withCatalogLock(home, async () => {
      const document = await readCatalog(home)
      const current = document.libraries.find(row => row.id === request.libraryId)
      if (current === undefined) return
      const deleting = { ...current, deleting: true as const }
      await writeCatalog(home, {
        version: CATALOG_VERSION,
        libraries: document.libraries.map(row => row.id === request.libraryId ? deleting : row),
      })
      const sessionIds = await listBoundSessionIds(this.ctx, request.libraryId)
      await withSessionLocks(sessionIds, async () => {
        await withLibraryLock(request.libraryId, async () => {
          try {
            const vault = await assertVaultDir(home, deleting)
            await recoverPendingAudits(this.ctx, this.config, vault, signal)
          } catch (error: unknown) {
            if (error instanceof AskKnowledgeError && error.code === 'path-escape') throw error
          }
          for (const sessionId of sessionIds) {
            const live = this.ctx.get('sessions')?.get(sessionId)
            if (live !== undefined) {
              await unbindSession(this.ctx, sessionId, request.libraryId)
              continue
            }
            await unbindSession(this.ctx, sessionId, request.libraryId)
          }
          try {
            const vault = await assertVaultDir(home, deleting)
            await runSidecar(this.config, {
              command: 'cancel-library-jobs',
              vault,
              libraryId: request.libraryId,
            }, { signal })
            await rm(vault, { recursive: true, force: true })
          } catch (error: unknown) {
            /* v8 ignore next -- a row that passed recover uses the same vaultRelPath */
            if (error instanceof AskKnowledgeError && error.code === 'path-escape') throw error
          }
          const after = await readCatalog(home)
          await writeCatalog(home, {
            version: CATALOG_VERSION,
            libraries: after.libraries.filter(row => row.id !== request.libraryId),
          })
        })
      })
    })
  }

  private async validateAndRecoverAttach(
    libraryId: AskKnowledgeLibraryId,
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<{ readonly session: Session; readonly binding: AskKnowledgeBinding }> {
    const home = this.home()
    const row = await requireLibrary(home, libraryId)
    const session = this.ctx.get('sessions')?.get(sessionId)
    if (session === undefined) {
      throw new AskKnowledgeError('session-busy', `session ${sessionId} is not live`)
    }
    const vault = await assertVaultDir(home, row)
    await recoverPendingAudits(this.ctx, this.config, vault, signal)
    await healRejectedProposals(this.config, vault, signal)
    return {
      session,
      binding: { libraryId, displayName: row.displayName },
    }
  }

  private async touchLastUsedAdvisory(libraryId: AskKnowledgeLibraryId): Promise<void> {
    try {
      await touchLastUsed(this.home(), libraryId)
    } catch (error: unknown) {
      /* v8 ignore start -- last-used is advisory; attach already committed */
      if (!(error instanceof AskKnowledgeError) || error.code !== 'library-missing') throw error
      /* v8 ignore stop */
    }
  }

  /**
   * Validate and recover one library for ordered append onto a live Session
   * without publishing any Session event yet. Callers commit the resulting
   * `ask-knowledge/binding-appended` event atomically through
   * `ctx.sessions.appendDurable` and invoke `finalize()` only after commit
   * succeeds.
   * @param request - library and session identities.
   * @param signal - caller lifetime.
   * @returns validated binding metadata and a post-commit finalizer.
   */
  override async prepareAppend(
    request: {
      libraryId: AskKnowledgeLibraryId
      sessionId: SessionId
    },
    signal?: AbortSignal,
  ): Promise<{ readonly binding: AskKnowledgeBinding; finalize(): Promise<void> }> {
    signal?.throwIfAborted()
    const home = this.home()
    await withCatalogLock(home, async () => {
      await requireLibrary(home, request.libraryId)
    })
    const { binding } = await withSessionLock(request.sessionId, () =>
      withLibraryLock(request.libraryId, () =>
        this.validateAndRecoverAttach(request.libraryId, request.sessionId, signal),
      ),
    )
    return {
      binding,
      finalize: () => this.touchLastUsedAdvisory(request.libraryId),
    }
  }

  /**
   * Bind an existing Session to a library. Defaults to legacy replacement;
   * pass `mode: 'append'` for duplicate-free ordered binding starting from the
   * current projection.
   * @param request - library, session identity, and optional binding mode.
   * @param signal - caller lifetime.
   * @returns a lease whose rollback undoes this attach.
   */
  override async attach(
    request: {
      libraryId: AskKnowledgeLibraryId
      sessionId: SessionId
      mode?: 'replace' | 'append'
    },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeAttachLease> {
    signal?.throwIfAborted()
    const home = this.home()
    const mode = request.mode ?? 'replace'
    await withCatalogLock(home, async () => {
      await requireLibrary(home, request.libraryId)
    })
    const lease = await withSessionLock(request.sessionId, async () => {
      return await withLibraryLock(request.libraryId, async () => {
        const { session, binding } = await this.validateAndRecoverAttach(
          request.libraryId,
          request.sessionId,
          signal,
        )
        const previousBindings = this.currentBindingsOf(session)

        if (mode === 'append') {
          const priorEntry = previousBindings.find(item => item.libraryId === request.libraryId)
          const nextBindings = appendAskKnowledgeBinding(previousBindings, binding)
          const changed = nextBindings !== previousBindings
          if (changed) {
            session.append('ask-knowledge/binding-appended', {
              library: binding,
              bindings: nextBindings,
            })
          }
          return {
            binding,
            bindings: nextBindings,
            rollback: () => withSessionLock(request.sessionId, () => {
              if (!changed) return Promise.resolve()
              const live = this.ctx.get('sessions')?.get(request.sessionId)
              if (live === undefined) return Promise.resolve()
              const liveBindings = this.currentBindingsOf(live)
              if (priorEntry === undefined) {
                const restored = removeAskKnowledgeBinding(liveBindings, request.libraryId)
                if (restored !== liveBindings) {
                  live.append('ask-knowledge/binding-removed', {
                    libraryId: request.libraryId,
                    bindings: restored,
                  })
                }
              } else {
                const restored = appendAskKnowledgeBinding(liveBindings, priorEntry)
                if (restored !== liveBindings) {
                  live.append('ask-knowledge/binding-appended', {
                    library: priorEntry,
                    bindings: restored,
                  })
                }
              }
              return Promise.resolve()
            }),
          }
        }

        const firstPrev = previousBindings[0]
        const alreadySingleSame = previousBindings.length === 1
          && firstPrev !== undefined
          && firstPrev.libraryId === request.libraryId
          && firstPrev.displayName === binding.displayName
        if (!alreadySingleSame) {
          if (previousBindings.length === 1 && previousBindings[0] !== undefined && previousBindings[0].libraryId !== request.libraryId) {
            session.append('ask-knowledge/unbound', { libraryId: previousBindings[0].libraryId })
          }
          session.append('ask-knowledge/bound', binding)
        }
        const nextBindings = [binding]
        return {
          binding,
          bindings: nextBindings,
          rollback: () => withSessionLock(request.sessionId, () => {
            if (alreadySingleSame) return Promise.resolve()
            const live = this.ctx.get('sessions')?.get(request.sessionId)
            if (live !== undefined) {
              const first = previousBindings[0]
              if (first === undefined) {
                live.append('ask-knowledge/unbound', { libraryId: request.libraryId })
              } else {
                live.append('ask-knowledge/bound', first)
                let prefix: readonly AskKnowledgeBinding[] = [first]
                for (const item of previousBindings.slice(1)) {
                  prefix = appendAskKnowledgeBinding(prefix, item)
                  live.append('ask-knowledge/binding-appended', { library: item, bindings: prefix })
                }
              }
            }
            return Promise.resolve()
          }),
        }
      })
    })
    await this.touchLastUsedAdvisory(request.libraryId)
    return lease
  }

  /**
   * Detach one library from a Session's ordered bindings when `libraryId` is
   * provided, or clear every binding when omitted.
   * @param request - session identity and optional library id.
   * @param signal - caller lifetime.
   */
  override async detach(
    request: { sessionId: SessionId; libraryId?: AskKnowledgeLibraryId },
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    await withSessionLock(request.sessionId, () => {
      const session = this.ctx.get('sessions')?.get(request.sessionId)
      if (session === undefined) {
        throw new AskKnowledgeError('session-busy', `session ${request.sessionId} is not live`)
      }
      const current = this.currentBindingsOf(session)
      if (request.libraryId !== undefined) {
        if (!current.some(item => item.libraryId === request.libraryId)) return Promise.resolve()
        const remaining = removeAskKnowledgeBinding(current, request.libraryId)
        session.append('ask-knowledge/binding-removed', {
          libraryId: request.libraryId,
          bindings: remaining,
        })
        return Promise.resolve()
      }
      const first = current[0]
      if (first !== undefined) session.append('ask-knowledge/unbound', { libraryId: first.libraryId })
      return Promise.resolve()
    })
  }

  /**
   * Reorder a Session's bound libraries explicitly, starting from the current
   * projection.
   * @param request - session identity and desired library id order.
   * @param signal - caller lifetime.
   * @returns the updated ordered bindings.
   */
  override async reorderBindings(
    request: { sessionId: SessionId; libraryIds: readonly AskKnowledgeLibraryId[] },
    signal?: AbortSignal,
  ): Promise<readonly AskKnowledgeBinding[]> {
    signal?.throwIfAborted()
    return await withSessionLock(request.sessionId, () => {
      const session = this.ctx.get('sessions')?.get(request.sessionId)
      if (session === undefined) {
        throw new AskKnowledgeError('session-busy', `session ${request.sessionId} is not live`)
      }
      const current = this.currentBindingsOf(session)
      const reordered = reorderAskKnowledgeBindings(current, request.libraryIds)
      if (reordered !== current) {
        session.append('ask-knowledge/bindings-reordered', {
          libraryIds: [...request.libraryIds],
          bindings: reordered,
        })
      }
      return Promise.resolve(reordered)
    })
  }

  /**
   * Open an ingest upload.
   * @param request - library and original filename.
   * @param signal - caller lifetime.
   * @returns a handle used by append / finish.
   */
  override async beginIngest(
    request: { libraryId: AskKnowledgeLibraryId; filename: string },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeIngestHandle> {
    signal?.throwIfAborted()
    await requireLibrary(this.home(), request.libraryId)
    await this.ready
    const upload = await beginUpload(this.home(), request.libraryId, request.filename)
    this.uploads.set(upload.handle, upload)
    return upload.handle
  }

  /**
   * Append one base64 chunk. Disposes the temp upload if decoding or size checks fail.
   * @param request - handle and canonical base64 bytes.
   * @param signal - caller lifetime.
   */
  override async appendIngestChunk(
    request: { handle: AskKnowledgeIngestHandle; bytes: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const upload = this.uploads.get(request.handle)
    if (upload === undefined || upload.cancelled || this.cancelledHandles.has(request.handle)) {
      signal?.throwIfAborted()
      throw new AskKnowledgeError('ingest-failed', 'unknown ingest handle')
    }
    try {
      signal?.throwIfAborted()
      appendUpload(
        upload,
        decodeIngestChunk(request.bytes),
        this.config.maxIngestBytes ?? DEFAULT_MAX_INGEST_BYTES,
      )
    } catch (error) {
      this.uploads.delete(request.handle)
      await disposeUpload(upload)
      throw error
    }
  }

  /**
   * Abort an in-flight ingest or extract upload and remove its temp directory.
   * Unknown handles are idempotent no-ops.
   * @param request - upload handle to discard.
   * @param signal - caller lifetime.
   */
  async abortIngest(
    request: { handle: AskKnowledgeIngestHandle },
    signal?: AbortSignal,
  ): Promise<void> {
    this.cancelledHandles.add(request.handle)
    const upload = this.uploads.get(request.handle)
    if (upload !== undefined) {
      upload.cancelled = true
      upload.controller.abort(new AskKnowledgeError('ingest-failed', 'upload was cancelled'))
      this.uploads.delete(request.handle)
      await disposeUpload(upload)
    }
    signal?.throwIfAborted()
  }

  /**
   * Abort an in-flight session-only extract upload and remove its temp directory.
   * @param request - upload handle to discard.
   * @param signal - caller lifetime.
   */
  abortExtract(
    request: { handle: AskKnowledgeIngestHandle },
    signal?: AbortSignal,
  ): Promise<void> {
    return this.abortIngest(request, signal)
  }

  /**
   * Assemble chunks and run ingest → propose → apply.
   * @param request - handle and optional raw reuse path.
   * @param signal - caller lifetime.
   * @returns ingest status.
   */
  override async finishIngest(
    request: { handle: AskKnowledgeIngestHandle; reuseRawPath?: string },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeIngestResult> {
    const upload = this.uploads.get(request.handle)
    if (upload === undefined || upload.cancelled || this.cancelledHandles.has(request.handle)) {
      signal?.throwIfAborted()
      throw new AskKnowledgeError('ingest-failed', 'unknown ingest handle')
    }
    let conversionRun: { key: string; settle: () => void } | undefined
    try {
      signal?.throwIfAborted()
      this.requireSidecarHome()
      await this.ready
      const operationSignal = signal === undefined
        ? AbortSignal.any([this.lifetime.signal, upload.controller.signal])
        : AbortSignal.any([signal, this.lifetime.signal, upload.controller.signal])
      const uploadCancelled = (): boolean => upload.cancelled
      const assertNotCancelled = () => {
        if (uploadCancelled() || upload.controller.signal.aborted || this.cancelledHandles.has(request.handle) ||
          !this.uploads.has(request.handle)) {
          throw new AskKnowledgeError('ingest-failed', 'upload was cancelled')
        }
        operationSignal.throwIfAborted()
      }
      assertNotCancelled()
      if (request.reuseRawPath !== undefined) {
        throw new AskKnowledgeError('ingest-failed', 'Use the document Retry action; raw reuse cannot bypass spending approval')
      }
      await materializeUpload(upload)
      assertNotCancelled()
      const stored = await storeSourceOriginal(this.config, this.home(), upload.libraryId,
        upload.filename, createReadStream(upload.path), undefined, operationSignal)
      assertNotCancelled()
      const row = await requireLibrary(this.home(), upload.libraryId)
      const vault = await assertVaultDir(this.home(), row)
      const attempt = await getLibraryStartupAttempt(this.config, this.home(), upload.libraryId)
      const job = await createTrackedJob(this.config, this.home(), upload.libraryId, stored.document.id,
        stored.revision.revisionId, attempt, 'conversion')
      const controller = new AbortController()
      const conversionSignal = AbortSignal.any([operationSignal, controller.signal])
      const completion = Promise.withResolvers<undefined>()
      const key = `${upload.libraryId}:${stored.document.id}`
      if (this.deletingDocuments.has(key)) throw new AskKnowledgeError('ingest-failed', 'Document is being deleted')
      this.documentRuns.set(key, { controller, done: completion.promise })
      conversionRun = { key, settle: () => { completion.resolve(undefined) } }
      let converted: ConversionResult
      try {
        assertNotCancelled()
        converted = await convertSourceFile(this.config, upload.path, upload.filename, {
          maxBytes: this.config.maxConvertedBytes,
          timeoutMs: this.config.conversionTimeoutMs,
          signal: conversionSignal,
        })
        assertNotCancelled()
        conversionSignal.throwIfAborted()
      } catch (error) {
        const isCancelled = uploadCancelled() || upload.controller.signal.aborted || this.cancelledHandles.has(request.handle) ||
          controller.signal.aborted
        if (!this.deletingDocuments.has(key)) {
          await runSidecar(this.config, { command: 'record-conversion', vault, libraryId: upload.libraryId,
            documentId: stored.document.id, jobId: job.jobId, conversionStatus: isCancelled ? 'cancelled' : 'failed',
            error: error instanceof Error ? error.message : String(error) }, { signal: this.lifetime.signal })
        }
        throw error
      }
      if (!converted.markdown) {
        assertNotCancelled()
        conversionSignal.throwIfAborted()
        await runSidecar(this.config, { command: 'record-conversion', vault, libraryId: upload.libraryId,
          documentId: stored.document.id, jobId: job.jobId, revisionId: stored.revision.revisionId,
          conversion: converted.diagnostics, conversionStatus: converted.status,
          error: converted.error ?? converted.status }, { signal: conversionSignal })
        return { status: 'failed', retryable: true, error: converted.error ?? converted.status }
      }
      try {
        const rawRelPath = `raw/${stored.document.id}-${stored.revision.revisionId}.md`
        await withLibraryLock(upload.libraryId, async () => {
          assertNotCancelled()
          conversionSignal.throwIfAborted()
          if (this.deletingDocuments.has(key)) throw new AskKnowledgeError('ingest-failed', 'Document is being deleted')
          await requireLibrary(this.home(), upload.libraryId)
          assertNotCancelled()
          conversionSignal.throwIfAborted()
          await publishRawText(vault, rawRelPath, converted.markdown, conversionSignal)
        })
        assertNotCancelled()
        conversionSignal.throwIfAborted()
        await indexLibraryVault(this.config, this.home(), upload.libraryId, conversionSignal)
        assertNotCancelled()
        conversionSignal.throwIfAborted()
        await runSidecar(this.config, { command: 'plan-document', vault, libraryId: upload.libraryId,
          documentId: stored.document.id, revisionId: stored.revision.revisionId, jobId: job.jobId, rawPath: rawRelPath,
          conversion: converted.diagnostics, conversionStatus: converted.status,
          chunkChars: this.config.extractionChunkChars ?? 6000,
          contextChars: this.config.extractionContextChars ?? 2000,
          outputReserve: this.config.extractionOutputTokens ?? 4096 }, { signal: conversionSignal })
        assertNotCancelled()
        conversionSignal.throwIfAborted()
        await indexLibraryVault(this.config, this.home(), upload.libraryId, conversionSignal)
        assertNotCancelled()
        return { status: 'deferred', rawRelPath, deferredCount: 1 }
      } catch (error) {
        if (!this.deletingDocuments.has(key)) {
          await runSidecar(this.config, { command: 'record-conversion', vault, libraryId: upload.libraryId,
            documentId: stored.document.id, jobId: job.jobId,
            conversionStatus: conversionSignal.aborted || uploadCancelled() ? 'cancelled' : 'failed',
            conversion: converted.diagnostics, error: error instanceof Error ? error.message : String(error) },
          { signal: this.lifetime.signal })
        }
        throw error
      }
    } finally {
      if (conversionRun) {
        this.documentRuns.delete(conversionRun.key)
        conversionRun.settle()
      }
      this.uploads.delete(request.handle)
      await disposeUpload(upload)
    }
  }

  /**
   * Open a session-only extract upload. Does not require a library.
   * @param request - original filename.
   * @param signal - caller lifetime.
   * @returns a handle used by append / finish extract.
   */
  override async beginExtract(
    request: { filename: string },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeIngestHandle> {
    signal?.throwIfAborted()
    await this.ready
    const upload = await beginExtractUpload(this.home(), request.filename)
    this.uploads.set(upload.handle, upload)
    return upload.handle
  }

  /**
   * Append one base64 chunk to a session-only extract upload.
   * @param request - handle and canonical base64 bytes.
   * @param signal - caller lifetime.
   */
  override appendExtractChunk(
    request: { handle: AskKnowledgeIngestHandle; bytes: string },
    signal?: AbortSignal,
  ): Promise<void> {
    return this.appendIngestChunk(request, signal)
  }

  /**
   * Convert the assembled file to text and delete the temp file. Does not write catalog.
   * @param request - handle.
   * @param signal - caller lifetime.
   * @returns extracted text.
   */
  override async finishExtract(
    request: { handle: AskKnowledgeIngestHandle },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeExtractResult> {
    const upload = this.uploads.get(request.handle)
    if (upload === undefined || upload.cancelled || this.cancelledHandles.has(request.handle)) {
      signal?.throwIfAborted()
      throw new AskKnowledgeError('ingest-failed', 'unknown extract handle')
    }
    try {
      const extractSignal = signal === undefined
        ? AbortSignal.any([this.lifetime.signal, upload.controller.signal])
        : AbortSignal.any([signal, this.lifetime.signal, upload.controller.signal])
      const assertNotCancelled = () => {
        if (upload.cancelled || upload.controller.signal.aborted || this.cancelledHandles.has(request.handle) ||
          !this.uploads.has(request.handle)) {
          throw new AskKnowledgeError('ingest-failed', 'upload was cancelled')
        }
        extractSignal.throwIfAborted()
      }
      assertNotCancelled()
      if (!isDocxExtractFilename(upload.filename)) this.requireSidecarHome()
      await materializeUpload(upload)
      assertNotCancelled()
      const result = await convertUploadToText(this.config, upload, extractSignal)
      assertNotCancelled()
      return result
    } finally {
      this.uploads.delete(request.handle)
      await disposeUpload(upload)
    }
  }

  /**
   * Recover pending audits and return status.
   * @param request - library id.
   * @param signal - caller lifetime.
   * @returns catalog row plus pending audit count.
   */
  override async libraryStatus(
    request: { libraryId: AskKnowledgeLibraryId },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeStatus> {
    signal?.throwIfAborted()
    const row = await requireLibrary(this.home(), request.libraryId)
    try {
      this.requireSidecarHome()
      const vault = await assertVaultDir(this.home(), row)
      await withLibraryLock(request.libraryId, () =>
        recoverPendingAudits(this.ctx, this.config, vault, signal))
    } catch (error: unknown) {
      if (error instanceof AskKnowledgeError && error.code === 'path-escape') throw error
      // recover / sidecar failure still returns the catalog row
    }
    const [library] = (await listCatalog(this.home())).filter(item => item.id === row.id)
    /* v8 ignore next 3 -- requireLibrary already proved the row exists */
    if (library === undefined) {
      throw new AskKnowledgeError('library-missing', `unknown library ${request.libraryId}`)
    }
    let pending = 0
    try {
      const vault = await assertVaultDir(this.home(), row)
      pending = await pendingAuditCount(this.config, vault, signal)
    } catch {
      /* v8 ignore next -- pendingAuditCount swallows sidecar failures */
      pending = 0
    }
    return { library, pendingAuditCount: pending }
  }

  /**
   * Retrieve pages for already-validated terms.
   * @param request - library and terms.
   * @param signal - caller lifetime.
   * @returns a bounded bundle.
   */
  override retrieveBundle(
    request: { libraryId: AskKnowledgeLibraryId; terms: string[]; match?: 'all' | 'any' },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeBundle> {
    this.requireSidecarHome()
    return retrieveLibraryBundle(
      this.config,
      this.home(),
      request.libraryId,
      request.terms,
      this.bounds,
      signal,
      request.match,
    )
  }

  /**
   * Look up one term and attach sidecar body.
   * @param request - library, term, and optional continuation cursor.
   * @param signal - caller lifetime.
   * @returns lookup fields plus optional text.
   */
  override lookup(
    request: { libraryId: AskKnowledgeLibraryId; term: string; cursor?: string },
    signal?: AbortSignal,
  ): Promise<AskKnowledgeLookup> {
    this.requireSidecarHome()
    return lookupLibraryTerm(
      this.config,
      this.home(),
      request.libraryId,
      request.term,
      this.bounds,
      request.cursor,
      signal,
    )
  }

  /**
   * Place or refresh the workspace-folder symlink.
   * @param request - library and workspace.
   * @param signal - caller lifetime.
   * @returns whether the shortcut was written.
   */
  override async placeShortcut(
    request: { libraryId: AskKnowledgeLibraryId; workspaceId: WorkspaceId },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; path?: string; reason?: string }> {
    signal?.throwIfAborted()
    return placeLibraryShortcut(this.ctx, this.home(), request.libraryId, request.workspaceId)
  }

  /**
   * Reveal the vault in the host file manager.
   * @param request - library id.
   * @param signal - caller lifetime.
   */
  override async revealLibrary(
    request: { libraryId: AskKnowledgeLibraryId },
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    await revealLibraryVault(this.home(), request.libraryId)
  }

  /**
   * Record last-used time after a successful attach.
   * @param libraryId - catalog id.
   */
  async markUsed(libraryId: AskKnowledgeLibraryId): Promise<void> {
    await touchLastUsed(this.home(), libraryId)
  }

  /** Await source-registration repair and job recovery before accepting writes. */
  private async initialize(): Promise<void> {
    let home: string
    try { home = this.home() } catch (error) {
      if (error instanceof AskKnowledgeError && error.code === 'knowledge-home-missing') return
      throw error
    }
    await recoverUploadTemp(home)
    const catalog = await readCatalog(home)
    for (const library of catalog.libraries) {
      if (library.deleting) continue
      await recoverSourceRegistrations(this.config, home, library.id, this.lifetime.signal)
      const attempt = await initLibraryStartupAttempt(this.config, home, library.id)
      await recoverLibraryJobs(this.config, home, library.id, attempt)
    }
    await this.resumeDeletingRows(home)
  }

  /**
   * Discard an in-flight upload over the desktop Gateway.
   * @param request - upload handle to discard.
   */
  @Remote('abortIngest')
  async remoteAbortIngest(request: { handle: DocumentIngestHandle }): Promise<void> {
    await this.abortIngest(request, this.lifetime.signal)
  }

  /** List durable document state for the authenticated desktop connection.
   * @param libraryId - catalog library to inspect.
   * @returns retained source and processing status rows.
   */
  @Remote('documents')
  async remoteDocuments(libraryId: DocumentLibraryId): Promise<readonly DocumentView[]> {
    await this.ready
    const vault = await assertVaultDir(this.home(), await requireLibrary(this.home(), libraryId))
    let migration = this.documentMigrations.get(libraryId)
    if (!migration) {
      migration = new DocumentsServiceImpl(this.config).migrateLibrary(libraryId, this.lifetime.signal).then(
        () => undefined, (error: unknown) => error instanceof Error ? error.message : String(error),
      )
      this.documentMigrations.set(libraryId, migration)
    }
    await migration
    this.lifetime.signal.throwIfAborted()
    const result = await runSidecar(this.config, { command: 'document-status', vault, libraryId }, { signal: this.lifetime.signal })
    if (!Array.isArray(result.documents)) throw new Error('Invalid document status response')
    return result.documents as DocumentView[]
  }

  /** List registered documents even when legacy import fails.
   * @param libraryId - catalog library to inspect.
   * @returns documents and an independently displayed migration warning.
   */
  @Remote('documentList')
  async remoteDocumentList(libraryId: DocumentLibraryId): Promise<DocumentListView> {
    const documents = await this.remoteDocuments(libraryId)
    const migrationWarning = await this.documentMigrations.get(libraryId)
    return { documents, ...migrationWarning === undefined ? {} : { migrationWarning } }
  }

  /** Apply a document lifecycle operation; approval identifies the exact estimate displayed.
   * @param request - document, operation and explicit spending authorization.
   */
  @Remote('documentAction')
  async remoteDocumentAction(request: DocumentActionRequest): Promise<void> {
    await this.performDocumentAction(request)
  }

  /**
   * Acknowledge accepted processing without retaining the caller's RPC for the job duration.
   * @param request - retry or explicitly approved extraction operation.
   */
  @Remote('startDocumentAction')
  async remoteStartDocumentAction(request: DocumentActionRequest): Promise<void> {
    if (!['approve', 'resume', 'retry'].includes(request.action)) throw new Error('Unsupported background document action')
    const accepted = Promise.withResolvers<undefined>()
    let admitted = false
    const work = this.performDocumentAction(request, () => { admitted = true; accepted.resolve(undefined) })
    void work.catch((error: unknown) => { if (admitted) this.ctx.logger('ask-knowledge').warn(error) })
    await Promise.race([accepted.promise, work])
  }

  private async performDocumentAction(request: DocumentActionRequest, accepted?: () => void): Promise<void> {
    await this.ready
    const { libraryId, documentId, action } = request
    if (!['original', 'text', 'sources', 'retry', 'resume', 'cancel', 'approve', 'delete'].includes(action)) {
      throw new Error('Unsupported document action')
    }
    const vault = await assertVaultDir(this.home(), await requireLibrary(this.home(), libraryId))
    const key = `${libraryId}:${documentId}`
    if (action === 'delete') {
      await this.deleteDocumentFenced(libraryId, documentId, this.lifetime.signal)
      return
    }
    if (this.deletingDocuments.has(key)) throw new Error('Document is being deleted')
    if (action === 'cancel') {
      const run = this.documentRuns.get(key)
      run?.controller.abort()
      await runSidecar(this.config, { command: 'document-action', vault, libraryId, documentId, action }, { signal: this.lifetime.signal })
      await run?.done.catch((error: unknown) => { if (!run.controller.signal.aborted) throw error })
      return
    }
    if (action === 'original' || action === 'text' || action === 'sources') {
      const documents = await this.remoteDocuments(libraryId)
      const document = documents.find(item => item.id === documentId)
      if (!document) throw new Error('Document is not in this library')
      if (!canOpenNativePath()) throw new Error('Host cannot open local files')
      let bytes: Uint8Array
      let filename: string
      if (action === 'original') {
        const original = await readSourceOriginal(
          this.config, this.home(), libraryId, RevisionId(document.revisionId), this.lifetime.signal,
        )
        bytes = original.bytes
        filename = document.filename
      } else {
        const result = await runSidecar(this.config, { command: 'document-location', vault, libraryId, documentId, action },
          { signal: this.lifetime.signal })
        if (action === 'sources') {
          if (typeof result.text !== 'string') throw new Error('Document source information is unavailable')
          bytes = Buffer.from(result.text)
          filename = document.filename + '-sources.txt'
        } else {
          if (typeof result.path !== 'string') throw new Error('Document has no extracted text')
          const path = join(vault, result.path)
          const rel = relative(await realpath(vault), await realpath(path))
          if (rel.startsWith('..') || isAbsolute(rel) || (await lstat(path)).isSymbolicLink()) throw new Error('Linked document refused')
          bytes = await readFile(path)
          filename = document.filename + '-text.txt'
        }
      }
      const path = await withLibraryLock(libraryId, async () => {
        if (this.deletingDocuments.has(key)) throw new Error('Document is being deleted')
        const docRes = await runSidecar(
          this.config,
          { command: 'get-document', vault, documentId },
          { signal: this.lifetime.signal },
        )
        const docRec = docRes.document as { libraryId?: string } | null
        if (!docRec || docRec.libraryId !== libraryId) throw new Error('Document is not in this library')
        return await createDocumentViewFile(vault, documentId, filename, bytes, this.lifetime.signal)
      })
      await (action === 'original' ? openNativeAssociatedPath : openNativeTextFile)(path, this.lifetime.signal)
      return
    }
    if (action === 'retry') {
      const document = (await this.remoteDocuments(libraryId)).find(item => item.id === documentId)
      if (!document) throw new Error('Document is not in this library')
      if (document.stage === 'conversion') {
        if (this.deletingDocuments.has(key)) throw new Error('Document is being deleted')
        if (this.documentRuns.has(key)) throw new Error('Document conversion is already running')
        if (document.status === 'cancelled') throw new Error('Cancelled conversion cannot be retried')
        const controller = new AbortController()
        const retrySignal = AbortSignal.any([controller.signal, this.lifetime.signal])
        const settled = Promise.withResolvers<undefined>()
        this.documentRuns.set(key, { controller, done: settled.promise })
        let retryJob: Awaited<ReturnType<typeof createTrackedJob>> | undefined
        let planned = false
        let retryConversion: ConversionResult | undefined
        let conversionInput: IngestUpload | undefined
        try {
          const attempt = await getLibraryStartupAttempt(this.config, this.home(), libraryId)
          retryJob = await createTrackedJob(this.config, this.home(), libraryId, documentId,
            RevisionId(document.revisionId), attempt, 'conversion')
          retrySignal.throwIfAborted()
          accepted?.()
          const original = await readSourceOriginal(
            this.config, this.home(), libraryId, RevisionId(document.revisionId), retrySignal,
          )
          conversionInput = await beginUpload(this.home(), libraryId, document.filename)
          appendUpload(conversionInput, Buffer.from(original.bytes.buffer, original.bytes.byteOffset, original.bytes.byteLength),
            original.bytes.byteLength)
          await materializeUpload(conversionInput)
          retrySignal.throwIfAborted()
          const converted = await convertSourceFile(this.config, conversionInput.path, document.filename, {
            maxBytes: this.config.maxConvertedBytes,
            timeoutMs: this.config.conversionTimeoutMs,
            signal: retrySignal,
          })
          retryConversion = converted
          retrySignal.throwIfAborted()
          if (!converted.markdown) throw new Error(converted.error ?? converted.status)
          const rawPath = `raw/${documentId}-${document.revisionId}.md`
          await withLibraryLock(libraryId, async () => {
            retrySignal.throwIfAborted()
            await publishRawText(vault, rawPath, converted.markdown, retrySignal)
          })
          retrySignal.throwIfAborted()
          await indexLibraryVault(this.config, this.home(), libraryId, retrySignal)
          retrySignal.throwIfAborted()
          await runSidecar(this.config, { command: 'plan-document', vault, libraryId, documentId,
            revisionId: document.revisionId, jobId: retryJob.jobId, rawPath,
            conversion: converted.diagnostics, conversionStatus: converted.status,
            chunkChars: this.config.extractionChunkChars ?? 6000, contextChars: this.config.extractionContextChars ?? 2000,
            outputReserve: this.config.extractionOutputTokens ?? 4096 },
          { signal: retrySignal })
          planned = true
          retrySignal.throwIfAborted()
          await indexLibraryVault(this.config, this.home(), libraryId, retrySignal)
          return
        } catch (error) {
          if (!planned) await runSidecar(this.config, { command: 'record-conversion', vault, libraryId, documentId,
            ...retryJob ? { jobId: retryJob.jobId } : {},
            conversionStatus: retrySignal.aborted ? 'cancelled'
              : retryConversion && !retryConversion.markdown ? retryConversion.status : 'failed',
            conversion: retryConversion?.diagnostics ?? {},
            error: error instanceof Error ? error.message : String(error) }, { signal: this.lifetime.signal })
          throw error
        } finally {
          try { if (conversionInput) await disposeUpload(conversionInput) } finally {
            if (this.documentRuns.get(key)?.controller === controller) this.documentRuns.delete(key)
            settled.resolve(undefined)
          }
        }
      }
      await runSidecar(this.config, { command: 'document-action', vault, libraryId, documentId, action }, { signal: this.lifetime.signal })
      return
    }
    if (this.deletingDocuments.has(key)) throw new Error('Document is being deleted')
    if (this.documentRuns.has(key)) throw new Error('Document extraction is already running')
    if (!request.planHash || !Number.isSafeInteger(request.approvedTokens) || (request.approvedTokens ?? 0) < 1) {
      throw new Error('Review the complete document estimate and approve its budget first')
    }
    const controller = new AbortController()
    const runSignal = AbortSignal.any([controller.signal, this.lifetime.signal])
    const completion = Promise.withResolvers<undefined>()
    this.documentRuns.set(key, { controller, done: completion.promise })
    let admitted = false
    let admittedStartupAttempt: number | undefined
    const execute = { command: 'execute-document', vault, libraryId, documentId,
      expectedPlanHash: request.planHash, approvedTokens: request.approvedTokens,
      requireExistingApproval: action === 'resume',
      ...request.uncertainOutcome === 'replay' ? { uncertainOutcome: request.uncertainOutcome } : {} }
    try {
      const env = await resolveProposeEnv(this.ctx)
      if (accepted) {
        const admission = await runSidecar(this.config, { ...execute, admitOnly: true }, { env, signal: runSignal })
        if (admission.status !== 'completed' && !Number.isSafeInteger(admission.startupAttempt)) {
          throw new Error('Document admission omitted its startup generation')
        }
        admittedStartupAttempt = typeof admission.startupAttempt === 'number' ? admission.startupAttempt : undefined
        admitted = true
        runSignal.throwIfAborted()
        accepted()
      }
      let status: unknown
      do {
        runSignal.throwIfAborted()
        const batch = await runSidecar(this.config, { ...execute, maxChunks: 1 }, {
          env, signal: runSignal, timeoutMs: this.config.extractionTimeoutMs ?? 1800000,
        })
        status = batch.status
      } while (status === 'queued')
    } catch (error) {
      if (admitted && admittedStartupAttempt !== undefined && !this.lifetime.signal.aborted) {
        await runSidecar(this.config, { command: 'document-action', vault, libraryId, documentId, action: 'pause', expectedPlanHash: request.planHash, expectedStartupAttempt: admittedStartupAttempt,
          error: error instanceof Error ? error.message : String(error) }, { signal: this.lifetime.signal })
      }
      throw error
    } finally {
      if (this.documentRuns.get(key)?.controller === controller) this.documentRuns.delete(key)
      completion.resolve(undefined)
    }
  }

  private async deleteDocumentFenced(
    libraryId: AskKnowledgeLibraryId,
    documentId: DocumentId,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; impactedWikiPages: readonly string[] }> {
    const key = `${libraryId}:${documentId}`
    if (this.deletingDocuments.has(key)) throw new Error('Document deletion is already running')
    this.deletingDocuments.add(key)
    try {
      for (;;) {
        let activeRun = this.documentRuns.get(key)
        while (activeRun !== undefined) {
          const current = activeRun
          current.controller.abort()
          await current.done.catch((error: unknown) => { if (!current.controller.signal.aborted) throw error })
          activeRun = this.documentRuns.get(key)
        }
        const completed = await withLibraryLock(libraryId, async () => {
          signal?.throwIfAborted()
          const racingRun = this.documentRuns.get(key)
          if (racingRun !== undefined) {
            // Release the library mutex before awaiting racingRun.done to avoid AB-BA deadlock.
            racingRun.controller.abort()
            return undefined
          }
          const vault = await assertVaultDir(this.home(), await requireLibrary(this.home(), libraryId))
          const res = await runSidecar(
            this.config,
            { command: 'delete-document', vault, libraryId, documentId },
            { signal: signal ?? this.lifetime.signal },
          )
          const deletedFilenames = Array.isArray(res.deletedFilenames)
            ? res.deletedFilenames.filter((name): name is string => typeof name === 'string')
            : []
          await removeDocumentViewFiles(vault, documentId, deletedFilenames)
          return {
            ok: res.ok,
            impactedWikiPages: Array.isArray(res.impactedWikiPages)
              ? res.impactedWikiPages.filter((page): page is string => typeof page === 'string')
              : [],
          }
        })
        if (completed !== undefined) return completed
      }
    } finally {
      this.deletingDocuments.delete(key)
    }
  }

  private home(): string {
    return resolveKnowledgeHome(this.config)
  }

  private requireSidecarHome(): string {
    return resolveSidecarHome(this.config)
  }

  private async resumeDeletingRows(home: string): Promise<void> {
    const document = await readCatalog(home)
    for (const row of document.libraries) {
      if (row.deleting === true) {
        await this.removeLibrary({ libraryId: row.id })
      }
    }
  }
}

void catalogPath
void resumeDeleting

/**
 * Current Agent preset of a Session, when the projection is registered.
 * @param ctx - Host context.
 * @param session - live Session.
 * @returns the preset id, or undefined when the unit is absent.
 */
function sessionPreset(ctx: Context, session: Session): string | undefined {
  return ctx.get('agentPresets')?.presetOf(session) ?? undefined
}

/** Publish complete normalized bytes without exposing an unfinished .md file. */
async function publishRawText(vault: string, relativePath: string, text: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const directory = join(vault, 'raw')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('Linked raw directory refused')
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    await file.writeFile(text, 'utf8')
    await file.sync()
  } finally { await file.close() }
  try {
    signal.throwIfAborted()
    const target = join(vault, relativePath)
    try { await link(temporary, target) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || (await lstat(target)).isSymbolicLink()
        || await readFile(target, 'utf8') !== text) throw error
    }
  } finally { await unlink(temporary) }
}
