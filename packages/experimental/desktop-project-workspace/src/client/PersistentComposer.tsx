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
import type { ProjectMentionKind } from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectWorkspaceOverview } from '../remote-types.ts'
import css from './ProjectWorkbench.module.css'

const PREVIEW_ALIAS_TO_KIND: ReadonlyMap<string, ProjectMentionKind> = new Map([
  ...(['asset', 'assets', 'file', 'files', 'doc', 'kb', '资产', '文件', '资料', '文档', '知识'] as const).map(k => [k, 'asset'] as const),
  ...(['todo', 'todos', 'task', 'tasks', 'plan', 'card', '待办', '任务', '计划', '卡片'] as const).map(k => [k, 'todo'] as const),
  ...(['expert', 'experts', 'team', 'agent', 'member', '专家', '团队', '常设团队', '员工', '助手'] as const).map(k => [k, 'expert'] as const),
  ...(['skill', 'skills', '技能'] as const).map(k => [k, 'skill'] as const),
])

function extractCanonicalPreviewTokens(draft: string): readonly string[] {
  const tokens: string[] = []
  const seen = new Set<string>()
  for (const hit of draft.matchAll(/(?:^|[\s,，;；(（[【])@([A-Za-z\u4e00-\u9fff]+)[:：](?:"((?:[^"\\]|\\.)+)"|“([^”]+)”|([^\s,，;；)）\]】]+))/g)) {
    const kind = PREVIEW_ALIAS_TO_KIND.get((hit[1] ?? '').toLowerCase())
    if (kind === undefined) continue
    const raw = (hit[2]?.replaceAll('\\"', '"') ?? hit[3] ?? hit[4] ?? '').trim()
    if (raw.length === 0) continue
    const canonical = `@${kind}:${/\s/.test(raw) ? `"${raw.replaceAll('"', '\\"')}"` : raw}`
    if (!seen.has(canonical)) {
      seen.add(canonical)
      tokens.push(canonical)
    }
  }
  return tokens
}

/** One autocomplete suggestion item surfaced when typing `@` in the composer. */
export interface MentionSuggestion {
  readonly kind: ProjectMentionKind
  readonly target: string
  readonly label: string
}

/** Props accepted by {@link PersistentComposer}. */
export interface PersistentComposerProps {
  readonly overview: ProjectWorkspaceOverview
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

  const selectedSession = overview.sessions.find(session => session.sessionId === targetSessionId)
  const effectivePrivate = selectedSession !== undefined ? selectedSession.isPrivate : isPrivate
  const parsedMentionTokens = useMemo(() => extractCanonicalPreviewTokens(draft), [draft])
  const query = activeMentionQuery(draft)
  const showSuggestions = query !== null && dismissedAt !== draft

  const suggestions = useMemo<readonly MentionSuggestion[]>(() => {
    if (query === null) return []
    const needle = query.toLowerCase()
    const all: MentionSuggestion[] = [
      ...overview.workspaceFiles
        .filter(item => item.kind === 'file')
        .slice(0, 12)
        .map(file => ({ kind: 'asset' as const, target: file.relativePath, label: file.relativePath })),
      ...overview.bundle.knowledgeLibraryIds.map((id) => {
        const match = overview.availableLibraries.find(lib => lib.id === id)
        return { kind: 'asset' as const, target: `kb:${id}`, label: match?.displayName ?? id }
      }),
      ...overview.plan.cards.slice(0, 12).map(card => ({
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
  }, [overview, query])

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
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !sending && draft.trim().length > 0) {
      event.preventDefault()
      void onSubmit()
    }
  }

  const handleComposerGrant = async () => {
    const capabilities: ('filesystem' | 'command')[] = []
    if (quickCapFs) capabilities.push('filesystem')
    if (quickCapCmd) capabilities.push('command')
    const minutes = Number(quickTtlMin)
    if (capabilities.length === 0 || !Number.isFinite(minutes) || minutes <= 0) return
    const effectiveSessionId = quickScope === 'task' ? (targetSessionId || undefined) : undefined
    if (quickScope === 'task' && effectiveSessionId === undefined) return
    await onQuickGrant({
      scope: quickScope,
      ...effectiveSessionId === undefined ? {} : { sessionId: effectiveSessionId },
      capabilities,
      ttlMs: Math.round(minutes * 60_000),
    })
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
              disabled={busy || (!quickCapFs && !quickCapCmd) || (quickScope === 'task' && targetSessionId.length === 0)}
              data-testid="composer-grant-submit"
              onClick={() => { void handleComposerGrant() }}
            >
              {t('tasks.grantSubmit')}
            </button>
          </div>
          {overview.activeGrants.length === 0 ? (
            <div className={css.muted}>{t('tasks.grantsEmpty')}</div>
          ) : (
            <div className={css.list}>
              {overview.activeGrants.map(grant => (
                <div key={grant.grantId} className={css.listItem}>
                  <div className={css.row}>
                    <span className={css.badge}>
                      {grant.scope === 'workspace' ? t('tasks.grantScopeWorkspace') : t('tasks.grantScopeTask')}
                    </span>
                    <span className={css.muted}>{grant.capabilities.join(', ')}</span>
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
              ))}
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
            value={targetSessionId}
            aria-label={t('composer.targetSession')}
            onChange={(event) => { onTargetSessionChange(event.target.value) }}
          >
            <option value="">{t('composer.newSession')}</option>
            {overview.sessions.map(session => (
              <option key={session.sessionId} value={session.sessionId}>
                {session.title}
              </option>
            ))}
          </select>
          <label className={css.checkboxLabel}>
            <input
              type="checkbox"
              checked={effectivePrivate}
              disabled={selectedSession !== undefined}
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
            {t('composer.grantsToggle', { count: String(overview.activeGrants.length) })}
          </button>
        </div>
        <div className={css.row}>
          {lastSessionId !== null && (
            <button
              type="button"
              className={css.btn}
              onClick={() => { onOpenSession(lastSessionId) }}
            >
              {t('composer.openLatestSession')}
            </button>
          )}
          <button
            type="button"
            className={clsx(css.btn, css.btnPrimary)}
            disabled={sending || draft.trim().length === 0}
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
