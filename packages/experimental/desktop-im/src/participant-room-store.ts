/**
 * Serialized desktop persistence and TLS client management for the participant room.
 * Non-secret endpoint and pairing metadata live in `participant-room.json` (0o600);
 * the host-minted bearer secret lives only in the Desktop Host credential store.
 */
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  RemoteParticipantRoomClient,
  participantRoomEndpointUrlSchema,
  sha256FingerprintSchema,
  type ParticipantRoomPort,
  type ParticipantRoomRead,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'

/** Non-secret participant room connection status returned to the desktop UI. */
export interface ParticipantRoomStatus {
  readonly configured: boolean
  readonly endpointUrl: string | null
  readonly pairedConnectionId: string | null
  readonly selectedTaskId: string | null
}

/** Room read returned by DesktopIm; includes an active pairing prompt without exposing the bearer secret. */
export type DesktopParticipantRoomRead =
  | ParticipantRoomRead
  | {
    readonly kind: 'pairing'
    readonly connectionId: string
    readonly code: string
    readonly expiresAt: string
  }

/** Deployment-level TLS room settings from `DesktopIm.Config`. */
export interface ParticipantRoomDeploymentConfig {
  /** Clean `https://` endpoint URL of the Linux runtime participant room server; empty disables static remote config. */
  readonly endpointUrl: string
  /** Absolute filesystem path to the PEM CA or self-signed server certificate trusted for the room endpoint. */
  readonly caCertPath: string
  /** Optional 64-character lowercase SHA-256 hex fingerprint pinned against the room server leaf certificate. */
  readonly serverCertSha256: string
  /** Optional absolute filesystem path to the mTLS client certificate PEM presented to the room server. */
  readonly clientCertPath: string
  /** Optional absolute filesystem path to the mTLS client private key PEM paired with `clientCertPath`. */
  readonly clientKeyPath: string
  /** Request timeout in milliseconds for TLS participant room reads and pairing requests. */
  readonly timeoutMs: number
}

/** Validated runtime configuration input for `DesktopIm.configureParticipantRoom`. */
export const participantRoomEndpointInputSchema = z.object({
  endpointUrl: participantRoomEndpointUrlSchema,
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: sha256FingerprintSchema.optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
}).strict()

/** Input accepted by `DesktopIm.configureParticipantRoom`. */
export type ParticipantRoomEndpointInput = z.input<typeof participantRoomEndpointInputSchema>

/** Host credential and fallback-port callbacks supplied by `DesktopIm`. */
export interface ParticipantRoomStoreOwner {
  getToken(this: void): Promise<string | undefined>
  setToken(this: void, token: string): Promise<void>
  inProcessPort(this: void): ParticipantRoomPort | undefined
}

const storedParticipantRoomSchema = z.object({
  schemaVersion: z.literal(1),
  endpointUrl: participantRoomEndpointUrlSchema.optional(),
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: sha256FingerprintSchema.optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
  connectionId: z.string().uuid().optional(),
  pendingCode: z.string().min(1).optional(),
  pendingExpiresAt: z.string().datetime().optional(),
  selectedTaskId: z.string().uuid().optional(),
}).strict()

type StoredParticipantRoom = z.infer<typeof storedParticipantRoomSchema>

const uuidSchema = z.string().uuid()

/**
 * Serialized owner of desktop participant-room pairing state, selected task persistence,
 * and authenticated TLS 1.3 reads against the Linux runtime.
 */
export class ParticipantRoomStore {
  private state: StoredParticipantRoom = { schemaVersion: 1 }
  private client: RemoteParticipantRoomClient | undefined
  private deploymentClientCertPem: string | undefined
  private deploymentClientKeyPem: string | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private disposed = false

  /**
   * @param directory - Private desktop IM settings directory.
   * @param deployment - Optional static TLS room config from `DesktopIm.Config`.
   * @param owner - Credential storage and optional in-process room port.
   */
  constructor(
    private readonly directory: string,
    private readonly deployment: ParticipantRoomDeploymentConfig,
    private readonly owner: ParticipantRoomStoreOwner,
  ) {}

  /**
   * Load persisted participant-room metadata and initialize the TLS client when configured.
   * Corrupt storage or invalid static TLS settings fail loudly.
   * @returns Completion after restoration.
   */
  load(): Promise<void> {
    return this.mutate(async () => {
      await this.loadSaved()
      await this.applyDeploymentConfig()
      this.rebuildClient()
    })
  }

  /**
   * Save or replace the remote Linux runtime TLS endpoint and clear stale pairing state if it changed.
   * @param rawInput - Validated HTTPS endpoint and certificate pinning parameters.
   * @returns Updated non-secret status.
   */
  configure(rawInput: ParticipantRoomEndpointInput): Promise<ParticipantRoomStatus> {
    return this.mutate(async () => {
      const input = participantRoomEndpointInputSchema.parse(rawInput)
      const changed = this.state.endpointUrl !== input.endpointUrl
        || this.state.caCertPem !== input.caCertPem
        || this.state.serverCertSha256 !== input.serverCertSha256
      const next: StoredParticipantRoom = {
        schemaVersion: 1,
        endpointUrl: input.endpointUrl,
        ...(input.caCertPem !== undefined ? { caCertPem: input.caCertPem } : {}),
        ...(input.serverCertSha256 !== undefined ? { serverCertSha256: input.serverCertSha256 } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(!changed && this.state.connectionId !== undefined ? { connectionId: this.state.connectionId } : {}),
        ...(!changed && this.state.pendingCode !== undefined ? { pendingCode: this.state.pendingCode } : {}),
        ...(!changed && this.state.pendingExpiresAt !== undefined ? { pendingExpiresAt: this.state.pendingExpiresAt } : {}),
        ...(!changed && this.state.selectedTaskId !== undefined ? { selectedTaskId: this.state.selectedTaskId } : {}),
      }
      this.deploymentClientCertPem = undefined
      this.deploymentClientKeyPem = undefined
      this.state = next
      this.rebuildClient()
      await this.persist()
      return this.snapshotStatus()
    })
  }

  /**
   * Read non-secret connection status for the participant room.
   * @returns Configured endpoint and persisted non-secret identifiers.
   */
  status(): Promise<ParticipantRoomStatus> {
    return this.mutate(() => Promise.resolve(this.snapshotStatus()))
  }

  /**
   * Mint a fresh host-owned desktop connection and single-use DM confirmation code.
   * The bearer secret is stored only in Desktop Host credentials and never returned.
   * @returns Connection id and private-chat confirmation code.
   */
  begin(): Promise<{ readonly connectionId: string; readonly code: string; readonly expiresAt: string }> {
    return this.mutate(() => this.beginLocked())
  }

  /**
   * Read the participant room using the persisted host-minted connection or an explicit connection id.
   * Persists the selected task on successful reads so reopening the desktop restores the same task.
   * @param connectionId - Optional explicit connection id returned by `begin`.
   * @param taskId - Optional task id to switch to.
   * @returns Read-only room projection, pairing prompt, unconfigured notice, or denial with no body.
   */
  read(connectionId?: string, taskId?: string): Promise<DesktopParticipantRoomRead> {
    return this.mutate(async () => {
      if (connectionId !== undefined && !uuidSchema.safeParse(connectionId).success) {
        throw new Error('Desktop connection id is not valid')
      }
      if (taskId !== undefined && !uuidSchema.safeParse(taskId).success) {
        throw new Error('Task id is not valid')
      }
      if (this.client !== undefined) {
        return await this.readRemoteLocked(connectionId, taskId)
      }
      const port = this.owner.inProcessPort()
      if (port !== undefined) {
        return await this.readInProcessLocked(port, connectionId, taskId)
      }
      return { kind: 'unconfigured' }
    })
  }

  /**
   * Stop new mutations and wait for any in-flight persistence or TLS request to settle.
   * @returns Completion once serialized operations drain.
   */
  async close(): Promise<void> {
    this.disposed = true
    await this.tail.catch((_error: unknown) => {
      // Shutdown only awaits quiescence; individual callers already observed their own error.
    })
  }

  private async readRemoteLocked(connectionId?: string, taskId?: string): Promise<DesktopParticipantRoomRead> {
    const client = this.client
    if (!client) return { kind: 'unconfigured' }
    const activeConnectionId = connectionId ?? this.state.connectionId
    const token = await this.owner.getToken()
    if (activeConnectionId === undefined || token === undefined || token.trim() === '') {
      if (connectionId !== undefined) return { kind: 'unpaired' }
      const challenge = await this.beginLocked()
      return { kind: 'pairing', ...challenge }
    }
    if (connectionId !== undefined && this.state.connectionId !== undefined && connectionId !== this.state.connectionId) {
      return { kind: 'unpaired' }
    }
    const requestedTaskId = taskId ?? this.state.selectedTaskId
    const result = await client.read(activeConnectionId, token, requestedTaskId)
    return await this.reconcileReadResult(result, activeConnectionId, connectionId !== undefined, taskId)
  }

  private async readInProcessLocked(
    port: ParticipantRoomPort,
    connectionId?: string,
    taskId?: string,
  ): Promise<DesktopParticipantRoomRead> {
    const activeConnectionId = connectionId ?? this.state.connectionId
    if (activeConnectionId === undefined) {
      const challenge = await this.beginLocked()
      return { kind: 'pairing', ...challenge }
    }
    const requestedTaskId = taskId ?? this.state.selectedTaskId
    const result = await port.read(activeConnectionId, requestedTaskId)
    return await this.reconcileReadResult(result, activeConnectionId, connectionId !== undefined, taskId)
  }

  private async reconcileReadResult(
    result: ParticipantRoomRead,
    activeConnectionId: string,
    explicitConnection: boolean,
    explicitTaskId: string | undefined,
  ): Promise<DesktopParticipantRoomRead> {
    if (result.kind === 'ready') {
      const changed = this.state.pendingCode !== undefined
        || this.state.pendingExpiresAt !== undefined
        || this.state.selectedTaskId !== result.view.taskId
        || this.state.connectionId !== activeConnectionId
      if (changed) {
        this.state = {
          schemaVersion: 1,
          ...(this.state.endpointUrl !== undefined ? { endpointUrl: this.state.endpointUrl } : {}),
          ...(this.state.caCertPem !== undefined ? { caCertPem: this.state.caCertPem } : {}),
          ...(this.state.serverCertSha256 !== undefined ? { serverCertSha256: this.state.serverCertSha256 } : {}),
          ...(this.state.timeoutMs !== undefined ? { timeoutMs: this.state.timeoutMs } : {}),
          connectionId: activeConnectionId,
          selectedTaskId: result.view.taskId,
        }
        await this.persist()
      }
      return result
    }
    if (result.kind === 'revoked') {
      if (this.state.selectedTaskId !== undefined || this.state.pendingCode !== undefined || this.state.pendingExpiresAt !== undefined) {
        this.state = {
          schemaVersion: 1,
          ...(this.state.endpointUrl !== undefined ? { endpointUrl: this.state.endpointUrl } : {}),
          ...(this.state.caCertPem !== undefined ? { caCertPem: this.state.caCertPem } : {}),
          ...(this.state.serverCertSha256 !== undefined ? { serverCertSha256: this.state.serverCertSha256 } : {}),
          ...(this.state.timeoutMs !== undefined ? { timeoutMs: this.state.timeoutMs } : {}),
          ...(this.state.connectionId !== undefined ? { connectionId: this.state.connectionId } : {}),
        }
        await this.persist()
      }
      return result
    }
    if (result.kind === 'unpaired') {
      if (explicitConnection) return result
      const challenge = this.activePendingChallenge(activeConnectionId) ?? await this.beginLocked()
      return { kind: 'pairing', ...challenge }
    }
    if (result.kind === 'denied' && explicitTaskId === undefined && this.state.selectedTaskId !== undefined) {
      // Preserve explicit task-denial semantics; if a previously selected task is no longer accessible, report denied.
      return result
    }
    return result
  }

  private async beginLocked(): Promise<{ readonly connectionId: string; readonly code: string; readonly expiresAt: string }> {
    if (this.client !== undefined) {
      const challenge = await this.client.begin()
      await this.owner.setToken(challenge.connectionToken)
      this.state = {
        schemaVersion: 1,
        ...(this.state.endpointUrl !== undefined ? { endpointUrl: this.state.endpointUrl } : {}),
        ...(this.state.caCertPem !== undefined ? { caCertPem: this.state.caCertPem } : {}),
        ...(this.state.serverCertSha256 !== undefined ? { serverCertSha256: this.state.serverCertSha256 } : {}),
        ...(this.state.timeoutMs !== undefined ? { timeoutMs: this.state.timeoutMs } : {}),
        connectionId: challenge.connectionId,
        pendingCode: challenge.code,
        pendingExpiresAt: challenge.expiresAt,
      }
      await this.persist()
      return { connectionId: challenge.connectionId, code: challenge.code, expiresAt: challenge.expiresAt }
    }
    const port = this.owner.inProcessPort()
    if (port === undefined) throw new Error('Participant room is not connected')
    const challenge = await port.begin()
    this.state = {
      schemaVersion: 1,
      ...(this.state.endpointUrl !== undefined ? { endpointUrl: this.state.endpointUrl } : {}),
      ...(this.state.caCertPem !== undefined ? { caCertPem: this.state.caCertPem } : {}),
      ...(this.state.serverCertSha256 !== undefined ? { serverCertSha256: this.state.serverCertSha256 } : {}),
      ...(this.state.timeoutMs !== undefined ? { timeoutMs: this.state.timeoutMs } : {}),
      connectionId: challenge.connectionId,
      pendingCode: challenge.code,
      pendingExpiresAt: challenge.expiresAt,
    }
    await this.persist()
    return { connectionId: challenge.connectionId, code: challenge.code, expiresAt: challenge.expiresAt }
  }

  private activePendingChallenge(connectionId: string): { connectionId: string; code: string; expiresAt: string } | undefined {
    const { pendingCode, pendingExpiresAt } = this.state
    if (this.state.connectionId !== connectionId || !pendingCode || !pendingExpiresAt) return undefined
    const expiresAt = Date.parse(pendingExpiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return undefined
    return { connectionId, code: pendingCode, expiresAt: pendingExpiresAt }
  }

  private async loadSaved(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.file(), 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
      throw error
    }
    this.state = storedParticipantRoomSchema.parse(JSON.parse(text))
  }

  private async applyDeploymentConfig(): Promise<void> {
    const endpointUrl = this.deployment.endpointUrl.trim()
    if (endpointUrl === '') return
    const validEndpoint = participantRoomEndpointUrlSchema.parse(endpointUrl)
    const caCertPem = this.deployment.caCertPath.trim() !== ''
      ? await readPemFile(this.deployment.caCertPath.trim(), 'caCertPath')
      : undefined
    const serverCertSha256 = this.deployment.serverCertSha256.trim() !== ''
      ? sha256FingerprintSchema.parse(this.deployment.serverCertSha256.trim())
      : undefined
    const clientCertPath = this.deployment.clientCertPath.trim()
    const clientKeyPath = this.deployment.clientKeyPath.trim()
    if ((clientCertPath === '') !== (clientKeyPath === '')) {
      throw new Error('Participant room clientCertPath and clientKeyPath must be configured together')
    }
    this.deploymentClientCertPem = clientCertPath !== '' ? await readPemFile(clientCertPath, 'clientCertPath') : undefined
    this.deploymentClientKeyPem = clientKeyPath !== '' ? await readPemFile(clientKeyPath, 'clientKeyPath') : undefined
    const changed = this.state.endpointUrl !== undefined && (
      this.state.endpointUrl !== validEndpoint
      || (caCertPem !== undefined && this.state.caCertPem !== caCertPem)
      || (serverCertSha256 !== undefined && this.state.serverCertSha256 !== serverCertSha256)
    )
    this.state = {
      schemaVersion: 1,
      endpointUrl: validEndpoint,
      ...(caCertPem !== undefined ? { caCertPem } : {}),
      ...(serverCertSha256 !== undefined ? { serverCertSha256 } : {}),
      timeoutMs: this.deployment.timeoutMs,
      ...(!changed && this.state.connectionId !== undefined ? { connectionId: this.state.connectionId } : {}),
      ...(!changed && this.state.pendingCode !== undefined ? { pendingCode: this.state.pendingCode } : {}),
      ...(!changed && this.state.pendingExpiresAt !== undefined ? { pendingExpiresAt: this.state.pendingExpiresAt } : {}),
      ...(!changed && this.state.selectedTaskId !== undefined ? { selectedTaskId: this.state.selectedTaskId } : {}),
    }
    await this.persist()
  }

  private rebuildClient(): void {
    if (!this.state.endpointUrl) {
      this.client = undefined
      return
    }
    this.client = new RemoteParticipantRoomClient({
      endpointUrl: this.state.endpointUrl,
      ...(this.state.caCertPem !== undefined ? { caCertPem: this.state.caCertPem } : {}),
      ...(this.state.serverCertSha256 !== undefined ? { serverCertSha256: this.state.serverCertSha256 } : {}),
      ...(this.deploymentClientCertPem !== undefined && this.deploymentClientKeyPem !== undefined
        ? { clientCertPem: this.deploymentClientCertPem, clientKeyPem: this.deploymentClientKeyPem }
        : {}),
      ...(this.state.timeoutMs !== undefined ? { timeoutMs: this.state.timeoutMs } : {}),
    })
  }

  private snapshotStatus(): ParticipantRoomStatus {
    return {
      configured: this.client !== undefined || this.owner.inProcessPort() !== undefined,
      endpointUrl: this.state.endpointUrl ?? null,
      pairedConnectionId: this.state.connectionId ?? null,
      selectedTaskId: this.state.selectedTaskId ?? null,
    }
  }

  private file(): string {
    return join(this.directory, 'participant-room.json')
  }

  private async persist(): Promise<void> {
    await writeFileAtomic(this.file(), `${JSON.stringify(this.state)}\n`, { mode: 0o600, dirMode: 0o700 })
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Desktop IM is closed'))
    const next = this.tail.then(
      () => (this.disposed ? Promise.reject(new Error('Desktop IM is closed')) : work()),
      () => (this.disposed ? Promise.reject(new Error('Desktop IM is closed')) : work()),
    )
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }
}

async function readPemFile(path: string, field: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`Participant room ${field} must be an absolute path`)
  const text = (await readFile(path, 'utf8')).trim()
  if (text === '') throw new Error(`Participant room ${field} file is empty`)
  return text
}
