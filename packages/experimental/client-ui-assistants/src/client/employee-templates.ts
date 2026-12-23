/**
 * Starter templates for creating individual AI employees.
 * Templates prefill editable text only and create no records, permissions, schedules, or conversations.
 */
import type { AssistantLocaleKey } from './locales.ts'

/** Identifier of an individual AI employee starter template. */
export type EmployeeTemplateId = 'blank' | 'document' | 'data' | 'comms'

/** Localized descriptor for one individual AI employee creation template. */
export interface EmployeeTemplateDefinition {
  readonly id: EmployeeTemplateId
  readonly labelKey: AssistantLocaleKey
  readonly responsibilityKey?: AssistantLocaleKey | undefined
  readonly instructionsKey?: AssistantLocaleKey | undefined
  readonly hintKey?: AssistantLocaleKey | undefined
}

/** Ordered creation templates shown when creating a new individual AI employee. */
export const EMPLOYEE_TEMPLATES: readonly EmployeeTemplateDefinition[] = [
  {
    id: 'blank',
    labelKey: 'employeeTemplateBlank',
    hintKey: 'employeeTemplateBlankHint',
  },
  {
    id: 'document',
    labelKey: 'employeeTemplateDocument',
    responsibilityKey: 'employeeTemplateDocumentResp',
    instructionsKey: 'employeeTemplateDocumentInst',
  },
  {
    id: 'data',
    labelKey: 'employeeTemplateData',
    responsibilityKey: 'employeeTemplateDataResp',
    instructionsKey: 'employeeTemplateDataInst',
  },
  {
    id: 'comms',
    labelKey: 'employeeTemplateComms',
    responsibilityKey: 'employeeTemplateCommsResp',
    instructionsKey: 'employeeTemplateCommsInst',
  },
]

/** Editable initial field values derived from an employee template. */
export interface EmployeeTemplatePrefill {
  readonly responsibility: string
  readonly instructions: string
}

/**
 * Resolve localized editable text prefills for an individual employee template.
 * @param id - selected starter template identifier.
 * @param t - assistants namespace translator.
 * @returns editable responsibility and instructions strings.
 */
export function resolveEmployeeTemplatePrefill(
  id: EmployeeTemplateId,
  t: (key: AssistantLocaleKey) => string,
): EmployeeTemplatePrefill {
  const template = EMPLOYEE_TEMPLATES.find(item => item.id === id)
  return {
    responsibility: template?.responsibilityKey ? t(template.responsibilityKey) : '',
    instructions: template?.instructionsKey ? t(template.instructionsKey) : '',
  }
}
