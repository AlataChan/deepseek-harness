/** Cloud employee catalog and private conversation messages returned to the enrolled Desktop. */
import { z } from 'zod'

const id = z.string().min(1).max(256)

/** Organization directory entry. Each employee has an independent online revision. */
export const sharedEmployeeSchema = z.object({
  employeeId: id,
  name: z.string().min(1),
  ownerMemberId: id,
  revisionId: id,
  sourceRevision: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Current direct-publish policy and listed employees. */
export const sharedEmployeeCatalogSchema = z.object({
  directPublishEnabled: z.boolean(),
  employees: z.array(sharedEmployeeSchema),
}).strict()

/** Published employee and its active revision. */
export const sharedEmployeePublishResultSchema = z.object({ employee: sharedEmployeeSchema }).strict()

/** Member-owned cloud conversation with its immutable employee revision. */
export const sharedEmployeeChatSchema = z.object({
  conversationId: z.uuid(),
  employeeId: id,
  revisionId: id,
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() }).strict()),
}).strict()

/** Conversation titles for the authenticated member and requested employee. */
export const sharedEmployeeChatsSchema = z.object({
  conversations: z.array(z.object({
    conversationId: z.uuid(), employeeId: id, revisionId: id, title: z.string(), updatedAt: z.iso.datetime(),
  }).strict()),
}).strict()

/** Lookup scoped to the current organization membership. */
export const readSharedEmployeeChatSchema = z.object({ employeeId: id, conversationId: z.uuid() }).strict()

/** Idempotent member turn input for an existing or new conversation. */
export const sendSharedEmployeeMessageSchema = z.object({
  employeeId: id, conversationId: z.uuid().optional(), requestId: z.uuid(), text: z.string().trim().min(1),
}).strict()

/** Identifiers used to open one private cloud conversation. */
export type ReadSharedEmployeeChat = z.infer<typeof readSharedEmployeeChatSchema>
/** Member-authored cloud turn input. */
export type SendSharedEmployeeMessage = z.infer<typeof sendSharedEmployeeMessageSchema>
