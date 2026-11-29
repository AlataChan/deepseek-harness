// @vitest-environment jsdom
/** End-to-end Desktop Team Room verification through the built client-ui-agent-team bundle, DesktopIm Host, and TLS 1.3 runtime server. */
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createContext, createElement } from 'react'
import * as react from 'react'
import * as reactDom from 'react-dom'
import * as reactJsxRuntime from 'react/jsx-runtime'
import * as uiPrimitives from '@deepseek-ai/dsh-client-ui-primitives'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import {
  ParticipantRoomTlsServer,
  ProjectPublisher,
  TeamExecution,
  teamDomainSpec,
  personKey,
  type VerifiedPerson,
  type TeamRoomProjection,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import { afterEach, describe, expect, it } from 'vitest'
import DesktopIm from '../src/index.ts'

const OWNER: VerifiedPerson = {
  provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou-owner',
}
const READER: VerifiedPerson = {
  provider: 'feishu', appId: 'app-1', tenantId: 'org-1', family: 'open_id', value: 'ou-reader',
}
const ROUTE = { provider: 'mock', model: 'mock-flash' }
const SEAT_ROUTES = { archivist: ROUTE, drafter: ROUTE, 'metric-checker': ROUTE, reviewer: ROUTE }

interface BuiltClientUiExports {
  readonly TeamAction: react.ComponentType<Record<string, unknown>>
  readonly createParticipantRoomLoader: (ctx: Context) => {
    read(taskId?: string): Promise<unknown>
  }
}

async function loadBuiltAgentTeamClientBundle(): Promise<BuiltClientUiExports> {
  const bundlePath = resolve(process.cwd(), 'packages/experimental/client-ui-agent-team/lib/client.js')
  const source = await readFile(bundlePath, 'utf8')
  let loaded: BuiltClientUiExports | undefined
  const deps: Record<string, unknown> = {
    react,
    'react-dom': reactDom,
    'react/jsx-runtime': reactJsxRuntime,
    '@deepseek-ai/dsh-client-ui-primitives': uiPrimitives,
  }
  const loaderWindow = window as Window & {
    __ModuleLoader__?: {
      load(def: { readonly id: string; readonly factory: (req: (id: string) => unknown) => BuiltClientUiExports }): void
    }
  }
  loaderWindow.__ModuleLoader__ = {
    load(def) {
      loaded = def.factory((specifier: string) => {
        if (!(specifier in deps)) throw new Error(`Unexpected built bundle import: ${specifier}`)
        return deps[specifier]
      })
    },
  }
  // Evaluate the real tsdown-built client bundle.
  new Function(source)()
  if (!loaded || typeof loaded.TeamAction !== 'function' || typeof loaded.createParticipantRoomLoader !== 'function') {
    throw new Error('Built client-ui-agent-team bundle did not export TeamAction and createParticipantRoomLoader')
  }
  return loaded
}

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

async function bootDesktopHost(settingsDirectory: string, credentialsPath: string, sessionsRoot: string) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  await ctx.plugin(CredentialsLocal, { path: credentialsPath })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService, {})
  await ctx.plugin(DesktopIm, { settingsDirectory })
  return ctx
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  cleanup()
  while (cleanups.length > 0) await cleanups.pop()?.()
})

const ZH_COPY: Record<string, string> = {
  trigger: '团队协作',
  triggerHint: '打开右侧协作舱',
  triggerBadge: '团队协作',
  triggerBadgeRunning: '团队协作',
  brand: 'Agent Team',
  refresh: '刷新名单',
  close: '关闭',
  pin: '钉住舱',
  unpin: '取消钉住',
  resize: '调整舱宽',
  loading: '正在加载团队…',
  empty: '还没有共享任务',
  roster: '成员',
  rosterHint: '成员列表',
  howToUse: '查看成员与交接',
  opsTitle: '任务与成员',
  opsCollapse: '收起',
  opsExpand: '展开',
  tabLive: '协作',
  tabSummary: '总结图',
  topology: '协作现场',
  topologyLead: '主控',
  topologyWorker: '队友',
  topologyActivity: '协作记录',
  topologyProgress: '进度',
  topologyHint: '实时状态',
  topologyShow: '显示关系图',
  topologyHide: '隐藏关系图',
  topologyEmpty: '暂无关系',
  topologyEdgeMessage: '消息',
  topologyEdgeTask: '任务依赖',
  motionReduce: '减弱动态',
  motionFull: '完整动态',
  templatesTitle: '现组',
  'template.document.label': '文书组',
  'template.document.body': '',
  'template.case.label': '案例组',
  'template.case.body': '',
  'template.comms.label': '传播部',
  'template.comms.body': '',
  tasks: '共享任务',
  model: '模型',
  open: '打开队友会话',
  create: '新建任务',
  owner: '负责人',
  unowned: '未分配',
  'role.lead': '协调员会话',
  'role.teammate': '常驻队友',
  'memberStatus.running': '运行中',
  'memberStatus.inactive': '空闲',
  'memberStatus.provisioning': '准备中',
  'memberStatus.failed': '失败',
  'memberStatus.unprovisioned': '尚未开始',
  'memberStatus.unobserved': '暂无实时状态',
  'result.completed': '已完成',
  'result.failed': '失败',
  'status.pending': '待处理',
  'status.in_progress': '进行中',
  'status.completed': '已完成',
  'participant.title': '我的小组任务',
  'participant.readonly': '只读视图',
  'participant.empty': '当前没有你可以查看的小组任务。',
  'participant.revoked': '查看权限已收回。',
  'participant.denied': '这个任务不在你当前可以查看的范围里。',
  'participant.result': '已交付结果：',
  'participant.refresh': '刷新',
  'participant.pairing': '在已绑定的私聊里发送这句，才能查看小组任务。',
  'participant.snapshot': '资料版本',
  'participant.queue.queued': '排队中',
  'participant.queue.running': '执行中',
  'participant.queue.done': '已结束',
}

describe('built Desktop Team Room UI path over real DesktopIm + TLS 1.3', () => {
  it('opens the real built TeamAction dock, pairs over TLS 1.3, switches tasks, survives desktop close/reopen, and clears on revocation', async () => {
    // Polyfill scrollIntoView for jsdom.
    Element.prototype.scrollIntoView = () => {}
    void createContext

    const built = await loadBuiltAgentTeamClientBundle()
    const root = await mkdtemp(join(tmpdir(), 'built-team-room-ui-'))
    const settingsDir = join(root, 'settings')
    const credentialsPath = join(root, 'credentials.yaml')
    const sessionsRoot = join(root, 'sessions')
    const sourceDir = join(root, 'source')
    const publishRoot = join(root, 'publish')
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, 'guidelines.md'), 'Project guidelines\n')
    const share = {
      projectCode: 'proj-a', sourcePath: sourceDir, publishRoot, guidelinesFile: 'guidelines.md',
      owners: [OWNER], readers: [READER], groupReadable: true,
    }
    const snapshot = await new ProjectPublisher(share).refresh(OWNER, [personKey(OWNER)])
    const cert = await generateCert(root)

    // Boot Linux runtime side.
    const runtimeCtx = new Context()
    await runtimeCtx.plugin(Storage)
    const sqlite = new SqliteStorageBackend({ path: join(root, 'team.sqlite'), journalMode: 'wal' })
    const unregister = runtimeCtx.storage.backend.register('sqlite:built-ui-test', sqlite)
    const facility = new DomainFacility(runtimeCtx, { backend: 'sqlite:built-ui-test', routes: {} })
    let grants: string[] = [personKey(OWNER), personKey(READER)]
    const projections = new Map<string, TeamRoomProjection>()
    const teams = new TeamExecution(
      await facility.open(teamDomainSpec),
      share,
      {
        workspaceId: 'ws-a', groupChatId: 'oc_group', leadRoute: ROUTE, seatRoutes: SEAT_ROUTES,
        boundDm: { personKey: personKey(OWNER), chatId: 'dm-owner' },
        participantChats: [{ personKey: personKey(READER), chatId: 'dm-reader' }],
        audienceMode: 'ingress',
      },
      () => Promise.resolve(undefined),
      () => grants,
      () => Promise.resolve(snapshot),
      60_000,
      Date.now,
      leadSessionId => Promise.resolve(projections.get(leadSessionId)),
    )
    teams.recordIngressAudience('oc_group', { complete: true, observedAt: new Date().toISOString(), members: [personKey(OWNER), personKey(READER)] })

    const { task: t1 } = await teams.reserve({
      deliveryKey: 'd-ui-1', requestId: 'r-ui-1', person: OWNER, audience: 'group', audienceChatId: 'oc_group', prompt: '月报甲汇总',
    })
    await teams.provision(t1.deliveryKey, {
      createLead: async () => undefined,
      spawnSeats: async () => [
        { name: 'archivist', sessionId: 's1-arch' },
        { name: 'drafter', sessionId: 's1-draft' },
        { name: 'metric-checker', sessionId: 's1-metric' },
        { name: 'reviewer', sessionId: 's1-rev' },
      ],
    })
    await teams.settle(t1.leadSessionId, 'completed', '月报甲已交付定稿', 'd-ui-1')
    projections.set(t1.leadSessionId, {
      members: [
        { id: t1.leadSessionId, name: 'lead', role: 'lead', status: 'inactive' },
        { id: 's1-arch', name: 'archivist', role: 'teammate', status: 'inactive', description: '资料员', result: { outcome: 'completed', summary: '公开材料已索引' } },
      ],
      tasks: [{ id: 'board-1', subject: '建立材料索引', status: 'completed', ownerName: 'archivist' }],
      interactions: [{ id: 'edge-1', from: 'lead', to: 'archivist', kind: 'message' }],
    })

    const { task: t2 } = await teams.reserve({
      deliveryKey: 'd-ui-2', requestId: 'r-ui-2', person: OWNER, audience: 'group', audienceChatId: 'oc_group', prompt: '结项乙核对',
    })
    await teams.provision(t2.deliveryKey, {
      createLead: async () => undefined,
      spawnSeats: async () => [
        { name: 'archivist', sessionId: 's2-arch' },
        { name: 'drafter', sessionId: 's2-draft' },
        { name: 'metric-checker', sessionId: 's2-metric' },
        { name: 'reviewer', sessionId: 's2-rev' },
      ],
    })
    await teams.settle(t2.leadSessionId, 'completed', '结项乙已交付定稿', 'd-ui-2')

    const server = new ParticipantRoomTlsServer({
      host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath,
    }, teams)
    const listening = await server.listen()
    const endpointUrl = `https://${listening.host}:${listening.port}`

    let desktopCtx: Context | undefined
    let clientCtx: Context | undefined
    cleanups.push(async () => {
      await clientCtx?.fiber.dispose()
      await desktopCtx?.fiber.dispose()
      await server.close()
      await facility.closeAll()
      await sqlite.close()
      unregister()
      await runtimeCtx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const mountBuiltTeamAction = (host: Context) => {
      const uiCtx = new Context()
      uiCtx.provide('remote', {} as never)
      uiCtx.provide('connection', {
        rpc: {
          call: async (_route: '/api', method: string, body: { args: Record<string, string> }) => {
            const [namespace, action] = method.split('/')
            try {
              const value = await host.typertGateway.invoke({ namespace: namespace!, method: action!, args: body.args })
              return { ok: true, value }
            } catch (error) {
              return { ok: false, error }
            }
          },
        },
      } as never)
      const loader = built.createParticipantRoomLoader(uiCtx)
      const props = {
        sessionId: 'local-session',
        load: () => Promise.resolve({
          ok: true,
          value: {
            members: [{ id: 'local-session', name: 'lead', role: 'lead', status: 'inactive', diagnostics: [] }],
            tasks: [],
            interactions: [],
          },
        }),
        createTask: () => Promise.resolve({ ok: false, error: { code: 'disabled', message: 'no' } }),
        updateTask: () => Promise.resolve({ ok: false, error: { code: 'disabled', message: 'no' } }),
        openTeammate: () => Promise.resolve(),
        readHtmlPreview: () => Promise.resolve({ ok: false, error: { code: 'disabled', message: 'no' } }),
        openWorkspacePath: () => Promise.resolve({ ok: false, error: { code: 'disabled', message: 'no' } }),
        participantRoom: loader,
        t: (key: string) => ZH_COPY[key] ?? key,
        useConversation: (selector: (snap: { views: Map<string, unknown> }) => unknown) => selector({ views: new Map() }),
      }
      render(createElement(built.TeamAction, props))
      return uiCtx
    }

    // Boot Desktop Host, configure TLS 1.3 endpoint, and open the built TeamAction dock.
    desktopCtx = await bootDesktopHost(settingsDir, credentialsPath, sessionsRoot)
    await desktopCtx.typertGateway.invoke({
      namespace: 'desktopIm',
      method: 'configureParticipantRoom',
      args: { input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 } },
    })

    clientCtx = mountBuiltTeamAction(desktopCtx)
    fireEvent.click(screen.getByRole('button', { name: '团队协作' }))

    // Pairing code appears inside the real built dock.
    const codeNode = await screen.findByText(/^im-op:room /)
    const code = codeNode.textContent!.replace(/^im-op:room\s+/, '').trim()
    await teams.confirmPairing(READER, 'dm-reader', code)

    // Refresh loads real tasks, Lead, seats, boardTasks, and delivered result.
    const roomSection = screen.getByLabelText('我的小组任务')
    fireEvent.click(within(roomSection).getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(within(roomSection).getByRole('button', { name: '月报甲汇总' })).toBeTruthy())
    fireEvent.click(within(roomSection).getByRole('button', { name: '月报甲汇总' }))
    expect(await within(roomSection).findByText(/月报甲已交付定稿/)).toBeTruthy()
    expect(within(roomSection).getByText(/公开材料已索引/)).toBeTruthy()
    // Read-only room exposes zero write controls.
    expect(within(roomSection).queryByRole('button', { name: '新建任务' })).toBeNull()

    // Switch to task 2.
    fireEvent.click(within(roomSection).getByRole('button', { name: '结项乙核对' }))
    expect(await within(roomSection).findByText(/结项乙已交付定稿/)).toBeTruthy()
    expect(within(roomSection).queryByText(/月报甲已交付定稿/)).toBeNull()

    // Simulate closing and reopening the entire Desktop app (unmount UI + dispose & reboot DesktopIm Host)!
    cleanup()
    await clientCtx.fiber.dispose()
    await desktopCtx.fiber.dispose()
    desktopCtx = await bootDesktopHost(settingsDir, credentialsPath, sessionsRoot)
    clientCtx = mountBuiltTeamAction(desktopCtx)
    fireEvent.click(screen.getByRole('button', { name: '团队协作' }))
    const reopenedRoom = await screen.findByLabelText('我的小组任务')
    expect(await within(reopenedRoom).findByText(/结项乙已交付定稿/)).toBeTruthy()

    // Revoke reader grant on the Linux runtime and refresh -> clears view and shows revocation notice.
    grants = [personKey(OWNER)]
    fireEvent.click(within(reopenedRoom).getByRole('button', { name: '刷新' }))
    expect(await within(reopenedRoom).findByText('查看权限已收回。')).toBeTruthy()
    expect(within(reopenedRoom).queryByText(/结项乙已交付定稿/)).toBeNull()
    expect(within(reopenedRoom).queryByRole('button', { name: '结项乙核对' })).toBeNull()
  }, 25000)
})
