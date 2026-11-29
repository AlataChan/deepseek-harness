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
  approvalChannelBindingSchema,
  createVerifiedPerson,
  derivePublicationBindingDigest,
  derivePublicationIdempotencyKey,
  hashSummaryText,
  parseProjectCode,
  parsePublicationApprovalId,
  parsePublicationId,
  parsePublicationIdempotencyKey,
  parsePublicationPersonId,
  parsePublicationPromptIdempotencyKey,
  parsePublicationTaskId,
  parseResultVersion,
  parseSnapshotVersion,
  textPublicationRecordSchema,
  type DestinationAudienceSnapshot,
  type DestinationMember,
  type LiveTaskPublicationSnapshot,
  type ManagerApprovalCallback,
  type PublicationAudienceResolver,
  type PublicationDestination,
  type PublicationGrantDirectory,
  type PublicationSendSerializer,
  type PublicationSourceReadabilityChecker,
  type PublicationTaskReader,
  type PublicationTextSender,
  type TextPublicationConfig,
  type TextPublicationRecord,
  type TextPublicationSendOutcome,
  type TextPublicationSendRequest,
  type VerifiedPerson,
} from '../src/publication-types.ts'
import {
  PublicationStorageError,
  TextPublicationStorage,
  textPublicationDomainSpec,
} from '../src/publication-storage.ts'
import {
  ManagerTextPublicationWorkflow,
  type RequestTextPublicationInput,
} from '../src/publication-workflow.ts'
import {
  parseFeishuAppId,
  parseFeishuChatId,
  parseFeishuSenderId,
  parseFeishuTenantId,
  parseTargetTenantId,
} from '../src/types.ts'

const APP_ID = parseFeishuAppId('cli_stage3_test_app')
const OTHER_APP_ID = parseFeishuAppId('cli_other_app')
const TENANT_ID = parseFeishuTenantId('tenant_qinghe_org')
const OTHER_TENANT_ID = parseFeishuTenantId('tenant_foreign_org')
const TARGET_TENANT = parseTargetTenantId('tenant-a')
const PROJECT = parseProjectCode('qinghe')
const TASK_ID = parsePublicationTaskId('task-qinghe-001')
const OTHER_TASK_ID = parsePublicationTaskId('task-qinghe-999')
const RESULT_V1 = parseResultVersion('v1')
const RESULT_V2 = parseResultVersion('v2')
const SNAPSHOT_V1 = parseSnapshotVersion('snap-v1')
const SNAPSHOT_V2 = parseSnapshotVersion('snap-v2')
const BOT_OPEN_ID = parseFeishuSenderId('ou_bot_qinghe')

const ORIGIN_GROUP: PublicationDestination = {
  chatId: parseFeishuChatId('oc_group_origin'),
  chatKind: 'group',
  label: 'Qinghe Core Group',
}
const TARGET_GROUP: PublicationDestination = {
  chatId: parseFeishuChatId('oc_group_wider'),
  chatKind: 'group',
  label: 'Qinghe Wider Stakeholders',
}
const OTHER_GROUP: PublicationDestination = {
  chatId: parseFeishuChatId('oc_group_other'),
  chatKind: 'group',
  label: 'Unrelated Group',
}
const MANAGER_DM: PublicationDestination = {
  chatId: parseFeishuChatId('oc_dm_manager_alice'),
  chatKind: 'dm',
}
const MANAGER_DM_ALT: PublicationDestination = {
  chatId: parseFeishuChatId('oc_dm_manager_alice_alt'),
  chatKind: 'dm',
}

const REQUESTER_BOB: VerifiedPerson = createVerifiedPerson({
  personId: parsePublicationPersonId('person-bob'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_bob'),
  displayName: 'Bob Collaborator',
})

const MANAGER_ALICE: VerifiedPerson = createVerifiedPerson({
  personId: parsePublicationPersonId('person-alice'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_alice'),
  displayName: 'Alice Manager',
})

const COLLEAGUE_CAROL: VerifiedPerson = createVerifiedPerson({
  personId: parsePublicationPersonId('person-carol'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_carol'),
  displayName: 'Carol Reader',
})

const OUTSIDER_DAVE: VerifiedPerson = createVerifiedPerson({
  personId: parsePublicationPersonId('person-dave'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_dave'),
  displayName: 'Dave Outsider',
})

const FOREIGN_TENANT_USER: VerifiedPerson = createVerifiedPerson({
  personId: parsePublicationPersonId('person-foreign'),
  provider: 'feishu',
  appId: APP_ID,
  tenantId: OTHER_TENANT_ID,
  senderFamily: 'open_id',
  senderId: parseFeishuSenderId('ou_foreign'),
})

const SUMMARY_V1 = 'Qinghe checklist v1 (snapshot snap-v1): budget table and partner letter confirmed.'
const SUMMARY_V1_SHA = hashSummaryText(SUMMARY_V1)
const SOURCE_REFS = ['snap-v1/guidelines.md', 'snap-v1/budget-summary.md'] as const

const DEFAULT_CONFIG: TextPublicationConfig = {
  maxRecords: 32,
  maxPendingApprovals: 8,
  approvalTtlMs: 300_000,
  maxSummaryBytes: 4096,
  maxSendAttempts: 3,
  maxAuditEntries: 20,
}

interface PutFault {
  readonly mode: 'fail-before-commit' | 'fail-after-commit'
  readonly remaining: number
}

interface HarnessState {
  nowMs: number
  activePersons: Set<string>
  requestGrants: Set<string>
  managerGrants: Set<string>
  managerPrivateDms: Map<string, Set<string>>
  activeDestinations: Set<string>
  audienceReadGrants: Set<string>
  liveTask: LiveTaskPublicationSnapshot
  audienceSnapshot: DestinationAudienceSnapshot
  sourceReadability: { readable: boolean; unreadableRefs: readonly string[]; reason?: string }
  throwGrantError: string | null
  throwPrivateDmError: string | null
  throwRequesterManagerError: boolean
  throwTaskError: string | null
  throwAudienceError: string | null
  throwSourceError: string | null
  sentRequests: TextPublicationSendRequest[]
  nextSendHandler: (request: TextPublicationSendRequest) => Promise<TextPublicationSendOutcome>
  putRecordCount: number
  armedPutFault: PutFault | null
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

async function createPublicationFixture(
  configOverrides: Partial<TextPublicationConfig> = {},
  serializer?: PublicationSendSerializer,
) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-stage3-pub-'))
  const dbPath = join(directory, 'publication.sqlite')
  const config: TextPublicationConfig = { ...DEFAULT_CONFIG, ...configOverrides }

  const state: HarnessState = {
    nowMs: 1_700_000_000_000,
    activePersons: new Set([REQUESTER_BOB.personKey, MANAGER_ALICE.personKey, COLLEAGUE_CAROL.personKey]),
    requestGrants: new Set([REQUESTER_BOB.personKey, MANAGER_ALICE.personKey, COLLEAGUE_CAROL.personKey]),
    managerGrants: new Set([MANAGER_ALICE.personKey]),
    managerPrivateDms: new Map([
      [MANAGER_ALICE.personKey, new Set<string>([MANAGER_DM.chatId, MANAGER_DM_ALT.chatId])],
    ]),
    activeDestinations: new Set([TARGET_GROUP.chatId]),
    audienceReadGrants: new Set([REQUESTER_BOB.senderId, MANAGER_ALICE.senderId, COLLEAGUE_CAROL.senderId]),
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
    },
    audienceSnapshot: {
      destination: TARGET_GROUP,
      complete: true,
      ownBotSenderId: BOT_OPEN_ID,
      members: [ownBotMember(), memberOf(REQUESTER_BOB), memberOf(MANAGER_ALICE), memberOf(COLLEAGUE_CAROL)],
      fetchedAt: 1_700_000_000_000,
    },
    sourceReadability: { readable: true, unreadableRefs: [] },
    throwGrantError: null,
    throwPrivateDmError: null,
    throwRequesterManagerError: false,
    throwTaskError: null,
    throwAudienceError: null,
    throwSourceError: null,
    sentRequests: [],
    nextSendHandler: async request => ({
      kind: 'sent',
      platformMessageId: `om_sent_${request.attempt}_${request.idempotencyKey.slice(0, 10)}`,
    }),
    putRecordCount: 0,
    armedPutFault: null,
  }

  const grants: PublicationGrantDirectory = {
    async isPersonActive(person) {
      if (state.throwGrantError !== null) throw new Error(state.throwGrantError)
      return state.activePersons.has(person.personKey)
    },
    async canRequestPublication({ requester }) {
      return state.requestGrants.has(requester.personKey)
    },
    async hasManagerPublicationGrant({ manager }) {
      if (state.throwRequesterManagerError && manager.personKey !== MANAGER_ALICE.personKey) {
        throw new Error('manager lookup transient failure')
      }
      return state.managerGrants.has(manager.personKey)
    },
    async isDestinationActive({ destination }) {
      return state.activeDestinations.has(destination.chatId)
    },
    async hasAudienceReadGrant({ member }) {
      return state.audienceReadGrants.has(member.senderId)
    },
    async verifyManagerPrivateDm({ manager, appId, tenantId, chatId }) {
      if (state.throwPrivateDmError !== null) throw new Error(state.throwPrivateDmError)
      if (manager.appId !== appId || manager.tenantId !== tenantId) return false
      return state.managerPrivateDms.get(manager.personKey)?.has(chatId) ?? false
    },
  }

  const tasks: PublicationTaskReader = {
    async readTaskSummary() {
      if (state.throwTaskError !== null) throw new Error(state.throwTaskError)
      return state.liveTask
    },
  }

  const audience: PublicationAudienceResolver = {
    async resolveDestinationAudience() {
      if (state.throwAudienceError !== null) throw new Error(state.throwAudienceError)
      return state.audienceSnapshot
    },
  }

  const sources: PublicationSourceReadabilityChecker = {
    async checkSourceReadability() {
      if (state.throwSourceError !== null) throw new Error(state.throwSourceError)
      return state.sourceReadability
    },
  }

  const sender: PublicationTextSender = {
    async sendText(request) {
      state.sentRequests.push(request)
      return state.nextSendHandler(request)
    },
  }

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
    const storage = new TextPublicationStorage(domain, config)
    const workflow = new ManagerTextPublicationWorkflow({
      storage,
      grants,
      tasks,
      audience,
      sources,
      sender,
      serializer,
      now: () => state.nowMs,
    })
    return { domain, storage, workflow }
  }

  let current = await openStack()

  const restart = async () => {
    await current.domain.close()
    await ctx.fiber.dispose()
    await sqlite.close()
    current = await openStack()
    return current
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
    restart,
    close,
  }
}

function makeRequest(overrides: Partial<RequestTextPublicationInput> = {}): RequestTextPublicationInput {
  return {
    provider: 'feishu',
    appId: APP_ID,
    tenantId: TENANT_ID,
    targetTenantId: TARGET_TENANT,
    projectCode: PROJECT,
    taskId: TASK_ID,
    resultVersion: RESULT_V1,
    sourceSnapshotVersion: SNAPSHOT_V1,
    sourceRefs: [...SOURCE_REFS],
    content: { kind: 'text_summary', text: SUMMARY_V1 },
    destination: TARGET_GROUP,
    requester: REQUESTER_BOB,
    designatedManager: MANAGER_ALICE,
    approvalChannel: { chatId: MANAGER_DM.chatId, chatKind: 'dm' },
    ...overrides,
  }
}

function makeCallback(
  record: TextPublicationRecord,
  overrides: Partial<ManagerApprovalCallback> = {},
): ManagerApprovalCallback {
  return {
    callbackEventId: `cb_${record.approvalId}_1`,
    approvalId: record.approvalId,
    provider: record.provider,
    appId: record.appId,
    tenantId: record.tenantId,
    chatId: record.approvalChannel.chatId,
    chatKind: record.approvalChannel.chatKind,
    openMessageId: record.approvalChannel.openMessageId ?? 'om_approval_card_1',
    actor: record.designatedManager,
    decision: 'approve',
    taskId: record.taskId,
    resultVersion: record.resultVersion,
    destination: record.destination,
    summarySha256: record.summarySha256,
    approvalBindingDigest: record.approvalBindingDigest,
    ...overrides,
  }
}

describe('Stage 3 manager-approved text publication workflow', () => {
  it('completes request, prompt binding, manager approval, exact dispatch, idempotent re-dispatch, and restart durability', async () => {
    const f = await createPublicationFixture()
    try {
      const requested = await f.workflow.requestPublication(makeRequest())
      expect(requested.ok).toBe(true)
      if (!requested.ok) throw new Error('expected ok')
      expect(requested.deduplicated).toBe(false)
      expect(requested.record.state).toBe('pending_approval')
      expect(requested.record.summarySha256).toBe(SUMMARY_V1_SHA)
      expect(requested.record.idempotencyKey).toMatch(/^pub_[0-9a-f]{40}$/)

      // Deduplicating an identical active request returns the same durable record
      const duplicateReq = await f.workflow.requestPublication(makeRequest())
      expect(duplicateReq.ok).toBe(true)
      if (duplicateReq.ok) {
        expect(duplicateReq.deduplicated).toBe(true)
        expect(duplicateReq.record.publicationId).toBe(requested.record.publicationId)
      }

      // Conflicting verified DM approval channel for the same active scope fails closed
      const conflictingReq = await f.workflow.requestPublication(makeRequest({
        approvalChannel: { chatId: MANAGER_DM_ALT.chatId, chatKind: 'dm' },
      }))
      expect(conflictingReq).toMatchObject({ ok: false, code: 'invalid_state_transition' })

      // Group approval channel fails closed immediately with approval_channel_unauthorized
      const groupChannelReq = await f.workflow.requestPublication(makeRequest({
        approvalChannel: { chatId: ORIGIN_GROUP.chatId, chatKind: 'group' },
      }))
      expect(groupChannelReq).toMatchObject({ ok: false, code: 'approval_channel_unauthorized' })

      const bound = await f.workflow.bindApprovalPrompt({
        publicationId: requested.record.publicationId,
        openMessageId: 'om_prompt_1',
      })
      expect(bound.approvalChannel.openMessageId).toBe('om_prompt_1')
      // Idempotent binding for the same message ID
      const rebound = await f.workflow.bindApprovalPrompt({
        publicationId: requested.record.publicationId,
        openMessageId: 'om_prompt_1',
      })
      expect(rebound.approvalChannel.openMessageId).toBe('om_prompt_1')

      // Simulate process restart while awaiting manager decision
      await f.restart()
      const recoveredPending = f.storage.get(requested.record.publicationId)
      expect(recoveredPending?.state).toBe('pending_approval')
      expect(recoveredPending?.approvalChannel.openMessageId).toBe('om_prompt_1')

      const approved = await f.workflow.submitManagerDecision(makeCallback(bound))
      expect(approved.ok).toBe(true)
      if (!approved.ok) throw new Error('expected approved')
      expect(approved.decision).toBe('approved')
      expect(approved.record.state).toBe('approved_queued')

      // Restart again after approval before dispatch
      await f.restart()
      const dispatched = await f.workflow.dispatchPublication(requested.record.publicationId)
      expect(dispatched.ok).toBe(true)
      if (!dispatched.ok) throw new Error('expected sent')
      expect(dispatched.status).toBe('sent')
      expect(dispatched.record.state).toBe('sent')
      expect(dispatched.record.platformMessageId).toMatch(/^om_sent_1_/)
      expect(f.state.sentRequests).toHaveLength(1)
      expect(f.state.sentRequests[0]).toMatchObject({
        idempotencyKey: requested.record.idempotencyKey,
        text: SUMMARY_V1,
        summarySha256: SUMMARY_V1_SHA,
        destination: TARGET_GROUP,
        taskId: TASK_ID,
        resultVersion: RESULT_V1,
        attempt: 1,
      })

      // Re-dispatching an already-sent publication is a no-op with zero extra sends
      const secondDispatch = await f.workflow.dispatchPublication(requested.record.publicationId)
      expect(secondDispatch).toMatchObject({ ok: true, status: 'already_sent' })
      expect(f.state.sentRequests).toHaveLength(1)

      // Replaying the old callback after restart stays rejected durably
      await f.restart()
      const replayAfterRestart = await f.workflow.submitManagerDecision(makeCallback(bound))
      expect(replayAfterRestart).toMatchObject({ ok: false, code: 'callback_replayed' })
    } finally {
      await f.close()
    }
  })

  it('fails closed for a different requester without a manager grant and for unauthorized approvers', async () => {
    const f = await createPublicationFixture()
    try {
      // Carol is NOT task requester (Bob) and does NOT hold a manager grant -> denied
      const differentRequester = await f.workflow.requestPublication(makeRequest({
        requester: COLLEAGUE_CAROL,
      }))
      expect(differentRequester).toMatchObject({ ok: false, code: 'requester_not_authorized' })
      expect(f.storage.list()).toHaveLength(0)

      // Grant lookup error when verifying different requester's manager grant also fails closed
      f.state.throwRequesterManagerError = true
      const erroredManagerCheck = await f.workflow.requestPublication(makeRequest({
        requester: COLLEAGUE_CAROL,
      }))
      expect(erroredManagerCheck).toMatchObject({ ok: false, code: 'requester_not_authorized' })
      f.state.throwRequesterManagerError = false

      // Designating Bob (who lacks a manager grant) as approver -> denied
      const nonManagerDesignated = await f.workflow.requestPublication(makeRequest({
        designatedManager: REQUESTER_BOB,
      }))
      expect(nonManagerDesignated).toMatchObject({ ok: false, code: 'approver_lacks_manager_grant' })

      // Different requester WHO holds an active manager grant (Alice) may open approval request
      const managerInitiated = await f.workflow.requestPublication(makeRequest({
        requester: MANAGER_ALICE,
      }))
      expect(managerInitiated.ok).toBe(true)
      if (!managerInitiated.ok) throw new Error('expected ok')
      const bound = await f.workflow.bindApprovalPrompt({
        publicationId: managerInitiated.record.publicationId,
        openMessageId: 'om_prompt_mgr',
      })

      // Bob (requester without manager grant) cannot approve Alice's bound prompt
      const bobClicksApprove = await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_bob_spoof',
        actor: REQUESTER_BOB,
      }))
      expect(bobClicksApprove).toMatchObject({ ok: false, code: 'approver_mismatch' })
      expect(f.storage.get(bound.publicationId)?.state).toBe('pending_approval')

      // Cannot dispatch before manager approves
      const prematureDispatch = await f.workflow.dispatchPublication(bound.publicationId)
      expect(prematureDispatch).toMatchObject({ ok: false, status: 'pending_approval', code: 'invalid_state_transition' })
      expect(f.state.sentRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it('fails closed on changed text, unsanitized text, changed destination, or changed task/version', async () => {
    const f = await createPublicationFixture()
    try {
      // Unsanitized / empty / NUL / oversized text rejected before creation
      expect(await f.workflow.requestPublication(makeRequest({
        content: { kind: 'text_summary', text: '   ' },
      }))).toMatchObject({ ok: false, code: 'summary_invalid' })
      expect(await f.workflow.requestPublication(makeRequest({
        content: { kind: 'text_summary', text: 'abc\0def' },
      }))).toMatchObject({ ok: false, code: 'summary_invalid' })
      expect(await f.workflow.requestPublication(makeRequest({
        content: { kind: 'text_summary', text: '<think>secret</think>Summary' },
      }))).toMatchObject({ ok: false, code: 'summary_invalid' })
      expect(await f.workflow.requestPublication(makeRequest({
        content: { kind: 'text_summary', text: 'A'.repeat(5000) },
      }))).toMatchObject({ ok: false, code: 'summary_invalid' })

      // Request valid v1 publication
      const req = await f.workflow.requestPublication(makeRequest())
      expect(req.ok).toBe(true)
      if (!req.ok) throw new Error('expected ok')
      const bound = await f.workflow.bindApprovalPrompt({
        publicationId: req.record.publicationId,
        openMessageId: 'om_prompt_drift',
      })

      // Callback with mutated taskId, version, destination, summarySha256, or bindingDigest fails closed
      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_task_drift',
        taskId: OTHER_TASK_ID,
      }))).toMatchObject({ ok: false, code: 'task_unavailable' })

      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_ver_drift',
        resultVersion: RESULT_V2,
      }))).toMatchObject({ ok: false, code: 'version_changed' })

      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_dest_drift',
        destination: OTHER_GROUP,
      }))).toMatchObject({ ok: false, code: 'destination_changed' })

      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_hash_drift',
        summarySha256: hashSummaryText('Tampered text'),
      }))).toMatchObject({ ok: false, code: 'summary_changed' })

      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_digest_drift',
        approvalBindingDigest: '0'.repeat(64),
      }))).toMatchObject({ ok: false, code: 'summary_changed' })

      // Still pending after rejected spoofed callbacks
      expect(f.storage.get(bound.publicationId)?.state).toBe('pending_approval')

      // Approve legitimately, then mutate live task text before send -> suppressed!
      const approved = await f.workflow.submitManagerDecision(makeCallback(bound))
      expect(approved.ok).toBe(true)

      const mutatedText = `${SUMMARY_V1} EXTRA UNAPPROVED LINE`
      f.state.liveTask = {
        ...f.state.liveTask,
        summaryText: mutatedText,
        summarySha256: hashSummaryText(mutatedText),
      }
      const sendAfterTextChange = await f.workflow.dispatchPublication(bound.publicationId)
      expect(sendAfterTextChange).toMatchObject({ ok: false, status: 'suppressed', code: 'summary_changed' })
      expect(f.state.sentRequests).toHaveLength(0)

      // Fresh approval where live task version changes before send -> suppressed
      f.state.liveTask = {
        ...f.state.liveTask,
        summaryText: SUMMARY_V1,
        summarySha256: SUMMARY_V1_SHA,
      }
      const req2 = await f.workflow.requestPublication(makeRequest())
      if (!req2.ok) throw new Error('expected ok')
      const bound2 = await f.workflow.bindApprovalPrompt({ publicationId: req2.record.publicationId, openMessageId: 'om_p2' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound2))).ok).toBe(true)

      f.state.liveTask = { ...f.state.liveTask, sourceSnapshotVersion: SNAPSHOT_V2 }
      expect(await f.workflow.dispatchPublication(bound2.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'version_changed',
      })

      // Fresh approval where task becomes unpublishable before send -> suppressed
      f.state.liveTask = { ...f.state.liveTask, sourceSnapshotVersion: SNAPSHOT_V1 }
      const req3 = await f.workflow.requestPublication(makeRequest())
      if (!req3.ok) throw new Error('expected ok')
      const bound3 = await f.workflow.bindApprovalPrompt({ publicationId: req3.record.publicationId, openMessageId: 'om_p3' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound3))).ok).toBe(true)

      f.state.liveTask = { ...f.state.liveTask, publishable: false }
      expect(await f.workflow.dispatchPublication(bound3.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'task_unavailable',
      })

      // Tampered stored record digest fails closed even if live task matches original hash
      f.state.liveTask = { ...f.state.liveTask, publishable: true }
      const req4 = await f.workflow.requestPublication(makeRequest())
      if (!req4.ok) throw new Error('expected ok')
      const bound4 = await f.workflow.bindApprovalPrompt({ publicationId: req4.record.publicationId, openMessageId: 'om_p4' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound4))).ok).toBe(true)
      await f.domain.table('publications').update(bound4.publicationId, rec => ({
        ...rec,
        summaryText: 'Tampered in DB',
      }))
      expect(await f.workflow.dispatchPublication(bound4.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'summary_changed',
      })
      expect(f.state.sentRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it('fails closed on stale/replayed callbacks, concurrent duplicate clicks, cross-group replay, and explicit rejection', async () => {
    const f = await createPublicationFixture()
    try {
      // Unknown approvalId
      const req = await f.workflow.requestPublication(makeRequest())
      if (!req.ok) throw new Error('expected ok')
      const unknownCb = await f.workflow.submitManagerDecision(makeCallback(req.record, {
        approvalId: parsePublicationApprovalId('non-existent-approval'),
      }))
      expect(unknownCb).toMatchObject({ ok: false, code: 'approval_not_found' })

      // Callback before approval card message is bound -> approval_card_not_published
      expect(await f.workflow.submitManagerDecision(makeCallback(req.record))).toMatchObject({
        ok: false,
        code: 'approval_card_not_published',
      })

      const bound = await f.workflow.bindApprovalPrompt({
        publicationId: req.record.publicationId,
        openMessageId: 'om_prompt_bound',
      })

      // Cross-group replay: prompt bound to Manager DM, callback arrives from TARGET_GROUP or OTHER_GROUP
      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_cross_group',
        chatId: TARGET_GROUP.chatId,
        chatKind: 'group',
      }))).toMatchObject({ ok: false, code: 'cross_group_replay' })

      // Wrong app/tenant namespace
      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_wrong_app',
        appId: OTHER_APP_ID,
      }))).toMatchObject({ ok: false, code: 'tenant_or_app_mismatch' })

      // Wrong openMessageId
      expect(await f.workflow.submitManagerDecision(makeCallback(bound, {
        callbackEventId: 'cb_wrong_msg',
        openMessageId: 'om_stale_card',
      }))).toMatchObject({ ok: false, code: 'callback_message_mismatch' })

      // Concurrent duplicate clicks: exactly 1 succeeds, 7 fail closed
      const concurrent = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          f.workflow.submitManagerDecision(makeCallback(bound, {
            callbackEventId: `cb_race_${idx}`,
          }))),
      )
      expect(concurrent.filter(result => result.ok)).toHaveLength(1)
      expect(concurrent.filter(result => !result.ok && result.code === 'callback_replayed')).toHaveLength(7)

      // Expired callback transitions pending record to expired and refuses approval
      const reqExpired = await f.workflow.requestPublication(makeRequest({
        taskId: OTHER_TASK_ID,
      }))
      expect(reqExpired).toMatchObject({ ok: false, code: 'task_unavailable' })

      f.state.liveTask = { ...f.state.liveTask, taskId: OTHER_TASK_ID }
      const req2 = await f.workflow.requestPublication(makeRequest({ taskId: OTHER_TASK_ID }))
      if (!req2.ok) throw new Error('expected ok')
      const bound2 = await f.workflow.bindApprovalPrompt({
        publicationId: req2.record.publicationId,
        openMessageId: 'om_prompt_exp',
      })
      f.state.nowMs += DEFAULT_CONFIG.approvalTtlMs
      const expiredClick = await f.workflow.submitManagerDecision(makeCallback(bound2, {
        callbackEventId: 'cb_expired',
      }))
      expect(expiredClick).toMatchObject({ ok: false, code: 'approval_expired' })
      expect(f.storage.get(bound2.publicationId)?.state).toBe('expired')

      // Explicit manager rejection path
      const req3 = await f.workflow.requestPublication(makeRequest({ taskId: OTHER_TASK_ID }))
      if (!req3.ok) throw new Error('expected ok')
      const bound3 = await f.workflow.bindApprovalPrompt({
        publicationId: req3.record.publicationId,
        openMessageId: 'om_prompt_rej',
      })
      const rejected = await f.workflow.submitManagerDecision(makeCallback(bound3, {
        callbackEventId: 'cb_reject',
        decision: 'reject',
      }))
      expect(rejected).toMatchObject({ ok: true, decision: 'rejected' })
      expect(f.storage.get(bound3.publicationId)?.state).toBe('rejected')
      // Replay after rejection fails closed
      expect(await f.workflow.submitManagerDecision(makeCallback(bound3, {
        callbackEventId: 'cb_reject_replay',
        decision: 'approve',
      }))).toMatchObject({ ok: false, code: 'callback_replayed' })

      // Revoked manager trying to reject fails closed and suppresses the pending request
      const req4 = await f.workflow.requestPublication(makeRequest({ taskId: OTHER_TASK_ID }))
      if (!req4.ok) throw new Error('expected ok')
      const bound4 = await f.workflow.bindApprovalPrompt({
        publicationId: req4.record.publicationId,
        openMessageId: 'om_prompt_rej_revoked',
      })
      f.state.managerGrants.delete(MANAGER_ALICE.personKey)
      const revokedReject = await f.workflow.submitManagerDecision(makeCallback(bound4, {
        callbackEventId: 'cb_revoked_reject',
        decision: 'reject',
      }))
      expect(revokedReject).toMatchObject({ ok: false, code: 'approver_lacks_manager_grant' })
      expect(f.storage.get(bound4.publicationId)?.state).toBe('suppressed')
    } finally {
      await f.close()
    }
  })

  it('suppresses queued publications on post-approval revocation and never releases suppressed records after re-grant', async () => {
    const f = await createPublicationFixture()
    try {
      // 1. Manager grant revoked after queuing
      const req1 = await f.workflow.requestPublication(makeRequest())
      if (!req1.ok) throw new Error('expected ok')
      const bound1 = await f.workflow.bindApprovalPrompt({ publicationId: req1.record.publicationId, openMessageId: 'om_rev_1' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound1))).ok).toBe(true)

      f.state.managerGrants.delete(MANAGER_ALICE.personKey)
      const sup1 = await f.workflow.dispatchPublication(bound1.publicationId)
      expect(sup1).toMatchObject({ ok: false, status: 'suppressed', code: 'manager_revoked' })
      expect(f.state.sentRequests).toHaveLength(0)

      // Re-granting Alice later MUST NOT release the suppressed send!
      f.state.managerGrants.add(MANAGER_ALICE.personKey)
      const retryAfterRegrant = await f.workflow.dispatchPublication(bound1.publicationId)
      expect(retryAfterRegrant).toMatchObject({ ok: false, status: 'suppressed', code: 'invalid_state_transition' })
      expect(f.state.sentRequests).toHaveLength(0)

      // 2. Manager person deactivated after queuing
      const req2 = await f.workflow.requestPublication(makeRequest())
      if (!req2.ok) throw new Error('expected ok')
      const bound2 = await f.workflow.bindApprovalPrompt({ publicationId: req2.record.publicationId, openMessageId: 'om_rev_2' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound2))).ok).toBe(true)
      f.state.activePersons.delete(MANAGER_ALICE.personKey)
      expect(await f.workflow.dispatchPublication(bound2.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'manager_revoked',
      })
      f.state.activePersons.add(MANAGER_ALICE.personKey)

      // 3. Requester revoked after queuing
      const req3 = await f.workflow.requestPublication(makeRequest())
      if (!req3.ok) throw new Error('expected ok')
      const bound3 = await f.workflow.bindApprovalPrompt({ publicationId: req3.record.publicationId, openMessageId: 'om_rev_3' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound3))).ok).toBe(true)
      f.state.requestGrants.delete(REQUESTER_BOB.personKey)
      expect(await f.workflow.dispatchPublication(bound3.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'requester_revoked',
      })
      f.state.requestGrants.add(REQUESTER_BOB.personKey)

      // 4. Requester deactivated after queuing
      const req4 = await f.workflow.requestPublication(makeRequest())
      if (!req4.ok) throw new Error('expected ok')
      const bound4 = await f.workflow.bindApprovalPrompt({ publicationId: req4.record.publicationId, openMessageId: 'om_rev_4' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound4))).ok).toBe(true)
      f.state.activePersons.delete(REQUESTER_BOB.personKey)
      expect(await f.workflow.dispatchPublication(bound4.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'requester_revoked',
      })
      f.state.activePersons.add(REQUESTER_BOB.personKey)

      // 5. Destination revoked after queuing
      const req5 = await f.workflow.requestPublication(makeRequest())
      if (!req5.ok) throw new Error('expected ok')
      const bound5 = await f.workflow.bindApprovalPrompt({ publicationId: req5.record.publicationId, openMessageId: 'om_rev_5' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound5))).ok).toBe(true)
      f.state.activeDestinations.delete(TARGET_GROUP.chatId)
      expect(await f.workflow.dispatchPublication(bound5.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'destination_revoked',
      })
      f.state.activeDestinations.add(TARGET_GROUP.chatId)

      // 6. Explicit revokeAndSuppress serialized with external lock prevents send
      const req6 = await f.workflow.requestPublication(makeRequest())
      if (!req6.ok) throw new Error('expected ok')
      const bound6 = await f.workflow.bindApprovalPrompt({ publicationId: req6.record.publicationId, openMessageId: 'om_rev_6' })
      expect((await f.workflow.submitManagerDecision(makeCallback(bound6))).ok).toBe(true)
      const suppressed6 = await f.workflow.revokeAndSuppress({
        publicationId: bound6.publicationId,
        code: 'operator_cancelled',
        reason: 'Admin revoked publication before dispatch',
        actorPersonKey: MANAGER_ALICE.personKey,
      })
      expect(suppressed6.state).toBe('suppressed')
      // Idempotent suppress
      const suppressed6Again = await f.workflow.revokeAndSuppress({
        publicationId: bound6.publicationId,
        code: 'operator_cancelled',
        reason: 'Repeat suppress',
      })
      expect(suppressed6Again.state).toBe('suppressed')
      expect(await f.workflow.dispatchPublication(bound6.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
      })
      expect(f.state.sentRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it('fails closed on incomplete audience, ungranted members, foreign bots, unreadable sources, and authority errors', async () => {
    const f = await createPublicationFixture()
    try {
      const setupApproved = async (suffix: string) => {
        const req = await f.workflow.requestPublication(makeRequest())
        if (!req.ok) throw new Error(`setup failed: ${req.code}`)
        const bound = await f.workflow.bindApprovalPrompt({
          publicationId: req.record.publicationId,
          openMessageId: `om_aud_${suffix}`,
        })
        const dec = await f.workflow.submitManagerDecision(makeCallback(bound))
        if (!dec.ok) throw new Error(`approve failed: ${dec.code}`)
        return bound.publicationId
      }

      // 1. Incomplete audience pagination
      const pubIncomplete = await setupApproved('incomplete')
      f.state.audienceSnapshot = { ...f.state.audienceSnapshot, complete: false }
      expect(await f.workflow.dispatchPublication(pubIncomplete)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'audience_incomplete',
      })
      f.state.audienceSnapshot = { ...f.state.audienceSnapshot, complete: true }

      // 2. Ungranted human outsider added after queuing
      const pubOutsider = await setupApproved('outsider')
      f.state.audienceSnapshot = {
        ...f.state.audienceSnapshot,
        members: [...f.state.audienceSnapshot.members, memberOf(OUTSIDER_DAVE)],
      }
      expect(await f.workflow.dispatchPublication(pubOutsider)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'audience_ungranted_member',
      })

      // 3. Foreign bot or unknown member present (only own bot is excluded)
      f.state.audienceSnapshot = {
        ...f.state.audienceSnapshot,
        members: [ownBotMember(), memberOf(REQUESTER_BOB), memberOf(MANAGER_ALICE)],
      }
      const pubForeignBot = await setupApproved('foreign_bot')
      f.state.audienceSnapshot = {
        ...f.state.audienceSnapshot,
        members: [
          ownBotMember(),
          memberOf(REQUESTER_BOB),
          {
            kind: 'bot',
            provider: 'feishu',
            appId: APP_ID,
            tenantId: TENANT_ID,
            senderFamily: 'open_id',
            senderId: parseFeishuSenderId('ou_third_party_bot'),
          },
        ],
      }
      expect(await f.workflow.dispatchPublication(pubForeignBot)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'audience_unverified_member',
      })

      // 4. Empty human audience (only own bot in group)
      f.state.audienceSnapshot = {
        ...f.state.audienceSnapshot,
        members: [ownBotMember(), memberOf(REQUESTER_BOB), memberOf(MANAGER_ALICE)],
      }
      const pubEmpty = await setupApproved('empty')
      f.state.audienceSnapshot = { ...f.state.audienceSnapshot, members: [ownBotMember()] }
      expect(await f.workflow.dispatchPublication(pubEmpty)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'audience_empty',
      })

      // 5. Audience snapshot belongs to wrong destination
      f.state.audienceSnapshot = {
        ...f.state.audienceSnapshot,
        members: [ownBotMember(), memberOf(REQUESTER_BOB), memberOf(MANAGER_ALICE)],
      }
      const pubWrongDest = await setupApproved('wrong_dest')
      f.state.audienceSnapshot = { ...f.state.audienceSnapshot, destination: OTHER_GROUP }
      expect(await f.workflow.dispatchPublication(pubWrongDest)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'destination_changed',
      })
      f.state.audienceSnapshot = { ...f.state.audienceSnapshot, destination: TARGET_GROUP }

      // 6. Audience resolver throws -> audience_check_failed (also test approval-time non-suppressing denial)
      const reqAudErr = await f.workflow.requestPublication(makeRequest())
      if (!reqAudErr.ok) throw new Error('expected ok')
      const boundAudErr = await f.workflow.bindApprovalPrompt({
        publicationId: reqAudErr.record.publicationId,
        openMessageId: 'om_aud_err',
      })
      f.state.throwAudienceError = 'feishu roster API timeout'
      const approvalAudErr = await f.workflow.submitManagerDecision(makeCallback(boundAudErr))
      expect(approvalAudErr).toMatchObject({ ok: false, code: 'audience_check_failed' })
      expect(f.storage.get(boundAudErr.publicationId)?.state).toBe('pending_approval')
      f.state.throwAudienceError = null
      expect((await f.workflow.submitManagerDecision(makeCallback(boundAudErr, { callbackEventId: 'cb_retry_ok' }))).ok).toBe(true)
      f.state.throwAudienceError = 'feishu roster API timeout'
      expect(await f.workflow.dispatchPublication(boundAudErr.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'audience_check_failed',
      })
      f.state.throwAudienceError = null

      // 7. Source becomes unreadable after queuing
      const pubSource = await setupApproved('source')
      f.state.sourceReadability = {
        readable: false,
        unreadableRefs: ['snap-v1/guidelines.md'],
        reason: 'Snapshot source restricted to private DM',
      }
      expect(await f.workflow.dispatchPublication(pubSource)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'source_unreadable',
      })
      f.state.sourceReadability = { readable: true, unreadableRefs: [] }

      // 8. Cited sourceRefs drifted from live task
      const pubRefDrift = await setupApproved('ref_drift')
      f.state.liveTask = { ...f.state.liveTask, sourceRefs: ['snap-v1/private-draft.md'] }
      expect(await f.workflow.dispatchPublication(pubRefDrift)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'source_unreadable',
      })
      f.state.liveTask = { ...f.state.liveTask, sourceRefs: [...SOURCE_REFS] }

      // 9. Source readability checker throws -> source_check_failed
      const pubSourceThrow = await setupApproved('source_throw')
      f.state.throwSourceError = 'snapshot store offline'
      expect(await f.workflow.dispatchPublication(pubSourceThrow)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'source_check_failed',
      })
      f.state.throwSourceError = null

      // 10. Grant & task directory errors fail closed
      f.state.throwGrantError = 'grant store unreachable'
      expect(await f.workflow.requestPublication(makeRequest())).toMatchObject({
        ok: false,
        code: 'requester_not_authorized',
      })
      f.state.throwGrantError = null

      f.state.throwTaskError = 'task store unreachable'
      expect(await f.workflow.requestPublication(makeRequest())).toMatchObject({
        ok: false,
        code: 'task_unavailable',
      })
      f.state.throwTaskError = null

      // 11. Approval-time drift suppresses pending record
      const reqDriftAtApprove = await f.workflow.requestPublication(makeRequest())
      if (!reqDriftAtApprove.ok) throw new Error('expected ok')
      const boundDrift = await f.workflow.bindApprovalPrompt({
        publicationId: reqDriftAtApprove.record.publicationId,
        openMessageId: 'om_drift_approve',
      })
      f.state.activeDestinations.delete(TARGET_GROUP.chatId)
      const deniedApprove = await f.workflow.submitManagerDecision(makeCallback(boundDrift))
      expect(deniedApprove).toMatchObject({ ok: false, code: 'destination_not_allowed' })
      expect(f.storage.get(boundDrift.publicationId)?.state).toBe('pending_approval')

      f.state.activeDestinations.add(TARGET_GROUP.chatId)
      f.state.liveTask = { ...f.state.liveTask, publishable: false }
      const suppressedApprove = await f.workflow.submitManagerDecision(makeCallback(boundDrift, { callbackEventId: 'cb_drift_sup' }))
      expect(suppressedApprove).toMatchObject({ ok: false, code: 'task_unavailable' })
      expect(f.storage.get(boundDrift.publicationId)?.state).toBe('suppressed')

      expect(f.state.sentRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it('always fails closed for file requests without verified per-recipient file access', async () => {
    const f = await createPublicationFixture()
    try {
      const fileNoFlag = await f.workflow.requestPublication(makeRequest({
        content: {
          kind: 'file',
          fileId: 'file_qinghe_budget',
          fileName: 'budget.pdf',
          fileSha256: 'a'.repeat(64),
        },
      }))
      expect(fileNoFlag).toMatchObject({ ok: false, code: 'file_recipient_access_unverified' })

      const fileSelfClaimed = await f.workflow.requestPublication(makeRequest({
        content: {
          kind: 'file',
          fileId: 'file_qinghe_budget',
          fileName: 'budget.pdf',
          fileSha256: 'a'.repeat(64),
          recipientAccessVerified: true,
        },
      }))
      expect(fileSelfClaimed).toMatchObject({ ok: false, code: 'file_recipient_access_unverified' })

      expect(f.storage.list()).toHaveLength(0)
      expect(f.state.sentRequests).toHaveLength(0)
    } finally {
      await f.close()
    }
  })

  it('preserves a stable idempotency key across definite retries and requires explicit settlement for uncertain delivery', async () => {
    const f = await createPublicationFixture({ maxSendAttempts: 2 })
    try {
      const setupApproved = async (suffix: string) => {
        const req = await f.workflow.requestPublication(makeRequest())
        if (!req.ok) throw new Error(`setup failed: ${req.code}`)
        const bound = await f.workflow.bindApprovalPrompt({
          publicationId: req.record.publicationId,
          openMessageId: `om_send_${suffix}`,
        })
        const dec = await f.workflow.submitManagerDecision(makeCallback(bound))
        if (!dec.ok) throw new Error(`approve failed: ${dec.code}`)
        return bound
      }

      // 1. Definite retryable failure (returned union) -> retry_pending -> second attempt uses identical idempotencyKey
      const pubRetry = await setupApproved('retry')
      f.state.nextSendHandler = async () => ({
        kind: 'definite_failure',
        retryable: true,
        error: 'Rate limited before enqueue',
        code: 429,
      })
      const firstAttempt = await f.workflow.dispatchPublication(pubRetry.publicationId)
      expect(firstAttempt).toMatchObject({ ok: false, status: 'retry_pending' })

      f.state.nextSendHandler = async request => ({
        kind: 'sent',
        platformMessageId: `om_retry_ok_${request.attempt}`,
      })
      const secondAttempt = await f.workflow.dispatchPublication(pubRetry.publicationId)
      expect(secondAttempt).toMatchObject({ ok: true, status: 'sent' })
      expect(f.state.sentRequests).toHaveLength(2)
      expect(f.state.sentRequests[0]?.idempotencyKey).toBe(pubRetry.idempotencyKey)
      expect(f.state.sentRequests[1]?.idempotencyKey).toBe(pubRetry.idempotencyKey)
      expect(f.state.sentRequests[0]?.attempt).toBe(1)
      expect(f.state.sentRequests[1]?.attempt).toBe(2)

      // 2. Thrown FeishuOutboundError(429) retries and exhausts maxSendAttempts -> terminal failed
      f.state.liveTask = { ...f.state.liveTask, resultVersion: RESULT_V2 }
      const reqExhaust = await f.workflow.requestPublication(makeRequest({ resultVersion: RESULT_V2 }))
      if (!reqExhaust.ok) throw new Error('expected ok')
      const pubExhaust = await f.workflow.bindApprovalPrompt({
        publicationId: reqExhaust.record.publicationId,
        openMessageId: 'om_exhaust',
      })
      expect((await f.workflow.submitManagerDecision(makeCallback(pubExhaust))).ok).toBe(true)
      f.state.nextSendHandler = async () => {
        throw new FeishuOutboundError('HTTP 429 rate limited', 429)
      }
      expect(await f.workflow.dispatchPublication(pubExhaust.publicationId)).toMatchObject({
        ok: false,
        status: 'retry_pending',
      })
      expect(await f.workflow.dispatchPublication(pubExhaust.publicationId)).toMatchObject({
        ok: false,
        status: 'failed',
        code: 'max_attempts_exhausted',
      })
      // Cannot dispatch terminal failed record
      expect(await f.workflow.dispatchPublication(pubExhaust.publicationId)).toMatchObject({
        ok: false,
        status: 'failed',
        code: 'invalid_state_transition',
      })

      // 3. Definite non-retryable failure (FeishuOutboundError 403) -> terminal failed immediately
      const req403 = await f.workflow.requestPublication(makeRequest({ resultVersion: RESULT_V2 }))
      if (!req403.ok) throw new Error('expected ok')
      const pub403 = await f.workflow.bindApprovalPrompt({
        publicationId: req403.record.publicationId,
        openMessageId: 'om_403',
      })
      expect((await f.workflow.submitManagerDecision(makeCallback(pub403))).ok).toBe(true)
      f.state.nextSendHandler = async () => {
        throw new FeishuOutboundError('Forbidden chat', 403)
      }
      expect(await f.workflow.dispatchPublication(pub403.publicationId)).toMatchObject({
        ok: false,
        status: 'failed',
      })

      // 4. Uncertain delivery (FeishuAmbiguousTimeoutError) blocks auto-retry until explicit settlement -> retry -> sent
      const reqUncertain = await f.workflow.requestPublication(makeRequest({ resultVersion: RESULT_V2 }))
      if (!reqUncertain.ok) throw new Error('expected ok')
      const pubUncertain = await f.workflow.bindApprovalPrompt({
        publicationId: reqUncertain.record.publicationId,
        openMessageId: 'om_uncertain',
      })
      expect((await f.workflow.submitManagerDecision(makeCallback(pubUncertain))).ok).toBe(true)
      f.state.nextSendHandler = async () => {
        throw new FeishuAmbiguousTimeoutError('Socket reset mid-response')
      }
      const uncertainRes = await f.workflow.dispatchPublication(pubUncertain.publicationId)
      expect(uncertainRes).toMatchObject({ ok: false, status: 'uncertain' })

      const sentBeforeAutoRetry = f.state.sentRequests.length
      expect(await f.workflow.dispatchPublication(pubUncertain.publicationId)).toMatchObject({
        ok: false,
        status: 'uncertain',
        code: 'invalid_state_transition',
      })
      expect(f.state.sentRequests).toHaveLength(sentBeforeAutoRetry)

      // Unauthorized/wrong-tenant/revoked settler rejected
      expect(await f.workflow.settleUncertainDelivery({
        publicationId: pubUncertain.publicationId,
        outcome: 'confirmed_not_sent_retry',
        settledBy: REQUESTER_BOB,
        reason: 'Bob has no manager grant',
      })).toMatchObject({ ok: false, code: 'approver_lacks_manager_grant' })

      expect(await f.workflow.settleUncertainDelivery({
        publicationId: pubUncertain.publicationId,
        outcome: 'confirmed_not_sent_retry',
        settledBy: FOREIGN_TENANT_USER,
        reason: 'Wrong tenant',
      })).toMatchObject({ ok: false, code: 'tenant_or_app_mismatch' })

      // Confirmed sent without platformMessageId rejected
      expect(await f.workflow.settleUncertainDelivery({
        publicationId: pubUncertain.publicationId,
        outcome: 'confirmed_sent',
        settledBy: MANAGER_ALICE,
        reason: 'Missing message id',
      })).toMatchObject({ ok: false, code: 'invalid_state_transition' })

      // Explicit settlement confirmed_not_sent_retry re-enables dispatch with the exact same idempotencyKey
      const settledRetry = await f.workflow.settleUncertainDelivery({
        publicationId: pubUncertain.publicationId,
        outcome: 'confirmed_not_sent_retry',
        settledBy: MANAGER_ALICE,
        reason: 'Feishu audit log confirmed message was not created',
      })
      expect(settledRetry.ok).toBe(true)
      if (!settledRetry.ok) throw new Error('expected settled')
      expect(settledRetry.record.state).toBe('retry_pending')
      expect(settledRetry.record.idempotencyKey).toBe(pubUncertain.idempotencyKey)

      f.state.nextSendHandler = async () => ({ kind: 'sent', platformMessageId: 'om_settled_retry_sent' })
      const dispatchedAfterSettle = await f.workflow.dispatchPublication(pubUncertain.publicationId)
      expect(dispatchedAfterSettle).toMatchObject({ ok: true, status: 'sent' })
      expect(f.state.sentRequests.at(-1)?.idempotencyKey).toBe(pubUncertain.idempotencyKey)

      // 5. Explicit uncertain outcome, blank messageId, unexpected error, and settlement to confirmed_sent / cancel
      const makeUncertain = async (
        suffix: string,
        handler: (r: TextPublicationSendRequest) => Promise<TextPublicationSendOutcome>,
      ) => {
        const version = parseResultVersion(`v_${suffix}`)
        f.state.liveTask = { ...f.state.liveTask, resultVersion: version }
        const req = await f.workflow.requestPublication(makeRequest({ resultVersion: version }))
        if (!req.ok) throw new Error(`req failed: ${req.code}`)
        const bound = await f.workflow.bindApprovalPrompt({
          publicationId: req.record.publicationId,
          openMessageId: `om_u_${suffix}`,
        })
        expect((await f.workflow.submitManagerDecision(makeCallback(bound))).ok).toBe(true)
        f.state.nextSendHandler = handler
        const res = await f.workflow.dispatchPublication(bound.publicationId)
        expect(res).toMatchObject({ ok: false, status: 'uncertain' })
        return bound.publicationId
      }

      const pubBlankMsg = await makeUncertain('blank', async () => ({ kind: 'sent', platformMessageId: '   ' }))
      const settledSent = await f.workflow.settleUncertainDelivery({
        publicationId: pubBlankMsg,
        outcome: 'confirmed_sent',
        settledBy: MANAGER_ALICE,
        reason: 'Confirmed in Feishu group chat history',
        platformMessageId: 'om_confirmed_in_chat',
      })
      expect(settledSent.ok).toBe(true)
      if (settledSent.ok) {
        expect(settledSent.record.state).toBe('sent')
        expect(settledSent.record.platformMessageId).toBe('om_confirmed_in_chat')
      }

      const pubReturnedUncertain = await makeUncertain('ret', async () => ({ kind: 'uncertain', error: 'unknown gateway state' }))
      const settledCancel = await f.workflow.settleUncertainDelivery({
        publicationId: pubReturnedUncertain,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'Summary superseded; cancel instead of retrying',
      })
      expect(settledCancel.ok).toBe(true)
      if (settledCancel.ok) expect(settledCancel.record.state).toBe('suppressed')

      const pubUnknownThrow = await makeUncertain('throw', async () => {
        throw new Error('unexpected transport crash')
      })
      expect(f.storage.get(pubUnknownThrow)?.state).toBe('uncertain')

      // 6. Crash recovery: in_flight record becomes uncertain on startup reconciliation without auto-replay
      const crashVer = parseResultVersion('v_crash')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: crashVer }
      const reqCrash = await f.workflow.requestPublication(makeRequest({ resultVersion: crashVer }))
      if (!reqCrash.ok) throw new Error('expected ok')
      const boundCrash = await f.workflow.bindApprovalPrompt({
        publicationId: reqCrash.record.publicationId,
        openMessageId: 'om_crash',
      })
      expect((await f.workflow.submitManagerDecision(makeCallback(boundCrash))).ok).toBe(true)
      await f.storage.claimForSend(boundCrash.publicationId, f.state.nowMs)

      // Also create a pending record that will expire across restart
      const expVer = parseResultVersion('v_exp_restart')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: expVer }
      const reqExp = await f.workflow.requestPublication(makeRequest({ resultVersion: expVer }))
      if (!reqExp.ok) throw new Error('expected ok')

      await f.restart()
      f.state.nowMs += DEFAULT_CONFIG.approvalTtlMs + 1
      const reconciled = await f.workflow.reconcileStartup()
      expect(reconciled.map(r => [r.publicationId, r.state])).toEqual(expect.arrayContaining([
        [boundCrash.publicationId, 'uncertain'],
        [reqExp.record.publicationId, 'expired'],
      ]))
    } finally {
      await f.close()
    }
  })

  it('enforces parser, identity, capacity, audit bounds, external serialization, and storage guards', async () => {
    // Branded ID parsers fail loud on blank values
    expect(() => parsePublicationId(' ')).toThrow(TypeError)
    expect(() => parsePublicationApprovalId('')).toThrow(TypeError)
    expect(() => parsePublicationTaskId('')).toThrow(TypeError)
    expect(() => parseProjectCode('')).toThrow(TypeError)
    expect(() => parseResultVersion('')).toThrow(TypeError)
    expect(() => parseSnapshotVersion('')).toThrow(TypeError)
    expect(() => parsePublicationPersonId('')).toThrow(TypeError)
    expect(() => parsePublicationIdempotencyKey('')).toThrow(TypeError)
    expect(() => parsePublicationPromptIdempotencyKey(' ')).toThrow(TypeError)

    // Binding digest and idempotency key are deterministic and sensitive to manager, task, version, destination, and text
    const baseIdentity = {
      provider: 'feishu' as const,
      appId: APP_ID,
      tenantId: TENANT_ID,
      targetTenantId: TARGET_TENANT,
      managerPersonKey: MANAGER_ALICE.personKey,
      projectCode: PROJECT,
      taskId: TASK_ID,
      resultVersion: RESULT_V1,
      sourceSnapshotVersion: SNAPSHOT_V1,
      destination: TARGET_GROUP,
      summarySha256: SUMMARY_V1_SHA,
    }
    const key1 = derivePublicationIdempotencyKey(baseIdentity)
    expect(key1).toBe(derivePublicationIdempotencyKey(baseIdentity))
    expect(derivePublicationBindingDigest(baseIdentity)).not.toBe(
      derivePublicationBindingDigest({ ...baseIdentity, destination: OTHER_GROUP }),
    )
    expect(key1).not.toBe(derivePublicationIdempotencyKey({ ...baseIdentity, managerPersonKey: REQUESTER_BOB.personKey }))
    expect(key1).not.toBe(derivePublicationIdempotencyKey({ ...baseIdentity, resultVersion: RESULT_V2 }))
    expect(key1).not.toBe(derivePublicationIdempotencyKey({ ...baseIdentity, summarySha256: hashSummaryText('different') }))

    const serializerCalls: string[] = []
    const customSerializer: PublicationSendSerializer = {
      async runExclusive(scopeKey, work) {
        serializerCalls.push(scopeKey)
        return work()
      },
    }

    const f = await createPublicationFixture(
      { maxRecords: 2, maxPendingApprovals: 1, maxAuditEntries: 3, maxSendAttempts: 1 },
      customSerializer,
    )
    try {
      // Namespace mismatch at request time
      expect(await f.workflow.requestPublication(makeRequest({
        requester: FOREIGN_TENANT_USER,
      }))).toMatchObject({ ok: false, code: 'tenant_or_app_mismatch' })

      // Unknown publication ID dispatch & settle
      const missingId = parsePublicationId('missing-pub-id')
      expect(await f.workflow.dispatchPublication(missingId)).toMatchObject({ ok: false, status: 'not_found', code: 'approval_not_found' })
      expect(await f.workflow.settleUncertainDelivery({
        publicationId: missingId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'missing',
      })).toMatchObject({ ok: false, code: 'approval_not_found' })

      const req1 = await f.workflow.requestPublication(makeRequest())
      if (!req1.ok) throw new Error('expected ok')

      // maxPendingApprovals = 1 enforced
      f.state.liveTask = { ...f.state.liveTask, resultVersion: RESULT_V2 }
      await expect(f.workflow.requestPublication(makeRequest({ resultVersion: RESULT_V2 }))).rejects.toThrow(PublicationStorageError)

      // bindApprovalPrompt rejects empty and conflicting message IDs
      expect(() => f.workflow.bindApprovalPrompt({ publicationId: req1.record.publicationId, openMessageId: ' ' })).toThrow(PublicationStorageError)
      const bound1 = await f.workflow.bindApprovalPrompt({ publicationId: req1.record.publicationId, openMessageId: 'om_1' })
      await expect(f.workflow.bindApprovalPrompt({ publicationId: req1.record.publicationId, openMessageId: 'om_2' })).rejects.toThrow(PublicationStorageError)

      // Settle non-uncertain record rejected
      expect(await f.workflow.settleUncertainDelivery({
        publicationId: bound1.publicationId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'not uncertain yet',
      })).toMatchObject({ ok: false, code: 'invalid_state_transition' })

      // Approve and trigger uncertain with maxSendAttempts = 1 -> retry settlement rejected as exhausted!
      f.state.liveTask = { ...f.state.liveTask, resultVersion: RESULT_V1 }
      expect((await f.workflow.submitManagerDecision(makeCallback(bound1))).ok).toBe(true)
      await expect(f.workflow.bindApprovalPrompt({ publicationId: bound1.publicationId, openMessageId: 'om_late' })).rejects.toThrow(PublicationStorageError)

      f.state.nextSendHandler = async () => ({ kind: 'uncertain', error: 'timeout' })
      expect(await f.workflow.dispatchPublication(bound1.publicationId)).toMatchObject({ ok: false, status: 'uncertain' })
      expect(serializerCalls).toContain(bound1.publicationId)

      // Audit trail bounded by maxAuditEntries = 3
      expect(f.storage.get(bound1.publicationId)?.auditTrail.length).toBeLessThanOrEqual(3)

      // Settler active check fails closed on grant error & revoked settler
      f.state.throwGrantError = 'grant db locked'
      expect(await f.workflow.settleUncertainDelivery({
        publicationId: bound1.publicationId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'grant error',
      })).toMatchObject({ ok: false, code: 'manager_revoked' })
      f.state.throwGrantError = null

      f.state.activePersons.delete(MANAGER_ALICE.personKey)
      expect(await f.workflow.settleUncertainDelivery({
        publicationId: bound1.publicationId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'revoked settler',
      })).toMatchObject({ ok: false, code: 'manager_revoked' })
      f.state.activePersons.add(MANAGER_ALICE.personKey)

      // Retrying when maxSendAttempts = 1 is already used fails closed
      expect(await f.workflow.settleUncertainDelivery({
        publicationId: bound1.publicationId,
        outcome: 'confirmed_not_sent_retry',
        settledBy: MANAGER_ALICE,
        reason: 'attempts already exhausted',
      })).toMatchObject({ ok: false, code: 'max_attempts_exhausted' })

      // Suppressing an uncertain record is rejected (must use explicit settlement)
      await expect(f.storage.suppress(bound1.publicationId, {
        code: 'operator_cancelled',
        reason: 'illegal direct suppress',
        actorPersonKey: null,
        nowMs: f.state.nowMs,
      })).rejects.toThrow(PublicationStorageError)

      // Storage direct invariant guards
      await expect(f.storage.claimForSend(bound1.publicationId, f.state.nowMs)).rejects.toThrow(PublicationStorageError)
      expect(() => f.storage.recordSent(bound1.publicationId, 1, ' ', f.state.nowMs)).toThrow(PublicationStorageError)
      await expect(f.storage.recordSent(bound1.publicationId, 99, 'om_stale', f.state.nowMs)).rejects.toThrow(PublicationStorageError)
      await expect(f.storage.recordDefiniteFailure(bound1.publicationId, 99, { retryable: false, error: 'stale', nowMs: f.state.nowMs })).rejects.toThrow(PublicationStorageError)
      await expect(f.storage.recordUncertain(bound1.publicationId, 99, 'stale', f.state.nowMs)).rejects.toThrow(PublicationStorageError)
      await expect(f.storage.createPending({ ...bound1, state: 'expired' }, f.state.nowMs)).rejects.toThrow(PublicationStorageError)
      await expect(f.storage.createPending(bound1, f.state.nowMs)).rejects.toThrow(PublicationStorageError)

      // maxRecords = 2 enforced on third distinct record
      f.state.liveTask = { ...f.state.liveTask, resultVersion: RESULT_V2 }
      const req2 = await f.workflow.requestPublication(makeRequest({ resultVersion: RESULT_V2 }))
      if (!req2.ok) throw new Error('expected ok')
      // Active scope conflict on direct createPending
      await expect(f.storage.createPending({
        ...req2.record,
        publicationId: parsePublicationId('distinct-id-same-scope'),
      }, f.state.nowMs)).rejects.toThrow(PublicationStorageError)

      await f.workflow.revokeAndSuppress({
        publicationId: req2.record.publicationId,
        code: 'operator_cancelled',
        reason: 'free pending slot to test maxRecords',
      })
      const v3 = parseResultVersion('v3')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: v3 }
      await expect(f.workflow.requestPublication(makeRequest({ resultVersion: v3 }))).rejects.toThrow(PublicationStorageError)
    } finally {
      await f.close()
    }
  })

  it('covers remaining send-time policy, storage queue recovery, expired scope replacement, and non-Error throws', async () => {
    const f = await createPublicationFixture({ maxSendAttempts: 2 })
    try {
      // 1. Different requester WHO had a manager grant at request/approval loses it before send -> requester_revoked!
      const mgrTwo = createVerifiedPerson({
        personId: parsePublicationPersonId('person-mgr-two'),
        provider: 'feishu',
        appId: APP_ID,
        tenantId: TENANT_ID,
        senderFamily: 'open_id',
        senderId: parseFeishuSenderId('ou_mgr_two'),
      })
      f.state.activePersons.add(mgrTwo.personKey)
      f.state.requestGrants.add(mgrTwo.personKey)
      f.state.managerGrants.add(mgrTwo.personKey)

      const reqDiff = await f.workflow.requestPublication(makeRequest({ requester: mgrTwo }))
      if (!reqDiff.ok) throw new Error('expected ok')
      const boundDiff = await f.workflow.bindApprovalPrompt({
        publicationId: reqDiff.record.publicationId,
        openMessageId: 'om_diff_mgr',
      })
      expect((await f.workflow.submitManagerDecision(makeCallback(boundDiff))).ok).toBe(true)
      f.state.managerGrants.delete(mgrTwo.personKey)
      expect(await f.workflow.dispatchPublication(boundDiff.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'requester_revoked',
      })

      // 2. Grant directory throws non-Error string during send -> suppressed manager_revoked
      const reqGrantThrow = await f.workflow.requestPublication(makeRequest())
      if (!reqGrantThrow.ok) throw new Error('expected ok')
      const boundGrantThrow = await f.workflow.bindApprovalPrompt({
        publicationId: reqGrantThrow.record.publicationId,
        openMessageId: 'om_grant_throw',
      })
      expect((await f.workflow.submitManagerDecision(makeCallback(boundGrantThrow))).ok).toBe(true)
      f.state.throwGrantError = 'grant backend timeout'
      expect(await f.workflow.dispatchPublication(boundGrantThrow.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'manager_revoked',
      })
      f.state.throwGrantError = null

      // 3. Source unreadable without custom reason uses default message; non-Error throw from sender -> uncertain
      const reqDefaultSrc = await f.workflow.requestPublication(makeRequest())
      if (!reqDefaultSrc.ok) throw new Error('expected ok')
      const boundDefaultSrc = await f.workflow.bindApprovalPrompt({
        publicationId: reqDefaultSrc.record.publicationId,
        openMessageId: 'om_def_src',
      })
      expect((await f.workflow.submitManagerDecision(makeCallback(boundDefaultSrc))).ok).toBe(true)
      f.state.sourceReadability = { readable: false, unreadableRefs: ['snap-v1/guidelines.md'] }
      expect(await f.workflow.dispatchPublication(boundDefaultSrc.publicationId)).toMatchObject({
        ok: false,
        status: 'suppressed',
        code: 'source_unreadable',
      })
      f.state.sourceReadability = { readable: true, unreadableRefs: [] }

      // 4. Expired pending record does NOT block creating a fresh publication for the same scope
      const reqWillExpire = await f.workflow.requestPublication(makeRequest())
      if (!reqWillExpire.ok) throw new Error('expected ok')
      // markExpired before expiresAt is a no-op
      expect((await f.storage.markExpired(reqWillExpire.record.publicationId, f.state.nowMs)).state).toBe('pending_approval')
      f.state.nowMs += DEFAULT_CONFIG.approvalTtlMs + 5
      const reqReplacement = await f.workflow.requestPublication(makeRequest())
      expect(reqReplacement.ok).toBe(true)
      if (!reqReplacement.ok) throw new Error('expected ok')
      expect(reqReplacement.deduplicated).toBe(false)
      expect(reqReplacement.record.publicationId).not.toBe(reqWillExpire.record.publicationId)

      // 5. Direct storage guards: recordApprovalDecision (replayed cb, non-pending, expired), claimForSend exhausted,
      //    settleUncertain on non-uncertain, requireRecord unknown, queue error recovery on create & record & workflow serializer
      const boundRep = await f.workflow.bindApprovalPrompt({
        publicationId: reqReplacement.record.publicationId,
        openMessageId: 'om_rep',
      })
      await expect(f.storage.recordApprovalDecision(boundRep.publicationId, {
        callback: {
          callbackEventId: 'cb_direct_exp',
          publicationId: boundRep.publicationId,
          approvalId: boundRep.approvalId,
          actorPersonKey: MANAGER_ALICE.personKey,
          decision: 'approve',
          consumedAt: boundRep.expiresAt + 1,
        },
        nowMs: boundRep.expiresAt + 1,
        detail: 'expired direct',
      })).rejects.toThrow(PublicationStorageError)

      expect((await f.workflow.submitManagerDecision(makeCallback(boundRep, { callbackEventId: 'cb_direct_ok' }))).ok).toBe(true)

      await expect(f.storage.recordApprovalDecision(boundRep.publicationId, {
        callback: {
          callbackEventId: 'cb_direct_ok',
          publicationId: boundRep.publicationId,
          approvalId: boundRep.approvalId,
          actorPersonKey: MANAGER_ALICE.personKey,
          decision: 'approve',
          consumedAt: f.state.nowMs,
        },
        nowMs: f.state.nowMs,
        detail: 'replayed cb',
      })).rejects.toThrow(PublicationStorageError)

      await expect(f.storage.recordApprovalDecision(boundRep.publicationId, {
        callback: {
          callbackEventId: 'cb_direct_new_nonpending',
          publicationId: boundRep.publicationId,
          approvalId: boundRep.approvalId,
          actorPersonKey: MANAGER_ALICE.personKey,
          decision: 'approve',
          consumedAt: f.state.nowMs,
        },
        nowMs: f.state.nowMs,
        detail: 'non pending',
      })).rejects.toThrow(PublicationStorageError)

      await expect(f.storage.settleUncertain(boundRep.publicationId, {
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        settledAt: f.state.nowMs,
        reason: 'not uncertain',
        platformMessageId: null,
      }, f.state.nowMs)).rejects.toThrow(PublicationStorageError)

      await expect(f.storage.markExpired(parsePublicationId('unknown-pub'), f.state.nowMs)).rejects.toThrow(PublicationStorageError)

      // Test claimForSend hitting maxSendAttempts directly
      await f.domain.table('publications').update(boundRep.publicationId, rec => ({
        ...rec,
        state: 'retry_pending',
        attempts: 2,
      }))
      await expect(f.storage.claimForSend(boundRep.publicationId, f.state.nowMs)).rejects.toThrow(PublicationStorageError)
      await f.domain.table('publications').update(boundRep.publicationId, rec => ({
        ...rec,
        state: 'approved_queued',
        attempts: 0,
      }))

      // Non-Error thrown by sender -> uncertain with String(error)
      f.state.nextSendHandler = async () => {
        throw 'string-transport-error'
      }
      const strErrDispatch = await f.workflow.dispatchPublication(boundRep.publicationId)
      expect(strErrDispatch).toMatchObject({ ok: false, status: 'uncertain' })
      if (!strErrDispatch.ok) expect(strErrDispatch.reason).toContain('string-transport-error')

      // Concurrent serializeCreate recovery after first fails
      const vQueue = parseResultVersion('v_queue_rec')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: vQueue }
      const badCreate = f.storage.createPending({ ...boundRep, state: 'expired' }, f.state.nowMs)
      const goodCreate = f.workflow.requestPublication(makeRequest({ resultVersion: vQueue }))
      await expect(badCreate).rejects.toThrow(PublicationStorageError)
      const goodCreated = await goodCreate
      expect(goodCreated.ok).toBe(true)
      if (!goodCreated.ok) throw new Error('expected ok')

      // Concurrent serializeRecord recovery + InProcessScopeSerializer recovery after throw
      const badRecordOp = f.storage.claimForSend(goodCreated.record.publicationId, f.state.nowMs)
      const goodRecordOp = f.storage.bindApprovalPrompt(goodCreated.record.publicationId, 'om_after_err', f.state.nowMs)
      await expect(badRecordOp).rejects.toThrow(PublicationStorageError)
      expect((await goodRecordOp).approvalChannel.openMessageId).toBe('om_after_err')

      const badWorkflowOp = f.workflow.revokeAndSuppress({
        publicationId: boundRep.publicationId, // uncertain -> throws PublicationStorageError
        code: 'operator_cancelled',
        reason: 'illegal',
      })
      const goodWorkflowOp = f.workflow.dispatchPublication(boundRep.publicationId)
      await expect(badWorkflowOp).rejects.toThrow(PublicationStorageError)
      expect(await goodWorkflowOp).toMatchObject({ ok: false, status: 'uncertain' })

      // Reconcile race: in_flight record settled concurrently before reconcile's inner check finishes
      const raceVer = parseResultVersion('v_rec_race')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: raceVer }
      const reqRace = await f.workflow.requestPublication(makeRequest({ resultVersion: raceVer }))
      if (!reqRace.ok) throw new Error('expected ok')
      const boundRace = await f.workflow.bindApprovalPrompt({ publicationId: reqRace.record.publicationId, openMessageId: 'om_race' })
      expect((await f.workflow.submitManagerDecision(makeCallback(boundRace))).ok).toBe(true)
      const claimedRace = await f.storage.claimForSend(boundRace.publicationId, f.state.nowMs)
      const settleRace = f.storage.recordSent(claimedRace.publicationId, claimedRace.attempts, 'om_race_sent', f.state.nowMs)
      const reconcileRace = f.storage.reconcileStartup(f.state.nowMs)
      await Promise.all([settleRace, reconcileRace])
      expect(f.storage.get(boundRace.publicationId)?.state).toBe('sent')

      // Workflow constructed without custom `now` uses Date.now and rethrows unexpected storage errors in settleUncertainDelivery
      const defaultClockWorkflow = new ManagerTextPublicationWorkflow({
        storage: f.storage,
        grants: {
          isPersonActive: async () => true,
          canRequestPublication: async () => true,
          hasManagerPublicationGrant: async () => true,
          isDestinationActive: async () => true,
          hasAudienceReadGrant: async () => true,
          verifyManagerPrivateDm: async () => true,
        },
        tasks: { readTaskSummary: async () => f.state.liveTask },
        audience: { resolveDestinationAudience: async () => f.state.audienceSnapshot },
        sources: { checkSourceReadability: async () => f.state.sourceReadability },
        sender: { sendText: async () => ({ kind: 'sent', platformMessageId: 'om_default_clock' }) },
      })
      await defaultClockWorkflow.reconcileStartup()

      // Non-Error thrown from grant directory during policy check exercises formatThrownError non-Error path
      const nonErrorGrantWorkflow = new ManagerTextPublicationWorkflow({
        storage: f.storage,
        grants: {
          isPersonActive: async () => { throw 'raw-grant-string' },
          canRequestPublication: async () => true,
          hasManagerPublicationGrant: async () => true,
          isDestinationActive: async () => true,
          hasAudienceReadGrant: async () => true,
          verifyManagerPrivateDm: async () => true,
        },
        tasks: { readTaskSummary: async () => f.state.liveTask },
        audience: { resolveDestinationAudience: async () => f.state.audienceSnapshot },
        sources: { checkSourceReadability: async () => f.state.sourceReadability },
        sender: { sendText: async () => ({ kind: 'sent', platformMessageId: 'om_unused' }) },
        now: () => f.state.nowMs,
      })
      const rawGrantRes = await nonErrorGrantWorkflow.requestPublication(makeRequest({ resultVersion: raceVer }))
      expect(rawGrantRes).toMatchObject({ ok: false, code: 'requester_not_authorized' })
      if (!rawGrantRes.ok) expect(rawGrantRes.reason).toContain('raw-grant-string')

      // Requester Bob lacking request grant at request phase fails closed
      f.state.requestGrants.delete(REQUESTER_BOB.personKey)
      expect(await f.workflow.requestPublication(makeRequest())).toMatchObject({
        ok: false,
        code: 'requester_not_authorized',
      })
      f.state.requestGrants.add(REQUESTER_BOB.personKey)

      // Unexpected storage error (e.g. domain closed after read before write) rethrows from settleUncertainDelivery
      const closeDuringSettleWorkflow = new ManagerTextPublicationWorkflow({
        storage: f.storage,
        grants: {
          isPersonActive: async () => true,
          canRequestPublication: async () => true,
          hasManagerPublicationGrant: async () => {
            await f.domain.close()
            return true
          },
          isDestinationActive: async () => true,
          hasAudienceReadGrant: async () => true,
          verifyManagerPrivateDm: async () => true,
        },
        tasks: { readTaskSummary: async () => f.state.liveTask },
        audience: { resolveDestinationAudience: async () => f.state.audienceSnapshot },
        sources: { checkSourceReadability: async () => f.state.sourceReadability },
        sender: { sendText: async () => ({ kind: 'sent', platformMessageId: 'om_unused' }) },
        now: () => f.state.nowMs,
      })
      await expect(closeDuringSettleWorkflow.settleUncertainDelivery({
        publicationId: boundRep.publicationId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'domain closed right before write',
      })).rejects.toThrow()
    } finally {
      await f.close()
    }
  })

  it('commits approval decisions in one atomic write and recovers cleanly across interrupted storage, reopen, and cross-publication replay', async () => {
    const f = await createPublicationFixture()
    try {
      // 1. Interrupted BEFORE SQLite commit on APPROVE -> reopen -> retry exact same callback -> 1 queued, 1 send, no extra send
      const reqApprove = await f.workflow.requestPublication(makeRequest())
      if (!reqApprove.ok) throw new Error('expected ok')
      const boundApprove = await f.workflow.bindApprovalPrompt({
        publicationId: reqApprove.record.publicationId,
        openMessageId: 'om_atomic_approve',
      })
      const approveCallback = makeCallback(boundApprove, { callbackEventId: 'cb_atomic_approve_1' })

      const putsBeforeInterrupt = f.state.putRecordCount
      f.state.armedPutFault = { mode: 'fail-before-commit', remaining: 1 }
      await expect(f.workflow.submitManagerDecision(approveCallback)).rejects.toThrow('Simulated SQLite write failure before commit')
      // Exactly 1 attempted KvUnit write (never a separate callback write)
      expect(f.state.putRecordCount - putsBeforeInterrupt).toBe(1)
      expect(f.storage.get(boundApprove.publicationId)?.state).toBe('pending_approval')
      expect(f.storage.hasConsumedCallback(approveCallback.callbackEventId)).toBe(false)

      // Reopen SQLite from disk: publication stays pending and callback was not falsely burned
      await f.restart()
      const reopenedPending = f.storage.get(boundApprove.publicationId)
      expect(reopenedPending?.state).toBe('pending_approval')
      expect(reopenedPending?.approvalReceipt).toBeNull()
      expect(f.storage.hasConsumedCallback(approveCallback.callbackEventId)).toBe(false)

      // Retry the EXACT SAME callback -> commits atomically in 1 KvUnit write
      const putsBeforeRetry = f.state.putRecordCount
      const retriedApprove = await f.workflow.submitManagerDecision(approveCallback)
      expect(retriedApprove).toMatchObject({ ok: true, decision: 'approved' })
      expect(f.state.putRecordCount - putsBeforeRetry).toBe(1)
      if (!retriedApprove.ok) throw new Error('expected approved')
      expect(retriedApprove.record.state).toBe('approved_queued')
      expect(retriedApprove.record.approvalReceipt?.callbackEventId).toBe(approveCallback.callbackEventId)

      // Same-publication replay fails closed, dispatch sends exactly once, repeat dispatch sends nothing
      expect(await f.workflow.submitManagerDecision(approveCallback)).toMatchObject({ ok: false, code: 'callback_replayed' })
      const dispatched1 = await f.workflow.dispatchPublication(boundApprove.publicationId)
      expect(dispatched1).toMatchObject({ ok: true, status: 'sent' })
      expect(f.state.sentRequests).toHaveLength(1)
      expect(await f.workflow.dispatchPublication(boundApprove.publicationId)).toMatchObject({ ok: true, status: 'already_sent' })
      expect(f.state.sentRequests).toHaveLength(1)

      // 2. Interrupted BEFORE SQLite commit on REJECT -> reopen -> retry exact same callback -> 1 rejected, 0 sends
      f.state.liveTask = { ...f.state.liveTask, resultVersion: RESULT_V2 }
      const reqReject = await f.workflow.requestPublication(makeRequest({ resultVersion: RESULT_V2 }))
      if (!reqReject.ok) throw new Error('expected ok')
      const boundReject = await f.workflow.bindApprovalPrompt({
        publicationId: reqReject.record.publicationId,
        openMessageId: 'om_atomic_reject',
      })
      const rejectCallback = makeCallback(boundReject, {
        callbackEventId: 'cb_atomic_reject_1',
        decision: 'reject',
      })

      f.state.armedPutFault = { mode: 'fail-before-commit', remaining: 1 }
      await expect(f.workflow.submitManagerDecision(rejectCallback)).rejects.toThrow('Simulated SQLite write failure before commit')
      await f.restart()
      expect(f.storage.get(boundReject.publicationId)?.state).toBe('pending_approval')
      expect(f.storage.hasConsumedCallback(rejectCallback.callbackEventId)).toBe(false)

      const retriedReject = await f.workflow.submitManagerDecision(rejectCallback)
      expect(retriedReject).toMatchObject({ ok: true, decision: 'rejected' })
      if (retriedReject.ok) {
        expect(retriedReject.record.state).toBe('rejected')
        expect(retriedReject.record.approvalReceipt?.decision).toBe('reject')
      }
      expect(await f.workflow.dispatchPublication(boundReject.publicationId)).toMatchObject({
        ok: false,
        status: 'rejected',
        code: 'invalid_state_transition',
      })
      expect(f.state.sentRequests).toHaveLength(1)

      // 3. Interrupted AFTER SQLite commit (crash before caller ACK) -> reopen -> retry sees replay, dispatch sends once
      const vAfter = parseResultVersion('v_after_commit')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: vAfter }
      const reqAfter = await f.workflow.requestPublication(makeRequest({ resultVersion: vAfter }))
      if (!reqAfter.ok) throw new Error('expected ok')
      const boundAfter = await f.workflow.bindApprovalPrompt({
        publicationId: reqAfter.record.publicationId,
        openMessageId: 'om_after_commit',
      })
      const afterCallback = makeCallback(boundAfter, { callbackEventId: 'cb_after_commit_1' })

      f.state.armedPutFault = { mode: 'fail-after-commit', remaining: 1 }
      await expect(f.workflow.submitManagerDecision(afterCallback)).rejects.toThrow('Simulated process crash right after SQLite commit')

      await f.restart()
      const recoveredQueued = f.storage.get(boundAfter.publicationId)
      expect(recoveredQueued?.state).toBe('approved_queued')
      expect(recoveredQueued?.approvalReceipt?.callbackEventId).toBe(afterCallback.callbackEventId)
      expect(await f.workflow.submitManagerDecision(afterCallback)).toMatchObject({ ok: false, code: 'callback_replayed' })
      expect(await f.workflow.dispatchPublication(boundAfter.publicationId)).toMatchObject({ ok: true, status: 'sent' })
      expect(f.state.sentRequests).toHaveLength(2)

      // 4. Cross-publication replay protection (sequential after restart AND concurrent Promise.all race)
      const vCrossA = parseResultVersion('v_cross_a')
      const vCrossB = parseResultVersion('v_cross_b')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: vCrossA }
      const reqCrossA = await f.workflow.requestPublication(makeRequest({ resultVersion: vCrossA }))
      if (!reqCrossA.ok) throw new Error('expected ok')
      const boundCrossA = await f.workflow.bindApprovalPrompt({
        publicationId: reqCrossA.record.publicationId,
        openMessageId: 'om_cross_a',
      })

      // Sequential cross-publication replay of already-consumed cb_atomic_approve_1 onto pubCrossA -> rejected!
      expect(await f.workflow.submitManagerDecision(makeCallback(boundCrossA, {
        callbackEventId: approveCallback.callbackEventId,
      }))).toMatchObject({ ok: false, code: 'callback_replayed' })
      expect(f.storage.get(boundCrossA.publicationId)?.state).toBe('pending_approval')

      f.state.liveTask = { ...f.state.liveTask, resultVersion: vCrossB }
      const reqCrossB = await f.workflow.requestPublication(makeRequest({ resultVersion: vCrossB }))
      if (!reqCrossB.ok) throw new Error('expected ok')
      const boundCrossB = await f.workflow.bindApprovalPrompt({
        publicationId: reqCrossB.record.publicationId,
        openMessageId: 'om_cross_b',
      })

      // Concurrent cross-publication race using one shared callbackEventId exercises the domain write-chain replay guard
      const sharedRaceCallbackId = 'cb_cross_pub_race'
      const raceResults = await Promise.all([
        f.workflow.submitManagerDecision(makeCallback(boundCrossA, {
          callbackEventId: sharedRaceCallbackId,
          decision: 'reject',
        })),
        f.workflow.submitManagerDecision(makeCallback(boundCrossB, {
          callbackEventId: sharedRaceCallbackId,
          decision: 'reject',
        })),
      ])
      expect(raceResults.filter(r => r.ok)).toHaveLength(1)
      expect(raceResults.filter(r => !r.ok && r.code === 'callback_replayed')).toHaveLength(1)

      // Reopen storage and confirm the losing publication stayed pending while the shared callback remains rejected
      await f.restart()
      expect(f.storage.hasConsumedCallback(sharedRaceCallbackId)).toBe(true)
      const statesAfterRace = [
        f.storage.get(boundCrossA.publicationId)?.state,
        f.storage.get(boundCrossB.publicationId)?.state,
      ].sort()
      expect(statesAfterRace).toEqual(['pending_approval', 'rejected'])

      // 5. Storage & schema guards for approvalReceipt linkage
      const pendingPub = f.storage.get(boundCrossA.publicationId)?.state === 'pending_approval'
        ? f.storage.get(boundCrossA.publicationId)
        : f.storage.get(boundCrossB.publicationId)
      const otherPubId = pendingPub?.publicationId === boundCrossA.publicationId
        ? boundCrossB.publicationId
        : boundCrossA.publicationId
      if (!pendingPub) throw new Error('expected pendingPub')
      await expect(f.storage.recordApprovalDecision(pendingPub.publicationId, {
        callback: {
          callbackEventId: 'cb_wrong_pub_ref',
          publicationId: otherPubId,
          approvalId: pendingPub.approvalId,
          actorPersonKey: MANAGER_ALICE.personKey,
          decision: 'approve',
          consumedAt: f.state.nowMs,
        },
        nowMs: f.state.nowMs,
        detail: 'mismatched publicationId',
      })).rejects.toThrow(PublicationStorageError)

      const validReceipt = {
        callbackEventId: 'cb_schema_check',
        publicationId: pendingPub.publicationId,
        approvalId: pendingPub.approvalId,
        actorPersonKey: MANAGER_ALICE.personKey,
        decision: 'approve' as const,
        consumedAt: f.state.nowMs,
      }
      expect(textPublicationRecordSchema.safeParse({
        ...pendingPub,
        approvalReceipt: { ...validReceipt, publicationId: otherPubId },
        state: 'approved_queued',
      }).success).toBe(false)
      expect(textPublicationRecordSchema.safeParse({
        ...pendingPub,
        state: 'pending_approval',
        approvalReceipt: validReceipt,
      }).success).toBe(false)
      expect(textPublicationRecordSchema.safeParse({
        ...pendingPub,
        state: 'approved_queued',
        approvalReceipt: null,
      }).success).toBe(false)
      expect(textPublicationRecordSchema.safeParse({
        ...pendingPub,
        state: 'rejected',
        approvalReceipt: validReceipt,
      }).success).toBe(false)
    } finally {
      await f.close()
    }
  })

  it('authorizes approval private DM at request/approval and guards prompt-send state transitions and startup reconciliation', async () => {
    const f = await createPublicationFixture({ maxSendAttempts: 1 })
    try {
      // 1. Request with unauthorized DM or failing DM verifier fails closed before persisting
      const foreignDmChat = parseFeishuChatId('oc_dm_foreign_user')
      expect(await f.workflow.requestPublication(makeRequest({
        approvalChannel: { chatId: foreignDmChat, chatKind: 'dm' },
      }))).toMatchObject({ ok: false, code: 'approval_channel_unauthorized' })

      f.state.throwPrivateDmError = 'feishu chat metadata unavailable'
      expect(await f.workflow.requestPublication(makeRequest())).toMatchObject({
        ok: false,
        code: 'approval_channel_unauthorized',
      })
      f.state.throwPrivateDmError = null
      expect(f.storage.list()).toHaveLength(0)

      // 2. Approval channel revoked between bind and manager approval suppresses pending publication
      const reqRevokedDm = await f.workflow.requestPublication(makeRequest())
      if (!reqRevokedDm.ok) throw new Error('expected ok')
      const boundRevokedDm = await f.workflow.bindApprovalPrompt({
        publicationId: reqRevokedDm.record.publicationId,
        openMessageId: 'om_dm_revoked',
      })
      f.state.managerPrivateDms.get(MANAGER_ALICE.personKey)?.delete(MANAGER_DM.chatId)
      expect(await f.workflow.submitManagerDecision(makeCallback(boundRevokedDm))).toMatchObject({
        ok: false,
        code: 'approval_channel_unauthorized',
      })
      expect(f.storage.get(boundRevokedDm.publicationId)?.state).toBe('suppressed')
      f.state.managerPrivateDms.get(MANAGER_ALICE.personKey)?.add(MANAGER_DM.chatId)

      // 3. Schema invariant: promptState === 'sent' iff openMessageId !== null
      expect(approvalChannelBindingSchema.safeParse({
        ...reqRevokedDm.record.approvalChannel,
        promptState: 'sent',
        openMessageId: null,
      }).success).toBe(false)
      expect(approvalChannelBindingSchema.safeParse({
        ...reqRevokedDm.record.approvalChannel,
        promptState: 'pending',
        openMessageId: 'om_inconsistent',
      }).success).toBe(false)

      // 4. Direct storage & workflow guards for prompt claim, failure/uncertain settlement, reconciliation, and startup race
      const req = await f.workflow.requestPublication(makeRequest())
      if (!req.ok) throw new Error('expected ok')
      const pubId = req.record.publicationId

      // Stale failure/uncertain/reconcile/bind attempts fail closed
      await expect(f.storage.recordApprovalPromptDefiniteFailure(pubId, 1, {
        retryable: false,
        error: 'not in flight',
        nowMs: f.state.nowMs,
      })).rejects.toThrow(PublicationStorageError)
      await expect(f.storage.recordApprovalPromptUncertain(pubId, 1, 'not in flight', f.state.nowMs))
        .rejects.toThrow(PublicationStorageError)
      await expect(f.storage.reconcileUncertainApprovalPrompt(pubId, {
        outcome: 'confirmed_not_sent_cancel',
        actorPersonKey: MANAGER_ALICE.personKey,
        reason: 'not uncertain',
        openMessageId: null,
        nowMs: f.state.nowMs,
      })).rejects.toThrow(PublicationStorageError)
      await expect(f.workflow.bindApprovalPrompt({
        publicationId: pubId,
        openMessageId: 'om_stale_attempt',
        expectedAttempt: 1,
      })).rejects.toThrow(PublicationStorageError)

      // Workflow reconcileUncertainApprovalPrompt guards: unknown ID, non-uncertain, wrong tenant, unauthorized, blank ID, exhausted
      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: parsePublicationId('missing-prompt-pub'),
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'missing',
      })).toMatchObject({ ok: false, code: 'approval_not_found' })
      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pubId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'still pending',
      })).toMatchObject({ ok: false, code: 'invalid_state_transition' })

      const claimed = await f.storage.claimApprovalPromptSend(pubId, f.state.nowMs)
      expect(claimed.approvalChannel.promptState).toBe('in_flight')
      await expect(f.storage.claimApprovalPromptSend(pubId, f.state.nowMs)).rejects.toThrow(PublicationStorageError)
      await f.storage.recordApprovalPromptUncertain(pubId, claimed.approvalChannel.promptAttempts, 'timeout', f.state.nowMs)

      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pubId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: FOREIGN_TENANT_USER,
        reason: 'wrong tenant',
      })).toMatchObject({ ok: false, code: 'tenant_or_app_mismatch' })
      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pubId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: REQUESTER_BOB,
        reason: 'not a manager',
      })).toMatchObject({ ok: false, code: 'approver_lacks_manager_grant' })
      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pubId,
        outcome: 'confirmed_sent',
        settledBy: MANAGER_ALICE,
        reason: 'blank message id',
        openMessageId: '   ',
      })).toMatchObject({ ok: false, code: 'invalid_state_transition' })
      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pubId,
        outcome: 'confirmed_sent',
        settledBy: MANAGER_ALICE,
        reason: 'missing message id',
      })).toMatchObject({ ok: false, code: 'invalid_state_transition' })
      // maxSendAttempts = 1 already used -> confirmed_not_sent_retry rejected as exhausted
      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pubId,
        outcome: 'confirmed_not_sent_retry',
        settledBy: MANAGER_ALICE,
        reason: 'attempts exhausted',
      })).toMatchObject({ ok: false, code: 'max_attempts_exhausted' })

      // Expiring an uncertain prompt prevents reconciliation and marks the record expired
      f.state.nowMs += DEFAULT_CONFIG.approvalTtlMs + 1
      expect(await f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: pubId,
        outcome: 'confirmed_sent',
        settledBy: MANAGER_ALICE,
        reason: 'too late',
        openMessageId: 'om_too_late',
      })).toMatchObject({ ok: false, code: 'approval_expired' })
      expect(f.storage.get(pubId)?.state).toBe('expired')
      // Non-pending publication cannot claim prompt send
      await expect(f.storage.claimApprovalPromptSend(pubId, f.state.nowMs)).rejects.toThrow(PublicationStorageError)

      // 5. Reconcile startup handles (a) in_flight prompt expiring -> state expired + promptState uncertain,
      //    and (b) concurrent bind finishing right before reconcileStartup's inner check
      const vExpFlight = parseResultVersion('v_exp_prompt_flight')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: vExpFlight }
      const reqExpFlight = await f.workflow.requestPublication(makeRequest({ resultVersion: vExpFlight }))
      if (!reqExpFlight.ok) throw new Error('expected ok')
      await f.storage.claimApprovalPromptSend(reqExpFlight.record.publicationId, f.state.nowMs)
      const expiredInFlight = await f.storage.markExpired(
        reqExpFlight.record.publicationId,
        reqExpFlight.record.expiresAt + 1,
      )
      expect(expiredInFlight.state).toBe('expired')
      expect(expiredInFlight.approvalChannel.promptState).toBe('uncertain')

      const vRacePrompt = parseResultVersion('v_race_prompt')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: vRacePrompt }
      const reqRacePrompt = await f.workflow.requestPublication(makeRequest({ resultVersion: vRacePrompt }))
      if (!reqRacePrompt.ok) throw new Error('expected ok')
      const claimedRacePrompt = await f.storage.claimApprovalPromptSend(reqRacePrompt.record.publicationId, f.state.nowMs)
      await Promise.all([
        f.storage.bindApprovalPrompt(
          claimedRacePrompt.publicationId,
          'om_race_bound',
          f.state.nowMs,
          claimedRacePrompt.approvalChannel.promptAttempts,
        ),
        f.storage.reconcileStartup(f.state.nowMs),
      ])
      expect(f.storage.get(claimedRacePrompt.publicationId)?.approvalChannel.promptState).toBe('sent')

      // 6. Unexpected storage error during workflow.reconcileUncertainApprovalPrompt rethrows
      const vThrowReconcile = parseResultVersion('v_throw_reconcile')
      f.state.liveTask = { ...f.state.liveTask, resultVersion: vThrowReconcile }
      const reqThrowReconcile = await f.workflow.requestPublication(makeRequest({ resultVersion: vThrowReconcile }))
      if (!reqThrowReconcile.ok) throw new Error('expected ok')
      const claimedThrow = await f.storage.claimApprovalPromptSend(reqThrowReconcile.record.publicationId, f.state.nowMs)
      await f.storage.recordApprovalPromptUncertain(
        claimedThrow.publicationId,
        claimedThrow.approvalChannel.promptAttempts,
        'timeout',
        f.state.nowMs,
      )
      f.state.armedPutFault = { mode: 'fail-before-commit', remaining: 1 }
      await expect(f.workflow.reconcileUncertainApprovalPrompt({
        publicationId: claimedThrow.publicationId,
        outcome: 'confirmed_not_sent_cancel',
        settledBy: MANAGER_ALICE,
        reason: 'storage fails before commit',
      })).rejects.toThrow('Simulated SQLite write failure before commit')
    } finally {
      await f.close()
    }
  })
})
