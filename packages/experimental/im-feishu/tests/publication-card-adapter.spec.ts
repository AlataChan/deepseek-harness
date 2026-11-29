import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage, { type KvUnit, type StorageBackend } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { FeishuAmbiguousTimeoutError, FeishuOutboundError } from '../src/feishu-outbound.ts'
import {
  buildPublicationApprovalCard,
  isPublicationApprovalCardAction,
  PUBLICATION_APPROVAL_CARD_KIND,
} from '../src/publication-card.ts'
import {
  FeishuPublicationCardAdapter,
  parseAuthenticatedPublicationCardEvent,
  type PublicationCanonicalPersonResolver,
  type PublicationCardAdapterConfig,
  type PublicationCardPublisher,
  type PublicationCardSendOptions,
  type ResolvedAuthenticatedCallbackActor,
} from '../src/publication-card-adapter.ts'
import { TextPublicationStorage, textPublicationDomainSpec } from '../src/publication-storage.ts'
import {
  createVerifiedPerson,
  hashSummaryText,
  parseProjectCode,
  parsePublicationApprovalId,
  parsePublicationId,
  parsePublicationPersonId,
  parsePublicationTaskId,
  parseResultVersion,
  parseSnapshotVersion,
  type DestinationAudienceSnapshot,
  type DestinationMember,
  type LiveTaskPublicationSnapshot,
  type PublicationDestination,
  type TextPublicationConfig,
  type TextPublicationSendOutcome,
  type TextPublicationSendRequest,
  type VerifiedPerson,
} from '../src/publication-types.ts'
import { ManagerTextPublicationWorkflow } from '../src/publication-workflow.ts'
import {
  parseFeishuAppId,
  parseFeishuChatId,
  parseFeishuSenderId,
  parseFeishuTenantId,
  parseTargetTenantId,
} from '../src/types.ts'

const APP_ID = parseFeishuAppId('cli_stage3_card_app')
const OTHER_APP_ID = parseFeishuAppId('cli_foreign_app')
const TENANT_ID = parseFeishuTenantId('tenant_qinghe_card')
const OTHER_TENANT_ID = parseFeishuTenantId('tenant_foreign_card')
const TARGET_TENANT = parseTargetTenantId('tenant-a')
const PROJECT = parseProjectCode('qinghe')
const TASK_ID = parsePublicationTaskId('task-card-001')
const OTHER_TASK_ID = parsePublicationTaskId('task-card-999')
const RESULT_V1 = parseResultVersion('v1')
const RESULT_V2 = parseResultVersion('v2')
const SNAPSHOT_V1 = parseSnapshotVersion('snap-v1')
const BOT_OPEN_ID = parseFeishuSenderId('ou_bot_card')

const ORIGIN_GROUP: PublicationDestination = {
  chatId: parseFeishuChatId('oc_group_origin'),
  chatKind: 'group',
  label: 'Qinghe Core Group',
}
const TARGET_GROUP: PublicationDestination = {
  chatId: parseFeishuChatId('oc_group_wider'),
  chatKind: 'group',
  label: 'Qinghe Wider Group',
}
const OTHER_GROUP: PublicationDestination = {
  chatId: parseFeishuChatId('oc_group_other'),
  chatKind: 'group',
}
const MANAGER_DM_CHAT = parseFeishuChatId('oc_dm_manager_alice')

const REQUESTER_BOB = createVerifiedPerson({
  personId: parsePublicationPersonId('person-bob'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_bob'),
  displayName: 'Bob',
})

const MANAGER_ALICE = createVerifiedPerson({
  personId: parsePublicationPersonId('person-alice'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_alice'),
  displayName: 'Alice Manager',
})

const MANAGER_ALICE_USER_ID = createVerifiedPerson({
  personId: parsePublicationPersonId('person-alice-uid'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'user_id',
  senderId: parseFeishuSenderId('usr_alice'),
  displayName: 'Alice UserId',
})

const MANAGER_EVE = createVerifiedPerson({
  personId: parsePublicationPersonId('person-eve'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_eve'),
  displayName: 'Eve Other Manager',
})

const OUTSIDER_DAVE = createVerifiedPerson({
  personId: parsePublicationPersonId('person-dave'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_dave'),
})

const SUMMARY_V1 = 'Qinghe checklist v1 (snap-v1): budget table and partner letter ready for wider group.'
const SUMMARY_V1_SHA = hashSummaryText(SUMMARY_V1)
const SOURCE_REFS = ['snap-v1/guidelines.md'] as const

const STORAGE_CONFIG: TextPublicationConfig = {
  maxRecords: 32,
  maxPendingApprovals: 8,
  approvalTtlMs: 300_000,
  maxSummaryBytes: 25_000,
  maxSendAttempts: 2,
  maxAuditEntries: 20,
}

const DEFAULT_ADAPTER_CONFIG: PublicationCardAdapterConfig = {
  expectedAppId: APP_ID,
  expectedTenantId: TENANT_ID,
  locale: 'zh',
  maxCardBytes: 20_000,
  maxElementTextChars: 8_000,
  autoDispatchOnApprove: true,
}

function memberOf(person: VerifiedPerson): DestinationMember {
  return {
    kind: 'user',
    provider: 'feishu',
    appId: person.appId,
    tenantId: person.tenantId,
    senderFamily: person.senderFamily,
    senderId: person.senderId,
  }
}

function ownBotMember(): DestinationMember {
  return {
    kind: 'bot',
    provider: 'feishu',
    appId: APP_ID,
    tenantId: TENANT_ID,
    senderFamily: 'open_id',
    senderId: BOT_OPEN_ID,
  }
}

function extractButtonValue(card: Readonly<Record<string, unknown>>, decision: 'approve' | 'reject'): Record<string, unknown> {
  const body = card.body as { elements: Array<Record<string, unknown>> }
  for (const element of body.elements) {
    if (element.tag !== 'button') continue
    const behaviors = element.behaviors as Array<{ type: string; value: Record<string, unknown> }>
    const value = behaviors[0]?.value
    if (value?.decision === decision) return { ...value }
  }
  throw new Error(`Button for decision ${decision} not found in rendered card`)
}

function buildV2CardEvent(input: {
  readonly eventId: string
  readonly openMessageId: string
  readonly chatId: string
  readonly operatorOpenId?: string
  readonly operatorUserId?: string
  readonly actionValue: Record<string, unknown>
  readonly appId?: string
  readonly tenantKey?: string
  readonly actionTag?: string
}): Record<string, unknown> {
  const operatorId: Record<string, string> = {}
  if (input.operatorOpenId !== undefined) operatorId.open_id = input.operatorOpenId
  if (input.operatorUserId !== undefined) operatorId.user_id = input.operatorUserId
  return {
    schema: '2.0',
    header: {
      event_id: input.eventId,
      event_type: 'card.action.trigger',
      app_id: input.appId ?? APP_ID,
      tenant_key: input.tenantKey ?? TENANT_ID,
      token: 'tok_verified',
    },
    event: {
      operator: {
        operator_id: operatorId,
        tenant_key: input.tenantKey ?? TENANT_ID,
      },
      context: {
        open_message_id: input.openMessageId,
        open_chat_id: input.chatId,
      },
      action: {
        tag: input.actionTag ?? 'button',
        value: input.actionValue,
      },
    },
  }
}

interface CardPutFault {
  readonly mode: 'fail-before-commit' | 'fail-after-commit'
  readonly remaining: number
}

async function createCardAdapterFixture(
  adapterOverrides: Partial<PublicationCardAdapterConfig> = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-stage3-card-'))
  const dbPath = join(directory, 'publication-card.sqlite')
  const adapterConfig: PublicationCardAdapterConfig = { ...DEFAULT_ADAPTER_CONFIG, ...adapterOverrides }

  const state = {
    nowMs: 1_700_000_000_000,
    liveTask: {
      targetTenantId: TARGET_TENANT,
      projectCode: PROJECT,
      taskId: TASK_ID,
      resultVersion: RESULT_V1,
      sourceSnapshotVersion: SNAPSHOT_V1,
      publishable: true,
      summaryText: SUMMARY_V1,
      summarySha256: SUMMARY_V1_SHA,
      sourceRefs: [...SOURCE_REFS],
      originConversation: ORIGIN_GROUP,
      requesterPersonKey: REQUESTER_BOB.personKey,
    } as LiveTaskPublicationSnapshot,
    audienceSnapshot: {
      destination: TARGET_GROUP,
      complete: true,
      ownBotSenderId: BOT_OPEN_ID,
      members: [ownBotMember(), memberOf(REQUESTER_BOB), memberOf(MANAGER_ALICE), memberOf(MANAGER_EVE)],
      fetchedAt: 1_700_000_000_000,
    } as DestinationAudienceSnapshot,
    activePersons: new Set([
      REQUESTER_BOB.personKey,
      MANAGER_ALICE.personKey,
      MANAGER_ALICE_USER_ID.personKey,
      MANAGER_EVE.personKey,
    ]),
    managerGrants: new Set([
      MANAGER_ALICE.personKey,
      MANAGER_ALICE_USER_ID.personKey,
      MANAGER_EVE.personKey,
    ]),
    managerPrivateDms: new Map<string, Set<string>>([
      [MANAGER_ALICE.personKey, new Set<string>([MANAGER_DM_CHAT])],
      [MANAGER_ALICE_USER_ID.personKey, new Set<string>([MANAGER_DM_CHAT])],
      [MANAGER_EVE.personKey, new Set<string>([MANAGER_DM_CHAT])],
    ]),
    audienceGrants: new Set([
      REQUESTER_BOB.senderId,
      MANAGER_ALICE.senderId,
      MANAGER_EVE.senderId,
    ]),
    throwGrantError: null as string | null,
    throwPrivateDmError: null as string | null,
    verifyPrivateDmHook: null as null | (() => Promise<void>),
    publishedCards: [] as Array<{
      chatId: string
      card: Readonly<Record<string, unknown>>
      options?: PublicationCardSendOptions | undefined
    }>,
    nextCardMessageId: 'om_pub_card_1',
    sendCardHandler: null as
      | null
      | ((
        chatId: string,
        card: Readonly<Record<string, unknown>>,
        options?: PublicationCardSendOptions,
      ) => Promise<{ readonly messageId: string }>),
    sentTexts: [] as TextPublicationSendRequest[],
    nextSendOutcome: (async (req: TextPublicationSendRequest) => ({
      kind: 'sent' as const,
      platformMessageId: `om_published_${req.attempt}`,
    })) as (req: TextPublicationSendRequest) => Promise<TextPublicationSendOutcome>,
    resolveActorOverride: null as
      | null
      | ((input: Parameters<PublicationCanonicalPersonResolver['resolveCallbackActor']>[0]) =>
      Promise<ResolvedAuthenticatedCallbackActor | undefined>),
    putRecordCount: 0,
    armedPutFault: null as CardPutFault | null,
  }

  const grants = {
    isPersonActive: async (person: VerifiedPerson) => {
      if (state.throwGrantError !== null) throw new Error(state.throwGrantError)
      return state.activePersons.has(person.personKey)
    },
    canRequestPublication: async ({ requester }: { readonly requester: VerifiedPerson }) =>
      state.activePersons.has(requester.personKey),
    hasManagerPublicationGrant: async ({ manager }: { readonly manager: VerifiedPerson }) =>
      state.managerGrants.has(manager.personKey),
    isDestinationActive: async ({ destination }: { readonly destination: PublicationDestination }) =>
      destination.chatId === TARGET_GROUP.chatId || destination.chatId === OTHER_GROUP.chatId,
    hasAudienceReadGrant: async ({ member }: { readonly member: DestinationMember }) =>
      state.audienceGrants.has(member.senderId),
    verifyManagerPrivateDm: async ({
      manager,
      appId,
      tenantId,
      chatId,
    }: {
      readonly manager: VerifiedPerson
      readonly appId: string
      readonly tenantId: string
      readonly chatId: string
    }) => {
      if (state.verifyPrivateDmHook) await state.verifyPrivateDmHook()
      if (state.throwPrivateDmError !== null) throw new Error(state.throwPrivateDmError)
      if (manager.appId !== appId || manager.tenantId !== tenantId) return false
      return state.managerPrivateDms.get(manager.personKey)?.has(chatId) ?? false
    },
  }

  const publisher: PublicationCardPublisher = {
    async sendInteractiveCard(chatId, card, options) {
      state.publishedCards.push({ chatId, card, options })
      if (state.sendCardHandler) return state.sendCardHandler(chatId, card, options)
      return { messageId: state.nextCardMessageId }
    },
  }

  const knownPeople = new Map<string, VerifiedPerson>([
    [`open_id:${MANAGER_ALICE.senderId}`, MANAGER_ALICE],
    [`user_id:${MANAGER_ALICE_USER_ID.senderId}`, MANAGER_ALICE_USER_ID],
    [`open_id:${MANAGER_EVE.senderId}`, MANAGER_EVE],
    [`open_id:${REQUESTER_BOB.senderId}`, REQUESTER_BOB],
  ])

  const personResolver: PublicationCanonicalPersonResolver = {
    async resolveCallbackActor(input) {
      if (state.resolveActorOverride) return state.resolveActorOverride(input)
      const person = knownPeople.get(`${input.senderFamily}:${input.senderId}`)
      if (!person) return undefined
      const chatKind = input.chatId === MANAGER_DM_CHAT ? 'dm' : 'group'
      return { person, chatKind }
    },
  }

  const buildWorkflow = (storage: TextPublicationStorage) =>
    new ManagerTextPublicationWorkflow({
      storage,
      grants,
      tasks: {
        readTaskSummary: async () => state.liveTask,
      },
      audience: {
        resolveDestinationAudience: async () => state.audienceSnapshot,
      },
      sources: {
        checkSourceReadability: async () => ({ readable: true, unreadableRefs: [] }),
      },
      sender: {
        sendText: async (req) => {
          state.sentTexts.push(req)
          return state.nextSendOutcome(req)
        },
      },
      now: () => state.nowMs,
    })

  let ctx = new Context()
  let sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })

  const openStack = async () => {
    ctx = new Context()
    await ctx.plugin(Storage)
    sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
    const wrappedBackend: StorageBackend = {
      kv: {
        async open(descriptor) {
          const inner = await sqlite.kv.open(descriptor)
          const unit: KvUnit = {
            loadAll: () => inner.loadAll(),
            deleteRecord: (table, key) => inner.deleteRecord(table, key),
            setGlobal: value => inner.setGlobal(value),
            close: () => inner.close(),
            async putRecord(table, key, value) {
              state.putRecordCount += 1
              const fault = state.armedPutFault
              if (fault && fault.remaining > 0) {
                state.armedPutFault = fault.remaining > 1
                  ? { ...fault, remaining: fault.remaining - 1 }
                  : null
                if (fault.mode === 'fail-before-commit') {
                  throw new Error('Simulated SQLite write failure before commit')
                }
                await inner.putRecord(table, key, value)
                throw new Error('Simulated process crash right after SQLite commit')
              }
              await inner.putRecord(table, key, value)
            },
          }
          return unit
        },
      },
      close: () => sqlite.close(),
    }
    ctx.storage.backend.register('sqlite', wrappedBackend)
    const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
    const domain = await facility.open(textPublicationDomainSpec)
    const storage = new TextPublicationStorage(domain, STORAGE_CONFIG)
    const workflow = buildWorkflow(storage)
    const adapter = new FeishuPublicationCardAdapter({
      config: adapterConfig,
      storage,
      workflow,
      publisher,
      personResolver,
    })
    return { domain, storage, workflow, adapter }
  }

  let current = await openStack()

  const restart = async () => {
    await current.domain.close()
    await ctx.fiber.dispose()
    await sqlite.close()
    current = await openStack()
    return current
  }

  const makeIndependentAdapter = (overrides: Partial<PublicationCardAdapterConfig> = {}) => {
    const independentWorkflow = buildWorkflow(current.storage)
    return new FeishuPublicationCardAdapter({
      config: { ...adapterConfig, ...overrides },
      storage: current.storage,
      workflow: independentWorkflow,
      publisher,
      personResolver,
    })
  }

  const createPending = async (overrides: {
    readonly summaryText?: string
    readonly resultVersion?: typeof RESULT_V1
    readonly destination?: PublicationDestination
    readonly designatedManager?: VerifiedPerson
  } = {}) => {
    const summaryText = overrides.summaryText ?? SUMMARY_V1
    const resultVersion = overrides.resultVersion ?? RESULT_V1
    const destination = overrides.destination ?? TARGET_GROUP
    state.liveTask = {
      ...state.liveTask,
      resultVersion,
      summaryText,
      summarySha256: hashSummaryText(summaryText),
    }
    state.audienceSnapshot = { ...state.audienceSnapshot, destination }
    const req = await current.workflow.requestPublication({
      provider: 'feishu',
      appId: APP_ID,
      tenantId: TENANT_ID,
      targetTenantId: TARGET_TENANT,
      projectCode: PROJECT,
      taskId: TASK_ID,
      resultVersion,
      sourceSnapshotVersion: SNAPSHOT_V1,
      sourceRefs: [...SOURCE_REFS],
      content: { kind: 'text_summary', text: summaryText },
      destination,
      requester: REQUESTER_BOB,
      designatedManager: overrides.designatedManager ?? MANAGER_ALICE,
      approvalChannel: { chatId: MANAGER_DM_CHAT, chatKind: 'dm' },
    })
    if (!req.ok) throw new Error(`requestPublication failed: ${req.code}: ${req.reason}`)
    return req.record
  }

  const close = async () => {
    await current.domain.close().catch(() => undefined)
    await ctx.fiber.dispose()
    await sqlite.close()
    await rm(directory, { recursive: true, force: true })
  }

  return {
    state,
    get domain() { return current.domain },
    get storage() { return current.storage },
    get workflow() { return current.workflow },
    get adapter() { return current.adapter },
    makeIndependentAdapter,
    restart,
    createPending,
    close,
  }
}

describe('Feishu Stage 3 publication approval card and authenticated callback adapter', () => {
  it('renders exact Card 2.0 prompt without actor claims, binds openMessageId, and publishes once on verified manager approval', async () => {
    const f = await createCardAdapterFixture({ locale: 'en', autoDispatchOnApprove: true })
    try {
      const pending = await f.createPending()

      const pubRes = await f.adapter.publishApprovalPrompt(pending.publicationId)
      expect(pubRes.ok).toBe(true)
      if (!pubRes.ok || pubRes.status !== 'published') throw new Error('expected published')
      expect(pubRes.openMessageId).toBe('om_pub_card_1')
      expect(pubRes.record.approvalChannel.openMessageId).toBe('om_pub_card_1')
      expect(f.state.publishedCards).toHaveLength(1)
      expect(f.state.publishedCards[0]?.chatId).toBe(MANAGER_DM_CHAT)

      // Card 2.0 holds exact immutable summary, task/version/destination, enable_forward: false, and no actor claims in button value
      expect(pubRes.card).toMatchObject({
        schema: '2.0',
        config: { enable_forward: false },
      })
      const renderedJson = JSON.stringify(pubRes.card)
      expect(renderedJson).toContain(SUMMARY_V1)
      expect(renderedJson).toContain(TASK_ID)
      expect(renderedJson).toContain(RESULT_V1)
      expect(renderedJson).toContain(TARGET_GROUP.chatId)
      expect(renderedJson).toContain(SUMMARY_V1_SHA)

      const approveValue = extractButtonValue(pubRes.card, 'approve')
      expect(isPublicationApprovalCardAction(approveValue)).toBe(true)
      expect(Object.keys(approveValue).sort()).toEqual([
        'approvalBindingDigest',
        'approvalId',
        'decision',
        'destinationChatId',
        'destinationChatKind',
        'kind',
        'resultVersion',
        'summarySha256',
        'taskId',
      ])

      // Idempotent second publish call sends zero duplicate cards
      const pubAgain = await f.adapter.publishApprovalPrompt(pending.publicationId)
      expect(pubAgain).toMatchObject({ ok: true, status: 'already_published', openMessageId: 'om_pub_card_1' })
      expect(f.state.publishedCards).toHaveLength(1)

      // Real nested v2 Feishu card.action.trigger callback approves and dispatches exact text once
      const v2Event = buildV2CardEvent({
        eventId: 'evt_approve_1',
        openMessageId: 'om_pub_card_1',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: approveValue,
      })
      const handled = await f.adapter.handleCardAction(v2Event)
      expect(handled.ok).toBe(true)
      if (!handled.ok) throw new Error('expected ok')
      expect(handled.decision).toBe('approved')
      expect(handled.record.state).toBe('sent')
      expect(handled.dispatch).toMatchObject({ ok: true, status: 'sent' })
      expect(f.state.sentTexts).toHaveLength(1)
      expect(f.state.sentTexts[0]).toMatchObject({
        text: SUMMARY_V1,
        summarySha256: SUMMARY_V1_SHA,
        idempotencyKey: pending.idempotencyKey,
        destination: TARGET_GROUP,
      })

      // Replaying the same event (or same action with fresh event_id) fails closed with zero extra sends
      expect(await f.adapter.handleCardAction(v2Event)).toMatchObject({ ok: false, code: 'callback_replayed' })
      expect(await f.adapter.handleCardAction({ ...v2Event, header: { ...(v2Event.header as object), event_id: 'evt_approve_2' } }))
        .toMatchObject({ ok: false, code: 'callback_replayed' })
      expect(f.state.sentTexts).toHaveLength(1)
    } finally {
      await f.close()
    }
  })

  it('explicitly holds oversized cards without truncating immutable summary text and keeps callbacks rejected', async () => {
    const f = await createCardAdapterFixture({
      locale: 'zh',
      maxCardBytes: 1200,
      maxElementTextChars: 400,
    })
    try {
      // 1. Summary exceeds maxElementTextChars -> held explicitly with zero card send
      const tooLongElement = await f.createPending({
        summaryText: '长摘要文本'.repeat(100),
        resultVersion: parseResultVersion('v_elem_oversize'),
      })
      const heldElement = await f.adapter.publishApprovalPrompt(tooLongElement.publicationId)
      expect(heldElement).toMatchObject({
        ok: false,
        status: 'held',
        code: 'card_payload_too_large',
      })
      expect(f.state.publishedCards).toHaveLength(0)
      expect(f.storage.get(tooLongElement.publicationId)?.approvalChannel.openMessageId).toBeNull()

      // 2. Summary fits maxElementTextChars (<= 400 chars) but full Card 2.0 JSON exceeds maxCardBytes (1200) -> held!
      const tooLargeJson = await f.createPending({
        summaryText: 'B'.repeat(350),
        resultVersion: parseResultVersion('v_json_oversize'),
      })
      const heldJson = await f.adapter.publishApprovalPrompt(tooLargeJson.publicationId)
      expect(heldJson).toMatchObject({
        ok: false,
        status: 'held',
        code: 'card_payload_too_large',
        maxCardBytes: 1200,
      })
      if (!heldJson.ok) expect(heldJson.byteLength).toBeGreaterThan(1200)
      expect(f.state.publishedCards).toHaveLength(0)

      // Spoofed callback for the held/unpublished prompt fails closed as approval_card_not_published
      const forgedValue = {
        kind: PUBLICATION_APPROVAL_CARD_KIND,
        approvalId: tooLargeJson.approvalId,
        decision: 'approve',
        taskId: tooLargeJson.taskId,
        resultVersion: tooLargeJson.resultVersion,
        destinationChatId: tooLargeJson.destination.chatId,
        destinationChatKind: tooLargeJson.destination.chatKind,
        summarySha256: tooLargeJson.summarySha256,
        approvalBindingDigest: tooLargeJson.approvalBindingDigest,
      }
      const callbackWhileHeld = await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_held_spoof',
        openMessageId: 'om_forged',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: forgedValue,
      }))
      expect(callbackWhileHeld).toMatchObject({ ok: false, code: 'approval_card_not_published' })
      expect(f.state.sentTexts).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it('rejects altered card metadata, injected identity claims, wrong manager/chat/message, and produces zero publish on denial', async () => {
    const f = await createCardAdapterFixture({ locale: 'zh', autoDispatchOnApprove: true })
    try {
      const pending = await f.createPending({
        destination: OTHER_GROUP, // destination without label exercises unlabelled display formatting
      })
      const pub = await f.adapter.publishApprovalPrompt(pending.publicationId)
      if (!pub.ok || pub.status !== 'published') throw new Error('expected published')
      const validApprove = extractButtonValue(pub.card, 'approve')
      const validReject = extractButtonValue(pub.card, 'reject')

      // 1. Injected identity claims inside action.value fail strict schema validation
      for (const injected of [
        { actor: MANAGER_ALICE.personKey },
        { openId: MANAGER_ALICE.senderId },
        { operatorId: MANAGER_ALICE.senderId },
        { appId: APP_ID },
        { tenantId: TENANT_ID },
        { chatId: MANAGER_DM_CHAT },
        { openMessageId: 'om_pub_card_1' },
      ]) {
        const res = await f.adapter.handleCardAction(buildV2CardEvent({
          eventId: `evt_inject_${Object.keys(injected)[0]}`,
          openMessageId: 'om_pub_card_1',
          chatId: MANAGER_DM_CHAT,
          operatorOpenId: MANAGER_ALICE.senderId,
          actionValue: { ...validApprove, ...injected },
        }))
        expect(res).toMatchObject({ ok: false, code: 'malformed_action_value' })
      }

      // 2. Altered bound card metadata fields fail closed with exact denial codes
      const metadataMutations: Array<[string, Record<string, unknown>, string]> = [
        ['task', { taskId: OTHER_TASK_ID }, 'task_unavailable'],
        ['version', { resultVersion: RESULT_V2 }, 'version_changed'],
        ['dest_chat', { destinationChatId: TARGET_GROUP.chatId }, 'destination_changed'],
        ['dest_kind', { destinationChatKind: 'dm' }, 'destination_changed'],
        ['sha', { summarySha256: hashSummaryText('Tampered text') }, 'summary_changed'],
        ['digest', { approvalBindingDigest: 'f'.repeat(64) }, 'summary_changed'],
      ]
      for (const [label, patch, expectedCode] of metadataMutations) {
        const res = await f.adapter.handleCardAction(buildV2CardEvent({
          eventId: `evt_mutate_${label}`,
          openMessageId: 'om_pub_card_1',
          chatId: MANAGER_DM_CHAT,
          operatorOpenId: MANAGER_ALICE.senderId,
          actionValue: { ...validApprove, ...patch },
        }))
        expect(res).toMatchObject({ ok: false, code: expectedCode })
      }

      // 3. Another manager (Eve, who ALSO holds a manager grant!) cannot approve Alice's bound prompt
      const otherManagerRes = await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_other_mgr',
        openMessageId: 'om_pub_card_1',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_EVE.senderId,
        actionValue: validApprove,
      }))
      expect(otherManagerRes).toMatchObject({ ok: false, code: 'approver_mismatch' })

      // 4. Wrong chat (cross-group replay) and wrong open_message_id fail closed
      expect(await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_wrong_chat',
        openMessageId: 'om_pub_card_1',
        chatId: TARGET_GROUP.chatId,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
      }))).toMatchObject({ ok: false, code: 'cross_group_replay' })

      expect(await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_wrong_msg',
        openMessageId: 'om_different_card',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
      }))).toMatchObject({ ok: false, code: 'callback_message_mismatch' })

      // Legitimate pending record remained untouched through all spoofed attempts
      expect(f.storage.get(pending.publicationId)?.state).toBe('pending_approval')
      expect(f.state.sentTexts).toHaveLength(0)

      // 5. Explicit manager denial transitions to rejected and produces ZERO outbound publish
      const denied = await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_mgr_reject',
        openMessageId: 'om_pub_card_1',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validReject,
      }))
      expect(denied).toMatchObject({ ok: true, decision: 'rejected' })
      if (denied.ok) {
        expect(denied.record.state).toBe('rejected')
        expect(denied.dispatch).toBeUndefined()
      }
      expect(f.state.sentTexts).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it('keeps widening approval independent of optional tool approvals and supports queued vs auto-dispatch outcomes', async () => {
    // 1. autoDispatchOnApprove: false queues approved publication without calling outbound text sender
    const queuedFixture = await createCardAdapterFixture({ locale: 'en', autoDispatchOnApprove: false })
    try {
      const pending = await queuedFixture.createPending({
        designatedManager: MANAGER_ALICE_USER_ID,
      })
      const pub = await queuedFixture.adapter.publishApprovalPrompt(pending.publicationId)
      if (!pub.ok || pub.status !== 'published') throw new Error('expected published')

      // Optional tool approval callback (kind: 'approval') is ignored cleanly with zero state mutation
      const toolApprovalEvent = buildV2CardEvent({
        eventId: 'evt_tool_approval_1',
        openMessageId: 'om_pub_card_1',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: {
          kind: 'approval',
          actionId: '550e8400-e29b-41d4-a716-446655440000',
          decision: 'allow',
        },
      })
      expect(await queuedFixture.adapter.handleCardAction(toolApprovalEvent)).toMatchObject({
        ok: false,
        code: 'not_publication_approval',
      })
      expect(queuedFixture.storage.get(pending.publicationId)?.state).toBe('pending_approval')

      // Flattened event with user_id senderFamily succeeds and queues without dispatching
      const userIdEvent = buildV2CardEvent({
        eventId: 'evt_uid_approve',
        openMessageId: 'om_pub_card_1',
        chatId: MANAGER_DM_CHAT,
        operatorUserId: MANAGER_ALICE_USER_ID.senderId,
        actionValue: extractButtonValue(pub.card, 'approve'),
      })
      const approved = await queuedFixture.adapter.handleCardAction(userIdEvent)
      expect(approved).toMatchObject({ ok: true, decision: 'approved' })
      if (approved.ok) {
        expect(approved.record.state).toBe('approved_queued')
        expect(approved.dispatch).toBeUndefined()
      }
      expect(queuedFixture.state.sentTexts).toHaveLength(0)
    } finally {
      await queuedFixture.close()
    }

    // 2. autoDispatchOnApprove: true covers suppressed, uncertain, and failed dispatch toast outcomes
    const autoFixture = await createCardAdapterFixture({ locale: 'en', autoDispatchOnApprove: true })
    try {
      // Suppressed at send time (outsider added to destination between approval and send)
      const pSup = await autoFixture.createPending({ resultVersion: parseResultVersion('v_sup') })
      const pubSup = await autoFixture.adapter.publishApprovalPrompt(pSup.publicationId)
      if (!pubSup.ok || pubSup.status !== 'published') throw new Error('expected published')
      // Add outsider inside sendText? No, add outsider after approval check by toggling on 2nd audience call:
      let audienceCalls = 0
      const origMembers = autoFixture.state.audienceSnapshot.members
      const origApprove = autoFixture.workflow.submitManagerDecision.bind(autoFixture.workflow)
      const spyApprove = async (cb: Parameters<typeof origApprove>[0]) => {
        const res = await origApprove(cb)
        audienceCalls += 1
        if (audienceCalls === 1) {
          autoFixture.state.audienceSnapshot = {
            ...autoFixture.state.audienceSnapshot,
            members: [...origMembers, memberOf(OUTSIDER_DAVE)],
          }
        }
        return res
      }
      autoFixture.workflow.submitManagerDecision = spyApprove
      const resSup = await autoFixture.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_auto_sup',
        openMessageId: 'om_pub_card_1',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: extractButtonValue(pubSup.card, 'approve'),
      }))
      expect(resSup).toMatchObject({ ok: true, decision: 'approved' })
      if (resSup.ok) {
        expect(resSup.dispatch).toMatchObject({ ok: false, status: 'suppressed', code: 'audience_ungranted_member' })
        expect(resSup.toast).toContain('suppressed')
      }
      expect(autoFixture.state.sentTexts).toHaveLength(0)
      autoFixture.workflow.submitManagerDecision = origApprove
      autoFixture.state.audienceSnapshot = { ...autoFixture.state.audienceSnapshot, members: origMembers }

      // Uncertain dispatch toast
      const pUnc = await autoFixture.createPending({ resultVersion: parseResultVersion('v_unc') })
      autoFixture.state.nextCardMessageId = 'om_pub_card_unc'
      const pubUnc = await autoFixture.adapter.publishApprovalPrompt(pUnc.publicationId)
      if (!pubUnc.ok || pubUnc.status !== 'published') throw new Error('expected published')
      autoFixture.state.nextSendOutcome = async () => ({ kind: 'uncertain', error: 'timeout' })
      const resUnc = await autoFixture.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_auto_unc',
        openMessageId: 'om_pub_card_unc',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: extractButtonValue(pubUnc.card, 'approve'),
      }))
      expect(resUnc).toMatchObject({ ok: true, decision: 'approved' })
      if (resUnc.ok) {
        expect(resUnc.dispatch).toMatchObject({ ok: false, status: 'uncertain' })
        expect(resUnc.toast).toContain('uncertain')
      }

      // Definite failure dispatch toast
      const pFail = await autoFixture.createPending({ resultVersion: parseResultVersion('v_fail') })
      autoFixture.state.nextCardMessageId = 'om_pub_card_fail'
      const pubFail = await autoFixture.adapter.publishApprovalPrompt(pFail.publicationId)
      if (!pubFail.ok || pubFail.status !== 'published') throw new Error('expected published')
      autoFixture.state.nextSendOutcome = async () => ({ kind: 'definite_failure', retryable: false, error: 'HTTP 403' })
      const resFail = await autoFixture.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_auto_fail',
        openMessageId: 'om_pub_card_fail',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: extractButtonValue(pubFail.card, 'approve'),
      }))
      expect(resFail).toMatchObject({ ok: true, decision: 'approved' })
      if (resFail.ok) {
        expect(resFail.dispatch).toMatchObject({ ok: false, status: 'failed' })
        expect(resFail.toast).toContain('failed')
      }
    } finally {
      await autoFixture.close()
    }
  })

  it('covers envelope parsing guards, card build guards, publisher omissions, and resolver failures', async () => {
    const f = await createCardAdapterFixture({ locale: 'en' })
    try {
      const pending = await f.createPending()

      // Direct buildPublicationApprovalCard guards
      expect(buildPublicationApprovalCard({ ...pending, state: 'expired' }, {
        locale: 'en',
        maxCardBytes: 20_000,
        maxElementTextChars: 8_000,
      })).toMatchObject({ ok: false, code: 'invalid_state_transition' })

      expect(buildPublicationApprovalCard({ ...pending, summaryText: 'Tampered' }, {
        locale: 'en',
        maxCardBytes: 20_000,
        maxElementTextChars: 8_000,
      })).toMatchObject({ ok: false, code: 'summary_changed' })

      // publishApprovalPrompt guards: unknown ID, empty messageId, non-pending, tampered DB record
      expect(await f.adapter.publishApprovalPrompt(parsePublicationId('unknown-id'))).toMatchObject({
        ok: false,
        status: 'rejected',
        code: 'approval_not_found',
      })

      f.state.nextCardMessageId = '   '
      expect(await f.adapter.publishApprovalPrompt(pending.publicationId)).toMatchObject({
        ok: false,
        status: 'uncertain',
        code: 'callback_message_mismatch',
      })
      expect(f.storage.get(pending.publicationId)?.approvalChannel.promptState).toBe('uncertain')
      // Explicit reconciliation reopens prompt for retry with identical idempotency key
      const reopened = await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pending.publicationId,
        outcome: 'confirmed_not_sent_retry',
        settledBy: MANAGER_ALICE,
        reason: 'Blank message_id response confirmed not delivered in DM',
      })
      expect(reopened.ok).toBe(true)
      f.state.nextCardMessageId = 'om_valid_msg'

      // Tampered stored record fails closed during publishApprovalPrompt
      await f.domain.table('publications').update(pending.publicationId, rec => ({
        ...rec,
        summaryText: 'Corrupted text',
      }))
      expect(await f.adapter.publishApprovalPrompt(pending.publicationId)).toMatchObject({
        ok: false,
        status: 'rejected',
        code: 'summary_changed',
      })
      await f.domain.table('publications').update(pending.publicationId, rec => ({
        ...rec,
        summaryText: SUMMARY_V1,
      }))

      const pub = await f.adapter.publishApprovalPrompt(pending.publicationId)
      if (!pub.ok || pub.status !== 'published') throw new Error('expected published')
      const validApprove = extractButtonValue(pub.card, 'approve')

      // parseAuthenticatedPublicationCardEvent guards
      const expected = { expectedAppId: APP_ID, expectedTenantId: TENANT_ID }
      expect(parseAuthenticatedPublicationCardEvent(null, expected)).toMatchObject({ ok: false, code: 'malformed_event' })
      expect(parseAuthenticatedPublicationCardEvent(buildV2CardEvent({
        eventId: 'evt_bad_app',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
        appId: OTHER_APP_ID,
      }), expected)).toMatchObject({ ok: false, code: 'tenant_or_app_mismatch' })
      expect(parseAuthenticatedPublicationCardEvent(buildV2CardEvent({
        eventId: 'evt_bad_tenant',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
        tenantKey: OTHER_TENANT_ID,
      }), expected)).toMatchObject({ ok: false, code: 'tenant_or_app_mismatch' })
      expect(parseAuthenticatedPublicationCardEvent({
        event_id: 'evt_no_app',
        tenant_key: TENANT_ID,
        open_id: MANAGER_ALICE.senderId,
        open_chat_id: MANAGER_DM_CHAT,
        open_message_id: 'om_valid_msg',
        action: { tag: 'button', value: validApprove },
      }, expected)).toMatchObject({ ok: false, code: 'tenant_or_app_mismatch' })
      expect(parseAuthenticatedPublicationCardEvent(buildV2CardEvent({
        eventId: 'evt_non_button',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
        actionTag: 'select_static',
      }), expected)).toMatchObject({ ok: false, code: 'malformed_event' })
      expect(parseAuthenticatedPublicationCardEvent(buildV2CardEvent({
        eventId: '   ',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
      }), expected)).toMatchObject({ ok: false, code: 'missing_event_id' })
      expect(parseAuthenticatedPublicationCardEvent({
        app_id: APP_ID,
        tenant_key: TENANT_ID,
        open_id: MANAGER_ALICE.senderId,
        open_chat_id: MANAGER_DM_CHAT,
        open_message_id: 'om_valid_msg',
        action: { tag: 'button', value: validApprove },
      }, expected)).toMatchObject({ ok: false, code: 'missing_event_id' })

      // Conflicting operator.open_id vs operator.operator_id.open_id and user_id vs operator_id.user_id fail closed
      expect(parseAuthenticatedPublicationCardEvent({
        event_id: 'evt_conflict_oid',
        app_id: APP_ID,
        tenant_key: TENANT_ID,
        operator: { open_id: 'ou_a', operator_id: { open_id: 'ou_b' } },
        context: { open_chat_id: MANAGER_DM_CHAT, open_message_id: 'om_valid_msg' },
        action: { tag: 'button', value: validApprove },
      }, expected)).toMatchObject({ ok: false, code: 'malformed_event' })

      expect(parseAuthenticatedPublicationCardEvent({
        event_id: 'evt_conflict_uid',
        app_id: APP_ID,
        tenant_key: TENANT_ID,
        operator: { user_id: 'u_a', operator_id: { user_id: 'u_b' } },
        context: { open_chat_id: MANAGER_DM_CHAT, open_message_id: 'om_valid_msg' },
        action: { tag: 'button', value: validApprove },
      }, expected)).toMatchObject({ ok: false, code: 'malformed_event' })

      // Flattened SDK payload with top-level open_id parses cleanly
      const flattened = parseAuthenticatedPublicationCardEvent({
        event_id: 'evt_flat_oid',
        app_id: APP_ID,
        tenant_key: TENANT_ID,
        open_id: MANAGER_ALICE.senderId,
        open_chat_id: MANAGER_DM_CHAT,
        open_message_id: 'om_valid_msg',
        action: { tag: 'button', value: validApprove },
      }, expected)
      expect(flattened).toMatchObject({
        ok: true,
        event: {
          senderFamily: 'open_id',
          senderId: MANAGER_ALICE.senderId,
          callbackEventId: 'evt_flat_oid',
        },
      })

      // Unknown approvalId in handleCardAction -> approval_not_found
      expect(await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_unknown_approval',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: { ...validApprove, approvalId: parsePublicationApprovalId('missing-approval') },
      }))).toMatchObject({ ok: false, code: 'approval_not_found' })

      // Unbound sender, resolver throwing Error/non-Error, and resolver returning mismatched identity all fail closed
      expect(await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_unbound_sender',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: OUTSIDER_DAVE.senderId,
        actionValue: validApprove,
      }))).toMatchObject({ ok: false, code: 'approver_mismatch' })

      f.state.resolveActorOverride = async () => { throw new Error('directory offline') }
      expect(await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_resolver_err',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
      }))).toMatchObject({ ok: false, code: 'approver_mismatch' })

      f.state.resolveActorOverride = async () => { throw 'raw-resolver-failure' }
      expect(await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_resolver_str',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
      }))).toMatchObject({ ok: false, code: 'approver_mismatch' })

      f.state.resolveActorOverride = async () => ({ person: MANAGER_EVE, chatKind: 'dm' })
      expect(await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_resolver_spoof',
        openMessageId: 'om_valid_msg',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: validApprove,
      }))).toMatchObject({ ok: false, code: 'approver_mismatch' })
      f.state.resolveActorOverride = null

      // Non-pending publication cannot publish approval prompt
      await f.workflow.revokeAndSuppress({
        publicationId: pending.publicationId,
        code: 'operator_cancelled',
        reason: 'cancelled before second check',
      })
      expect(await f.adapter.publishApprovalPrompt(pending.publicationId)).toMatchObject({
        ok: false,
        status: 'rejected',
        code: 'invalid_state_transition',
      })
    } finally {
      await f.close()
    }
  })

  it('authorizes manager and exact private DM before sending approval card and sends zero cards on wrong, group, or revoked channel', async () => {
    const f = await createCardAdapterFixture({ locale: 'en' })
    try {
      // 1. Manager DM ownership revoked between request and prompt publish -> suppressed, zero sends
      const pRevokedDm = await f.createPending({ resultVersion: parseResultVersion('v_auth_dm') })
      f.state.managerPrivateDms.get(MANAGER_ALICE.personKey)?.delete(MANAGER_DM_CHAT)
      expect(await f.adapter.publishApprovalPrompt(pRevokedDm.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'approval_channel_unauthorized',
      })
      expect(f.storage.get(pRevokedDm.publicationId)?.state).toBe('suppressed')
      expect(f.state.publishedCards).toHaveLength(0)
      f.state.managerPrivateDms.get(MANAGER_ALICE.personKey)?.add(MANAGER_DM_CHAT)

      // 2. Manager grant revoked before prompt publish -> suppressed manager_revoked, zero sends
      const pRevokedGrant = await f.createPending({ resultVersion: parseResultVersion('v_auth_grant') })
      f.state.managerGrants.delete(MANAGER_ALICE.personKey)
      expect(await f.adapter.publishApprovalPrompt(pRevokedGrant.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'manager_revoked',
      })
      expect(f.storage.get(pRevokedGrant.publicationId)?.state).toBe('suppressed')
      expect(f.state.publishedCards).toHaveLength(0)
      f.state.managerGrants.add(MANAGER_ALICE.personKey)

      // 3. Manager person deactivated before prompt publish -> suppressed manager_revoked, zero sends
      const pDeactivated = await f.createPending({ resultVersion: parseResultVersion('v_auth_inactive') })
      f.state.activePersons.delete(MANAGER_ALICE.personKey)
      expect(await f.adapter.publishApprovalPrompt(pDeactivated.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'manager_revoked',
      })
      expect(f.storage.get(pDeactivated.publicationId)?.state).toBe('suppressed')
      expect(f.state.publishedCards).toHaveLength(0)
      f.state.activePersons.add(MANAGER_ALICE.personKey)

      // 4. Stored approval channel tampered to a group chat -> suppressed approval_channel_unauthorized, zero sends
      const pGroupTamper = await f.createPending({ resultVersion: parseResultVersion('v_auth_group') })
      await f.domain.table('publications').update(pGroupTamper.publicationId, rec => ({
        ...rec,
        approvalChannel: {
          ...rec.approvalChannel,
          chatId: TARGET_GROUP.chatId,
          chatKind: 'group',
        },
      }))
      expect(await f.adapter.publishApprovalPrompt(pGroupTamper.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'approval_channel_unauthorized',
      })
      expect(f.state.publishedCards).toHaveLength(0)

      // 5. Stored record with mismatched designatedManager tenant -> suppressed tenant_or_app_mismatch, zero sends
      const pForeignMgr = await f.createPending({ resultVersion: parseResultVersion('v_auth_mgr_tenant') })
      await f.domain.table('publications').update(pForeignMgr.publicationId, rec => ({
        ...rec,
        designatedManager: {
          ...rec.designatedManager,
          tenantId: OTHER_TENANT_ID,
        },
      }))
      expect(await f.adapter.publishApprovalPrompt(pForeignMgr.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'tenant_or_app_mismatch',
      })
      expect(f.state.publishedCards).toHaveLength(0)

      // 6. Stored record belonging to another app/tenant -> rejected tenant_or_app_mismatch, zero sends
      const pForeignRec = await f.createPending({ resultVersion: parseResultVersion('v_auth_rec_app') })
      const foreignAdapter = f.makeIndependentAdapter({ expectedAppId: OTHER_APP_ID })
      expect(await foreignAdapter.publishApprovalPrompt(pForeignRec.publicationId)).toMatchObject({
        ok: false,
        status: 'rejected',
        code: 'tenant_or_app_mismatch',
      })
      expect(f.state.publishedCards).toHaveLength(0)

      // 7. Transient grant or DM lookup errors hold fail-closed (no send, no false suppression) and succeed once recovered
      f.state.throwGrantError = 'grant service timeout'
      expect(await f.adapter.publishApprovalPrompt(pForeignRec.publicationId)).toMatchObject({
        ok: false,
        status: 'held',
        code: 'manager_revoked',
      })
      f.state.throwGrantError = null

      f.state.throwPrivateDmError = 'chat roster API transient 503'
      expect(await f.adapter.publishApprovalPrompt(pForeignRec.publicationId)).toMatchObject({
        ok: false,
        status: 'held',
        code: 'approval_channel_unauthorized',
      })
      expect(f.storage.get(pForeignRec.publicationId)?.state).toBe('pending_approval')
      expect(f.state.publishedCards).toHaveLength(0)
      f.state.throwPrivateDmError = null

      const publishedAfterRecovery = await f.adapter.publishApprovalPrompt(pForeignRec.publicationId)
      expect(publishedAfterRecovery).toMatchObject({ ok: true, status: 'published' })
      expect(f.state.publishedCards).toHaveLength(1)

      // 8. Expired pending approval fails closed before card send and marks record expired
      const pExpired = await f.createPending({ resultVersion: parseResultVersion('v_auth_expired') })
      f.state.nowMs += STORAGE_CONFIG.approvalTtlMs + 1
      expect(await f.adapter.publishApprovalPrompt(pExpired.publicationId)).toMatchObject({
        ok: false,
        status: 'rejected',
        code: 'approval_expired',
      })
      expect(f.storage.get(pExpired.publicationId)?.state).toBe('expired')
      expect(f.state.publishedCards).toHaveLength(1)
    } finally {
      await f.close()
    }
  })

  it('serializes and durably claims concurrent publishApprovalPrompt calls so strictly one card is sent', async () => {
    const f = await createCardAdapterFixture({ locale: 'en' })
    try {
      // 1. Concurrent Promise.all on the same adapter sends strictly 1 card
      const pSame = await f.createPending({ resultVersion: parseResultVersion('v_conc_same') })
      let releaseFirstSend: (() => void) | null = null
      const firstSendStarted = new Promise<void>((resolve) => {
        f.state.sendCardHandler = async () => {
          resolve()
          await new Promise<void>((done) => {
            releaseFirstSend = done
          })
          return { messageId: 'om_conc_same_1' }
        }
      })

      const callA = f.adapter.publishApprovalPrompt(pSame.publicationId)
      const callB = f.adapter.publishApprovalPrompt(pSame.publicationId)
      await firstSendStarted
      expect(f.storage.get(pSame.publicationId)?.approvalChannel.promptState).toBe('in_flight')
      releaseFirstSend!()
      const [resA, resB] = await Promise.all([callA, callB])
      expect([resA.status, resB.status].sort()).toEqual(['already_published', 'published'])
      expect(f.state.publishedCards).toHaveLength(1)
      f.state.sendCardHandler = null

      // 2. Concurrent publish from a second independent adapter (no shared workflow lock) hits durable SQLite in_flight claim
      const pCross = await f.createPending({ resultVersion: parseResultVersion('v_conc_cross') })
      const secondAdapter = f.makeIndependentAdapter()
      let releaseCrossSend: (() => void) | null = null
      const crossSendStarted = new Promise<void>((resolve) => {
        f.state.sendCardHandler = async () => {
          resolve()
          await new Promise<void>((done) => {
            releaseCrossSend = done
          })
          return { messageId: 'om_conc_cross_1' }
        }
      })

      // Also test racing past initial promptState check: second adapter pauses inside verifyManagerPrivateDm
      // while first adapter claims durable in_flight and pauses inside sendInteractiveCard
      let dmCallCount = 0
      let releaseSecondDmCheck: (() => void) | null = null
      const secondDmPaused = new Promise<void>((resolve) => {
        f.state.verifyPrivateDmHook = async () => {
          dmCallCount += 1
          if (dmCallCount === 2) {
            resolve()
            await new Promise<void>((done) => {
              releaseSecondDmCheck = done
            })
          }
        }
      })

      const crossA = f.adapter.publishApprovalPrompt(pCross.publicationId)
      const crossB = secondAdapter.publishApprovalPrompt(pCross.publicationId)
      await Promise.all([crossSendStarted, secondDmPaused])

      // A third independent adapter hitting initial check directly while in_flight also refuses with zero send
      const thirdAdapter = f.makeIndependentAdapter()
      const crossC = await thirdAdapter.publishApprovalPrompt(pCross.publicationId)
      expect(crossC).toMatchObject({ ok: false, status: 'in_flight', code: 'invalid_state_transition' })

      // Release second adapter's DM check so it races into claimApprovalPromptSend while crossA holds durable in_flight
      releaseSecondDmCheck!()
      const resCrossB = await crossB
      expect(resCrossB).toMatchObject({ ok: false, status: 'in_flight', code: 'invalid_state_transition' })

      releaseCrossSend!()
      const resCrossA = await crossA
      expect(resCrossA).toMatchObject({ ok: true, status: 'published', openMessageId: 'om_conc_cross_1' })
      expect(f.state.publishedCards).toHaveLength(2)
      f.state.verifyPrivateDmHook = null
      f.state.sendCardHandler = null

      // 3. Storage write failure during claimApprovalPromptSend rethrows cleanly without sending;
      //    exhausted retry_pending claim surfaces max_attempts_exhausted cleanly
      const pClaimErr = await f.createPending({ resultVersion: parseResultVersion('v_claim_err') })
      f.state.armedPutFault = { mode: 'fail-before-commit', remaining: 1 }
      await expect(f.adapter.publishApprovalPrompt(pClaimErr.publicationId))
        .rejects.toThrow('Simulated SQLite write failure before commit')
      expect(f.state.publishedCards).toHaveLength(2)

      await f.domain.table('publications').update(pClaimErr.publicationId, rec => ({
        ...rec,
        approvalChannel: {
          ...rec.approvalChannel,
          promptState: 'retry_pending',
          promptAttempts: STORAGE_CONFIG.maxSendAttempts,
        },
      }))
      expect(await f.adapter.publishApprovalPrompt(pClaimErr.publicationId)).toMatchObject({
        ok: false,
        status: 'failed',
        code: 'max_attempts_exhausted',
      })
      expect(f.state.publishedCards).toHaveLength(2)
    } finally {
      await f.close()
    }
  })

  it('recovers interrupted send/bind without duplicate card sends, preserves promptIdempotencyKey on definite retries, and requires explicit uncertain reconciliation', async () => {
    const f = await createCardAdapterFixture({ locale: 'en', autoDispatchOnApprove: true })
    try {
      // 1. Platform accepts card, then SQLite crashes before bindApprovalPrompt commits ->
      //    reopen SQLite -> reconcileStartup -> promptState uncertain -> zero duplicate send ->
      //    reconcile confirmed_sent -> manager approves original card and publishes once!
      const pCrash = await f.createPending({ resultVersion: parseResultVersion('v_crash_bind') })
      let capturedCard: Readonly<Record<string, unknown>> | null = null
      f.state.sendCardHandler = async (_chatId, card) => {
        capturedCard = card
        f.state.armedPutFault = { mode: 'fail-before-commit', remaining: 1 }
        return { messageId: 'om_accepted_pre_crash' }
      }
      await expect(f.adapter.publishApprovalPrompt(pCrash.publicationId))
        .rejects.toThrow('Simulated SQLite write failure before commit')
      expect(f.state.publishedCards).toHaveLength(1)
      expect(f.state.publishedCards[0]?.options).toEqual({
        idempotencyKey: pCrash.approvalChannel.promptIdempotencyKey,
        attempt: 1,
      })
      f.state.sendCardHandler = null

      // Before restart, record stays in_flight so any retry refuses without sending a second card
      expect(await f.adapter.publishApprovalPrompt(pCrash.publicationId)).toMatchObject({
        ok: false,
        status: 'in_flight',
        code: 'invalid_state_transition',
      })
      expect(f.state.publishedCards).toHaveLength(1)

      // Reopen SQLite from disk and run startup reconciliation -> promptState becomes uncertain (never auto-replayed)
      await f.restart()
      expect(f.storage.get(pCrash.publicationId)?.approvalChannel.promptState).toBe('in_flight')
      const startupReconciled = await f.workflow.reconcileStartup()
      expect(startupReconciled.map(r => [r.publicationId, r.approvalChannel.promptState]))
        .toContainEqual([pCrash.publicationId, 'uncertain'])

      expect(await f.adapter.publishApprovalPrompt(pCrash.publicationId)).toMatchObject({
        ok: false,
        status: 'uncertain',
        code: 'invalid_state_transition',
      })
      expect(f.state.publishedCards).toHaveLength(1)

      // Explicit reconciliation confirmed_sent binds the original accepted message ID without resending
      const reconciledSent = await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pCrash.publicationId,
        outcome: 'confirmed_sent',
        settledBy: MANAGER_ALICE,
        reason: 'Verified card om_accepted_pre_crash is visible in Alice DM',
        openMessageId: 'om_accepted_pre_crash',
      })
      expect(reconciledSent.ok).toBe(true)
      expect(await f.adapter.publishApprovalPrompt(pCrash.publicationId)).toMatchObject({
        ok: true,
        status: 'already_published',
        openMessageId: 'om_accepted_pre_crash',
      })
      expect(f.state.publishedCards).toHaveLength(1)

      // Manager clicks Approve on the originally delivered card -> approves and dispatches text once
      const handled = await f.adapter.handleCardAction(buildV2CardEvent({
        eventId: 'evt_recovered_approve',
        openMessageId: 'om_accepted_pre_crash',
        chatId: MANAGER_DM_CHAT,
        operatorOpenId: MANAGER_ALICE.senderId,
        actionValue: extractButtonValue(capturedCard!, 'approve'),
      }))
      expect(handled).toMatchObject({ ok: true, decision: 'approved' })
      expect(f.state.sentTexts).toHaveLength(1)

      // 2. Ambiguous timeout -> uncertain (blocks auto-retry) -> confirmed_not_sent_retry preserves promptIdempotencyKey
      const pTimeout = await f.createPending({ resultVersion: parseResultVersion('v_prompt_timeout') })
      f.state.sendCardHandler = async () => {
        throw new FeishuAmbiguousTimeoutError('Gateway 504 after sending card')
      }
      expect(await f.adapter.publishApprovalPrompt(pTimeout.publicationId)).toMatchObject({
        ok: false,
        status: 'uncertain',
        code: 'approval_prompt_uncertain',
      })
      expect(await f.adapter.publishApprovalPrompt(pTimeout.publicationId)).toMatchObject({
        ok: false,
        status: 'uncertain',
        code: 'invalid_state_transition',
      })
      expect(f.state.publishedCards).toHaveLength(2)

      const reopenedTimeout = await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pTimeout.publicationId,
        outcome: 'confirmed_not_sent_retry',
        settledBy: MANAGER_ALICE,
        reason: 'Audit log confirmed no card created in DM',
      })
      expect(reopenedTimeout.ok).toBe(true)
      f.state.sendCardHandler = async () => ({ messageId: 'om_timeout_retry_ok' })
      const retryAfterReconcile = await f.adapter.publishApprovalPrompt(pTimeout.publicationId)
      expect(retryAfterReconcile).toMatchObject({ ok: true, status: 'published', openMessageId: 'om_timeout_retry_ok' })
      expect(f.state.publishedCards).toHaveLength(3)
      expect(f.state.publishedCards[1]?.options).toEqual({
        idempotencyKey: pTimeout.approvalChannel.promptIdempotencyKey,
        attempt: 1,
      })
      expect(f.state.publishedCards[2]?.options).toEqual({
        idempotencyKey: pTimeout.approvalChannel.promptIdempotencyKey,
        attempt: 2,
      })

      // 3. Non-Error throw -> uncertain -> confirmed_not_sent_cancel transitions publication to suppressed
      const pNonErr = await f.createPending({ resultVersion: parseResultVersion('v_prompt_non_err') })
      f.state.sendCardHandler = async () => {
        throw 'raw-card-network-error'
      }
      expect(await f.adapter.publishApprovalPrompt(pNonErr.publicationId)).toMatchObject({
        ok: false,
        status: 'uncertain',
        code: 'approval_prompt_uncertain',
      })
      const cancelledPrompt = await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pNonErr.publicationId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'Superseded summary; cancel prompt',
      })
      expect(cancelledPrompt.ok).toBe(true)
      expect(f.storage.get(pNonErr.publicationId)?.state).toBe('suppressed')

      // 4. Definite retryable FeishuOutboundError(429) retries with identical promptIdempotencyKey and exhausts maxSendAttempts -> failed
      const p429 = await f.createPending({ resultVersion: parseResultVersion('v_prompt_429') })
      f.state.sendCardHandler = async () => {
        throw new FeishuOutboundError('HTTP 429 rate limited', 429)
      }
      expect(await f.adapter.publishApprovalPrompt(p429.publicationId)).toMatchObject({
        ok: false,
        status: 'retry_pending',
        code: 'approval_prompt_send_failed',
      })
      expect(await f.adapter.publishApprovalPrompt(p429.publicationId)).toMatchObject({
        ok: false,
        status: 'failed',
        code: 'max_attempts_exhausted',
      })
      const p429Sends = f.state.publishedCards.slice(-2)
      expect(p429Sends[0]?.options).toEqual({
        idempotencyKey: p429.approvalChannel.promptIdempotencyKey,
        attempt: 1,
      })
      expect(p429Sends[1]?.options).toEqual({
        idempotencyKey: p429.approvalChannel.promptIdempotencyKey,
        attempt: 2,
      })
      // Terminal failed prompt blocks further automatic retries with zero extra sends
      const sendsBeforeTerminalCheck = f.state.publishedCards.length
      expect(await f.adapter.publishApprovalPrompt(p429.publicationId)).toMatchObject({
        ok: false,
        status: 'failed',
        code: 'invalid_state_transition',
      })
      expect(f.state.publishedCards).toHaveLength(sendsBeforeTerminalCheck)

      // 5. Definite non-retryable FeishuOutboundError(403) fails terminally on attempt 1
      const p403 = await f.createPending({ resultVersion: parseResultVersion('v_prompt_403') })
      f.state.sendCardHandler = async () => {
        throw new FeishuOutboundError('HTTP 403 bot removed from DM', 403)
      }
      expect(await f.adapter.publishApprovalPrompt(p403.publicationId)).toMatchObject({
        ok: false,
        status: 'failed',
        code: 'approval_prompt_send_failed',
      })
      expect(f.storage.get(p403.publicationId)?.approvalChannel.promptState).toBe('failed')
    } finally {
      await f.close()
    }
  })
})
