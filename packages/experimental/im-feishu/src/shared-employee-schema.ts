/** Organization employee catalog returned to enrolled desktop devices. */
import { z } from 'zod'

/** Public directory entry for one employee and its currently published revision. */
export const sharedEmployeeSchema = z.object({
  employeeId: z.string().min(1),
  name: z.string().min(1),
  ownerMemberId: z.string().min(1),
  revisionId: z.string().min(1),
  sourceRevision: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Public organization employee entry. */
export type SharedEmployee = z.infer<typeof sharedEmployeeSchema>

/** Current organization publishing policy and all available employees. */
export const sharedEmployeeCatalogSchema = z.object({
  directPublishEnabled: z.boolean(),
  employees: z.array(sharedEmployeeSchema),
}).strict()

/** Directory entry, previous conversation pins, and administrative withdrawal state. */
export const sharedEmployeeRecordSchema = z.object({
  employee: sharedEmployeeSchema,
  publishedRevisionIds: z.array(z.string().min(1)),
  withdrawn: z.boolean(),
}).strict()
