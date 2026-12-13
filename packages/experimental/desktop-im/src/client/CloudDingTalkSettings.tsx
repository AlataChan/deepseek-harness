/** Desktop administrator controls for Linux DingTalk private messages. */
import { useState } from 'react'
import type { ImSnapshot } from '../types.ts'
import type { ImLocaleKey } from './locales.ts'
import type {
  CloudDingTalkStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
  SavedLinuxConnection,
} from './native-broker.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

const fields = [
  ['clientId', 'cloudDingTalkClientId'],
  ['corpId', 'cloudDingTalkCorpId'],
  ['senderId', 'cloudDingTalkSenderId'],
  ['conversationId', 'cloudDingTalkConversationId'],
] as const

const initial = { clientId: '', corpId: '', senderId: '', conversationId: '' }

function failureKey(error: unknown): ImLocaleKey {
  const code = error instanceof Error ? error.message : String(error)
  if (code.includes('ADMIN_CONFIRMATION_CANCELLED')) return 'cloudDingTalkCancelled'
  if (code.includes('ADMIN_SESSION_REQUIRED')) return 'cloudDingTalkVerifyAdmin'
  if (code.includes('restored_previous_configuration')) return 'cloudDingTalkRestored'
  if (code.includes('version_mismatch')) return 'cloudDingTalkUpdateRequired'
  if (code.includes('invalid_credentials')) return 'cloudDingTalkInvalid'
  if (code.includes('listener_ownership_conflict')) return 'cloudDingTalkLocalConflict'
  if (code.includes('ssh_privilege_unavailable')) return 'cloudDingTalkSshPrivilege'
  if (code.includes('uncertain_apply')) return 'cloudDingTalkUncertain'
  return 'cloudDingTalkFailed'
}

/**
 * Present a private-chat binding and authorize native configuration on the saved Linux server.
 * @param props - Connection, administrator verification, local listener state, and locale.
 * @returns Cloud DingTalk configuration and connection status.
 */
export function CloudDingTalkSettings({
  connection, broker, available, busy, localDingTalk, ensureAdminSession, onOpenServerUpdate, t,
}: {
  connection: SavedLinuxConnection
  broker: NativeAdminBrokerClient
  available: boolean
  busy: boolean
  localDingTalk?: ImSnapshot | undefined
  ensureAdminSession: () => Promise<RedactedAdminSessionClient | null>
  onOpenServerUpdate: () => void
  t: Translate
}) {
  const [binding, setBinding] = useState(initial)
  const [working, setWorking] = useState(false)
  const [result, setResult] = useState<CloudDingTalkStatusClient | null>(null)
  const [errorKey, setErrorKey] = useState<ImLocaleKey | null>(null)
  const clientId = binding.clientId.trim()
  const localConfig = localDingTalk?.config
  const localPairing = localDingTalk?.pairing
  const localOwnsApp = clientId !== '' && (
    (localConfig?.appId === clientId && (localDingTalk?.enabled === true || localDingTalk?.phase === 'connecting' || localDingTalk?.phase === 'connected'))
    || (localPairing?.appId === clientId && (localPairing.status === 'listening' || localPairing.status === 'matched'))
  )
  const disabled = !available || busy || working

  const execute = async (action: 'test' | 'configure') => {
    setWorking(true)
    setErrorKey(null)
    try {
      const session = await ensureAdminSession()
      if (!session) {
        setErrorKey('cloudDingTalkVerifyAdmin')
        return
      }
      const receipt = await broker.cloudDingTalk(action === 'test'
        ? { action, connection }
        : {
          action, connection, clientId, corpId: binding.corpId.trim(),
          senderId: binding.senderId.trim(), conversationId: binding.conversationId.trim(),
        })
      setResult(receipt)
      if (receipt.clientId && receipt.corpId && receipt.senderId && receipt.conversationId) {
        setBinding({
          clientId: receipt.clientId, corpId: receipt.corpId, senderId: receipt.senderId,
          conversationId: receipt.conversationId,
        })
      }
    } catch (error) {
      setErrorKey(failureKey(error))
    } finally {
      setWorking(false)
    }
  }

  const statusKey = result?.listenerState === 'active'
    ? 'cloudDingTalkReady'
    : result?.configured ? 'cloudDingTalkStopped' : 'cloudDingTalkNotConfigured'
  return (
    <section className={css.panel} data-testid="cloud-dingtalk-admin-section">
      <h4>{t('cloudDingTalkHeading')}</h4>
      <p className={css.hint}>{t('cloudDingTalkIntro')}</p>
      <div className={css.fields}>
        {fields.map(([field, label]) => (
          <label key={field} className={css.field}>
            <span>{t(label)}</span>
            <input
              value={binding[field]}
              disabled={working}
              onChange={(event) => {
                const value = event.target.value
                setBinding(current => ({ ...current, [field]: value }))
              }}
            />
          </label>
        ))}
      </div>
      <div className={css.actions}>
        {localConfig && (
          <button type="button" disabled={working} onClick={() => {
            setBinding({
              clientId: localConfig.appId, corpId: localConfig.tenantId,
              senderId: localConfig.senderId, conversationId: localConfig.chatId,
            })
          }}>
            {t('cloudDingTalkCopyLocal')}
          </button>
        )}
        <button
          type="button"
          disabled={disabled || localOwnsApp || Object.values(binding).some(value => value.trim() === '')}
          onClick={() => void execute('configure')}
        >
          {t('cloudDingTalkConfigure')}
        </button>
        <button type="button" disabled={disabled} onClick={() => void execute('test')}>
          {t('cloudDingTalkTest')}
        </button>
      </div>
      {!available && <p className={css.hint}>{t('cloudDingTalkVerifyAdmin')}</p>}
      {localOwnsApp && <p className={css.warningBox} role="status">{t('cloudDingTalkLocalConflict')}</p>}
      {result && <p role="status">{t(statusKey)}</p>}
      {errorKey && <div role="alert">
        <p>{t(errorKey)}</p>
        {errorKey === 'cloudDingTalkUpdateRequired' && (
          <button type="button" onClick={onOpenServerUpdate}>{t('cloudFeishuErrOpenUpdateBtn')}</button>
        )}
      </div>}
    </section>
  )
}
