import { realpathSync } from 'node:fs'
import { Service, type Context } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import DesktopProjectWorkspaceProvider from '../../src/index.ts'

const SNAPSHOT_CLOCK_MS = 1_700_000_000_000

/**
 * Snapshot-only fixture plugin that mounts WorkspaceRegistry and
 * DesktopProjectWorkspaceProvider on the shipped headless profile, pins clocks
 * deterministically, seeds one workspace with a private card and expiring
 * filesystem grant, and records one canonical `@asset:brief.md` mention on the
 * session so keyless replay covers all P0 model-visible surfaces.
 */
export default class ProjectWorkspaceSnapshotSeed extends Service {
  static inject = ['storageDomain', 'sessions', 'sessionProjections', 'systemPrompt', 'sandboxPolicy', 'permissionPresets']

  private workspaceIdPromise: Promise<void> | undefined

  /** @param ctx - Host Cordis context. */
  constructor(ctx: Context) {
    super(ctx, 'projectWorkspaceSnapshotSeed')
    ctx.plugin(WorkspaceRegistry)
    ctx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: dshHomePath('project-workspaces') })
  }

  /** Seed deterministic workspace, bundle, private card, and scoped grant before the turn starts. */
  protected async [Service.init](): Promise<void> {
    const fixedClock = (): number => SNAPSHOT_CLOCK_MS
    this.ctx.sandboxPolicy.setClock(fixedClock)
    this.ctx.permissionPresets.setClock(fixedClock)

    const waitReady = new Promise<void>((resolve) => {
      this.ctx.inject(['workspaceRegistry', 'projectWorkspaces'], async (readyCtx) => {
        const provider = readyCtx.projectWorkspaces
        if (provider instanceof DesktopProjectWorkspaceProvider) {
          provider.setClock(fixedClock)
        }
        const cwd = realpathSync(process.cwd())
        const ws = readyCtx.workspaceRegistry.list().find(item => realpathSync(item.path) === cwd)
          ?? await readyCtx.workspaceRegistry.create(cwd, 'Snapshot Project')
        await provider.updateBundle({
          workspaceId: ws.id,
          expectedRevision: 0,
          instructions: 'Project Snapshot Policy: track shared cards concisely and keep private cards local.',
        })
        await provider.createPlanCard({
          workspaceId: ws.id,
          expectedRevision: 0,
          title: 'Local Owner Private Card',
          isPrivate: true,
        })
        await readyCtx.permissionPresets.grantScopedPermission({
          scope: 'workspace',
          workspaceId: ws.id,
          mode: 'workspace-write',
          capabilities: ['filesystem'],
          ttlMs: 300_000,
        })
        readyCtx.on('agent/created', async ({ agent }) => {
          const mentions = await provider.resolveMentions({
            workspaceId: ws.id,
            text: 'Review @asset:brief.md',
            audience: 'local-owner',
          })
          if (mentions.length > 0) {
            agent.session.append('project/mentions', {
              workspaceId: ws.id,
              mentions,
            })
          }
          return undefined
        })
        resolve()
      })
    })
    this.workspaceIdPromise = waitReady
    await this.workspaceIdPromise
  }
}
