/**
 * Verified person identity for one opt-in private assistant route.
 * A display name is not an identifier. The identifier family is part of the identity.
 * @module @deepseek-ai/dsh-experimental-im-feishu/person-identity
 */
import { z } from 'zod'

/** Closed Feishu identifier families. These values are not interchangeable. */
export const identifierFamilies = ['open_id', 'user_id', 'union_id'] as const
/** One exact Feishu identifier family. */
export type IdentifierFamily = typeof identifierFamilies[number]

/** Provider, app, tenant, identifier family and value for one person. */
export interface VerifiedPerson {
  readonly provider: 'feishu'
  readonly appId: string
  readonly tenantId: string
  readonly family: IdentifierFamily
  readonly value: string
}

/** The one private assistant route this deployment admits. */
export interface BoundAssistantRoute {
  readonly assistantId: string
  readonly chatId: string
  readonly projectCode: string
  readonly person: VerifiedPerson
}

/** Admission rejected before a task or session exists. */
export class TaskAdmissionError extends Error {
  /** Stable rejection code. Callers branch on this value. */
  readonly code: string

  /**
   * @param code - Stable rejection code.
   * @param message - Operator-facing reason.
   */
  constructor(code: string, message: string) {
    super(message)
    this.name = 'TaskAdmissionError'
    this.code = code
  }
}

const personSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
}).strict()

/**
 * Canonical identity key. The family is included, so two families never collapse.
 * @param person - Verified person.
 * @returns Stable JSON key.
 */
export function personKey(person: VerifiedPerson): string {
  return JSON.stringify([person.provider, person.appId, person.tenantId, person.family, person.value])
}

/**
 * Parse a verified person. A display name without an identifier family is ambiguous.
 * @param input - Untrusted identity object.
 * @returns The verified person.
 */
export function parseVerifiedPerson(input: unknown): VerifiedPerson {
  if (typeof input !== 'object' || input === null) {
    throw new TaskAdmissionError('insufficient-identity', 'Person identity must name provider, app, tenant, identifier family and value')
  }
  if ('displayName' in input && !('family' in input)) {
    throw new TaskAdmissionError('ambiguous-identity', 'A display name does not identify a person')
  }
  const parsed = personSchema.safeParse(input)
  if (!parsed.success) {
    throw new TaskAdmissionError('insufficient-identity', 'Person identity must name provider, app, tenant, identifier family and value')
  }
  return parsed.data
}

/**
 * Require the person, assistant, project, audience and current grant to match the bound route.
 * @param input - Requested target and the route it must match. `grant` is the current table role.
 * @returns The verified person when every field matches.
 */
export function authorizePrivateTask(input: {
  person: unknown
  assistantId: string
  projectCode: string
  audienceChatId: string
  route: BoundAssistantRoute
  grant: 'owner' | 'reader' | 'absent'
}): VerifiedPerson {
  const person = parseVerifiedPerson(input.person)
  if (personKey(person) !== personKey(input.route.person)) {
    throw new TaskAdmissionError('grant-mismatch', 'Person does not match the bound private route')
  }
  if (input.assistantId !== input.route.assistantId) {
    throw new TaskAdmissionError('target-mismatch', 'Assistant does not match the bound private route')
  }
  if (input.projectCode !== input.route.projectCode) {
    throw new TaskAdmissionError('project-mismatch', 'Project does not match the bound private route')
  }
  if (input.audienceChatId !== input.route.chatId) {
    throw new TaskAdmissionError('audience-mismatch', 'Audience does not match the bound private chat')
  }
  if (input.grant === 'absent') throw new TaskAdmissionError('revoked', 'Person grant is not current')
  return person
}
