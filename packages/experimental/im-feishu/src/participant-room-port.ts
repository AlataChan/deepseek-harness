/**
 * Read-only room port. A host-minted desktop connection (and bearer secret over TLS) is the only credential.
 * A person id, operator cookie, or session id is not part of this port.
 * @module @deepseek-ai/dsh-experimental-im-feishu/participant-room-port
 */
import { z } from 'zod'

/** Strict wire schema for one desktop pairing challenge returned by the Linux runtime. */
export const participantRoomChallengeSchema = z.object({
  connectionId: z.string().uuid(),
  code: z.string().min(1),
  expiresAt: z.string().datetime(),
  /** Present on remote TLS `begin`; retained by the Desktop Host credentials store and never sent to the browser. */
  connectionToken: z.string().min(1).optional(),
}).strict()

/** One desktop pairing challenge. The connection id is minted by the host. */
export type ParticipantRoomChallenge = z.infer<typeof participantRoomChallengeSchema>

/** One visible task choice returned in a participant room read. */
export const participantRoomTaskChoiceSchema = z.object({
  taskId: z.string().uuid(),
  title: z.string(),
  projectCode: z.string().min(1),
}).strict()

/** One board task projected from the Lead's Team session log. */
export const participantRoomBoardTaskSchema = z.object({
  id: z.string().min(1),
  subject: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  ownerName: z.string().min(1).optional(),
}).strict()

/** One thin interaction edge projected from the Lead's Team session log. */
export const participantRoomInteractionSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  kind: z.enum(['message', 'task-dep']),
}).strict()

/** One seat row shown in the participant room. */
export const participantRoomSeatSchema = z.object({
  name: z.string().min(1),
  provider: z.string().min(1).optional(),
  model: z.string().min(1),
  sessionId: z.string().min(1).nullable(),
  status: z.enum(['running', 'inactive', 'provisioning', 'failed', 'unprovisioned']).default('inactive'),
  description: z.string().optional(),
  result: z.object({
    outcome: z.enum(['completed', 'failed']),
    summary: z.string().optional(),
  }).strict().optional(),
}).strict()

/** Read-only view of one authorized IM standing-team task. */
export const participantRoomViewSchema = z.object({
  taskId: z.string().uuid(),
  title: z.string(),
  projectCode: z.string().min(1).optional(),
  snapshotVersion: z.string().min(1).optional(),
  state: z.string().min(1),
  queue: z.enum(['queued', 'running', 'done']).optional(),
  sendStatus: z.enum(['none', 'pending', 'sent', 'unknown', 'suppressed']).optional(),
  resultText: z.string().nullable(),
  lead: z.object({
    sessionId: z.string().min(1),
    provider: z.string().min(1).optional(),
    model: z.string().min(1),
    status: z.enum(['running', 'inactive', 'provisioning', 'failed']).default('inactive'),
  }).strict(),
  seats: z.array(participantRoomSeatSchema),
  boardTasks: z.array(participantRoomBoardTaskSchema).default([]),
  interactions: z.array(participantRoomInteractionSchema).default([]),
}).strict()

/** Strict wire schema for one participant room read. Denials carry no task body. */
export const participantRoomReadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ready'),
    tasks: z.array(participantRoomTaskChoiceSchema),
    view: participantRoomViewSchema,
  }).strict(),
  z.object({ kind: z.literal('empty') }).strict(),
  z.object({ kind: z.literal('revoked') }).strict(),
  z.object({ kind: z.literal('denied') }).strict(),
  z.object({ kind: z.literal('unpaired') }).strict(),
  z.object({ kind: z.literal('unconfigured') }).strict(),
])

/** One room read. `unpaired`, `revoked`, `denied`, `empty`, and `unconfigured` carry no task body. */
export type ParticipantRoomRead = z.infer<typeof participantRoomReadSchema>

/** Host implementation of the participant room. */
export interface ParticipantRoomPort {
  /**
   * Mint a connection and its single-use code.
   * @returns The connection id and the code the person sends from an allowed private chat.
   */
  begin(): Promise<ParticipantRoomChallenge>
  /**
   * Read the room for a connection the host already minted.
   * @param connectionId - Connection id returned by `begin`.
   * @param taskId - Optional task on that connection. Absent selects the newest visible task.
   * @returns The room read, or a denial with no task body.
   */
  read(connectionId: string, taskId?: string): Promise<ParticipantRoomRead>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present when this process owns the standing-team room. */
    imParticipantRoom?: ParticipantRoomPort
  }
}

/**
 * Accept only a port that can begin and read. Any other value is not a room.
 * @param value - Context service candidate.
 * @returns Whether the value is a participant room port.
 */
export function isParticipantRoomPort(value: unknown): value is ParticipantRoomPort {
  return typeof value === 'object' && value !== null
    && 'begin' in value && typeof value.begin === 'function'
    && 'read' in value && typeof value.read === 'function'
}
