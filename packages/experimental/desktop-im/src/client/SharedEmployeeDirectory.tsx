/** Organization employee discovery, publication administration and private Linux conversations. */
import { useEffect, useRef, useState } from 'react'
import type { z } from 'zod'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CloudOrgConnectionSummary, CloudPublicationRequestSubmitInput } from '../cloud-publish-schema.ts'
import type { sharedEmployeeCatalogSchema, sharedEmployeeChatsSchema, sharedEmployeeChatSchema, sharedEmployeePublishResultSchema } from '../shared-employee-schema.ts'
import type { NativeAdminBrokerClient } from './native-broker.ts'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ImLocaleKey, NS } from './locales.ts'
import css from './ImSettings.module.css'

type Catalog = z.infer<typeof sharedEmployeeCatalogSchema>
type Employee = Catalog['employees'][number]
type Chat = z.infer<typeof sharedEmployeeChatSchema>
type Chats = z.infer<typeof sharedEmployeeChatsSchema>
type Translation = (key: ImLocaleKey) => string

const errorLabels: Readonly<Record<string, ImLocaleKey>> = {
  SHARED_EMPLOYEE_UNAVAILABLE: 'sharedUnavailable',
  DIRECT_PUBLISH_DISABLED: 'sharedPolicyDisabled',
  CHAT_NOT_FOUND: 'sharedChatMissing',
  CHAT_BUSY: 'sharedChatBusy',
  CHAT_CONTEXT_LIMIT: 'sharedChatContextLimit',
  CHAT_ATTACHMENT_INVALID: 'sharedChatAttachment',
  CHAT_INTERRUPTED: 'sharedChatInterrupted',
  CHAT_MODEL_UNAVAILABLE: 'sharedChatModel',
  CHAT_MODEL_FAILED: 'sharedChatModel',
}

/** Localized server rejection of an organization employee operation. */
export class SharedEmployeeActionError extends Error {
  private constructor(readonly code: string, message: string) { super(message) }

  /**
   * @param code - Linux operation error code.
   * @param t - Desktop locale.
   * @returns The localized rejection if this UI recognizes the code.
   */
  static from(code: unknown, t: Translation) {
    if (typeof code !== 'string' || !Object.hasOwn(errorLabels, code)) return null
    const label = errorLabels[code]
    return label ? new SharedEmployeeActionError(code, t(label)) : null
  }
}

/** Typed device-authenticated operations for the shared employee directory. */
export interface SharedEmployeeActions {
  list(signal?: AbortSignal): Promise<Catalog>
  publish(
    input: CloudPublicationRequestSubmitInput & { expectedManifestDigest: string },
  ): Promise<z.infer<typeof sharedEmployeePublishResultSchema>>
  chats(employeeId: string): Promise<Chats>
  read(input: { employeeId: string; conversationId: string }): Promise<Chat>
  send(input: { employeeId: string; conversationId?: string; requestId: string; text: string }): Promise<Chat>
}

interface DirectoryProps {
  getOrgStatus: (signal?: AbortSignal) => Promise<CloudOrgConnectionSummary>
  shared: SharedEmployeeActions
  broker: NativeAdminBrokerClient
  t: Translation
}

function messageFrom(error: unknown, t: Translation) {
  return error instanceof Error ? error.message : t('cloudActionError')
}

function Conversations({ employee, shared, t }: { employee: Employee; shared: SharedEmployeeActions; t: Translation }) {
  const [threads, setThreads] = useState<Chats['conversations']>([])
  const [chat, setChat] = useState<Chat | null>(null)
  const [text, setText] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const retry = useRef<{ text: string; requestId: string; conversationId?: string } | null>(null)
  const generation = useRef(0)
  const locked = useRef(false)
  const historyGeneration = useRef(0)

  const refresh = async () => {
    const current = ++historyGeneration.current
    try {
      const result = await shared.chats(employee.employeeId)
      if (current === historyGeneration.current) setThreads(result.conversations)
    } catch (reason) {
      if (current === historyGeneration.current) setError(messageFrom(reason, t))
    }
  }

  useEffect(() => {
    void refresh()
    return () => { generation.current++; historyGeneration.current++ }
  }, [employee.employeeId, shared])

  const choose = async (conversationId?: string) => {
    if (locked.current) return
    const current = ++generation.current
    setError('')
    setPending(Boolean(conversationId))
    try {
      const next = conversationId ? await shared.read({ employeeId: employee.employeeId, conversationId }) : null
      if (current !== generation.current) return
      setChat(next)
      setText('')
      retry.current = null
    } catch (reason) {
      if (current === generation.current) setError(messageFrom(reason, t))
    } finally {
      if (current === generation.current) setPending(false)
    }
  }
  const send = async () => {
    const question = text.trim()
    if (!question || pending || locked.current) return
    locked.current = true
    const current = ++generation.current
    const conversationId = chat?.conversationId
    if (!retry.current || retry.current.text !== question || retry.current.conversationId !== conversationId) {
      retry.current = { requestId: randomUUID(), text: question, ...(conversationId ? { conversationId } : {}) }
    }
    setError('')
    setPending(true)
    try {
      const result = await shared.send({ employeeId: employee.employeeId, ...retry.current })
      if (current !== generation.current) return
      setChat(result)
      setText('')
      retry.current = null
      await refresh()
    } catch (reason) {
      if (current === generation.current) {
        if (reason instanceof SharedEmployeeActionError && reason.code === 'CHAT_INTERRUPTED') {
          retry.current = null
        }
        setError(messageFrom(reason, t))
      }
    } finally {
      locked.current = false
      if (current === generation.current) setPending(false)
    }
  }
  return <div className={css.section}>
    <h3>{employee.name}</h3>
    {threads.length > 0 && <label className={css.field}>{t('sharedChats')}
      <select disabled={pending} value={chat?.conversationId ?? ''} onChange={(e) => { void choose(e.target.value) }}>
        <option value="">{t('sharedNewChat')}</option>
        {threads.map(thread => <option value={thread.conversationId} key={thread.conversationId}>{thread.title}</option>)}
      </select>
    </label>}
    {chat && <div className={css.messages} role="log">{chat.messages.map((message, index) =>
      <div className={css.notice} key={index}><strong>{message.role === 'user' ? t('sharedYou') : employee.name}</strong>
        <div className={css.messageBody}>{message.text}</div></div>)}</div>}
    <form className={css.fields} onSubmit={(e) => { e.preventDefault(); void send() }}>
      <label className={css.full}>{t('sharedQuestion')}
        <textarea value={text} disabled={pending} rows={3} onChange={event => setText(event.target.value)} />
      </label>
      <div className={css.actions}><button type="submit" disabled={pending || !text.trim()}>{t('sharedSend')}</button></div>
    </form>
    {pending && locked.current && <p role="status">{t('sharedReplying')}</p>}
    {error && <div role="alert">{error}</div>}
  </div>
}

function Directory({ getOrgStatus, shared, broker, t }: DirectoryProps) {
  const [org, setOrg] = useState<CloudOrgConnectionSummary | null>(null)
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [selected, setSelected] = useState<Employee | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setBusy(true)
    setError('')
    setCatalog(null)
    setSelected(null)
    void (async () => {
      const status = await getOrgStatus(controller.signal)
      if (controller.signal.aborted) return
      setOrg(status)
      if (!status.connected) return
      const result = await shared.list(controller.signal)
      if (!controller.signal.aborted) setCatalog(result)
    })().catch((reason) => { if (!controller.signal.aborted) setError(messageFrom(reason, t)) })
      .finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [getOrgStatus, shared, reload, t])

  const administer = async (employee?: Employee) => {
    if (busy || !catalog || !org?.connected || org.role !== 'admin' || !org.tenantId || !org.endpointUrl) return
    setBusy(true)
    setError('')
    try {
      let session = await broker.sessionStatus(org.tenantId)
      const sessionValid = session !== null
        && Date.parse(session.expiresAt) > Date.now()
        && session.memberId === org.memberId
        && session.deviceId === org.deviceId
        && session.tenantId === org.tenantId
        && session.endpointUrl === org.endpointUrl
      if (!sessionValid) {
        if (org.nativeAdminDevice && org.serverCertSha256) {
          const resumed = await broker.resumeSavedLinux({
            tenantId: org.tenantId,
            endpointUrl: org.endpointUrl,
            serverCertSha256: org.serverCertSha256,
          })
          session = resumed.session
        } else {
          throw new Error(t('sharedAdminVerify'))
        }
      }
      if (!session) throw new Error(t('sharedAdminVerify'))
      const enabled = !catalog.directPublishEnabled
      let result: Awaited<ReturnType<NativeAdminBrokerClient['privilegedRequest']>>
      try {
        result = await broker.privilegedRequest({
          tenantId: session.tenantId, endpointUrl: session.endpointUrl,
          caCertPem: org.caCertPem ?? undefined, serverCertSha256: org.serverCertSha256 ?? undefined,
          path: employee ? '/v1/org/employees/unpublish' : '/v1/org/employees/policy',
          body: employee ? { employeeId: employee.employeeId, revisionId: employee.revisionId } : { enabled },
          confirmation: {
            action: employee ? 'unpublish_employee' : enabled ? 'enable_direct_publish' : 'disable_direct_publish',
            organizationName: session.organizationName,
            audienceSummary: employee ? employee.name : t(enabled ? 'sharedPolicyEnabled' : 'sharedPolicyDisabled'),
            ...(employee ? { requestId: employee.employeeId, candidateRevisionId: employee.revisionId } : {}),
          },
        })
      } catch (transportErr) {
        const msg = transportErr instanceof Error ? transportErr.message : String(transportErr)
        if (msg.includes('ADMIN_CONFIRMATION_CANCELLED') || msg.includes('ADMIN_SESSION_REQUIRED')) {
          throw transportErr
        }
        // Reconcile server state before allowing retry on unknown write outcome.
        const reconciled = await shared.list().catch(() => null)
        if (reconciled) {
          setCatalog(reconciled)
          setError(t('cloudWriteUncertainReconciled'))
          return
        }
        throw transportErr
      }
      if (result.statusCode === 401 || result.statusCode === 403) throw new Error(t('sharedAdminVerify'))
      if (result.statusCode !== 200) throw new Error(t('cloudActionError'))
      setReload(n => n + 1)
    } catch (reason) {
      setError(messageFrom(reason, t))
    } finally {
      setBusy(false)
    }
  }
  if (selected) return <div className={css.section}>
    <div className={css.actions}><button onClick={() => setSelected(null)}>{t('sharedBack')}</button></div>
    <Conversations key={selected.employeeId} employee={selected} shared={shared} t={t} />
  </div>
  return <div className={css.section}>
    {busy && !catalog && <div className={css.spinner} role="progressbar" aria-label={t('sharedDirectory')} />}
    {org && !org.connected && <p>{t('sharedJoin')}</p>}
    {catalog && <>
      {org?.role === 'admin' && <div className={css.panel}>
        <p>{t(catalog.directPublishEnabled ? 'sharedPolicyEnabled' : 'sharedPolicyDisabled')}</p>
        <div className={css.actions}><button disabled={busy} onClick={() => { void administer() }}>{t(catalog.directPublishEnabled ? 'sharedPolicyOff' : 'sharedPolicyOn')}</button></div>
      </div>}
      {catalog.employees.length === 0 && <p>{t('sharedEmpty')}</p>}
      {catalog.employees.map(employee => <section className={css.card} key={employee.employeeId}>
        <h3>{employee.name}</h3>
        <p>{t('sharedOwner')} · {employee.ownerMemberId}</p>
        <div className={css.actions}>
          <button disabled={busy} onClick={() => setSelected(employee)}>{t('sharedStart')}</button>
          {org?.role === 'admin' && <button disabled={busy} onClick={() => { void administer(employee) }}>{t('sharedUnpublish')}</button>}
        </div>
      </section>)}
    </>}
    {error && <div role="alert">{error}</div>}
    <div className={css.actions}><button disabled={busy} onClick={() => setReload(n => n + 1)}>{t('sharedRefresh')}</button></div>
  </div>
}

/**
 * Render the shared directory entry in the AI employee page.
 * @param props - Organization device actions, isolated administrator broker and localized labels.
 * @returns Directory launcher and member conversation dialog.
 */
export function SharedEmployeeDirectoryEntry(props: Omit<DirectoryProps, 't'> & PropsLocale<typeof NS>) {
  const [open, setOpen] = useState(false)
  return <>
    <Button type="button" variant="outline" onClick={() => setOpen(true)}>{props.t('sharedDirectory')}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={props.t('sharedDirectory')} closeLabel={props.t('sharedClose')}>
      {open && <Directory {...props} />}
    </Modal>
  </>
}
