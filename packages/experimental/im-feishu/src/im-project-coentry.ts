/**
 * Verified Feishu and DingTalk IM group/DM co-entry command parser and executor for
 * Octopus Cloud Project Workspaces (Plan, Assets, KB, Activity, and IM project selection).
 *
 * Every command executes against the sole transactional Linux `CloudProjectWorkspaceService`
 * SQLite store after live server-side participant, project, target, and seat-grant verification.
 * Bound group chats enforce strict single-project binding (cross-project selectors fail closed);
 * private DMs validate project selection live against the caller's authorized projects.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/im-project-coentry
 */

import { createHash } from 'node:crypto'
import type { AuthenticatedOrgDevice } from './cloud-deployment-store.ts'
import type {
  CloudProjectPlanItem,
  CloudProjectWorkspaceService,
  ImHumanCoentryContext,
} from './cloud-project-workspace.ts'

/** One parsed deterministic IM project workspace co-entry command. */
export type ImProjectCoentryCommand =
  | { readonly kind: 'select_project'; readonly projectCode: string }
  | { readonly kind: 'plan_query'; readonly projectCode?: string | undefined }
  | {
    readonly kind: 'plan_add'
    readonly projectCode?: string | undefined
    readonly title: string
    readonly description?: string | undefined
    readonly status?: CloudProjectPlanItem['status'] | undefined
  }
  | {
    readonly kind: 'plan_update'
    readonly projectCode?: string | undefined
    readonly itemId: string
    readonly status?: CloudProjectPlanItem['status'] | undefined
    readonly title?: string | undefined
  }
  | { readonly kind: 'assets_list'; readonly projectCode?: string | undefined }
  | {
    readonly kind: 'asset_read'
    readonly projectCode?: string | undefined
    readonly relativePath: string
  }
  | {
    readonly kind: 'asset_push'
    readonly projectCode?: string | undefined
    readonly relativePath: string
    readonly content: string
  }
  | { readonly kind: 'kb_search'; readonly projectCode?: string | undefined; readonly query: string }
  | { readonly kind: 'activity_list'; readonly projectCode?: string | undefined; readonly limit?: number | undefined }

const PROJECT_CODE_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

const STATUS_ALIASES: Readonly<Record<string, CloudProjectPlanItem['status']>> = {
  todo: 'todo',
  待办: 'todo',
  in_progress: 'in_progress',
  doing: 'in_progress',
  进行中: 'in_progress',
  blocked: 'blocked',
  阻塞: 'blocked',
  review: 'review',
  评审: 'review',
  审核中: 'review',
  done: 'done',
  完成: 'done',
  已完成: 'done',
}

function normalizeStatusToken(raw: string | undefined): CloudProjectPlanItem['status'] | undefined {
  if (raw === undefined) return undefined
  return STATUS_ALIASES[raw.trim().toLowerCase()]
}

function extractInlineProjectPrefix(raw: string): {
  readonly projectCode: string | undefined
  readonly rest: string
} {
  const trimmed = raw.trim()
  const bracket = /^(?:\[项目[:：]([a-z0-9._-]+)\]|\[project:([a-z0-9._-]+)\]|project:([a-z0-9._-]+))\s+(.+)$/iu.exec(trimmed)
  if (bracket) {
    const code = String(bracket[1] ?? bracket[2] ?? bracket[3]).trim()
    const rest = String(bracket[4]).trim()
    if (PROJECT_CODE_TOKEN_RE.test(code)) {
      return { projectCode: code, rest }
    }
  }
  return { projectCode: undefined, rest: trimmed }
}

/**
 * Parse a normalized inbound Feishu or DingTalk message into a deterministic project workspace
 * co-entry command, or `null` when the message should continue to ordinary published-employee chat.
 *
 * Supported English and Chinese commands:
 * - `/project <code>` | `切换项目：<code>` | `选择项目：<code>`
 * - `/plan` | `查看计划` | `项目计划`
 * - `/plan add <title> [| status:<status>] [| desc:<text>]` | `新增计划：<title>` | `添加计划：<title>`
 * - `/plan update <itemId> status:<status>` | `更新计划：<itemId> 状态：<status>` | `完成计划：<itemId>`
 * - `/assets` | `查看资产` | `项目资产`
 * - `/asset read <relativePath>` | `读取资产：<relativePath>`
 * - `/asset push <relativePath> | <content>` | `上传资产：<relativePath> | <content>`
 * - `/kb <query>` | `检索资料：<query>`
 * - `/activity` | `查看动态` | `项目动态`
 *
 * @param text - Normalized inbound message text (after bot `@` mention stripping).
 * @returns Parsed co-entry command, or `null` for ordinary natural-language prompts.
 */
export function parseImProjectCoentryCommand(text: string): ImProjectCoentryCommand | null {
  const { projectCode, rest } = extractInlineProjectPrefix(text)
  if (rest.length === 0) return null

  // Project selection
  const selectMatch = /^(?:\/project\s+|切换项目[:：]\s*|选择项目[:：]\s*)([a-z0-9][a-z0-9._-]{0,63})$/iu.exec(rest)
  if (selectMatch?.[1]) {
    return { kind: 'select_project', projectCode: selectMatch[1] }
  }

  // Plan query
  if (/^(?:\/plan|查看计划|项目计划)$/iu.test(rest)) {
    return { kind: 'plan_query', ...(projectCode !== undefined ? { projectCode } : {}) }
  }

  // Plan add
  const planAddMatch = /^(?:\/plan\s+add\s+|新增计划[:：]\s*|添加计划[:：]\s*)(.+)$/isu.exec(rest)
  if (planAddMatch?.[1]) {
    const segments = planAddMatch[1].split('|').map(s => s.trim()).filter(s => s.length > 0)
    const title = segments[0] ?? ''
    if (title.length === 0) return null
    let status: CloudProjectPlanItem['status'] | undefined
    let description: string | undefined
    for (const seg of segments.slice(1)) {
      const statusMatch = /^(?:status|状态)[:：]\s*(.+)$/iu.exec(seg)
      if (statusMatch?.[1]) {
        status = normalizeStatusToken(statusMatch[1])
        continue
      }
      const descMatch = /^(?:desc|description|说明|描述)[:：]\s*(.+)$/isu.exec(seg)
      if (descMatch?.[1]) {
        description = descMatch[1].trim()
      }
    }
    return {
      kind: 'plan_add',
      ...(projectCode !== undefined ? { projectCode } : {}),
      title,
      ...(status !== undefined ? { status } : {}),
      ...(description !== undefined ? { description } : {}),
    }
  }

  // Plan complete shorthand
  const planDoneMatch = /^(?:\/plan\s+done\s+|完成计划[:：]\s*)([a-z0-9._-]+)$/iu.exec(rest)
  if (planDoneMatch?.[1]) {
    return {
      kind: 'plan_update',
      ...(projectCode !== undefined ? { projectCode } : {}),
      itemId: planDoneMatch[1],
      status: 'done',
    }
  }

  // Plan update
  const planUpdateMatch = /^(?:\/plan\s+update\s+|更新计划[:：]\s*)([a-z0-9._-]+)\s+(.+)$/iu.exec(rest)
  if (planUpdateMatch?.[1] && planUpdateMatch[2]) {
    const itemId = planUpdateMatch[1]
    const details = planUpdateMatch[2]
    const statusMatch = /(?:status|状态)[:：]\s*([^\s|]+)/iu.exec(details)
    const titleMatch = /(?:title|标题)[:：]\s*([^|]+)/iu.exec(details)
    const status = normalizeStatusToken(statusMatch?.[1])
    const title = titleMatch?.[1]?.trim()
    if (status === undefined && (title === undefined || title.length === 0)) return null
    return {
      kind: 'plan_update',
      ...(projectCode !== undefined ? { projectCode } : {}),
      itemId,
      ...(status !== undefined ? { status } : {}),
      ...(title !== undefined && title.length > 0 ? { title } : {}),
    }
  }

  // Assets list
  if (/^(?:\/assets|查看资产|项目资产)$/iu.test(rest)) {
    return { kind: 'assets_list', ...(projectCode !== undefined ? { projectCode } : {}) }
  }

  // Asset read
  const assetReadMatch = /^(?:\/asset\s+read\s+|读取资产[:：]\s*)([^\n]+)$/iu.exec(rest)
  if (assetReadMatch?.[1]) {
    const relativePath = assetReadMatch[1].trim()
    return { kind: 'asset_read', ...(projectCode !== undefined ? { projectCode } : {}), relativePath }
  }

  // Asset push
  const assetPushMatch = /^(?:\/asset\s+push\s+|上传资产[:：]\s*)([^|\n]+?)\s*\|\s*([\s\S]+)$/iu.exec(rest)
  if (assetPushMatch?.[1] && assetPushMatch[2]) {
    const relativePath = assetPushMatch[1].trim()
    const content = assetPushMatch[2]
    if (relativePath.length > 0 && content.length > 0) {
      return {
        kind: 'asset_push',
        ...(projectCode !== undefined ? { projectCode } : {}),
        relativePath,
        content,
      }
    }
  }

  // KB search
  const kbMatch = /^(?:\/kb\s+|检索资料[:：]\s*)(.+)$/iu.exec(rest)
  if (kbMatch?.[1]) {
    const query = kbMatch[1].trim()
    return { kind: 'kb_search', ...(projectCode !== undefined ? { projectCode } : {}), query }
  }

  // Activity list
  if (/^(?:\/activity|查看动态|项目动态)$/iu.test(rest)) {
    return { kind: 'activity_list', ...(projectCode !== undefined ? { projectCode } : {}) }
  }

  return null
}

/**
 * Execute one parsed IM project co-entry command against the sole Linux `CloudProjectWorkspaceService`,
 * returning a deterministic human-readable reply reflecting the authoritative Plan, Assets, or Activity state.
 *
 * @param input - Verified caller device/IM context, target project, command, and workspace service.
 * @returns Rendered text reply suitable for Feishu or DingTalk group/DM delivery.
 */
export async function executeImProjectCoentryCommand(input: {
  readonly command: Exclude<ImProjectCoentryCommand, { readonly kind: 'select_project' }>
  readonly projectCode: string
  readonly deliveryKey: string
  readonly channel: 'feishu' | 'dingtalk'
  readonly device: AuthenticatedOrgDevice
  readonly imCoentryCtx: ImHumanCoentryContext
  readonly projectWorkspace: CloudProjectWorkspaceService
}): Promise<string> {
  const { command, projectCode, deliveryKey, channel, device, imCoentryCtx, projectWorkspace } = input
  const channelLabel = channel === 'feishu' ? '飞书' : '钉钉'

  if (command.kind === 'plan_query') {
    const plan = projectWorkspace.queryPlan(device, { projectCode, imCoentryCtx })
    if (plan.items.length === 0) {
      return `[项目计划 · ${projectCode}]（版本 v${plan.revision}）\n当前暂无计划卡片。`
    }
    const lines = plan.items.slice(0, 20).map(item => (
      `- [${item.status}] ${item.title} (${item.itemId})${item.assigneeLabel ? ` · ${item.assigneeLabel}` : ''}`
    ))
    return `[项目计划 · ${projectCode}]（版本 v${plan.revision}，共 ${plan.items.length} 项）\n${lines.join('\n')}`
  }

  if (command.kind === 'plan_add') {
    const current = projectWorkspace.queryPlan(device, { projectCode, imCoentryCtx })
    const opId = `im-plan-add:${createHash('sha256').update(deliveryKey).digest('hex').slice(0, 24)}`
    const updated = await projectWorkspace.mutatePlan(device, {
      projectCode,
      expectedRevision: current.revision,
      operationId: opId,
      operations: [{
        kind: 'add_item',
        title: command.title,
        ...(command.description !== undefined ? { description: command.description } : {}),
        ...(command.status !== undefined ? { status: command.status } : {}),
      }],
      imCoentryCtx,
    })
    const added = updated.items[updated.items.length - 1]
    const addedId = added?.itemId
    await projectWorkspace.recordImCoentryActivity({
      projectCode,
      channel,
      actorMemberId: device.memberId,
      summary: `${channelLabel}协作新增计划卡片：${command.title}`,
      targetRef: addedId !== undefined ? `plan:item:${addedId}` : `plan:rev:${updated.revision}`,
    })
    return `[项目计划已更新 · ${projectCode}]（版本 v${updated.revision}）\n已新增卡片：${added?.title ?? command.title}${addedId !== undefined ? ` (${addedId})` : ''}`
  }

  if (command.kind === 'plan_update') {
    const current = projectWorkspace.queryPlan(device, { projectCode, imCoentryCtx })
    const opId = `im-plan-upd:${createHash('sha256').update(deliveryKey).digest('hex').slice(0, 24)}`
    const updated = await projectWorkspace.mutatePlan(device, {
      projectCode,
      expectedRevision: current.revision,
      operationId: opId,
      operations: [{
        kind: 'update_item',
        itemId: command.itemId,
        ...(command.status !== undefined ? { status: command.status } : {}),
        ...(command.title !== undefined ? { title: command.title } : {}),
      }],
      imCoentryCtx,
    })
    const card = updated.items.find(item => item.itemId === command.itemId)
    await projectWorkspace.recordImCoentryActivity({
      projectCode,
      channel,
      actorMemberId: device.memberId,
      summary: `${channelLabel}协作更新计划卡片 ${command.itemId}${command.status ? ` -> ${command.status}` : ''}`,
      targetRef: `plan:item:${command.itemId}`,
    })
    const renderedStatus = card?.status ?? command.status ?? 'updated'
    return `[项目计划已更新 · ${projectCode}]（版本 v${updated.revision}）\n已更新卡片：${card?.title ?? command.itemId} [${renderedStatus}]`
  }

  if (command.kind === 'assets_list') {
    const assets = projectWorkspace.listAssets(device, { projectCode, imCoentryCtx })
    if (assets.length === 0) {
      return `[项目资产 · ${projectCode}]\n当前授权范围内暂无可见资产。`
    }
    const lines = assets.slice(0, 20).map(asset => (
      `- ${asset.relativePath} (v${asset.versions.length}, ${asset.currentDigest.slice(0, 12)})`
    ))
    return `[项目资产 · ${projectCode}]（共 ${assets.length} 项）\n${lines.join('\n')}`
  }

  if (command.kind === 'asset_read') {
    const chunk = await projectWorkspace.downloadAssetChunk(device, {
      projectCode,
      relativePath: command.relativePath,
      offset: 0,
      length: 4096,
      imCoentryCtx,
    })
    const text = Buffer.from(chunk.dataBase64, 'base64').toString('utf8')
    const suffix = chunk.eof ? '' : '\n...(内容已截断)'
    return `[项目资产正文 · ${projectCode}] ${chunk.relativePath} (sha256:${chunk.sha256.slice(0, 12)})\n${text}${suffix}`
  }

  if (command.kind === 'asset_push') {
    const bytes = Buffer.from(command.content, 'utf8')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const existingAssets = projectWorkspace.listAssets(device, { projectCode, imCoentryCtx })
    const existing = existingAssets.find(a => a.relativePath === command.relativePath)
    const expectedBaseDigest = existing?.currentDigest ?? null
    const mediaType = command.relativePath.endsWith('.json')
      ? 'application/json'
      : command.relativePath.endsWith('.csv')
        ? 'text/csv'
        : command.relativePath.endsWith('.txt')
          ? 'text/plain'
          : 'text/markdown'
    const begun = await projectWorkspace.beginAssetUpload(device, {
      projectCode,
      relativePath: command.relativePath,
      mediaType,
      expectedByteLength: bytes.length,
      expectedSha256: sha256,
      expectedBaseDigest,
      destinationAudienceScope: 'project_members',
      disclosure: {
        origin: 'local_authored',
        containsPersonalConnectorOutput: false,
        locallyModifiedContinuation: false,
        sourceAudienceScope: 'project_members',
        sourceOrigins: [{ projectCode, audienceScope: 'project_members' }],
        sourceDigests: [],
      },
      imCoentryCtx,
    })
    await projectWorkspace.uploadAssetChunk(device, {
      projectCode,
      uploadId: begun.uploadId,
      offset: 0,
      dataBase64: bytes.toString('base64'),
      imCoentryCtx,
    })
    const opId = `im-asset-push:${createHash('sha256').update(deliveryKey).digest('hex').slice(0, 24)}`
    const committed = await projectWorkspace.commitAssetUpload(device, {
      projectCode,
      uploadId: begun.uploadId,
      expectedBaseDigest,
      operationId: opId,
      imCoentryCtx,
    })
    await projectWorkspace.recordImCoentryActivity({
      projectCode,
      channel,
      actorMemberId: device.memberId,
      summary: `${channelLabel}协作上传项目资产：${committed.asset.relativePath} (v${committed.asset.versions.length})`,
      targetRef: `asset:${committed.asset.relativePath}`,
    })
    return `[项目资产已更新 · ${projectCode}]\n已提交资产：${committed.asset.relativePath} (v${committed.asset.versions.length}, sha256:${committed.asset.currentDigest.slice(0, 12)})`
  }

  if (command.kind === 'kb_search') {
    const retrieved = await projectWorkspace.retrieveKb(device, {
      projectCode,
      query: command.query,
      layer: 'raw',
      limit: 5,
      imCoentryCtx,
    })
    if (retrieved.hits.length === 0) {
      return `[项目知识检索 · ${projectCode}]\n未命中授权范围内的匹配内容。`
    }
    const lines = retrieved.hits.map(hit => (
      `- ${hit.path} (${hit.sourceDigest.slice(0, 12)}): ${hit.text.slice(0, 140).replaceAll('\n', ' ')}`
    ))
    return `[项目知识检索 · ${projectCode}]（命中 ${retrieved.hits.length} 条）\n${lines.join('\n')}`
  }

  // activity_list (strictly hides private task events of other members)
  const activity = projectWorkspace.listActivity(device, {
    projectCode,
    limit: command.limit ?? 15,
    includeOwnPrivate: false,
    imCoentryCtx,
  })
  if (activity.length === 0) {
    return `[项目动态 · ${projectCode}]\n暂无共享项目动态。`
  }
  const lines = activity.map(item => (
    `- #${item.seq} [${item.sourceChannel ?? 'desktop'}] ${item.summary} (${item.actorMemberId})`
  ))
  return `[项目动态 · ${projectCode}]（最近 ${activity.length} 条）\n${lines.join('\n')}`
}
