/**
 * Error classes for catalog storage, concurrent write refusal, revision conflicts, and provisioning.
 * @module @deepseek-ai/dsh-experimental-assistant-registry/errors
 */

import {
  REVISION_CONFLICT_CODE,
  isRevisionConflictCode,
  type RevisionConflictDetails,
} from './types.ts'

export { REVISION_CONFLICT_CODE, type RevisionConflictDetails }

/**
 * Thrown when another host or process already holds the exclusive kernel write lease on the catalog.
 */
export class CatalogAlreadyOwnedError extends Error {
  constructor(public readonly lockPath: string) {
    super(`Catalog is already owned by another writer (lock held at: ${lockPath})`)
    this.name = 'CatalogAlreadyOwnedError'
  }
}

/**
 * Thrown when an update or archive operation specifies an expected revision that does not match the stored entity's current revision.
 */
export class RevisionConflictError extends Error {
  /** Stable structured error code matching the Remote revision-conflict code. */
  public readonly code = REVISION_CONFLICT_CODE

  constructor(
    public readonly entityKind: string,
    public readonly entityId: string,
    public readonly expectedRevision: number,
    public readonly actualRevision: number,
  ) {
    super(
      `Revision conflict on ${entityKind} '${entityId}': expected revision ${expectedRevision}, but found ${actualRevision}`,
    )
    this.name = 'RevisionConflictError'
  }
}

/**
 * Extract structured revision-conflict details from a local {@link RevisionConflictError}
 * or a serialized Remote failure carrying {@link REVISION_CONFLICT_CODE}.
 * @param error - thrown value to inspect.
 * @returns structured conflict details when recognized, or undefined otherwise.
 */
export function getRevisionConflictDetails(error: unknown): RevisionConflictDetails | undefined {
  if (error instanceof RevisionConflictError) {
    return {
      entityKind: error.entityKind,
      entityId: error.entityId,
      expectedRevision: error.expectedRevision,
      actualRevision: error.actualRevision,
    }
  }
  if (!isRevisionConflictCode(error)) return undefined
  const record = error as { details?: unknown }
  if (typeof record.details !== 'object' || record.details === null) return undefined
  const details = record.details as {
    entityKind?: unknown
    entityId?: unknown
    expectedRevision?: unknown
    actualRevision?: unknown
  }
  if (
    typeof details.entityKind !== 'string' ||
    typeof details.entityId !== 'string' ||
    typeof details.expectedRevision !== 'number' ||
    typeof details.actualRevision !== 'number'
  ) {
    return undefined
  }
  return {
    entityKind: details.entityKind,
    entityId: details.entityId,
    expectedRevision: details.expectedRevision,
    actualRevision: details.actualRevision,
  }
}

/**
 * Check whether an error represents an optimistic-concurrency revision conflict,
 * either directly or across the Remote boundary.
 * @param error - thrown value to inspect.
 * @returns true when the error carries {@link REVISION_CONFLICT_CODE}.
 */
export function isRevisionConflictError(error: unknown): boolean {
  return error instanceof RevisionConflictError || isRevisionConflictCode(error)
}

/**
 * Thrown when attempting to reuse an existing operation ID with a different payload.
 */
export class ProvisioningConflictError extends Error {
  constructor(
    public readonly operationId: string,
    public readonly existingFingerprint: string,
    public readonly attemptedFingerprint: string,
  ) {
    super(
      `Provisioning operation '${operationId}' already exists with a different payload fingerprint (existing: ${existingFingerprint}, attempted: ${attemptedFingerprint})`,
    )
    this.name = 'ProvisioningConflictError'
  }
}

/**
 * Thrown when resuming or querying an operation that halted in an ambiguous state requiring explicit inspection or repair.
 */
export class AmbiguousAllocationError extends Error {
  constructor(
    public readonly operationId: string,
    public readonly checkpoint: string,
    public readonly failureReason?: string  ,
  ) {
    super(
      `Provisioning operation '${operationId}' halted in an ambiguous allocation state at checkpoint '${checkpoint}' and requires repair${failureReason ? `: ${failureReason}` : ''}`,
    )
    this.name = 'AmbiguousAllocationError'
  }
}

/**
 * Thrown when scheduling a round that violates configured bounds (e.g. maxSeatsPerRound).
 */
export class RoundBoundsExceededError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoundBoundsExceededError'
  }
}
