/**
 * Task-scoped pre-resolution credential access gate and collaboration-transition containment.
 *
 * Enforces personal-credential isolation ahead of `ctx.credentials.resolve()`,
 * `ctx.credentials.readRecord()`, `ctx.credentials.modifyRecord()`, token refreshes,
 * inherited process environment lookups, and dotenv fallbacks outside authorized
 * single-user local tasks.
 *
 * @module @deepseek-ai/dsh-credentials
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** Execution privacy mode controlling personal credential eligibility for a task. */
export type CredentialAccessMode = 'local_single_user' | 'collaborative' | 'cloud_project'

/** Credential provider read/write operations guarded ahead of secret resolution. */
export type CredentialAccessOperation = 'resolve' | 'readRecord' | 'modifyRecord'

/** Structured denial codes thrown by {@link CredentialAccessDeniedError}. */
export type CredentialAccessDenialCode =
  | 'PERSONAL_CREDENTIAL_BLOCKED'
  | 'UNCONFIRMED_SHARED_CREDENTIAL'
  | 'COLLABORATION_TRANSITION_CANCELLED'

/** Error raised when a task or external gate denies credential resolution or mutation. */
export class CredentialAccessDeniedError extends Error {
  /** Machine-readable denial code. */
  readonly code: CredentialAccessDenialCode
  /** Guarded credential provider operation. */
  readonly operation: CredentialAccessOperation
  /** Requested `CredentialRef` or `CredentialKey` name (never a secret value). */
  readonly target: string
  /** Task identifier active when access was denied, or `null` when raised by an unscoped gate. */
  readonly taskId: string | null

  constructor(
    code: CredentialAccessDenialCode,
    operation: CredentialAccessOperation,
    target: string,
    taskId: string | null,
    message: string,
  ) {
    super(message)
    this.name = 'CredentialAccessDeniedError'
    this.code = code
    this.operation = operation
    this.target = target
    this.taskId = taskId
  }
}

/** Policy configuration describing which credentials a task scope may access. */
export interface CredentialAccessScopeInput {
  /** Unique task identifier owning this credential scope. */
  readonly taskId: string
  /** Initial execution mode for the task. */
  readonly mode: CredentialAccessMode
  /** Reference names permitted by shared or cloud project config (still require explicit local confirmation). */
  readonly allowedRefs?: ReadonlySet<string> | readonly string[] | undefined
  /** Record keys permitted by shared or cloud project config (still require explicit local confirmation). */
  readonly allowedKeys?: ReadonlySet<string> | readonly string[] | undefined
  /** Reference names explicitly confirmed by the local user for this non-single-user task. */
  readonly explicitLocalConfirmedRefs?: ReadonlySet<string> | readonly string[] | undefined
  /** Record keys explicitly confirmed by the local user for this non-single-user task. */
  readonly explicitLocalConfirmedKeys?: ReadonlySet<string> | readonly string[] | undefined
  /** Optional persisted epoch when restoring a durable task scope across restart (defaults to `1`, or `2` when restored transitioned). */
  readonly initialEpoch?: number | undefined
  /** Optional persisted collaboration-transition state when restoring a durable task scope across restart. */
  readonly initialTransitionedToCollaboration?: boolean | undefined
}

/** Hook evaluated before a credential provider resolves, reads, or modifies a secret. */
export type CredentialAccessGate = (
  operation: CredentialAccessOperation,
  target: string,
  activeTaskId: string | null,
) => void

/** Mutable live state shared across a task and any delegated async calls or seats inheriting its scope. */
export interface LiveCredentialTaskScope {
  /** Owning task identifier. */
  readonly taskId: string
  /** Current execution mode (`local_single_user`, `collaborative`, or `cloud_project`). */
  readonly mode: CredentialAccessMode
  /** True once a formerly single-user local task transitioned into multi-member collaboration. */
  readonly transitionedToCollaboration: boolean
  /** Monotonic epoch incremented on collaboration transition to invalidate prior in-flight results. */
  readonly epoch: number
  /** Abort signal cancelled immediately when the task transitions into collaboration. */
  readonly signal: AbortSignal
  /** Register an in-flight personal-connector call or delegated seat controller to abort on transition. */
  attachChildAbortController(controller: AbortController): () => void
  /** Run an operation inside this live credential scope (propagating via `AsyncLocalStorage`). */
  run<T>(fn: () => T): T
  /**
   * Immediately transition this task into multi-member collaboration: invalidates personal authorizations,
   * advances the task epoch, and aborts the root signal plus every attached in-flight call or delegated seat.
   *
   * @param reason - Optional non-secret diagnostic reason attached to abort signals.
   * @param targetMode - Collaborative target mode (`collaborative` or `cloud_project`, defaults to `collaborative`).
   * @returns New monotonic scope epoch after the transition.
   */
  transitionToCollaboration(reason?: string, targetMode?: 'collaborative' | 'cloud_project'): number
  /**
   * Return whether a personal-connector result started at `startedEpoch` may still enter task state.
   *
   * @param startedEpoch - Scope epoch recorded before the personal operation began.
   * @returns `true` only when the task remains single-user local at the same epoch.
   */
  isPersonalResultAdmissible(startedEpoch: number): boolean
  /**
   * Gate a completed personal-connector result before it can enter shared context, caches, or deliverables.
   *
   * @param startedEpoch - Scope epoch recorded before the personal operation began.
   * @param value - Completed personal result payload.
   * @returns Admitted value when still valid, or `{ admitted: false }` when contained after transition.
   */
  containPersonalResult<T>(
    startedEpoch: number,
    value: T,
  ): { readonly admitted: true; readonly value: T } | { readonly admitted: false; readonly code: CredentialAccessDenialCode }
}

interface InternalTaskScopeState {
  readonly taskId: string
  mode: CredentialAccessMode
  transitionedToCollaboration: boolean
  epoch: number
  readonly allowedRefs: ReadonlySet<string>
  readonly allowedKeys: ReadonlySet<string>
  readonly explicitLocalConfirmedRefs: ReadonlySet<string>
  readonly explicitLocalConfirmedKeys: ReadonlySet<string>
  readonly rootController: AbortController
  readonly childControllers: Set<AbortController>
}

const activeScopeStorage = new AsyncLocalStorage<InternalTaskScopeState>()
const modelProviderAuthStorage = new AsyncLocalStorage<boolean>()

/**
 * Execute host LLM provider authentication (`resolve`, `readRecord`, `modifyRecord`) outside
 * personal-connector blocking and taint accounting while preserving any active task scope for
 * surrounding model and tool execution.
 *
 * @param fn - Provider authentication callback.
 * @returns Callback result.
 */
export function runAsModelProviderAuth<T>(fn: () => T): T {
  return modelProviderAuthStorage.run(true, fn)
}

/**
 * Return whether the current `AsyncLocalStorage` context is executing registered host model
 * provider authentication rather than a personal connector or tool credential access.
 *
 * @returns `true` inside {@link runAsModelProviderAuth}.
 */
export function isModelProviderAuthContext(): boolean {
  return modelProviderAuthStorage.getStore() === true
}

function toStringSet(values: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> {
  if (values === undefined) return new Set<string>()
  return values instanceof Set ? values : new Set<string>(values)
}

/**
 * Create a live task credential scope controlling pre-resolution credential access and
 * collaboration-transition cancellation for a task and any async/delegated seats it spawns.
 *
 * @param input - Initial task mode and optional confirmed shared credential allowlists.
 * @returns Live task credential scope handle.
 */
export function createCredentialTaskScope(input: CredentialAccessScopeInput): LiveCredentialTaskScope {
  const initialTransitioned = input.initialTransitionedToCollaboration === true
  const initialEpoch = input.initialEpoch !== undefined && Number.isInteger(input.initialEpoch) && input.initialEpoch >= 1
    ? input.initialEpoch
    : (initialTransitioned ? 2 : 1)
  const state: InternalTaskScopeState = {
    taskId: input.taskId,
    mode: initialTransitioned && input.mode === 'local_single_user' ? 'collaborative' : input.mode,
    transitionedToCollaboration: initialTransitioned,
    epoch: initialEpoch,
    allowedRefs: toStringSet(input.allowedRefs),
    allowedKeys: toStringSet(input.allowedKeys),
    explicitLocalConfirmedRefs: toStringSet(input.explicitLocalConfirmedRefs),
    explicitLocalConfirmedKeys: toStringSet(input.explicitLocalConfirmedKeys),
    rootController: new AbortController(),
    childControllers: new Set<AbortController>(),
  }

  return {
    get taskId() { return state.taskId },
    get mode() { return state.mode },
    get transitionedToCollaboration() { return state.transitionedToCollaboration },
    get epoch() { return state.epoch },
    get signal() { return state.rootController.signal },

    attachChildAbortController(controller: AbortController): () => void {
      if (state.rootController.signal.aborted) {
        controller.abort(state.rootController.signal.reason)
        return () => undefined
      }
      state.childControllers.add(controller)
      return () => {
        state.childControllers.delete(controller)
      }
    },

    run<T>(fn: () => T): T {
      return activeScopeStorage.run(state, fn)
    },

    transitionToCollaboration(
      reason = 'Task transitioned to multi-member collaboration',
      targetMode: 'collaborative' | 'cloud_project' = 'collaborative',
    ): number {
      if (!state.transitionedToCollaboration || state.mode === 'local_single_user') {
        state.mode = targetMode
        state.transitionedToCollaboration = true
        state.epoch += 1
        const abortReason = new CredentialAccessDeniedError(
          'COLLABORATION_TRANSITION_CANCELLED',
          'resolve',
          '*',
          state.taskId,
          reason,
        )
        state.rootController.abort(abortReason)
        for (const child of [...state.childControllers]) {
          child.abort(abortReason)
        }
        state.childControllers.clear()
      } else if (targetMode === 'cloud_project' && state.mode !== 'cloud_project') {
        state.mode = 'cloud_project'
      }
      return state.epoch
    },

    isPersonalResultAdmissible(startedEpoch: number): boolean {
      return state.mode === 'local_single_user'
        && !state.transitionedToCollaboration
        && state.epoch === startedEpoch
    },

    containPersonalResult<T>(startedEpoch: number, value: T) {
      if (
        state.mode === 'local_single_user'
        && !state.transitionedToCollaboration
        && state.epoch === startedEpoch
      ) {
        return { admitted: true as const, value }
      }
      return {
        admitted: false as const,
        code: state.transitionedToCollaboration
          ? 'COLLABORATION_TRANSITION_CANCELLED' as const
          : 'PERSONAL_CREDENTIAL_BLOCKED' as const,
      }
    },
  }
}

/**
 * Return the active task identifier from the current `AsyncLocalStorage` credential scope, or `null`.
 *
 * @returns Active task identifier or `null` when outside any scoped task.
 */
export function currentCredentialTaskId(): string | null {
  return activeScopeStorage.getStore()?.taskId ?? null
}

/**
 * Evaluate the active `AsyncLocalStorage` task credential scope for one guarded provider operation.
 * Throws {@link CredentialAccessDeniedError} when access is disallowed.
 *
 * @param operation - Provider operation (`resolve`, `readRecord`, or `modifyRecord`).
 * @param target - Requested `CredentialRef` or `CredentialKey` identifier.
 */
export function assertActiveCredentialScopeAllows(
  operation: CredentialAccessOperation,
  target: string,
): void {
  if (isModelProviderAuthContext()) return
  const scope = activeScopeStorage.getStore()
  if (scope === undefined || scope.mode === 'local_single_user') return

  const allowedSet = operation === 'resolve' ? scope.allowedRefs : scope.allowedKeys
  const confirmedSet = operation === 'resolve'
    ? scope.explicitLocalConfirmedRefs
    : scope.explicitLocalConfirmedKeys

  if (allowedSet.has(target)) {
    if (confirmedSet.has(target)) return
    if (scope.transitionedToCollaboration) {
      throw new CredentialAccessDeniedError(
        'COLLABORATION_TRANSITION_CANCELLED',
        operation,
        target,
        scope.taskId,
        `Credential ${operation} for "${target}" was cancelled because task "${scope.taskId}" transitioned to collaboration`,
      )
    }
    throw new CredentialAccessDeniedError(
      'UNCONFIRMED_SHARED_CREDENTIAL',
      operation,
      target,
      scope.taskId,
      `Shared or cloud project task "${scope.taskId}" cannot access local credential "${target}" without explicit local user confirmation`,
    )
  }

  if (scope.transitionedToCollaboration) {
    throw new CredentialAccessDeniedError(
      'COLLABORATION_TRANSITION_CANCELLED',
      operation,
      target,
      scope.taskId,
      `Credential ${operation} for "${target}" was cancelled because task "${scope.taskId}" transitioned to collaboration`,
    )
  }

  throw new CredentialAccessDeniedError(
    'PERSONAL_CREDENTIAL_BLOCKED',
    operation,
    target,
    scope.taskId,
    `Personal credential ${operation} for "${target}" is blocked in ${scope.mode} task "${scope.taskId}"`,
  )
}
