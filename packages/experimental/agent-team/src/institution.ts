/** Institution-squad catalog: three standing 编制 rows and their Lead Session bindings. */

import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve as resolvePath } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {
  Agent,
} from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { z } from 'zod'
import { TeamError } from './error.ts'
import type {
  InstitutionSeatRouteMode,
  InstitutionSeatView,
  InstitutionSquadId,
  InstitutionSquadRosterMember,
  InstitutionSquadView,
  OpenInstitutionSquadResult,
  TeamProfileAppearance,
  TeamRouteInfo,
  UpdateInstitutionSeatRequest,
} from './types.ts'

/** Product-constant squad slugs. */
export const INSTITUTION_SQUAD_IDS = ['document', 'case', 'comms'] as const

/** One baked-in seat. */
export interface InstitutionSeatDefinition {
  readonly name: string
  readonly title: string
  readonly titleEn: string
  readonly duty: string
}

/** One baked-in institution squad. */
export interface InstitutionSquadDefinition {
  readonly id: InstitutionSquadId
  readonly displayName: string
  readonly displayNameEn: string
  readonly seats: readonly InstitutionSeatDefinition[]
}

/** Standing 编制. Names are lower-kebab; titles are the Chinese role labels. */
export const INSTITUTION_SQUADS: readonly InstitutionSquadDefinition[] = [
  {
    id: 'document',
    displayName: '文书组',
    displayNameEn: 'Document squad',
    seats: [
      { name: 'archivist', title: '资料员', titleEn: 'Archivist', duty: '只收材料、建索引、列缺失项，不编数据' },
      { name: 'drafter', title: '文书员', titleEn: 'Drafter', duty: '按模板出结构完整初稿；无来源章节只写「缺失项清单」' },
      {
        name: 'metric-checker',
        title: '指标核对员',
        titleEn: 'Metric checker',
        duty: '对照原始表核数字/单位/目标达成，出差异清单',
      },
      { name: 'reviewer', title: '审核员', titleEn: 'Reviewer', duty: '查对外承诺、财务敏感、口径风险；不替机构提交资方' },
    ],
  },
  {
    id: 'case',
    displayName: '案例组',
    displayNameEn: 'Case squad',
    seats: [
      { name: 'notetaker', title: '记录整理员', titleEn: 'Notetaker', duty: '忠实整理现场/访谈笔记，不润色事实' },
      { name: 'redactor', title: '脱敏员', titleEn: 'Redactor', duty: '去姓名手机身份证，地址不超过区县' },
      {
        name: 'case-writer',
        title: '案例萃取员',
        titleEn: 'Case writer',
        duty: '做成标准案例卡（背景-行动-结果-手法）',
      },
      { name: 'librarian', title: '入库审核员', titleEn: 'Librarian', duty: '五分类归档并更新索引，缺字段标待补' },
    ],
  },
  {
    id: 'comms',
    displayName: '传播部',
    displayNameEn: 'Comms squad',
    seats: [
      { name: 'sourcer', title: '资料员', titleEn: 'Sourcer', duty: '汇素材与口径边界（含脱敏要求）' },
      { name: 'outliner', title: '结构员', titleEn: 'Outliner', duty: '定标题/提纲/段落结构' },
      { name: 'copywriter', title: '写作员', titleEn: 'Copywriter', duty: '出「说人话」初稿，不编成效数字' },
      {
        name: 'compliance-reviewer',
        title: '审核员',
        titleEn: 'Compliance reviewer',
        duty: '发布前审校敏感信息与过度承诺；不代发微信/平台',
      },
    ],
  },
]

const seatBindingSchema = z.object({
  mode: z.enum(['fixed', 'follow_coordinator']).optional(),
  provider: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(200).optional(),
  reasoningEffort: z.string().min(1).max(200).optional(),
})

/** One validated per-seat route binding persisted in the institution catalog. */
export type InstitutionSeatBinding = z.infer<typeof seatBindingSchema>

const catalogSchema = z.object({
  version: z.literal(1),
  taskSquads: z.record(z.string().min(1), z.enum(INSTITUTION_SQUAD_IDS)).optional(),
  taskSeats: z.record(z.string().min(1), z.record(z.string(), seatBindingSchema)).optional(),
  leads: z
    .object({
      document: z.string().min(1).optional(),
      case: z.string().min(1).optional(),
      comms: z.string().min(1).optional(),
    })
    .default({}),
  seats: z
    .object({
      document: z.record(z.string(), seatBindingSchema).optional(),
      case: z.record(z.string(), seatBindingSchema).optional(),
      comms: z.record(z.string(), seatBindingSchema).optional(),
    })
    .default({}),
})

/** On-disk catalog after validation. */
export type InstitutionCatalogFile = z.infer<typeof catalogSchema>

/**
 * Freeze every seat's effective routing policy for one task session so later template
 * edits and Host restarts cannot silently flip fixed and follow-coordinator seats.
 * @param squad - target institution squad definition.
 * @param bindings - merged catalog and adopted-governance seat bindings at task start.
 * @returns complete per-seat binding map keyed by seat name.
 */
export function resolveTaskSeatBindings(
  squad: InstitutionSquadDefinition,
  bindings: Readonly<Record<string, InstitutionSeatBinding | undefined>>,
): Record<string, InstitutionSeatBinding> {
  const resolved: Record<string, InstitutionSeatBinding> = {}
  for (const seat of squad.seats) {
    const binding = bindings[seat.name]
    if (
      binding === undefined
      || binding.mode === 'follow_coordinator'
      || (binding.provider === undefined && binding.model === undefined)
    ) {
      resolved[seat.name] = { mode: 'follow_coordinator' }
      continue
    }
    resolved[seat.name] = {
      mode: 'fixed',
      ...(binding.provider === undefined ? {} : { provider: binding.provider }),
      ...(binding.model === undefined ? {} : { model: binding.model }),
      ...(binding.reasoningEffort === undefined ? {} : { reasoningEffort: binding.reasoningEffort }),
    }
  }
  return resolved
}

const EMPTY_CATALOG: InstitutionCatalogFile = { version: 1, leads: {}, seats: {} }

/**
 * Resolve the catalog path, using `$DSH_HOME/institution-squads.json` when unset.
 * @param configured - optional absolute or home-relative path from Config.
 * @returns the path the catalog reads and writes.
 */
export function resolveInstitutionCatalogPath(configured?: string): string {
  const trimmed = configured?.trim() ?? ''
  return trimmed === '' ? dshHomePath('institution-squads.json') : trimmed
}

/**
 * Return the baked-in squad, or throw when the slug is not one of the three.
 * @param id - candidate squad slug.
 * @returns the definition.
 */
export function requireInstitutionSquad(id: string): InstitutionSquadDefinition {
  const squad = INSTITUTION_SQUADS.find(row => row.id === id)
  if (squad === undefined) {
    throw new TeamError(`unknown institution squad "${id}"`, 'TEAM_INSTITUTION_SQUAD_UNKNOWN')
  }
  return squad
}

/**
 * Return the baked-in seat, or throw when the name is not on that squad.
 * @param squad - resolved squad.
 * @param name - candidate teammate name.
 * @returns the seat definition.
 */
export function requireInstitutionSeat(squad: InstitutionSquadDefinition, name: string): InstitutionSeatDefinition {
  const seat = squad.seats.find(row => row.name === name)
  if (seat === undefined) {
    throw new TeamError(`unknown institution seat "${name}" on squad "${squad.id}"`, 'TEAM_INSTITUTION_SEAT_UNKNOWN')
  }
  return seat
}

/**
 * Standing first prompt for a provisioned seat. It does not assign a topic.
 * Desktop teammates reply and think in Chinese; machine `name` stays kebab-case.
 * @param squad - parent squad.
 * @param seat - seat being spawned.
 * @returns one model-visible text block.
 */
export function standingSeatPrompt(squad: InstitutionSquadDefinition, seat: InstitutionSeatDefinition): string {
  return (
    `你是机构小队「${squad.displayName}」的常驻队友，机器名 ${seat.name}，职务「${seat.title}」。` +
    `职责：${seat.duty}。跨话题保持这个角色和已有上下文。等主控派活再开工。` +
    '不要编造事实、数字或成效。不要再拉新的队友。回复和思考过程一律用中文。' +
    '不要向用户追问本工种的文件路径；材料由用户贴进主会话。'
  )
}

/**
 * Standing first briefing for the Lead of a provisioned squad.
 * @param squad - bound squad.
 * @returns one model-visible text block.
 */
export function standingLeadPrompt(squad: InstitutionSquadDefinition): string {
  const seats = squad.seats.map(seat => `${seat.name}（${seat.title}）：${seat.duty}`).join('；')
  const order = squad.seats.map(seat => seat.name).join('→')
  return (
    `你是机构小队「${squad.displayName}」的主控。编制座位：${seats}。` +
    `按 ${order} 建共享任务依赖并分派，你收口不写终稿。` +
    '等用户把材料贴进本会话再开工。不要向用户追问每个工种的文件路径。' +
    '回复和思考过程一律用中文。数字与事实只来自材料。'
  )
}

/**
 * File-backed institution catalog. Writes are serialized on one instance.
 */
export class InstitutionCatalog {
  private writeChain: Promise<void> = Promise.resolve()

  /**
   * @param path - catalog JSON path.
   */
  constructor(private readonly path: string) {}

  /**
   * Read the catalog, or an empty v1 document when the file is absent.
   * @returns the validated catalog.
   */
  async read(): Promise<InstitutionCatalogFile> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_CATALOG
      throw error
    }
    return parseCatalog(raw, this.path)
  }

  /**
   * Apply one mutation and persist the next catalog.
   * @param mutate - synchronous editor over the current file.
   * @returns the written catalog.
   */
  async update(mutate: (current: InstitutionCatalogFile) => InstitutionCatalogFile): Promise<InstitutionCatalogFile> {
    const run = this.writeChain.then(async () => {
      const next = mutate(await this.read())
      await persistCatalog(this.path, next)
      return next
    })
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    return await run
  }

  /**
   * Run an asynchronous transaction over the catalog within the serialized write chain.
   * If `outcome.next` is provided, persists the next catalog state.
   * @param action - async callback receiving the current catalog file.
   * @returns the outcome result.
   */
  async transact<T>(
    action: (
      current: InstitutionCatalogFile,
    ) => Promise<{ next?: InstitutionCatalogFile; result: T }> | { next?: InstitutionCatalogFile; result: T },
  ): Promise<T> {
    const run = this.writeChain.then(async () => {
      const current = await this.read()
      const outcome = await action(current)
      if (outcome.next !== undefined) {
        await persistCatalog(this.path, outcome.next)
      }
      return outcome.result
    })
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    return await run
  }
}

/** Host-supplied live, persisted, and governance details merged into an {@link InstitutionSquadView}. */
export interface ProjectInstitutionSquadContext {
  readonly nextRoutes?: Readonly<Record<string, TeamRouteInfo | undefined>>
  readonly actualRoutes?: Readonly<Record<string, TeamRouteInfo | undefined>>
  readonly catalogRoutes?: Readonly<Record<string, TeamRouteInfo | undefined>>
  readonly seatModes?: Readonly<Record<string, InstitutionSeatRouteMode | undefined>>
  readonly adoptedTeamId?: string
  readonly adoptionStatus?: 'active' | 'repair_needed' | 'superseded'
  readonly boundWorkspacePath?: string
  readonly boundWorkspaceTitle?: string
  readonly workspaceAllowed?: boolean
  readonly repairReasons?: readonly string[]
  /** Authoritative workspace-scoped active roster in live/adopted order. */
  readonly activeRoster?: readonly InstitutionSquadRosterMember[]
  /** Retired or historical session IDs excluded from active roster derivation. */
  readonly inactiveMemberIds?: readonly string[]
  /** Authoritative active runtime instance per non-retired adopted teammate seat (`undefined` when unprovisioned). */
  readonly activeInstanceBySeatName?: Readonly<Record<string, string | undefined>>
  /** Seat names whose adopted seat is retired (no active seat shares that name). */
  readonly retiredSeatNames?: readonly string[]
  /** Coordinator profile appearance resolved by governance when authorized. */
  readonly leadAppearance?: TeamProfileAppearance
  /** Active seat profile appearances by seat name resolved by governance when authorized. */
  readonly seatAppearances?: Readonly<Record<string, TeamProfileAppearance | undefined>>
}

/** Governance delegate registered by assistant-registry when mounted alongside agent-team. */
export interface InstitutionGovernanceProvider {
  createTaskSession?(workspaceId: string | undefined, sourceSessionId?: SessionId): Promise<Agent>
  taskSeatBindings?(squadId: InstitutionSquadId): Promise<InstitutionCatalogFile['seats'][InstitutionSquadId]>
  resolveMemberRoute?(sessionId: SessionId, role: 'lead' | 'teammate', root: Agent): {
    readonly nextRoute?: TeamRouteInfo
    readonly appearance?: TeamProfileAppearance
  } | undefined
  projectSquad?(squadId: InstitutionSquadId, workspaceId?: string): Promise<ProjectInstitutionSquadContext | undefined>
  authorizeEnsure?(caller: Agent, squadId: InstitutionSquadId, workspaceId?: string, workspacePath?: string): Promise<void>
  authorizeOpen?(squadId: InstitutionSquadId, workspaceId?: string): Promise<OpenInstitutionSquadResult>
  authorizeSeatUpdate?(request: UpdateInstitutionSeatRequest): Promise<void>
}

/**
 * Canonicalize a workspace path via realpath with resolved-path fallback.
 * @param raw - raw directory path.
 * @returns canonicalized path string.
 */
export async function canonicalWorkspacePath(raw: string): Promise<string> {
  const resolved = resolvePath(raw)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

/**
 * Project one squad for the Client, overlaying catalog bindings and optional host-resolved state.
 * Never mixes a catalog provider with a different live/effective model.
 * @param squad - baked-in definition.
 * @param file - current catalog.
 * @param context - optional host-resolved routes, modes, workspace, and adoption metadata.
 * @returns the Client row.
 */
export function projectInstitutionSquad(
  squad: InstitutionSquadDefinition,
  file: InstitutionCatalogFile,
  context: ProjectInstitutionSquadContext = {},
): InstitutionSquadView {
  const lead = file.leads[squad.id]
  const bindings = file.seats[squad.id] ?? {}
  const seats: InstitutionSeatView[] = squad.seats.map((seat) => {
    const binding = bindings[seat.name]
    const savedCatalogRoute: TeamRouteInfo | undefined =
      binding?.provider !== undefined && binding.model !== undefined
        ? {
          provider: binding.provider,
          model: binding.model,
          ...(binding.reasoningEffort === undefined ? {} : { reasoningEffort: binding.reasoningEffort }),
          source: 'catalog',
        }
        : undefined
    const catalogRoute = context.catalogRoutes?.[seat.name] ?? savedCatalogRoute
    const nextRoute = context.nextRoutes?.[seat.name]
    const actualRoute = context.actualRoutes?.[seat.name]
    const rawMode = context.seatModes?.[seat.name] ?? binding?.mode
    const isLegacyCatalogOverride =
      context.adoptedTeamId === undefined
      && binding?.mode === undefined
      && savedCatalogRoute !== undefined
    const mode: InstitutionSeatRouteMode | undefined =
      rawMode !== undefined
        ? rawMode
        : isLegacyCatalogOverride
          ? undefined
          : 'follow_coordinator'
    let provider: string | undefined
    let model: string | undefined
    if (mode === 'follow_coordinator') {
      provider = undefined
      model = undefined
    } else if (context.adoptedTeamId !== undefined) {
      if (nextRoute !== undefined) {
        provider = nextRoute.provider
        model = nextRoute.model
      }
    } else if (savedCatalogRoute !== undefined) {
      provider = savedCatalogRoute.provider
      model = savedCatalogRoute.model
    }
    return {
      name: seat.name,
      title: seat.title,
      titleEn: seat.titleEn,
      duty: seat.duty,
      ...(mode === undefined ? {} : { mode }),
      ...(isLegacyCatalogOverride ? { legacyRouteOverride: true } : {}),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...(nextRoute === undefined ? {} : { nextRoute }),
      ...(actualRoute === undefined ? {} : { lastActualRoute: actualRoute }),
      ...(catalogRoute === undefined ? {} : { catalogRoute }),
    }
  })
  return {
    id: squad.id,
    displayName: squad.displayName,
    displayNameEn: squad.displayNameEn,
    ...(lead === undefined ? {} : { leadSessionId: lead as SessionId }),
    established: lead !== undefined,
    ...(context.adoptedTeamId === undefined ? {} : { adoptedTeamId: context.adoptedTeamId }),
    ...(context.adoptionStatus === undefined ? {} : { adoptionStatus: context.adoptionStatus }),
    ...(context.boundWorkspacePath === undefined ? {} : { boundWorkspacePath: context.boundWorkspacePath }),
    ...(context.boundWorkspaceTitle === undefined ? {} : { boundWorkspaceTitle: context.boundWorkspaceTitle }),
    ...(context.workspaceAllowed === undefined ? {} : { workspaceAllowed: context.workspaceAllowed }),
    ...(context.repairReasons === undefined ? {} : { repairReasons: context.repairReasons }),
    ...(context.activeRoster === undefined ? {} : { activeRoster: context.activeRoster }),
    seats,
  }
}

/**
 * Merge one seat route into the catalog file, requiring either follow_coordinator, both provider and model, or clearing both.
 * @param file - current catalog.
 * @param request - seat identity and optional route or mode.
 * @returns the next catalog.
 */
export function applySeatUpdate(file: InstitutionCatalogFile, request: UpdateInstitutionSeatRequest): InstitutionCatalogFile {
  const squad = requireInstitutionSquad(request.squadId)
  requireInstitutionSeat(squad, request.name)
  const provider = normalizeOptionalText(request.provider)
  const model = normalizeOptionalText(request.model)
  const reasoningEffort = normalizeOptionalText(request.reasoningEffort)
  const current = { ...file.seats[squad.id] }
  let nextSeats: Record<string, z.infer<typeof seatBindingSchema>>
  if (request.mode === 'follow_coordinator') {
    nextSeats = {
      ...current,
      [request.name]: { mode: 'follow_coordinator' },
    }
  } else if (provider === undefined && model === undefined) {
    nextSeats = Object.fromEntries(Object.entries(current).filter(([name]) => name !== request.name))
  } else if (provider === undefined || model === undefined) {
    throw new TeamError('seat route override requires both provider and model', 'TEAM_INVALID_SEAT_ROUTE')
  } else {
    nextSeats = {
      ...current,
      [request.name]: {
        mode: 'fixed',
        provider,
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      },
    }
  }
  return {
    ...file,
    seats: { ...file.seats, [squad.id]: nextSeats },
  }
}

function normalizeOptionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? undefined : trimmed
}

function parseCatalog(raw: string, path: string): InstitutionCatalogFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    throw new TeamError(
      `institution catalog at "${path}" is not JSON: ${error instanceof Error ? error.message : 'parse failed'}`,
      'TEAM_INSTITUTION_CATALOG',
      { cause: error },
    )
  }
  const result = catalogSchema.safeParse(parsed)
  if (!result.success) {
    throw new TeamError(`institution catalog at "${path}" failed validation`, 'TEAM_INSTITUTION_CATALOG', { cause: result.error })
  }
  return result.data
}

async function persistCatalog(path: string, file: InstitutionCatalogFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
  await rename(temp, path)
}
