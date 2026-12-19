/**
 * Runtime brand constructors for opaque Project Workspace identifiers.
 * Kept separate from `./types.ts` so the `/types` export remains strictly type-only.
 * @module @deepseek-ai/dsh-experimental-project-workspace/ids
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  ProjectActivityId as ProjectActivityIdBrand,
  ProjectPlanCardId as ProjectPlanCardIdBrand,
} from './types.ts'

/** Stable identifier of one transactional project Plan card (see `src/types.ts`). */
export type ProjectPlanCardId = ProjectPlanCardIdBrand

/**
 * Brand a raw string as a {@link ProjectPlanCardId}.
 * @param id - Raw plan card identifier.
 * @returns Branded card identifier.
 */
export function ProjectPlanCardId(id: string): ProjectPlanCardId {
  return brandString<ProjectPlanCardId>(id)
}

/** Stable identifier of one project Activity entry (see `src/types.ts`). */
export type ProjectActivityId = ProjectActivityIdBrand

/**
 * Brand a raw string as a {@link ProjectActivityId}.
 * @param id - Raw activity entry identifier.
 * @returns Branded activity identifier.
 */
export function ProjectActivityId(id: string): ProjectActivityId {
  return brandString<ProjectActivityId>(id)
}
