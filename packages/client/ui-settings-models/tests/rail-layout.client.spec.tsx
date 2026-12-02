// @vitest-environment jsdom
/** Desktop 4B Models layout: persistent provider rail, direct edit, and inline 3-step Volcengine Ark add. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { Context } from '@deepseek-ai/cordis'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { CredentialInfo, RemoteResult, SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { remoteDefaultResponses } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/remote-default-responses.ts'
import { RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { apply as settingsApply, inject as settingsInject } from '@deepseek-ai/dsh-client-ui-settings/client'
import { apply as modelsApply, inject as modelsInject } from '../src/client/index.ts'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { ModelsSection, providerCopy } from '../src/client/ModelsSection.tsx'
import type { ModelsSectionInjected, ModelsSectionProps } from '../src/client/ModelsSection.tsx'
import {
  ARK_BEIJING_BASE_URL,
  ARK_BYTEPLUS_AP_BASE_URL,
  uniqueRouteId,
} from '../src/client/CustomProviderCard.tsx'
import { ModelsSettingsStore } from '../src/client/store.ts'
import { createModelsOperations } from '../src/client/operations.ts'
import { zh } from '../src/client/locales.ts'
import { settingsSchema } from './settings-schema.client.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const t: ModelsSectionInjected['t'] = key => zh[key]

const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages']
const LEVELS = ['off', 'low', 'medium', 'high']

const PiAiConfig = Schema.object({
  providers: Schema.dict(Schema.object({
    apiKeyEnv: Schema.string().role('credential-ref'),
    displayName: Schema.string(),
    api: Schema.union(PROTOCOLS),
    baseURL: Schema.string(),
    models: Schema.array(Schema.object({
      id: Schema.string().required(),
      name: Schema.string(),
      contextWindow: Schema.number(),
      maxTokens: Schema.number(),
      reasoningEfforts: Schema.union([
        Schema.const(false),
        Schema.dict(Schema.union([Schema.string(), Schema.const(null)]), Schema.union(LEVELS)),
      ]),
    })),
  })),
})

const DeepSeekConfig = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref'),
  baseURL: Schema.string(),
  models: Schema.array(Schema.object({
    id: Schema.string().required(),
    name: Schema.string(),
    contextWindow: Schema.number(),
  })),
})

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

async function mountRail(options: {
  extraProviders?: Record<string, JsonValue>
  declaredRoutes?: readonly string[]
  keyConfiguredRefs?: readonly string[]
  discover?: ReturnType<typeof vi.fn>
} = {}) {
  const providers: Record<string, JsonValue> = {
    openai: {
      apiKeyEnv: 'OPENAI_API_KEY',
      baseURL: 'https://api.openai.com/v1',
      models: [{ id: 'gpt-4o' }, { id: 'o3-mini' }],
    },
    ...options.extraProviders,
  }
  const piAiNs: SettingsNamespaceView = {
    ns: 'llm-pi-ai',
    schema: JSON.parse(JSON.stringify(PiAiConfig.toJSON())) as JsonValue,
    value: { providers },
    user: { providers },
    autoGenerate: true,
    applies: 'live',
    secrets: [],
    revision: 5,
  }
  const deepSeekNs: SettingsNamespaceView = {
    ns: 'llm-deepseek',
    schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
    value: {
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      baseURL: 'https://api.deepseek.com/anthropic',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek-Chat', contextWindow: 128_000 }],
    },
    user: {},
    autoGenerate: true,
    applies: 'live',
    secrets: [],
    revision: 1,
  }

  const mutate = vi.fn(() => Promise.resolve(ok(piAiNs)))
  const set = vi.fn(() => Promise.resolve(ok(undefined)))
  const unset = vi.fn(() => Promise.resolve(ok(undefined)))
  const discover = options.discover ?? vi.fn(() => Promise.resolve(ok([])))
  const configuredSet = new Set(options.keyConfiguredRefs ?? ['OPENAI_API_KEY'])

  const configurable = [
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
    ...Object.keys(providers).map(provider => ({
      provider,
      displayName: provider === 'openai' ? 'OpenAI' : provider,
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', provider],
      declared: options.declaredRoutes?.includes(provider) ?? false,
    })),
    { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'] },
    { provider: 'kimi', displayName: 'Kimi', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'kimi'] },
  ]

  const face = {
    llm: {
      listProviders: vi.fn(() => Promise.resolve(ok([
        { id: 'deepseek-official', name: 'DeepSeek' },
        ...Object.keys(providers).map(id => ({ id, name: id })),
      ]))),
      listConfigurableProviders: vi.fn(() => Promise.resolve(ok(configurable))),
      discoverModels: discover,
    },
    settings: {
      describe: vi.fn(() => Promise.resolve(ok({ writable: true, hasDocument: false, namespaces: [deepSeekNs, piAiNs] }))),
      mutate,
    },
    credentials: {
      describe: vi.fn((refs: string[]): Promise<RemoteResult<Record<string, CredentialInfo>>> =>
        Promise.resolve(ok(Object.fromEntries(refs.map(ref => [ref, {
          configured: configuredSet.has(ref),
          writable: true,
        }]))))),
      set,
      unset,
    },
    session: {
      initializeDefaultModel: async () => ok(undefined),
    },
  }

  const ctx = Object.assign(new Context(), { remote: face }) as never
  const mirror = new SettingsDescribeMirror(ctx)
  const controller = new ModelsSettingsStore(ctx, settingsSchema, mirror)
  await controller.load()
  const operations = createModelsOperations(ctx)
  const renderSlot = vi.fn((..._args: readonly unknown[]) => null)
  const props: ModelsSectionProps = {
    controller,
    useSnapshot: bindSnapshotSelector(controller.store),
    operations,
    schema: settingsSchema,
    t,
    layout: 'rail',
    renderSlot: (...args) => renderSlot(...args),
  }
  const view = render(<ModelsSection {...props} />)
  return { view, mutate, set, unset, discover, renderSlot, controller }
}

describe('ModelsSection 4B desktop rail layout', () => {
  it('renders persistent provider rail, filters providers, and opens direct edit forms on selection', async () => {
    const { set, renderSlot } = await mountRail()

    // Direct edit form is open immediately without clicking a separate Edit button.
    expect(screen.getByLabelText(zh.keyInput)).toBeTruthy()
    expect(screen.getByText(/2 个模型/)).toBeTruthy()
    expect(screen.getByRole('button', { name: zh.add })).toBeTruthy()
    expect(renderSlot.mock.calls.some(call => call[0] === 'settings.models.footer')).toBe(true)

    // Switch directly to OpenAI in the persistent rail and save a key.
    fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }))
    const keyInput = screen.getByLabelText<HTMLInputElement>(zh.keyInput)
    fireEvent.change(keyInput, { target: { value: 'sk-openai-live' } })
    fireEvent.click(screen.getByRole('button', { name: zh.apply }))
    await waitFor(() => {
      expect(set).toHaveBeenCalledWith('OPENAI_API_KEY', 'sk-openai-live')
    })
    expect((await screen.findByRole('status')).textContent).toBe(
      providerCopy(zh.savedProvider, { provider: 'openai', displayName: 'OpenAI' }),
    )

    // Search narrows the rail cleanly without losing the right-hand editor.
    const railList = screen.getByRole('list')
    const search = screen.getByLabelText(zh.railSearchPlaceholder)
    fireEvent.change(search, { target: { value: 'deepseek' } })
    expect(within(railList).getByRole('button', { name: /DeepSeek/ })).toBeTruthy()
    expect(within(railList).queryByRole('button', { name: /OpenAI/ })).toBeNull()
    fireEvent.change(search, { target: { value: 'none-matching' } })
    expect(screen.getByText(zh.railNoMatches)).toBeTruthy()
  })

  it('guides Volcengine Ark setup on OpenAI Chat Completions with China Beijing default, BytePlus AP warning, and no Project ID', async () => {
    const { mutate, set, discover } = await mountRail()

    fireEvent.click(screen.getByRole('button', { name: zh.add }))

    // Draft indicator appears in rail and Ark preset is selected with China Beijing default URL.
    expect(screen.getByText(zh.railDraftTitle)).toBeTruthy()
    const baseUrlInput = screen.getByLabelText<HTMLInputElement>(zh.baseUrl)
    expect(baseUrlInput.value).toBe(ARK_BEIJING_BASE_URL)
    expect(screen.getByText(zh.arkScopeNote)).toBeTruthy()
    expect(screen.getByText(zh.arkKeyHint)).toBeTruthy()
    // No Project ID field is rendered anywhere.
    expect(screen.queryByLabelText(/Project ID/i)).toBeNull()

    // Switching to BytePlus ModelArk AP updates URL and surfaces independent overseas API key warning.
    fireEvent.click(screen.getByRole('button', { name: zh.arkRegionBytePlus }))
    expect(baseUrlInput.value).toBe(ARK_BYTEPLUS_AP_BASE_URL)
    expect(screen.getByText(zh.arkRegionBytePlusNotice)).toBeTruthy()

    // Switch back to China Mainland (Beijing) and fill scoped API key + inference endpoint ID.
    fireEvent.click(screen.getByRole('button', { name: zh.arkRegionBeijing }))
    expect(baseUrlInput.value).toBe(ARK_BEIJING_BASE_URL)
    expect(screen.queryByText(zh.arkRegionBytePlusNotice)).toBeNull()

    fireEvent.change(screen.getByLabelText(zh.keyInput), { target: { value: 'ark-scoped-key-123' } })
    fireEvent.click(screen.getByRole('button', { name: zh.addModel }))
    fireEvent.change(screen.getByLabelText(`${zh.modelId} 1`), { target: { value: 'ep-20261201-doubao' } })

    // Real model probe calls discoverModels with the Beijing OpenAI Chat Completions endpoint (never pretends).
    fireEvent.click(screen.getByRole('button', { name: zh.fetchModels }))
    await waitFor(() => {
      expect(discover).toHaveBeenCalledWith('llm-pi-ai', {
        baseURL: ARK_BEIJING_BASE_URL,
        api: 'openai-completions',
        apiKey: 'ark-scoped-key-123',
      })
    })

    // Submitting creates providers.volcengine-ark on llm-pi-ai with OpenAI Chat Completions and stores credential.
    fireEvent.click(screen.getByRole('button', { name: zh.create }))
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledTimes(1)
      expect(set).toHaveBeenCalledWith('VOLCENGINE_ARK_API_KEY', 'ark-scoped-key-123')
    })
    expect(mutate.mock.calls[0]).toEqual([
      'llm-pi-ai',
      [{
        op: 'set',
        path: ['providers', 'volcengine-ark'],
        value: {
          displayName: zh.guidedPresetArk,
          apiKeyEnv: 'VOLCENGINE_ARK_API_KEY',
          api: 'openai-completions',
          baseURL: ARK_BEIJING_BASE_URL,
          models: [{ id: 'ep-20261201-doubao' }],
        },
      }],
      5,
    ])
  })

  it('auto-disambiguates Volcengine Ark route ids when volcengine-ark is already taken and supports catalog quick-jump', async () => {
    expect(uniqueRouteId('volcengine-ark', [])).toBe('volcengine-ark')
    expect(uniqueRouteId('volcengine-ark', ['volcengine-ark'])).toBe('volcengine-ark-2')
    expect(uniqueRouteId('volcengine-ark', ['volcengine-ark', 'volcengine-ark-2'])).toBe('volcengine-ark-3')

    await mountRail({
      extraProviders: {
        'volcengine-ark': {
          api: 'openai-completions',
          baseURL: ARK_BEIJING_BASE_URL,
          models: [{ id: 'ep-existing' }],
        },
      },
      declaredRoutes: ['volcengine-ark'],
    })

    fireEvent.click(screen.getByRole('button', { name: zh.add }))
    expect(screen.getByLabelText<HTMLInputElement>(zh.customRoute).value).toBe('volcengine-ark-2')

    // Quick-jumping to a dormant built-in catalog provider switches to Catalog mode with that provider selected.
    fireEvent.click(screen.getByRole('button', { name: /Kimi/ }))
    const select = screen.getByLabelText<HTMLSelectElement>(zh.provider)
    expect(select.value).toBe('kimi')
  })

  it('preserves destructive provider deletion behind the confirmation modal', async () => {
    const { mutate, unset } = await mountRail()
    fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }))
    fireEvent.click(screen.getByRole('button', { name: providerCopy(zh.removeProvider, { provider: 'openai', displayName: 'OpenAI' }) }))
    const dialog = await screen.findByRole('dialog')
    const confirm = within(dialog).getByRole('button', { name: providerCopy(zh.deleteConfirm, { provider: 'openai', displayName: 'OpenAI' }) })
    fireEvent.click(confirm)
    await waitFor(() => {
      expect(unset).toHaveBeenCalledWith('OPENAI_API_KEY')
      expect(mutate).toHaveBeenCalledWith('llm-pi-ai', [{ op: 'unset', path: ['providers', 'openai'] }], undefined)
    })
  })

  it('invalidates entered Ark credentials and stale models on destination change and blocks probing without a fresh key', async () => {
    const discover = vi.fn(() => Promise.resolve(ok([])))
    const { mutate, set } = await mountRail({ discover })

    fireEvent.click(screen.getByRole('button', { name: zh.add }))

    // Enter a Beijing Ark API key and a Beijing inference endpoint ID.
    const keyInput = screen.getByLabelText<HTMLInputElement>(zh.keyInput)
    fireEvent.change(keyInput, { target: { value: 'beijing-secret-key' } })
    fireEvent.click(screen.getByRole('button', { name: zh.addModel }))
    fireEvent.change(screen.getByLabelText(`${zh.modelId} 1`), { target: { value: 'ep-beijing-01' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.create }).disabled).toBe(false)

    // Switch destination to BytePlus ModelArk AP: Beijing key & Beijing model rows MUST clear immediately!
    fireEvent.click(screen.getByRole('button', { name: zh.arkRegionBytePlus }))
    expect(keyInput.value).toBe('')
    expect(screen.queryByDisplayValue('ep-beijing-01')).toBeNull()
    expect(screen.getByText(zh.arkDestinationClearedNotice)).toBeTruthy()

    // Fetch models and Create MUST be blocked until a fresh BytePlus key is entered; no probe can carry Beijing key!
    const fetchBtn = screen.getByRole<HTMLButtonElement>('button', { name: zh.fetchModels })
    expect(fetchBtn.disabled).toBe(true)
    fireEvent.click(fetchBtn)
    expect(discover).not.toHaveBeenCalled()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.create }).disabled).toBe(true)

    // Enter a BytePlus key, then manually edit Base URL to another destination: key clears again!
    fireEvent.change(keyInput, { target: { value: 'byteplus-secret-key' } })
    expect(fetchBtn.disabled).toBe(false)
    const baseUrlInput = screen.getByLabelText<HTMLInputElement>(zh.baseUrl)
    fireEvent.change(baseUrlInput, { target: { value: 'https://relay.example.com/v1' } })
    expect(keyInput.value).toBe('')
    expect(fetchBtn.disabled).toBe(true)
    fireEvent.click(fetchBtn)
    expect(discover).not.toHaveBeenCalled()

    // Enter a key on Ark, then switch to generic Custom compatible API: key clears, while Custom remains auth-optional!
    fireEvent.change(keyInput, { target: { value: 'ark-temp-key' } })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh.guidedPresetCustom) }))
    expect(keyInput.value).toBe('')
    fireEvent.change(screen.getByLabelText(zh.customRoute), { target: { value: 'local-vllm' } })
    fireEvent.change(screen.getByLabelText(zh.baseUrl), { target: { value: 'http://127.0.0.1:8000/v1' } })
    fireEvent.click(screen.getByRole('button', { name: zh.addModel }))
    fireEvent.change(screen.getByLabelText(`${zh.modelId} 1`), { target: { value: 'qwen-local' } })
    // Generic custom allows probe and creation with NO API key (ambient / self-hosted auth-optional).
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.fetchModels }).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: zh.fetchModels }))
    await waitFor(() => {
      expect(discover).toHaveBeenCalledWith('llm-pi-ai', {
        baseURL: 'http://127.0.0.1:8000/v1',
        api: 'openai-completions',
      })
    })
    fireEvent.click(screen.getByRole('button', { name: zh.create }))
    await waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
    expect(set).not.toHaveBeenCalled()
  })

  it('activates list layout on Web default and rail layout strictly on the native desktop transport marker', async () => {
    const bootLayout = async (options: { desktopTransport?: boolean | 'undefined'; knowledgeSlot?: boolean }) => {
      if (options.desktopTransport === true) vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:43210' })
      else if (options.desktopTransport === 'undefined') vi.stubGlobal('__DSH_TRANSPORT__', undefined)
      else vi.unstubAllGlobals()
      const ctx = new Context()
      await ctx.plugin(SlotRegistry).await()
      const locale = new LocaleRuntime(ctx)
      locale.setLocale('zh')
      ctx.provide('locale', locale)
      const mock = RemoteMock.create().load(remoteDefaultResponses)
      new TestRemote(ctx, {
        credentials: { describe: vi.fn(() => Promise.resolve(ok({}))), set: vi.fn(), unset: vi.fn() },
        llm: {
          listProviders: vi.fn(() => Promise.resolve(ok([]))),
          listConfigurableProviders: vi.fn(() => Promise.resolve(ok([]))),
          discoverModels: vi.fn(() => Promise.resolve(ok([]))),
        },
        settings: mock.remote.settings,
        session: { initializeDefaultModel: vi.fn(async () => ok(undefined)) },
      })
      await ctx.plugin({ inject: [...settingsInject], apply: settingsApply }).await()
      const slots = ctx.get('slots') as SlotRegistry
      slots.register({
        name: 'root',
        children: {
          'settings.section': { kind: 'list', scope: 'root' },
          'settings.onboarding': { kind: 'list', scope: 'root' },
        },
      } as never, () => null)
      if (options.knowledgeSlot) {
        slots.register({ name: 'settings.section', id: 'desktop-ask-knowledge', label: '我的知识库' } as never, () => null)
      }
      await ctx.plugin({ inject: [...modelsInject], apply: modelsApply }).await()
      const entry = slots.entries('settings.section').find(row => row.options.id === 'models')!
      const injected = (entry.inject as () => { layout?: string })()
      await ctx.fiber.dispose()
      return injected.layout
    }

    // Web default stays vertical list (preserves Web consumers and golden snapshots).
    expect(await bootLayout({})).toBe('list')
    // Explicit undefined stub also stays vertical list.
    expect(await bootLayout({ desktopTransport: 'undefined' })).toBe('list')
    // Unrelated settings slots do not couple into Models layout selection.
    expect(await bootLayout({ knowledgeSlot: true })).toBe('list')
    // Shipped desktop shell (__DSH_TRANSPORT__) activates rail even with zero optional plugins mounted!
    expect(await bootLayout({ desktopTransport: true })).toBe('rail')
  })
})
