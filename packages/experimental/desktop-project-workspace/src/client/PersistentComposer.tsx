/**
 * Persistent cross-view `@` composer mounted outside the four-view switch so
 * drafts and canonical mentions survive switching between Activity, Plan,
 * Tasks, and Assets, while remaining strictly partitioned per `WorkspaceId`.
 * Also exposes inline confined scoped-grant and revoke controls.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/PersistentComposer
 */

import { useMemo, useState, type KeyboardEvent } from 'react'
import clsx from 'clsx'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  ProjectMentionKind,
  ProjectProjectionAudience,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectWorkspaceOverview } from '../remote-types.ts'
import css from './ProjectWorkbench.module.css'

/** One autocomplete suggestion item surfaced when typing `@` in the composer. */
export interface MentionSuggestion {
  readonly kind: ProjectMentionKind
  readonly target: string
  readonly label: string
}

/** Props accepted by {@link PersistentComposer}. */
export interface PersistentComposerProps {
  readonly overview: ProjectWorkspaceOverview
  readonly audience: ProjectProjectionAudience
  readonly locale: string
  readonly t: TranslateNS<'desktop-project-workspace'>
  readonly draft: string
  readonly isPrivate: boolean
  readonly targetSessionId: string
  readonly sending: boolean
  readonly busy: boolean
  readonly lastSessionId: string | null
  readonly onDraftChange: (value: string) => void
  readonly onPrivateChange: (value: boolean) => void
  readonly onTargetSessionChange: (sessionId: string) => void
  readonly onSubmit: () => Promise<void>
  readonly onOpenSession: (sessionId: string) => void
  readonly onQuickGrant: (input: {
    readonly scope: 'task' | 'workspace'
    readonly sessionId?: string
    readonly capabilities: readonly ('filesystem' | 'command')[]
    readonly ttlMs: number
  }) => Promise<void>
  readonly onRevokeGrant: (grantId: string) => Promise<void>
}

const ZH_PREFIX: Record<ProjectMentionKind, string> = {
  asset: '@资产:',
  todo: '@待办:',
  expert: '@专家:',
  skill: '@技能:',
}

const EN_PREFIX: Record<ProjectMentionKind, string> = {
  asset: '@asset:',
  todo: '@todo:',
  expert: '@expert:',
  skill: '@skill:',
}

/**
 * Format an input mention token matching the active locale (Chinese or English).
 * Both aliases canonicalize to identical `@asset` / `@todo` / `@expert` / `@skill` tokens.
 * @param kind - Canonical mention entity kind.
 * @param target - Entity identifier or path.
 * @param locale - Active BCP-47 locale identifier.
 * @returns Input mention token ready to append to the composer draft.
 */
export function formatLocalizedMentionToken(
  kind: ProjectMentionKind,
  target: string,
  locale: string,
): string {
  const prefix = locale.toLowerCase().startsWith('zh') ? ZH_PREFIX[kind] : EN_PREFIX[kind]
  const safeTarget = /\s/.test(target) ? `"${target}"` : target
  return `${prefix}${safeTarget}`
}

/** Bilingual mention aliases mirrored from `PROJECT_MENTION_ALIASES` for client-pure live preview. */
export const COMPOSER_MENTION_ALIASES: Readonly<Record<string, ProjectMentionKind>> = {
  // @asset
  asset: 'asset',
  assets: 'asset',
  file: 'asset',
  files: 'asset',
  doc: 'asset',
  kb: 'asset',
  资产: 'asset',
  文件: 'asset',
  资料: 'asset',
  文档: 'asset',
  知识: 'asset',
  // @todo
  todo: 'todo',
  todos: 'todo',
  task: 'todo',
  tasks: 'todo',
  plan: 'todo',
  card: 'todo',
  待办: 'todo',
  任务: 'todo',
  计划: 'todo',
  卡片: 'todo',
  // @expert
  expert: 'expert',
  experts: 'expert',
  team: 'expert',
  agent: 'expert',
  member: 'expert',
  专家: 'expert',
  团队: 'expert',
  常设团队: 'expert',
  员工: 'expert',
  助手: 'expert',
  // @skill
  skill: 'skill',
  skills: 'skill',
  技能: 'skill',
}

const DRAFT_MENTION_RE = /(^|[\s,，;；(（[【])@([A-Za-z\u4e00-\u9fff]+)[:：](?:"((?:[^"\\]|\\.)*)"|“([^”]*)”|([^\s,，;；)）\]】]+))/g

/**
 * Parse every recognized bilingual `@` mention in a composer draft, supporting
 * all localized aliases as well as ASCII (`"..."`) and Chinese curly (`“...”`) quotes.
 * @param text - Raw composer draft text.
 * @returns Deduplicated canonical mentions in first-occurrence order.
 */
export function parseDraftMentions(text: string): ReadonlyArray<{
  readonly kind: ProjectMentionKind
  readonly target: string
  readonly canonicalToken: string
}> {
  const results: Array<{ kind: ProjectMentionKind; target: string; canonicalToken: string }> = []
  const seen = new Set<string>()
  const matcher = new RegExp(DRAFT_MENTION_RE.source, 'g')
  let match: RegExpExecArray | null
  while ((match = matcher.exec(text)) !== null) {
    const rawKind = (match[2] as string).trim().toLowerCase()
    const kind = COMPOSER_MENTION_ALIASES[rawKind]
    if (kind === undefined) continue
    const quotedAscii = match[3]
    const quotedZh = match[4]
    const rawTarget = quotedAscii !== undefined
      ? quotedAscii.replaceAll('\\"', '"')
      : quotedZh !== undefined
        ? quotedZh
        : (match[5] as string)
    const target = rawTarget.trim()
    if (target.length === 0) continue
    const serializedTarget = /\s/.test(target) ? `"${target.replaceAll('"', '\\"')}"` : target
    const canonicalToken = `@${kind}:${serializedTarget}`
    if (seen.has(canonicalToken)) continue
    seen.add(canonicalToken)
    results.push({ kind, target, canonicalToken })
  }
  return results
}

function activeMentionQuery(draft: string): string | null {
  const match = /(?:^|\s)@([^\s]*)$/.exec(draft)
  return match?.[1] ?? null
}

/**
 * Render the persistent project composer with localized `@` suggestions,
 * live canonical mention previews, and inline confined scoped grant/revoke controls.
 * @param props - Controlled draft state, current overview, and submit/grant callbacks.
 * @returns Bottom composer dock element.
 */
export function PersistentComposer({
  overview,
  audience,
  locale,
  t,
  draft,
  isPrivate,
  targetSessionId,
  sending,
  busy,
  lastSessionId,
  onDraftChange,
  onPrivateChange,
  onTargetSessionChange,
  onSubmit,
  onOpenSession,
  onQuickGrant,
  onRevokeGrant,
}: PersistentComposerProps) {
  const [dismissedAt, setDismissedAt] = useState<string | null>(null)
  const [grantsOpen, setGrantsOpen] = useState(false)
  const [quickScope, setQuickScope] = useState<'workspace' | 'task'>('workspace')
  const [quickCapFs, setQuickCapFs] = useState(true)
  const [quickCapCmd, setQuickCapCmd] = useState(false)
  const [quickTtlMin, setQuickTtlMin] = useState('15')

  const visibleSessions = audience === 'shared' ? overview.sharedSessions : overview.sessions
  const hiddenPrivateTarget = audience === 'shared'
    && targetSessionId.length > 0
    && !visibleSessions.some(session => session.sessionId === targetSessionId)
  const selectedSession = visibleSessions.find(session => session.sessionId === targetSessionId)
  const effectivePrivate = audience === 'shared'
    ? false
    : (selectedSession !== undefined ? selectedSession.isPrivate : isPrivate)
  const allowPrivateReferences = audience === 'local-owner' && effectivePrivate
  const parsedMentions = useMemo(() => parseDraftMentions(draft), [draft])
  const privateCardKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const card of overview.plan.cards) {
      if (!card.isPrivate) continue
      keys.add(card.cardId.toLowerCase())
      keys.add(card.title.toLowerCase())
    }
    return keys
  }, [overview.plan.cards])
  const hasPrivateCardInDraft = useMemo(
    () => parsedMentions.some(item => item.kind === 'todo' && privateCardKeys.has(item.target.toLowerCase())),
    [parsedMentions, privateCardKeys],
  )
  const privateDraftBlocked = hasPrivateCardInDraft && !allowPrivateReferences
  const parsedMentionTokens = useMemo(
    () => parsedMentions
      .filter(item => !(audience === 'shared' && item.kind === 'todo' && privateCardKeys.has(item.target.toLowerCase())))
      .map(item => item.canonicalToken),
    [audience, parsedMentions, privateCardKeys],
  )
  const sendDisabled = sending || draft.trim().length === 0 || hiddenPrivateTarget || privateDraftBlocked
  const visibleLastSessionId = lastSessionId !== null
    && (audience === 'local-owner' || visibleSessions.some(session => session.sessionId === lastSessionId))
    ? lastSessionId
    : null
  const query = activeMentionQuery(draft)
  const showSuggestions = query !== null && dismissedAt !== draft

  const suggestions = useMemo<readonly MentionSuggestion[]>(() => {
    if (query === null) return []
    const needle = query.toLowerCase()
    const suggestionCards = allowPrivateReferences ? overview.plan.cards : overview.sharedPlan.cards
    const all: MentionSuggestion[] = [
      ...overview.workspaceFiles
        .filter(item => item.kind === 'file')
        .slice(0, 12)
        .map(file => ({ kind: 'asset' as const, target: file.relativePath, label: file.relativePath })),
      ...overview.bundle.knowledgeLibraryIds.map((id) => {
        const match = overview.availableLibraries.find(lib => lib.id === id)
        return { kind: 'asset' as const, target: `kb:${id}`, label: match?.displayName ?? id }
      }),
      ...suggestionCards.slice(0, 12).map(card => ({
        kind: 'todo' as const,
        target: card.cardId,
        label: card.title,
      })),
      ...overview.availableTeams.map(team => ({
        kind: 'expert' as const,
        target: team.id,
        label: team.name,
      })),
      ...overview.availableSkills.map(skill => ({
        kind: 'skill' as const,
        target: skill.name,
        label: skill.name,
      })),
    ]
    if (needle.length === 0) return all.slice(0, 12)
    return all
      .filter((item) => {
        const enToken = formatLocalizedMentionToken(item.kind, item.target, 'en').slice(1).toLowerCase()
        const zhToken = formatLocalizedMentionToken(item.kind, item.target, 'zh').slice(1).toLowerCase()
        return enToken.includes(needle)
          || zhToken.includes(needle)
          || item.label.toLowerCase().includes(needle)
          || item.target.toLowerCase().includes(needle)
      })
      .slice(0, 12)
  }, [allowPrivateReferences, overview, query])

  const applySuggestion = (item: MentionSuggestion) => {
    const token = formatLocalizedMentionToken(item.kind, item.target, locale)
    const replaced = draft.replace(/(^|\s)@[^\s]*$/, `$1${token} `)
    onDraftChange(replaced)
    setDismissedAt(null)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && showSuggestions) {
      event.preventDefault()
      setDismissedAt(draft)
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !sendDisabled) {
      event.preventDefault()
      void onSubmit()
    }
  }

  const handleComposerGrant = async () => {
    const capabilities: ('filesystem' | 'command')[] = []
    if (quickCapFs) capabilities.push('filesystem')
    if (quickCapCmd) capabilities.push('command')
    const minutes = Number(quickTtlMin)
    if (!Number.isFinite(minutes) || minutes <= 0) return
    await onQuickGrant({
      scope: quickScope,
      ...quickScope === 'task' ? { sessionId: targetSessionId } : {},
      capabilities,
      ttlMs: Math.round(minutes * 60_000),
    })
  }

  const visibleGrants = audience === 'shared'
    ? overview.activeGrants.filter(
      grant => grant.scope === 'workspace'
        || (grant.sessionId !== undefined && visibleSessions.some(s => s.sessionId === grant.sessionId)),
    )
    : overview.activeGrants

  const formatGrantCaps = (caps: readonly ('filesystem' | 'command')[]): string =>
    caps.map(cap => (cap === 'filesystem' ? t('tasks.grantCapFs') : t('tasks.grantCapCmd'))).join(' / ')

  const formatGrantExp = (expiresAt: number): string => {
    const time = new Date(expiresAt).toLocaleTimeString(
      locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US',
      { hour: '2-digit', minute: '2-digit', second: '2-digit' },
    )
    const minutes = String(Math.max(1, Math.ceil((expiresAt - Date.now()) / 60_000)))
    return t('tasks.grantExpires', { time, minutes })
  }

  return (
    <section className={css.composerDock} data-testid="project-persistent-composer">
      {grantsOpen && (
        <div className={css.section} data-testid="project-composer-grants-popover">
          <div className={css.row}>
            <span className={css.badge}>{t('tasks.grantModeWrite')}</span>
            <select
              className={css.select}
              style={{ width: 'auto' }}
              value={quickScope}
              aria-label={t('tasks.grantScope')}
              onChange={(event) => { setQuickScope(event.target.value === 'task' ? 'task' : 'workspace') }}
            >
              <option value="workspace">{t('tasks.grantScopeWorkspace')}</option>
              <option value="task">{t('tasks.grantScopeTask')}</option>
            </select>
            <label className={css.checkboxLabel}>
              <input
                type="checkbox"
                checked={quickCapFs}
                onChange={(event) => { setQuickCapFs(event.target.checked) }}
              />
              <span>{t('tasks.grantCapFs')}</span>
            </label>
            <label className={css.checkboxLabel}>
              <input
                type="checkbox"
                checked={quickCapCmd}
                onChange={(event) => { setQuickCapCmd(event.target.checked) }}
              />
              <span>{t('tasks.grantCapCmd')}</span>
            </label>
            <input
              type="number"
              min={1}
              max={1440}
              className={css.input}
              style={{ width: '76px' }}
              value={quickTtlMin}
              aria-label={t('tasks.grantTtl')}
              onChange={(event) => { setQuickTtlMin(event.target.value) }}
            />
            <button
              type="button"
              className={clsx(css.btn, css.btnPrimary)}
              disabled={busy || (!quickCapFs && !quickCapCmd) || (quickScope === 'task' && (targetSessionId.length === 0 || hiddenPrivateTarget))}
              data-testid="composer-grant-submit"
              onClick={() => { void handleComposerGrant() }}
            >
              {t('tasks.grantSubmit')}
            </button>
          </div>
          {visibleGrants.length === 0 ? (
            <div className={css.muted}>{t('tasks.grantsEmpty')}</div>
          ) : (
            <div className={css.list}>
              {visibleGrants.map((grant) => {
                const grantSession = grant.sessionId === undefined
                  ? undefined
                  : visibleSessions.find(s => s.sessionId === grant.sessionId)
                return (
                  <div key={grant.grantId} className={css.listItem}>
                    <div className={css.row}>
                      <span className={css.badge}>
                        {grant.scope === 'workspace' ? t('tasks.grantScopeWorkspace') : t('tasks.grantScopeTask')}
                      </span>
                      {grant.scope === 'task' && grant.sessionId !== undefined && (
                        <span className={css.badge}>{grantSession?.title ?? grant.sessionId}</span>
                      )}
                      <span className={css.muted}>{formatGrantCaps(grant.capabilities)}</span>
                      <span className={css.muted}>{formatGrantExp(grant.expiresAt)}</span>
                    </div>
                    <button
                      type="button"
                      className={clsx(css.btn, css.btnDanger)}
                      disabled={busy}
                      data-testid={`composer-revoke-${grant.grantId}`}
                      onClick={() => { void onRevokeGrant(grant.grantId) }}
                    >
                      {t('tasks.grantRevoke')}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {showSuggestions && suggestions.length > 0 && (
        <div
          className={css.suggestionsPopover}
          role="listbox"
          aria-label={t('composer.suggestionsTitle')}
          data-testid="project-mention-suggestions"
        >
          <div className={css.sectionHeader}>
            <span className={css.muted}>{t('composer.suggestionsTitle')}</span>
            <button
              type="button"
              className={css.btn}
              onClick={() => { setDismissedAt(draft) }}
            >
              {t('composer.dismissSuggestions')}
            </button>
          </div>
          {suggestions.map(item => (
            <button
              key={`${item.kind}:${item.target}`}
              type="button"
              role="option"
              aria-selected={false}
              className={css.suggestionItem}
              onClick={() => { applySuggestion(item) }}
            >
              <span>{formatLocalizedMentionToken(item.kind, item.target, locale)}</span>
              <span className={css.muted}>{item.label}</span>
            </button>
          ))}
        </div>
      )}

      {privateDraftBlocked && (
        <div className={css.noticeWarn} role="status" data-testid="composer-private-mention-notice">
          <span>{t('composer.privateMentionBlocked')}</span>
        </div>
      )}

      {parsedMentionTokens.length > 0 && (
        <div className={css.row} aria-label={t('composer.mentionsLabel')} data-testid="project-canonical-mentions">
          <span className={css.muted}>{t('composer.mentionsLabel')}</span>
          {parsedMentionTokens.map(token => (
            <span key={token} className={clsx(css.badge, css.badgePrimary)}>
              {token}
            </span>
          ))}
        </div>
      )}

      <textarea
        className={css.textarea}
        rows={3}
        value={draft}
        placeholder={t('composer.placeholder')}
        aria-label={t('composer.placeholder')}
        data-testid="project-composer-input"
        onChange={(event) => {
          setDismissedAt(null)
          onDraftChange(event.target.value)
        }}
        onKeyDown={handleKeyDown}
      />

      <div className={css.sectionHeader}>
        <div className={css.row}>
          <select
            className={css.select}
            style={{ width: 'auto' }}
            value={hiddenPrivateTarget ? '__hidden_private__' : targetSessionId}
            aria-label={t('composer.targetSession')}
            onChange={(event) => { onTargetSessionChange(event.target.value) }}
          >
            <option value="">{t('composer.newSession')}</option>
            {hiddenPrivateTarget && (
              <option value="__hidden_private__" disabled>{t('composer.hiddenPrivateTarget')}</option>
            )}
            {visibleSessions.map(session => (
              <option key={session.sessionId} value={session.sessionId}>
                {session.title}
              </option>
            ))}
          </select>
          <label className={css.checkboxLabel}>
            <input
              type="checkbox"
              checked={effectivePrivate}
              disabled={audience === 'shared' || selectedSession !== undefined}
              onChange={(event) => { onPrivateChange(event.target.checked) }}
            />
            <span>{t('composer.privateTask')}</span>
          </label>
          <button
            type="button"
            className={css.btn}
            data-testid="composer-grants-toggle"
            onClick={() => { setGrantsOpen(open => !open) }}
          >
            {t('composer.grantsToggle', { count: String(visibleGrants.length) })}
          </button>
        </div>
        <div className={css.row}>
          {visibleLastSessionId !== null && (
            <button
              type="button"
              className={css.btn}
              onClick={() => { onOpenSession(visibleLastSessionId) }}
            >
              {t('composer.openLatestSession')}
            </button>
          )}
          <button
            type="button"
            className={clsx(css.btn, css.btnPrimary)}
            disabled={sendDisabled}
            data-testid="project-composer-send"
            onClick={() => { void onSubmit() }}
          >
            {sending ? t('composer.sending') : t('composer.send')}
          </button>
        </div>
      </div>
    </section>
  )
}
