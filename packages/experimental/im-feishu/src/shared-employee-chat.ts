/** Durable member conversations with a single published cloud employee revision. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import {
  BlockAssembler, createAssistantMessage, ReasoningEffortId, type GenerateOptions, type LlmRuntime, type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import {
  CLOUD_RELEASE_MANIFEST_V3,
  isSafeRelativeReleasePath,
  manifestRequestsOptionalWebGrants,
  type CloudReleaseManifest,
} from './cloud-release.ts'
import type { AuthenticatedOrgDevice, CloudDeploymentStore, DeploymentRevisionRecord, StagedFileInput } from './cloud-deployment-store.ts'

/** Identify the published employee when listing the current member's conversations. */
export const sharedChatListInput = z.object({ employeeId: z.string().min(1).max(256) }).strict()
/** Identify a single private chat and its published employee. */
export const sharedChatReadInput = sharedChatListInput.extend({ conversationId: z.uuid() })
/** Each turn carries an idempotency key scoped to its member conversation. */
export const sharedChatSendInput = sharedChatListInput.extend({
  conversationId: z.uuid().optional(),
  requestId: z.uuid(),
  text: z.string().trim().min(1).max(16_000),
})

/** Resident limits for text attachments, conversation context, generated tokens, and model execution time. */
export const sharedChatLimitsSchema = z.object({
  maxContextChars: z.number().int().positive().max(256_000).default(96_000),
  maxAttachmentBytes: z.number().int().positive().max(8_388_608).default(65_536),
  maxOutputTokens: z.number().int().positive().max(32_768).default(4096),
  timeoutMs: z.number().int().positive().max(120_000).default(90_000),
}).strict()

const turnSchema = z.object({ requestId: z.uuid(), user: z.string(), assistant: z.string().nullable() }).strict()
const savedChatSchema = z.object({
  tenantId: z.string(), memberId: z.string(), employeeId: z.string(), conversationId: z.uuid(),
  revisionId: z.string(), updatedAt: z.iso.datetime(), turns: z.array(turnSchema),
}).strict()
type SavedChat = z.infer<typeof savedChatSchema>

/** One private table within the organization runtime's single-writer SQLite storage. */
export const sharedChatDomain = defineDomain({
  name: 'im_shared_employee_chats', version: 1,
  tables: { conversations: domainTable<string, SavedChat>(savedChatSchema) },
})

/** Safe error details for the member HTTP endpoint. */
export class SharedChatError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message) }
}

const unavailable = () => new SharedChatError('CHAT_NOT_FOUND', 404, 'Conversation unavailable')
const tooLarge = () => new SharedChatError('CHAT_CONTEXT_LIMIT', 422, 'The conversation or selected materials exceed the cloud context limit')
const invalidAttachment = () => new SharedChatError('CHAT_ATTACHMENT_INVALID', 422, 'A published attachment is unavailable, modified or not UTF-8 text')

function view(record: SavedChat) {
  return {
    employeeId: record.employeeId, revisionId: record.revisionId, conversationId: record.conversationId,
    messages: record.turns.flatMap(turn => turn.assistant === null ? [] : [
      { role: 'user' as const, text: turn.user }, { role: 'assistant' as const, text: turn.assistant },
    ]),
  }
}

function renderMaterials(files: readonly StagedFileInput[], budget: number): string {
  if (files.length === 0) return ''
  if (files.reduce((n, f) => n + f.content.length, 0) > budget) throw tooLarge()
  try {
    return JSON.stringify(files.map(({ relativePath, content }) => {
      if (content.includes(0)) throw invalidAttachment()
      return { path: relativePath, text: new TextDecoder('utf-8', { fatal: true }).decode(content) }
    }))
  } catch {
    throw invalidAttachment()
  }
}

function leadPrompt(manifest: CloudReleaseManifest) {
  const lead = manifest.seats.find(seat => seat.role === 'lead')
  if (!lead) throw new SharedChatError('CHAT_MODEL_UNAVAILABLE', 422, 'A published employee must have a lead')
  return [lead.name, lead.responsibility, lead.prompt].filter(Boolean).join('\n\n')
}

async function attachmentContext(revision: DeploymentRevisionRecord, budget: number) {
  const files = revision.manifest?.files ?? []
  if (!files.length) return ''
  if (!revision.snapshotPath) throw invalidAttachment()
  if (files.reduce((sum, file) => sum + file.bytes, 0) > budget) throw tooLarge()
  const root = await realpath(revision.snapshotPath)
  const materials: StagedFileInput[] = []
  for (const file of files) {
    if (!isSafeRelativeReleasePath(file.relativePath)) throw invalidAttachment()
    try {
      const canonical = await realpath(join(root, file.relativePath))
      if (!canonical.startsWith(root + sep)) throw invalidAttachment()
      const fd = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await fd.stat()
        if (!stat.isFile() || stat.size !== file.bytes) throw invalidAttachment()
        const bytes = Buffer.alloc(file.bytes)
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) throw invalidAttachment()
          offset += bytesRead
        }
        if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw invalidAttachment()
        materials.push({ relativePath: file.relativePath, content: bytes })
      } finally {
        await fd.close()
      }
    } catch (error) {
      if (error instanceof SharedChatError) throw error
      throw invalidAttachment()
    }
  }
  return renderMaterials(materials, budget)
}

/** Executes text-only turns through the resident's configured LLM adapter; no shell, tools, or host filesystem are exposed. */
export class SharedEmployeeChat {
  private readonly conversations
  private readonly active = new Set<string>()

  /**
   * @param domain - Tenant-owned conversation storage.
   * @param store - Live enrollment, published employee and revision authority.
   * @param getModel - Resolver for the Linux process's registered provider adapters.
   * @param limits - Deployment limits for each model turn.
   * @param shutdown - Aborts outstanding model calls when the resident shuts down.
   */
  constructor(domain: Domain<typeof sharedChatDomain>,
    private readonly store: Pick<CloudDeploymentStore, 'resolveSharedEmployee' | 'capabilities'>,
    private readonly getModel: () => Pick<LlmRuntime, 'stream'> | undefined,
    private readonly limits: z.output<typeof sharedChatLimitsSchema>,
    private readonly shutdown: AbortSignal,
  ) {
    this.conversations = domain.table('conversations')
  }

  /**
   * Refuse materials that this service cannot use in a first cloud conversation.
   * @param manifest - Submitted employee specification.
   * @param files - Only the publisher's selected files.
   */
  validatePublication(manifest: CloudReleaseManifest, files: readonly StagedFileInput[]): void {
    if (manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V3 || manifestRequestsOptionalWebGrants(manifest)) {
      throw new SharedChatError(
        'OPTIONAL_CAPABILITY_REJECTED',
        422,
        'Direct publishing stays tool-free and does not accept optional web grants; submit a reviewed publication request instead',
      )
    }
    const materials = renderMaterials(files, this.limits.maxAttachmentBytes)
    if (leadPrompt(manifest).length + materials.length >= this.limits.maxContextChars) throw tooLarge()
  }

  /**
   * List private shared-employee conversation summaries owned by the authenticated member.
   *
   * @param device - Authenticated current device.
   * @param employeeId - Shared employee listed in this organization.
   * @returns Only this member's conversations, most recently updated first.
   */
  list(device: AuthenticatedOrgDevice, employeeId: string): {
    readonly conversations: Array<{
      readonly conversationId: string
      readonly employeeId: string
      readonly revisionId: string
      readonly title: string
      readonly updatedAt: string
    }>
  } {
    this.store.resolveSharedEmployee(device, employeeId)
    const conversations = [...this.conversations.entries()].map(([, row]) => row)
      .filter(row => row.tenantId === device.tenantId && row.memberId === device.memberId && row.employeeId === employeeId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(row => ({ conversationId: row.conversationId, employeeId, revisionId: row.revisionId,
        title: row.turns[0]?.user.slice(0, 80) ?? '', updatedAt: row.updatedAt }))
    return { conversations }
  }

  /**
   * Read completed turns for one member-owned shared-employee conversation.
   *
   * @param device - Authenticated current device.
   * @param input - Employee and private conversation to read.
   * @returns Completed public turns from the caller's conversation.
   */
  read(device: AuthenticatedOrgDevice, input: z.output<typeof sharedChatReadInput>): ReturnType<typeof view> {
    const row = this.conversations.get(input.conversationId)
    if (!row || row.memberId !== device.memberId || row.tenantId !== device.tenantId || row.employeeId !== input.employeeId) {
      throw unavailable()
    }
    this.store.resolveSharedEmployee(device, row.employeeId, row.revisionId)
    return view(row)
  }

  /**
   * Execute one tool-free turn against a shared employee and persist the completed transcript.
   *
   * @param device - Authenticated current device.
   * @param input - User text and stable client request ID, optionally continuing a conversation.
   * @returns Updated member conversation after durable completion of the model turn.
   */
  async send(device: AuthenticatedOrgDevice, input: z.output<typeof sharedChatSendInput>): Promise<ReturnType<typeof view>> {
    const conversationId = input.conversationId ?? input.requestId
    const row = this.conversations.get(conversationId)
    if (row && (row.tenantId !== device.tenantId || row.memberId !== device.memberId || row.employeeId !== input.employeeId)) {
      throw unavailable()
    }
    const revision = this.store.resolveSharedEmployee(device, input.employeeId, row?.revisionId)
    if (this.active.has(conversationId)) throw new SharedChatError('CHAT_BUSY', 409, 'Another turn is in progress')
    const existing = row?.turns.find(turn => turn.requestId === input.requestId)
    if (row && existing) {
      if (existing.user !== input.text) throw new SharedChatError('CHAT_REQUEST_CONFLICT', 409, 'Request ID was used with different text')
      if (existing.assistant === null) throw new SharedChatError('CHAT_INTERRUPTED', 409, 'Previous turn was interrupted; send a new message')
      return view(row)
    }
    this.active.add(conversationId)
    try {
      const manifest = revision.manifest
      const seat = manifest?.seats.find(s => s.role === 'lead')
      const inventory = this.store.capabilities()
      if (!manifest || !seat || !inventory.provisionedModelCredentialRefs.includes(seat.modelCredentialRef)
        || !inventory.availableModelRoutes.some(route =>
          route.provider === seat.modelRoute.provider && route.model === seat.modelRoute.model)) {
        throw new SharedChatError('CHAT_MODEL_UNAVAILABLE', 503, 'The published Linux model or credential is unavailable')
      }
      const model = this.getModel()
      if (!model) throw new SharedChatError('CHAT_MODEL_UNAVAILABLE', 503, 'The Linux model provider is unavailable')
      const { provider, model: modelId, reasoningEffort } = seat.modelRoute
      const system = leadPrompt(manifest)
      const materials = await attachmentContext(revision, this.limits.maxAttachmentBytes)
      const messages: RequestMessage[] = []
      if (materials) messages.push({
        role: 'user', content: [{ type: 'text', text: 'Published reference materials (JSON):\n' + materials }],
      })
      const prior = row?.turns ?? []
      let chars = system.length + materials.length + input.text.length
      for (const turn of prior) {
        chars += turn.user.length + (turn.assistant?.length ?? 0)
        if (turn.assistant === null) continue
        messages.push({ role: 'user', content: [{ type: 'text', text: turn.user }] },
          createAssistantMessage({ content: [{ type: 'text', text: turn.assistant }], source: { provider, model: modelId } }))
      }
      if (chars > this.limits.maxContextChars) throw tooLarge()
      messages.push({ role: 'user', content: [{ type: 'text', text: input.text }] })
      const turn = { requestId: input.requestId, user: input.text, assistant: null }
      const record = { employeeId: input.employeeId, tenantId: device.tenantId, memberId: device.memberId,
        revisionId: revision.revisionId, conversationId, updatedAt: new Date().toISOString(), turns: [...prior, turn] }
      await this.conversations.put(conversationId, record)
      const options: GenerateOptions = { messages, system, provider, model: modelId, maxTokens: this.limits.maxOutputTokens,
        signal: AbortSignal.any([this.shutdown, AbortSignal.timeout(this.limits.timeoutMs)]),
        ...(reasoningEffort ? { reasoningEffort: ReasoningEffortId(reasoningEffort) } : {}) }
      let reply: string
      this.store.resolveSharedEmployee(device, input.employeeId, record.revisionId)
      try {
        const assembled = new BlockAssembler()
        let completed = false
        for await (const chunk of model.stream(options)) {
          assembled.push(chunk)
          if (chunk.type === 'finish') completed = chunk.reason.kind === 'stop' || chunk.reason.kind === 'max-tokens'
        }
        options.signal?.throwIfAborted()
        reply = assembled.blocks().flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
        if (!completed || !reply.trim()) throw new Error('Incomplete reply')
      } catch (error) {
        if (error instanceof SharedChatError) throw error
        if (!this.shutdown.aborted) {
          if (row) await this.conversations.put(conversationId, row)
          else await this.conversations.delete(conversationId)
        }
        throw new SharedChatError('CHAT_MODEL_FAILED', 502, 'The Linux model did not return a complete reply. Check the organization model configuration.')
      }
      this.store.resolveSharedEmployee(device, input.employeeId, record.revisionId)
      const complete = { ...record, updatedAt: new Date().toISOString(), turns: [...prior, { ...turn, assistant: reply }] }
      await this.conversations.put(conversationId, complete)
      return view(complete)
    } finally {
      this.active.delete(conversationId)
    }
  }
}
