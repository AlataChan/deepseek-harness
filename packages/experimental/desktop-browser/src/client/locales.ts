/**
 * Localized Chinese (`zh`) and English (`en`) copy and prompt formatters for
 * `@deepseek-ai/dsh-experimental-desktop-browser`.
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client/locales
 */

import type { BrowserTaskTemplateId } from '../types.ts'

/** Locale namespace registered on `ctx.locale`. */
export const NS = 'desktop-browser'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Desktop browser overlay copy. */
    'desktop-browser': DesktopBrowserKey
  }
}

/** All translation keys owned by `desktop-browser`. */
export type DesktopBrowserKey =
  | 'entry.label'
  | 'entry.hint'
  | 'entry.tooltip'
  | 'entry.activeBadge'
  | 'modal.title'
  | 'modal.subtitle'
  | 'modal.close'
  | 'modal.localDisclaimer'
  | 'status.notReady'
  | 'status.checking'
  | 'status.preparing'
  | 'status.ready'
  | 'status.failed'
  | 'status.canceled'
  | 'status.conflict'
  | 'status.unsupported'
  | 'status.detail.notReady'
  | 'status.detail.checking'
  | 'status.detail.preparing'
  | 'status.detail.preparingBytes'
  | 'status.detail.ready'
  | 'status.detail.failed'
  | 'status.detail.canceled'
  | 'status.detail.conflict'
  | 'status.detail.unsupported'
  | 'action.prepare'
  | 'action.retry'
  | 'action.cancel'
  | 'action.start'
  | 'action.close'
  | 'template.publicCollect.title'
  | 'template.publicCollect.badge'
  | 'template.publicCollect.desc'
  | 'template.publicCollect.topicLabel'
  | 'template.publicCollect.topicPlaceholder'
  | 'template.publicCollect.regionLabel'
  | 'template.publicCollect.regionPlaceholder'
  | 'template.publicCollect.dateRangeLabel'
  | 'template.publicCollect.dateRangePlaceholder'
  | 'template.publicCollect.urlsLabel'
  | 'template.publicCollect.urlsPlaceholder'
  | 'template.localDraft.title'
  | 'template.localDraft.badge'
  | 'template.localDraft.desc'
  | 'template.localDraft.boundary'
  | 'template.localDraft.portalLabel'
  | 'template.localDraft.portalPlaceholder'
  | 'template.localDraft.projectLabel'
  | 'template.localDraft.projectPlaceholder'
  | 'template.localDraft.materialsLabel'
  | 'template.localDraft.materialsPlaceholder'
  | 'notice.workspaceRequired'
  | 'notice.topicRequired'
  | 'notice.portalOrProjectRequired'
  | 'notice.unsupportedPlatform'
  | 'notice.providerConflict'
  | 'notice.presetUnavailable'
  | 'notice.launchFailed'
  | 'tool.navigate'
  | 'tool.snapshot'
  | 'tool.linkUrl'
  | 'tool.tabs'
  | 'tool.read'
  | 'tool.close'
  | 'tool.default'
  | 'tool.badge.readonly'
  | 'tool.state.running'
  | 'tool.state.failed'
  | 'tool.state.stopped'
  | 'tool.truncated'
  | 'tool.needSetupHint'
  | 'tool.prepareNow'
  | 'tool.retryHint'
  | 'tool.screenshotAlt'
  | 'prompt.publicCollect.header'
  | 'prompt.publicCollect.topicLine'
  | 'prompt.publicCollect.regionLine'
  | 'prompt.publicCollect.dateLine'
  | 'prompt.publicCollect.urlsLine'
  | 'prompt.publicCollect.rules'
  | 'prompt.localDraft.header'
  | 'prompt.localDraft.portalLine'
  | 'prompt.localDraft.projectLine'
  | 'prompt.localDraft.materialsLine'
  | 'prompt.localDraft.rules'

/** Simplified Chinese dictionary (default Octopus_DSH desktop copy). */
export const zh: Record<DesktopBrowserKey, string> = {
  'entry.label': '网页操作',
  'entry.hint': '公开资料收集与填报辅助',
  'entry.tooltip': '打开只读网页操作面板（信息收集 / 本地申报草稿）',
  'entry.activeBadge': '只读浏览器已启用',
  'modal.title': '网页操作（只读模式）',
  'modal.subtitle': '仅用于公开网页查阅与本地材料整理，不替用户点击、登录、上传或在线提交。',
  'modal.close': '关闭',
  'modal.localDisclaimer': '受限保护：禁止通用点击、网站登录、文件上传及表单填写提交；静态页面优先使用 web_search / web_fetch，需要动态渲染时再按需启动隔离只读浏览器。',
  'status.notReady': '未准备',
  'status.checking': '检查中',
  'status.preparing': '准备中',
  'status.ready': '可用',
  'status.failed': '失败',
  'status.canceled': '已取消',
  'status.conflict': '冲突',
  'status.unsupported': '不支持',
  'status.detail.notReady': '首次使用时需准备并校验固定版本的 agent-browser 组件。',
  'status.detail.checking': '正在检查固定版本运行组件与本机 Chrome / Edge 浏览器…',
  'status.detail.preparing': '正在准备并校验 agent-browser 组件…',
  'status.detail.preparingBytes': '正在准备并校验 agent-browser 组件（{progress}）…',
  'status.detail.ready': '受控只读浏览器与固定版本运行组件已就绪（{platform}）。',
  'status.detail.failed': '依赖准备未完成：{detail}',
  'status.detail.canceled': '已取消依赖准备，你可以随时重新触发准备。',
  'status.detail.conflict': '检测到另一个浏览器能力提供方正在占用插槽，请停用冲突插件后重试。',
  'status.detail.unsupported': '当前运行环境（{platform}）未开放桌面网页操作；仅支持 macOS arm64 接入本机 Chrome / Edge。',
  'action.prepare': '准备依赖',
  'action.retry': '重试准备',
  'action.cancel': '取消准备',
  'action.start': '开始任务',
  'action.close': '关闭',
  'template.publicCollect.title': '公开信息收集',
  'template.publicCollect.badge': '对比清单',
  'template.publicCollect.desc': '优先使用 web_search / web_fetch 检索与抓取静态页面，必要时用只读浏览器打开动态网页，整理来源 URL、发布日期与缺失字段对比清单。',
  'template.publicCollect.topicLabel': '调研主题',
  'template.publicCollect.topicPlaceholder': '例如：2026 年绿色公益项目资助指南与申报条件对比',
  'template.publicCollect.regionLabel': '机构或地区（可选）',
  'template.publicCollect.regionPlaceholder': '例如：北京 / 生态环境部 / 中国环境保护产业协会',
  'template.publicCollect.dateRangeLabel': '时间范围（可选）',
  'template.publicCollect.dateRangePlaceholder': '例如：2025-01 至今',
  'template.publicCollect.urlsLabel': '目标网址（可选，每行一个）',
  'template.publicCollect.urlsPlaceholder': 'https://www.lwpa.org.cn/',
  'template.localDraft.title': '准备申报草稿 (本地)',
  'template.localDraft.badge': '仅限本地草稿',
  'template.localDraft.desc': '仅对照公开申报说明页面与工作区本地资料起草 Markdown / JSON 申报草稿，严格停留在工作区本地文件中。',
  'template.localDraft.boundary': '安全边界：仅做只读查阅与本地工作区文件起草；严禁点击页面按钮、登录账号、上传附件、填写或提交任何在线表单；请注意普通 GET 打开网页仍可能产生服务端访问记录。',
  'template.localDraft.portalLabel': '申报说明网址（公开页面，可选）',
  'template.localDraft.portalPlaceholder': 'https://www.lwpa.org.cn/',
  'template.localDraft.projectLabel': '项目 / 申报名称',
  'template.localDraft.projectPlaceholder': '例如：2026 年度流域湿地生态监测公益项目申报书',
  'template.localDraft.materialsLabel': '本地材料路径或整理要求（可选）',
  'template.localDraft.materialsPlaceholder': '例如：参照工作区 materials/ 下的预算表与机构简介，生成缺失材料清单与草稿',
  'notice.workspaceRequired': '请先在左侧选择或连接一个工作文件夹，已填写的模板内容已保留',
  'notice.topicRequired': '请先填写调研主题或至少一个目标网址',
  'notice.portalOrProjectRequired': '请填写项目名称或公开申报说明网址',
  'notice.unsupportedPlatform': '当前平台暂不支持桌面受控网页操作（仅 macOS arm64 可用）',
  'notice.providerConflict': '浏览器插槽被其他插件占用，无法启动当前网页操作',
  'notice.presetUnavailable': '当前无法切换到受控网页操作模式：{detail}',
  'notice.launchFailed': '启动网页操作会话失败：{detail}',
  'tool.navigate': '打开网页',
  'tool.snapshot': '页面结构快照',
  'tool.linkUrl': '提取链接地址',
  'tool.tabs': '标签页状态',
  'tool.read': '读取网页内容',
  'tool.close': '关闭隔离浏览器',
  'tool.default': '网页操作',
  'tool.badge.readonly': '只读隔离',
  'tool.state.running': '执行中',
  'tool.state.failed': '未完成',
  'tool.state.stopped': '已停止',
  'tool.truncated': '输出已按安全上限截断',
  'tool.needSetupHint': '固定版本 agent-browser 尚未完成首次准备；准备完成后可在会话中继续重试。',
  'tool.prepareNow': '准备依赖',
  'tool.retryHint': '准备就绪后，发送“继续执行刚才的网页操作”即可在当前会话重试。',
  'tool.screenshotAlt': '只读网页截图预览',
  'prompt.publicCollect.header': '请使用「公开信息收集（只读）」方式执行以下网页调研任务：',
  'prompt.publicCollect.topicLine': '- 调研主题：{value}',
  'prompt.publicCollect.regionLine': '- 机构 / 地区：{value}',
  'prompt.publicCollect.dateLine': '- 时间范围：{value}',
  'prompt.publicCollect.urlsLine': '- 参考公开网址：\n{value}',
  'prompt.publicCollect.rules': '执行要求：\n1. 对静态公开页面优先使用 web_search / web_fetch；仅在页面依赖前端脚本渲染时按需使用隔离只读 browser_* 工具。\n2. 用 browser_link_url 提取链接后通过 browser_navigate 打开；禁止点击、登录、上传或提交表单。\n3. 最终输出结构化「对比清单」，每条记录必须附带来源 URL、发布/统计日期与核心字段摘要；未查到或未核实的条目必须单独列在「缺失字段」中，严禁臆造。',
  'prompt.localDraft.header': '请执行「准备申报草稿（本地只读模式）」任务：',
  'prompt.localDraft.portalLine': '- 公开申报说明页面：{value}',
  'prompt.localDraft.projectLine': '- 项目 / 申报名称：{value}',
  'prompt.localDraft.materialsLine': '- 本地参考材料与要求：{value}',
  'prompt.localDraft.rules': '执行要求：\n1. 严格仅限于本地工作区草稿整理：读取工作区内现有本地材料与公开申报要求对比，并将草稿与缺口清单写入工作区本地文件。\n2. 对公开说明页优先用 web_fetch；仅当页面为动态渲染且确需查看字段要求时再按需调用 browser_* 只读工具（注意即使是 HTTP GET 加载页面也可能产生服务端记录，非必要不额外访问）。\n3. 绝对禁止通用点击、网站登录、文件上传、在线填表或在线提交，不得代替用户执行任何在线办理动作。\n4. 最终在回复中明确给出本地草稿文件路径、已覆盖栏目与缺失字段清单。',
}

/** English dictionary (`verify-client-ui-i18n` full key parity with `zh`). */
export const en: Record<DesktopBrowserKey, string> = {
  'entry.label': 'Web Operation',
  'entry.hint': 'Web collection & local drafts',
  'entry.tooltip': 'Open read-only Web Operation panel (public info collection / local draft)',
  'entry.activeBadge': 'Read-only browser active',
  'modal.title': 'Web Operation (Read-Only)',
  'modal.subtitle': 'For public webpage lookup and local draft preparation only. Never clicks, logs in, uploads, or submits forms online.',
  'modal.close': 'Close',
  'modal.localDisclaimer': 'Guardrails: generic click, website login, upload, online filling, and submission are disabled. Static pages use web_search/web_fetch first; isolated read-only browser launches only on demand for JS-rendered pages.',
  'status.notReady': 'Not ready',
  'status.checking': 'Checking',
  'status.preparing': 'Preparing',
  'status.ready': 'Ready',
  'status.failed': 'Failed',
  'status.canceled': 'Canceled',
  'status.conflict': 'Conflict',
  'status.unsupported': 'Unsupported',
  'status.detail.notReady': 'Prepare and verify the pinned agent-browser component before first use.',
  'status.detail.checking': 'Checking pinned agent-browser component and local Chrome / Edge availability…',
  'status.detail.preparing': 'Preparing and verifying the pinned agent-browser component…',
  'status.detail.preparingBytes': 'Preparing and verifying the pinned agent-browser component ({progress})…',
  'status.detail.ready': 'Isolated read-only browser and pinned runtime are ready ({platform}).',
  'status.detail.failed': 'Preparation incomplete: {detail}',
  'status.detail.canceled': 'Preparation canceled; you can retry setup whenever needed.',
  'status.detail.conflict': 'Another browser provider currently holds the Host browserUse slot; disable the conflicting provider and reload.',
  'status.detail.unsupported': 'Controlled desktop web operation is disabled on this platform ({platform}); currently supported only on macOS arm64.',
  'action.prepare': 'Prepare runtime',
  'action.retry': 'Retry setup',
  'action.cancel': 'Cancel setup',
  'action.start': 'Start task',
  'action.close': 'Close',
  'template.publicCollect.title': 'Public Info Collection',
  'template.publicCollect.badge': 'Comparison list',
  'template.publicCollect.desc': 'Prefer web_search / web_fetch first and open JS-rendered public pages read-only when needed; output a comparison list with URLs, dates, and missing fields.',
  'template.publicCollect.topicLabel': 'Research topic',
  'template.publicCollect.topicPlaceholder': 'e.g. 2026 NGO grant guidelines and eligibility comparison',
  'template.publicCollect.regionLabel': 'Region or organization (optional)',
  'template.publicCollect.regionPlaceholder': 'e.g. Beijing / MEE / LWPA',
  'template.publicCollect.dateRangeLabel': 'Date range (optional)',
  'template.publicCollect.dateRangePlaceholder': 'e.g. Since 2025-01',
  'template.publicCollect.urlsLabel': 'Target URLs (optional, one per line)',
  'template.publicCollect.urlsPlaceholder': 'https://www.lwpa.org.cn/',
  'template.localDraft.title': 'Prepare Application Draft (Local)',
  'template.localDraft.badge': 'Local draft only',
  'template.localDraft.desc': 'Draft structured Markdown / JSON application files inside the local workspace only, cross-checking public instructions against local documents.',
  'template.localDraft.boundary': 'Safety boundary: read-only inspection plus local file drafting only. Never click page actions, log in, upload files, fill forms, or submit online. Note that HTTP GET loads can still trigger server-side logs or effects.',
  'template.localDraft.portalLabel': 'Public instruction URL (optional)',
  'template.localDraft.portalPlaceholder': 'https://www.lwpa.org.cn/',
  'template.localDraft.projectLabel': 'Project / application name',
  'template.localDraft.projectPlaceholder': 'e.g. 2026 Wetland Monitoring Grant Proposal Draft',
  'template.localDraft.materialsLabel': 'Local workspace materials or notes (optional)',
  'template.localDraft.materialsPlaceholder': 'e.g. Compare materials/org-profile.md and list missing items before drafting',
  'notice.workspaceRequired': 'Select or connect a workspace folder on the left first; your entered form values are preserved',
  'notice.topicRequired': 'Enter a research topic or at least one target URL first',
  'notice.portalOrProjectRequired': 'Enter a project name or public instruction URL first',
  'notice.unsupportedPlatform': 'Controlled desktop web operation is unavailable on this platform (macOS arm64 only)',
  'notice.providerConflict': 'Browser slot conflict detected; cannot launch web operation while another provider holds it',
  'notice.presetUnavailable': 'Could not activate the browser-operation preset: {detail}',
  'notice.launchFailed': 'Failed to start web operation session: {detail}',
  'tool.navigate': 'Open Webpage',
  'tool.snapshot': 'Page Snapshot',
  'tool.linkUrl': 'Extract Link URL',
  'tool.tabs': 'Browser Tabs',
  'tool.read': 'Read Page Content',
  'tool.close': 'Close Isolated Browser',
  'tool.default': 'Browser Action',
  'tool.badge.readonly': 'Read-only isolated',
  'tool.state.running': 'Running',
  'tool.state.failed': 'Failed',
  'tool.state.stopped': 'Stopped',
  'tool.truncated': 'Output truncated to configured safety bound',
  'tool.needSetupHint': 'Pinned agent-browser is not prepared yet; prepare now and retry in this conversation.',
  'tool.prepareNow': 'Prepare runtime',
  'tool.retryHint': 'Runtime is ready; send a follow-up message in this session to retry the browser step.',
  'tool.screenshotAlt': 'Read-only browser screenshot preview',
  'prompt.publicCollect.header': 'Run the following task in read-only Public Info Collection mode:',
  'prompt.publicCollect.topicLine': '- Topic: {value}',
  'prompt.publicCollect.regionLine': '- Region / organization: {value}',
  'prompt.publicCollect.dateLine': '- Date range: {value}',
  'prompt.publicCollect.urlsLine': '- Target public URLs:\n{value}',
  'prompt.publicCollect.rules': 'Requirements:\n1. Prefer web_search / web_fetch for static public pages; use isolated read-only browser_* tools only for JS-rendered pages.\n2. Inspect links via browser_link_url and open with browser_navigate. Never click, log in, upload files, or submit forms.\n3. Deliver a structured Comparison List containing source URL, publication/report date, and verified facts per row, plus an explicit Missing Fields list for unverified items.',
  'prompt.localDraft.header': 'Run the following task in Prepare Application Draft (Local Only) mode:',
  'prompt.localDraft.portalLine': '- Public instruction page URL: {value}',
  'prompt.localDraft.projectLine': '- Project / application title: {value}',
  'prompt.localDraft.materialsLine': '- Local reference materials and notes: {value}',
  'prompt.localDraft.rules': 'Requirements:\n1. Strictly local workspace drafting: inspect local files in the workspace alongside public guidelines and write the draft plus gap checklist strictly to local workspace files.\n2. Prefer web_fetch for public guidelines; invoke read-only browser_* tools only if dynamic rendering is needed (note that even HTTP GET loads can produce server-side side effects).\n3. Strictly forbid generic clicking, website login, file upload, online form filling, or submission.\n4. Report created local draft file paths, completed sections, and missing items in the final response.',
}

/** Form values held across modal toggles so users never lose entered details. */
export interface BrowserTaskDraft {
  readonly template: BrowserTaskTemplateId
  readonly topic: string
  readonly region: string
  readonly dateRange: string
  readonly urls: string
  readonly portalUrl: string
  readonly projectName: string
  readonly materials: string
}

/** Initial empty task draft. */
export const EMPTY_BROWSER_TASK_DRAFT: BrowserTaskDraft = {
  template: 'public-collect',
  topic: '',
  region: '',
  dateRange: '',
  urls: '',
  portalUrl: '',
  projectName: '',
  materials: '',
}

/**
 * Format transferred byte counts using invariant units (`B`, `KB`, `MB`).
 * @param downloaded - Downloaded byte count.
 * @param total - Optional expected total byte count.
 * @returns Human-readable byte progress label.
 */
export function formatTransferProgress(downloaded: number, total?: number): string {
  const formatOne = (bytes: number): string => {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
    return `${bytes} B`
  }
  return total !== undefined && total > 0
    ? `${formatOne(downloaded)} / ${formatOne(total)}`
    : formatOne(downloaded)
}

/**
 * Assemble the localized prompt text for the chosen Web Operation template.
 * @param draft - Current user-entered form fields.
 * @param t - Namespace-bound translator (`desktop-browser`).
 * @returns Structured prompt ready for the `browser-operation` preset session.
 */
export function buildTemplatePrompt(
  draft: BrowserTaskDraft,
  t: (key: DesktopBrowserKey, params?: Record<string, string>) => string,
): string {
  if (draft.template === 'public-collect') {
    const lines = [t('prompt.publicCollect.header')]
    if (draft.topic.trim() !== '') lines.push(t('prompt.publicCollect.topicLine', { value: draft.topic.trim() }))
    if (draft.region.trim() !== '') lines.push(t('prompt.publicCollect.regionLine', { value: draft.region.trim() }))
    if (draft.dateRange.trim() !== '') lines.push(t('prompt.publicCollect.dateLine', { value: draft.dateRange.trim() }))
    if (draft.urls.trim() !== '') lines.push(t('prompt.publicCollect.urlsLine', { value: draft.urls.trim() }))
    lines.push('', t('prompt.publicCollect.rules'))
    return lines.join('\n')
  }
  const lines = [t('prompt.localDraft.header')]
  if (draft.portalUrl.trim() !== '') lines.push(t('prompt.localDraft.portalLine', { value: draft.portalUrl.trim() }))
  if (draft.projectName.trim() !== '') lines.push(t('prompt.localDraft.projectLine', { value: draft.projectName.trim() }))
  if (draft.materials.trim() !== '') lines.push(t('prompt.localDraft.materialsLine', { value: draft.materials.trim() }))
  lines.push('', t('prompt.localDraft.rules'))
  return lines.join('\n')
}
