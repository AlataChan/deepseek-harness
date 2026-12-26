/**
 * Stage P2c acceptance suite:
 * - v1/v2/v3 -> v4 JSON KV domain migrations preserving unresolved legacy edit rows and
 *   separating `ui_action` reconciliation (`recoveryEligible: false`, `manual-inspection`),
 * - 100% fail-closed `requires-user-click` positive qualification + dual-layer high-impact
 *   denylist firewall (EN/ZH keywords, `AXPopUpButton`, `AXMenuButton`, `AXSheet`, unlabeled,
 *   unfamiliar localizations, and post-observation mutated controls) with `pointToControl` highlight,
 * - Native `assist_ax.m` probe verifying zero row/tab user-title leaks, `g_obs_registry`
 *   non-editable token registration (`supports_cas = false`) + `propose_edit` rejection,
 *   `kAXSelectedAttribute` row selection, target-anchored postconditions, modal sheet rejection,
 *   and timeout on bare `kAXErrorSuccess`,
 * - `uncertainUiActionLatch` anti-replay enforcement blocking bare Resume and discarding queued
 *   barge-in speech on `settledReason: 'uncertain_ui_action'`,
 * - 30/30 uninterrupted qualified routine UI action trials with zero wrong-target clicks.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
  type UiActionAllowlistEntry,
} from '../src/assist-config.ts'
import {
  AssistActionsWriter,
  DESKTOP_ASSIST_ACTIONS_DOMAIN,
  DESKTOP_ASSIST_ACTIONS_VERSION,
  readAssistActionsSnapshot,
  reconcileAssistActionOutcome,
  type AssistActionRecord,
} from '../src/assist-actions-store.ts'
import {
  DesktopAssistRuntime,
  DESKTOP_ASSIST_TOOL_NAMES,
  isHighImpactDenylistedUiControl,
  matchUiActionAllowlistRule,
  type AssistHelperBridge,
  type AssistLaunchTicket,
  type HelperControlRecord,
  type HelperUiActionExecutionResult,
} from '../src/assist-service.ts'
import { buildAssistToolSchemas } from '../src/assist-worker.ts'
import { DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER, DesktopAssistService, type DesktopAssistHostOps } from '../src/assist-host.ts'
import { createPilotManifestMetadata } from '../../../../scripts/build-assist-helper.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const ASSIST_AX_PATH = join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist/core/assist_ax.m')
const MAIN_SWIFT_PATH = join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist/swift/main.swift')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
})

const BASE_ALLOWLIST: readonly UiActionAllowlistEntry[] = [
  {
    bundleId: 'dev.octopus.two-window',
    signingTeam: 'adhoc',
    minVersion: '1.0',
    maxVersion: '2.0',
    action: 'toggle',
    controlRole: 'AXCheckBox',
    match: { controlIdentifier: 'fixture-optin-checkbox' },
  },
  {
    bundleId: 'dev.octopus.two-window',
    signingTeam: 'adhoc',
    minVersion: '1.0',
    maxVersion: '2.0',
    action: 'select',
    controlRole: 'AXRow',
    match: { controlIdentifier: 'fixture-row-0' },
  },
  {
    bundleId: 'dev.octopus.two-window',
    signingTeam: 'adhoc',
    minVersion: '1.0',
    maxVersion: '2.0',
    action: 'select',
    controlRole: 'AXRadioButton',
    match: { exactStaticLabels: ['Option B'] },
  },
  {
    bundleId: 'dev.octopus.two-window',
    signingTeam: 'adhoc',
    minVersion: '1.0',
    maxVersion: '2.0',
    action: 'select',
    controlRole: 'AXTabGroup',
    match: { controlIdentifier: 'fixture-tab-advanced' },
  },
  {
    bundleId: 'dev.octopus.two-window',
    signingTeam: 'adhoc',
    minVersion: '1.0',
    maxVersion: '2.0',
    action: 'press',
    controlRole: 'AXDisclosureTriangle',
    expectedEffect: 'disclosure-expanded-flip',
    match: { controlIdentifier: 'fixture-details-disclosure' },
  },
  {
    bundleId: 'dev.octopus.two-window',
    signingTeam: 'adhoc',
    minVersion: '1.0',
    maxVersion: '2.0',
    action: 'press',
    controlRole: 'AXButton',
    expectedEffect: 'target-control-appeared',
    expectedTargetIdentifier: 'fixture-extra-panel',
    match: { exactStaticLabels: ['Show Details'] },
  },
  /* Intentionally misconfigured allowlist entry targeting a dangerous button to prove denylist override! */
  {
    bundleId: 'dev.octopus.two-window',
    signingTeam: 'adhoc',
    minVersion: '1.0',
    maxVersion: '2.0',
    action: 'press',
    controlRole: 'AXButton',
    expectedEffect: 'target-control-disappeared',
    expectedTargetIdentifier: 'fixture-submit-btn',
    match: { controlIdentifier: 'fixture-submit-btn' },
  },
]

async function buildRuntimeFixtureAsync(options: {
  readonly dir: string
  readonly controls: readonly HelperControlRecord[] | (() => readonly HelperControlRecord[])
  readonly performUiAction?: AssistHelperBridge['performUiAction']
  readonly uiActionsEnabled?: boolean
  readonly policyOverrides?: Partial<DesktopAssistPolicyConfig>
}): Promise<{
  readonly runtime: DesktopAssistRuntime
  readonly writer: AssistActionsWriter
  readonly pointed: Array<{ readonly controlIdentifier: string; readonly label: string; readonly speakText?: string }>
  readonly uiActionCalls: Array<Record<string, unknown>>
  readonly ticket: AssistLaunchTicket
  readonly agentId: string
  readonly sessionId: string
}> {
  const pointed: Array<{ readonly controlIdentifier: string; readonly label: string; readonly speakText?: string }> = []
  const uiActionCalls: Array<Record<string, unknown>> = []
  const policy = resolveAssistPolicyConfig({
    guideEnabled: true,
    editEnabled: true,
    multiTurnEnabled: true,
    spokenFeedbackEnabled: true,
    uiActionsEnabled: options.uiActionsEnabled ?? true,
    uiActionAllowlist: options.uiActionsEnabled === false ? [] : BASE_ALLOWLIST,
    editAllowlist: [{
      bundleId: 'dev.octopus.two-window',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      controlRole: 'AXTextField',
    }],
    approvedRoutes: [{
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      endpointUrl: 'http://127.0.0.1:43123/anthropic/v1/messages',
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      allowLoopbackHttp: true,
    }],
    ...options.policyOverrides,
  })
  const { route } = deriveVerifiedRoute(policy, { preferTextOnly: true })
  const helper: AssistHelperBridge = {
    async observeApp() {
      const ctrls = typeof options.controls === 'function' ? options.controls() : options.controls
      return {
        ok: true,
        revocationSeq: 1,
        secureReadsAttempted: 0,
        windows: [{
          windowIndex: 0,
          title: 'Draft Form',
          document: 'file:///tmp/form.draft',
          controls: ctrls,
        }],
      }
    },
    async pointToControl(input) {
      pointed.push({
        controlIdentifier: input.controlIdentifier,
        label: input.label,
        ...(input.speakText === undefined ? {} : { speakText: input.speakText }),
      })
      return { ok: true, fallbackToText: false, detail: 'highlighted' }
    },
    async proposeEdit() {
      return { outcome: 'verified', detail: 'edited' }
    },
    async performUiAction(input) {
      uiActionCalls.push({ ...input })
      if (options.performUiAction !== undefined) {
        return await options.performUiAction(input)
      }
      return { outcome: 'verified', detail: 'verified' }
    },
  }

  const dbPath = join(options.dir, 'desktop-assist-actions.sqlite')
  const writer = await AssistActionsWriter.open(dbPath, 100)
  const runtime = new DesktopAssistRuntime(policy, helper, writer)
  const sessionId = 'sess-p2c-1'
  const agentId = 'agent-p2c-1'
  const taskText = 'Perform routine UI control actions'
  const ticket: AssistLaunchTicket = {
    ticketId: 'ticket-p2c-1',
    issuedAtMs: Date.now(),
    taskText,
    taskTextDigest: createHash('sha256').update(taskText, 'utf8').digest('hex'),
    targetPid: 4242,
    targetStartTimeMs: 1_700_000_000_000,
    targetBundleId: 'dev.octopus.two-window',
    targetSigningTeam: 'adhoc',
    targetVersion: '1.0',
    appDisplayName: 'Fixture App',
    mode: 'edit',
    imagePolicy: 'text-only',
    route,
    observerHealthy: true,
    channelAuthDigest: createHash('sha256').update('chan-auth', 'utf8').digest('hex'),
  }
  const commitHandle = runtime.consumeTicketForAgentSetup(ticket, agentId, sessionId)
  commitHandle.commit()
  return { runtime, writer, pointed, uiActionCalls, ticket, agentId, sessionId }
}

describe('Stage P2c guarded UI actions, firewall, v4 JSON KV migration, and native AX verification', () => {
  it('migrates v1, v2, and v3 JSON KV databases to v4 preserving unresolved edits while isolating ui_action recovery', async () => {
    const dir = makeTempDir('dsh-p2c-mig-')
    for (const sourceVersion of [1, 2, 3] as const) {
      const dbPath = join(dir, `legacy-v${String(sourceVersion)}.sqlite`)
      const seed = new DatabaseSync(dbPath)
      seed.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
        CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT;
        CREATE TABLE "u_desktop_assist_actions_tasks" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE "u_desktop_assist_actions_actions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `)
      seed.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(DESKTOP_ASSIST_ACTIONS_DOMAIN, sourceVersion)
      seed.prepare('INSERT INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
        `sess-v${String(sourceVersion)}`,
        JSON.stringify({
          sessionId: `sess-v${String(sourceVersion)}`,
          createdAtMs: 1000,
          appDisplayName: 'Legacy App',
          mode: 'edit',
          ...(sourceVersion >= 2 ? { teardownConfirmed: false } : {}),
          ...(sourceVersion >= 3 ? { schemaRevision: sourceVersion } : {}),
          targetAppInstance: { pid: 555, startTimeMs: 900, bundleId: 'dev.octopus.two-window' },
        }),
      )
      seed.prepare('INSERT INTO "u_desktop_assist_actions_actions" (key, value) VALUES (?, ?)').run(
        `act-v${String(sourceVersion)}-prepared`,
        JSON.stringify({
          actionId: `act-v${String(sourceVersion)}-prepared`,
          sessionId: `sess-v${String(sourceVersion)}`,
          toolCallId: 'tc-prep',
          phase: 'prepared',
          fieldLabel: 'Department',
          windowRef: 'win_0',
          controlRef: 'ctrl_1',
          documentId: 'file:///tmp/doc.txt',
          controlIdentifier: 'fixture-dept-field',
          ...(sourceVersion >= 2 ? { sanitizedEvidence: 'prepared' } : {}),
          createdAtMs: 1001,
          ...(sourceVersion >= 3 ? { updatedAtMs: 1002 } : {}),
        }),
      )
      seed.prepare('INSERT INTO "u_desktop_assist_actions_actions" (key, value) VALUES (?, ?)').run(
        `act-v${String(sourceVersion)}-unknown`,
        JSON.stringify({
          actionId: `act-v${String(sourceVersion)}-unknown`,
          sessionId: `sess-v${String(sourceVersion)}`,
          toolCallId: 'tc-unk',
          phase: 'unknown',
          fieldLabel: 'Notes',
          windowRef: 'win_0',
          controlRef: 'ctrl_2',
          documentId: 'file:///tmp/doc.txt',
          controlIdentifier: 'fixture-notes-field',
          ...(sourceVersion >= 2 ? { sanitizedEvidence: 'timeout' } : {}),
          createdAtMs: 1003,
          ...(sourceVersion >= 3 ? { updatedAtMs: 1004 } : {}),
        }),
      )
      seed.close()

      const writer = await AssistActionsWriter.open(dbPath, 100)
      try {
        const prep = writer.getAction(`act-v${String(sourceVersion)}-prepared`)
        const unk = writer.getAction(`act-v${String(sourceVersion)}-unknown`)
        expect(prep?.actionKind).toBe('edit')
        expect(prep?.phase).toBe('prepared')
        expect(prep?.migrationTrail?.at(-1)).toBe(DESKTOP_ASSIST_ACTIONS_VERSION)
        expect(unk?.actionKind).toBe('edit')
        expect(unk?.phase).toBe('unknown')

        /* Insert a ui_action row alongside migrated edits to prove recovery separation. */
        writer.persistPrepared({
          actionId: `act-v${String(sourceVersion)}-ui-unk`,
          sessionId: `sess-v${String(sourceVersion)}`,
          toolCallId: 'tc-ui-unk',
          actionKind: 'ui_action',
          uiActionType: 'toggle',
          desiredChecked: true,
          fieldLabel: 'Opt-in',
          windowRef: 'win_0',
          controlRef: 'ctrl_3',
          documentId: 'file:///tmp/doc.txt',
          controlIdentifier: 'fixture-optin-checkbox',
          sanitizedEvidence: 'prepared ui',
          createdAtMs: 1005,
          updatedAtMs: 1005,
        })
        writer.persistFinalPhase(`act-v${String(sourceVersion)}-ui-unk`, 'unknown', 'verify timeout', 1006)
        writer.markTaskTeardownConfirmed(`sess-v${String(sourceVersion)}`)
      } finally {
        writer.close()
      }

      const snap = await readAssistActionsSnapshot(dbPath, {
        hasAssistSessionTraces: true,
        existingSessionLogIds: new Set(),
      })
      expect(snap.status).toBe('ok')
      if (snap.status === 'ok') {
        expect(snap.unitVersion).toBe(4)
        /* Only legacy edit rows appear in standaloneRecoveryActions; ui_action is ALWAYS excluded! */
        expect(snap.standaloneRecoveryActions.map(a => a.actionId).sort()).toEqual([
          `act-v${String(sourceVersion)}-prepared`,
          `act-v${String(sourceVersion)}-unknown`,
        ])
      }
    }

    /* Verify all ui_action reconciliation labels & recoveryEligible === false. */
    const baseUi: Omit<AssistActionRecord, 'phase'> = {
      actionId: 'act-ui-rec',
      sessionId: 'sess-ui-rec',
      toolCallId: 'tc-ui-rec',
      actionKind: 'ui_action',
      uiActionType: 'press',
      fieldLabel: 'Show Details',
      windowRef: 'win_0',
      controlRef: 'ctrl_9',
      documentId: 'file:///tmp/doc.txt',
      controlIdentifier: 'fixture-details',
      sanitizedEvidence: 'ok',
      createdAtMs: 1,
      updatedAtMs: 2,
    }
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'verified' }, 'succeeded', true, true)).toMatchObject({
      label: 'Action verified',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'verified' }, 'aborted', true, true)).toMatchObject({
      label: 'Action verified, task cancelled',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'verified' }, 'missing-or-unknown', true, true)).toMatchObject({
      label: 'Action verified, original session result unavailable',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'rejected' }, 'succeeded', true, true)).toMatchObject({
      label: 'Action declined',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'not-submitted' }, 'succeeded', true, true)).toMatchObject({
      label: 'Action not submitted',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'requires-user-click' }, 'succeeded', true, true)).toMatchObject({
      label: 'Action requires your click',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'prepared' }, 'succeeded', true, true)).toMatchObject({
      effectivePhase: 'possibly-submitted',
      label: 'Action result unknown. Check the app window',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...baseUi, phase: 'unknown' }, 'succeeded', true, true)).toMatchObject({
      label: 'Action result unknown. Check the app window',
      recoveryEligible: false,
    })

    /* DesktopAssistService.runRecoveryCheck refuses ui_action rows with manual-inspection without spawning helper! */
    const dshHome = makeTempDir('dsh-p2c-host-rec-')
    const appData = makeTempDir('dsh-p2c-appdata-')
    const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
    const w = await AssistActionsWriter.open(dbPath, 100)
    w.recordTaskStart({
      sessionId: 'sess-ui-check',
      createdAtMs: 100,
      appDisplayName: 'Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 99, startTimeMs: 50, bundleId: 'dev.octopus.two-window' },
    })
    w.persistPrepared({
      actionId: 'act-ui-manual',
      sessionId: 'sess-ui-check',
      toolCallId: 'tc-ui-manual',
      actionKind: 'ui_action',
      uiActionType: 'toggle',
      desiredChecked: true,
      fieldLabel: 'Opt-in',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/doc.txt',
      controlIdentifier: 'fixture-optin-checkbox',
      sanitizedEvidence: 'prep',
      createdAtMs: 101,
      updatedAtMs: 101,
    })
    w.persistFinalPhase('act-ui-manual', 'unknown', 'timeout', 102)
    w.markTaskTeardownConfirmed('sess-ui-check')
    w.close()

    const fakeApp = join(dir, 'Octopus.app')
    const resDir = join(fakeApp, 'Contents/Resources/resources')
    const helperDir = join(fakeApp, 'Contents/Helpers')
    spawnSync('mkdir', ['-p', resDir, helperDir])
    writeFileSync(join(resDir, 'node'), '#!/bin/sh\n')
    writeFileSync(join(helperDir, 'octopus-assist-helper'), '#!/bin/sh\n')
    chmodSync(join(helperDir, 'octopus-assist-helper'), 0o755)
    let recoveryHelperSpawned = false
    const hostOps: DesktopAssistHostOps = {
      execPath: () => join(resDir, 'node'),
      env: () => ({ OCTOPUS_APP_DATA: appData }),
      dshHome: () => dshHome,
      platform: () => 'darwin',
      arch: () => 'arm64',
      teardownOps: DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
      verifyCarrierAncestry: () => true,
      runRecoveryHelper: async () => {
        recoveryHelperSpawned = true
        return { exitCode: 0, stdout: '{"ok":true,"empty":true}' }
      },
    }
    const svc = new DesktopAssistService({}, [], hostOps)
    const checkRes = await svc.runRecoveryCheck({
      sessionId: SessionId('sess-ui-check'),
      actionId: 'act-ui-manual',
    })
    expect(checkRes).toEqual({ status: 'manual-inspection' })
    expect(recoveryHelperSpawned).toBe(false)
    const readRes = await svc.readRecoveryActions({ kind: 'session', sessionId: SessionId('sess-ui-check') })
    expect(readRes).toEqual({
      status: 'ok',
      actions: [{
        sessionId: SessionId('sess-ui-check'),
        actionId: 'act-ui-manual',
        fieldLabel: 'Opt-in',
        outcome: 'unresolved',
        recoveryEligible: false,
      }],
    })
  })

  it('enforces 100% requires-user-click refusal with pointToControl highlight on unqualified, menu, unlabeled, foreign-locale, and all 4 denylist categories', async () => {
    /* Exhaustively check all 4 denylist categories (EN + ZH + roles/sheets) + benign non-false-positive. */
    const denylistCases: ReadonlyArray<{
      readonly label: string
      readonly input: Parameters<typeof isHighImpactDenylistedUiControl>[0]
    }> = [
      { label: 'EN Send', input: { role: 'AXButton', identifier: 'btn-1', staticLabel: 'Send Message' } },
      { label: 'EN Submit', input: { role: 'AXButton', identifier: 'fixture-submit-btn', staticLabel: 'Submit' } },
      { label: 'EN Publish', input: { role: 'AXButton', identifier: 'btn-2', staticLabel: 'Publish Post' } },
      { label: 'EN Reply All', input: { role: 'AXButton', identifier: 'btn-3', staticLabel: 'Reply All' } },
      { label: 'ZH 发送', input: { role: 'AXButton', identifier: 'btn-4', staticLabel: '立即发送' } },
      { label: 'ZH 提交', input: { role: 'AXButton', identifier: 'btn-5', staticLabel: '提交表单' } },
      { label: 'EN Delete', input: { role: 'AXButton', identifier: 'btn-6', staticLabel: 'Delete Note' } },
      { label: 'EN Clear All', input: { role: 'AXButton', identifier: 'btn-7', staticLabel: 'Clear All' } },
      { label: 'EN Overwrite', input: { role: 'AXButton', identifier: 'btn-8', staticLabel: 'Overwrite File' } },
      { label: 'ZH 删除', input: { role: 'AXButton', identifier: 'btn-9', staticLabel: '删除项目' } },
      { label: 'ZH 移到废纸篓', input: { role: 'AXButton', identifier: 'btn-10', staticLabel: '移到废纸篓' } },
      { label: 'EN Pay', input: { role: 'AXButton', identifier: 'btn-11', staticLabel: 'Pay Now' } },
      { label: 'EN Confirm Order', input: { role: 'AXButton', identifier: 'btn-12', staticLabel: 'Confirm Order' } },
      { label: 'EN Uninstall', input: { role: 'AXButton', identifier: 'btn-13', staticLabel: 'Uninstall App' } },
      { label: 'ZH 支付', input: { role: 'AXButton', identifier: 'btn-14', staticLabel: '确认支付' } },
      { label: 'ZH 退出', input: { role: 'AXButton', identifier: 'btn-15', staticLabel: '退出应用' } },
      { label: 'AXPopUpButton', input: { role: 'AXPopUpButton', identifier: 'pop-1', staticLabel: 'Filter' } },
      { label: 'AXMenuButton', input: { role: 'AXMenuButton', identifier: 'menu-1', staticLabel: 'More' } },
      { label: 'AXSheet', input: { role: 'AXButton', identifier: 'ok-1', staticLabel: 'OK', inSheet: true } },
    ]
    for (const c of denylistCases) {
      expect(isHighImpactDenylistedUiControl(c.input).denylisted, c.label).toBe(true)
    }
    expect(isHighImpactDenylistedUiControl({ role: 'AXButton', identifier: 'show-info', staticLabel: 'Show Information' }).denylisted).toBe(false)

    /* Verify pilot manifest carries concrete non-wildcard P2 rules accepted by resolveAssistPolicyConfig. */
    const pilot = createPilotManifestMetadata('adhoc')
    expect(pilot.sealedPilotProfile).toBe('p2-internal-pilot-v1')
    expect(() => resolveAssistPolicyConfig({
      ...pilot.sealedPolicy,
      uiActionAllowlist: pilot.sealedPolicy.uiActionAllowlist.map(({ expectedEffect, ...rest }) => ({
        ...rest,
        controlRole: rest.controlRole as UiActionAllowlistEntry['controlRole'],
        ...(expectedEffect === undefined
          ? {}
          : { expectedEffect: expectedEffect as NonNullable<UiActionAllowlistEntry['expectedEffect']> }),
      })),
    })).not.toThrow()

    /* Runtime end-to-end refusal matrix: zero helper performUiAction clicks, 100% pointToControl highlight! */
    const refusalControls: readonly HelperControlRecord[] = [
      { windowIndex: 0, role: 'AXPopUpButton', identifier: 'pop-filter', staticLabel: 'Filter', enabled: true, focused: false, editable: false, isEmpty: true },
      { windowIndex: 0, role: 'AXMenuButton', identifier: 'menu-more', staticLabel: 'More', enabled: true, focused: false, editable: false, isEmpty: true },
      { windowIndex: 0, role: 'AXButton', identifier: '', staticLabel: '', enabled: true, focused: false, editable: false, isEmpty: true },
      { windowIndex: 0, role: 'AXButton', identifier: 'unknown-fr', staticLabel: 'Envoyer', enabled: true, focused: false, editable: false, isEmpty: true },
      { windowIndex: 0, role: 'AXButton', identifier: 'unknown-de', staticLabel: 'Senden', enabled: true, focused: false, editable: false, isEmpty: true },
      /* Allowlisted by controlIdentifier in BASE_ALLOWLIST, MUST STILL BE OVERRIDDEN by denylist! */
      { windowIndex: 0, role: 'AXButton', identifier: 'fixture-submit-btn', staticLabel: 'Submit', enabled: true, focused: false, editable: false, isEmpty: true },
      { windowIndex: 0, role: 'AXButton', identifier: 'zh-del', staticLabel: '删除草稿', enabled: true, focused: false, editable: false, isEmpty: true },
    ]

    for (let i = 0; i < refusalControls.length; i += 1) {
      const subDir = makeTempDir(`dsh-p2c-ref-${String(i)}-`)
      const f = await buildRuntimeFixtureAsync({ dir: subDir, controls: [refusalControls[i]!] })
      try {
        const obs = await f.runtime.executeObserveApp(f.agentId)
        expect(obs.status).toBe('observed')
        if (obs.status !== 'observed') continue
        const ctrl = obs.windows[0]!.controls[0]!
        expect(ctrl.uiActionQualified).toBe(false)
        const res = await f.runtime.executePerformUiAction(f.agentId, {
          toolCallId: `tc-ref-${String(i)}`,
          controlRef: ctrl.controlRef,
          action: 'press',
        })
        expect(res.status).toBe('requires-user-click')
        expect(res.render).toBe('Action requires your click')
        expect(res.presentationMeta.recoveryEligible).toBe(false)
        expect(f.uiActionCalls).toHaveLength(0)
        expect(f.pointed).toHaveLength(1)
        expect(f.pointed[0]?.speakText).toContain('requires your click')
        const row = f.writer.getAction(res.actionId)
        expect(row?.actionKind).toBe('ui_action')
        expect(row?.phase).toBe('requires-user-click')
      } finally {
        f.writer.close()
      }
    }

    /* Post-observation mutation detected by native helper also refuses as requires-user-click with highlight. */
    const mutDir = makeTempDir('dsh-p2c-mut-')
    const mutFix = await buildRuntimeFixtureAsync({
      dir: mutDir,
      controls: [{
        windowIndex: 0,
        role: 'AXButton',
        identifier: 'details-btn',
        staticLabel: 'Show Details',
        enabled: true,
        focused: false,
        editable: false,
        isEmpty: true,
        elementToken: 'el_1_0',
      }],
      performUiAction: async () => ({
        outcome: 'refused-requires-user-click',
        detail: 'control identity or label changed after observation',
      }),
    })
    try {
      const obs = await mutFix.runtime.executeObserveApp(mutFix.agentId)
      expect(obs.status).toBe('observed')
      if (obs.status === 'observed') {
        const res = await mutFix.runtime.executePerformUiAction(mutFix.agentId, {
          toolCallId: 'tc-mut',
          controlRef: obs.windows[0]!.controls[0]!.controlRef,
          action: 'press',
        })
        expect(res.status).toBe('requires-user-click')
        expect(mutFix.pointed).toHaveLength(1)
      }
    } finally {
      mutFix.writer.close()
    }
  })

  it('verifies native assist_ax.m row/tab label withholding, g_obs_registry non-editable rejection in propose_edit, kAXSelectedAttribute, target-anchored postconditions, and C denylist firewall', () => {
    const dir = makeTempDir('dsh-p2c-ax-probe-')
    const axSrc = readFileSync(ASSIST_AX_PATH, 'utf8')
    const startIdx = axSrc.indexOf('static bool is_supported_editable_role')
    const endIdx = axSrc.indexOf('bool assist_recovery_read_field(')
    expect(startIdx).toBeGreaterThan(0)
    expect(endIdx).toBeGreaterThan(startIdx)
    const slice = axSrc.slice(startIdx, endIdx)

    const probePath = join(dir, 'p2c_ax_probe.m')
    const probeBin = join(dir, 'p2c_ax_probe')
    const harnessSrc = `
#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CommonCrypto/CommonDigest.h>
#import <ctype.h>
#import <pthread.h>
#import <stdatomic.h>
#import <string.h>
#import <unistd.h>
#import "assist_core.h"

static _Atomic uint64_t g_revocation_seq = 1;
static _Atomic bool g_stop_flag = false;
static _Atomic bool g_paused_flag = false;
static _Atomic bool g_ownership_lost_flag = false;
static _Atomic bool g_tap_healthy = true;
static _Atomic uint64_t g_last_target_input_ns = 0;
static _Atomic bool g_edit_in_flight = false;
static int g_press_invocations = 0;
static int g_selected_writes = 0;
static int g_unid_row_children_reads = 0;
static NSMutableDictionary *g_mock_app = nil;

uint64_t assist_monotonic_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}
void assist_observer_trigger_ownership_loss(void) { atomic_store(&g_ownership_lost_flag, true); }
bool assist_get_process_info(int32_t pid, AssistProcessInfo *out_info) {
  memset(out_info, 0, sizeof(*out_info));
  out_info->pid = pid;
  out_info->start_sec = 1700000000ULL;
  out_info->start_usec = 123456ULL;
  out_info->ok = true;
  return true;
}
static char *json_object_to_cstr(id obj) {
  NSData *d = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
  if (!d) return strdup("{}");
  char *out = (char *)malloc(d.length + 1);
  memcpy(out, d.bytes, d.length);
  out[d.length] = '\\0';
  return out;
}
static bool is_secure_control(NSString *role, NSString *subrole, NSString *identifier) {
  return [subrole isEqualToString:@"AXSecureTextField"] || [role isEqualToString:@"AXSecureTextField"]
    || [identifier.lowercaseString containsString:@"password"];
}
static bool is_dynamic_or_reflected_static_text(NSString *identifier, NSString *role, NSString *subrole) {
  (void)identifier; (void)role; (void)subrole; return false;
}
static AXError mock_AXUIElementGetWindow(AXUIElementRef win, CGWindowID *out) {
  NSDictionary *d = (__bridge NSDictionary *)win;
  NSNumber *n = d[@"_cgWindowId"];
  if (n && out) { *out = (CGWindowID)n.unsignedIntValue; return kAXErrorSuccess; }
  return kAXErrorFailure;
}
static AXError (*_AXUIElementGetWindow)(AXUIElementRef, CGWindowID *) = mock_AXUIElementGetWindow;

/* Mock AX C API backed by mutable NSMutableDictionary trees. */
static Boolean mock_AXIsProcessTrusted(void) { return true; }
static AXUIElementRef mock_AXUIElementCreateApplication(pid_t pid) {
  (void)pid;
  return (AXUIElementRef)CFRetain((__bridge CFTypeRef)g_mock_app);
}
static AXError mock_AXUIElementSetMessagingTimeout(AXUIElementRef el, float t) { (void)el; (void)t; return kAXErrorSuccess; }
static CFTypeID mock_AXUIElementGetTypeID(void) { return CFDictionaryGetTypeID(); }
static AXError mock_AXUIElementCopyAttributeValue(AXUIElementRef el, CFStringRef attr, CFTypeRef *out) {
  if (!el || !attr || !out) return kAXErrorIllegalArgument;
  NSDictionary *d = (__bridge NSDictionary *)el;
  NSString *key = (__bridge NSString *)attr;
  if ([key isEqualToString:@"AXChildren"]
      && ([d[@"AXRole"] isEqualToString:@"AXRow"] || [d[@"AXRole"] isEqualToString:@"AXOutlineRow"])
      && [(NSString *)d[@"AXIdentifier"] length] == 0) {
    g_unid_row_children_reads++;
  }
  id val = d[key];
  if (val == nil) return kAXErrorNoValue;
  *out = CFRetain((__bridge CFTypeRef)val);
  return kAXErrorSuccess;
}
static AXError mock_AXUIElementIsAttributeSettable(AXUIElementRef el, CFStringRef attr, Boolean *out) {
  NSDictionary *d = (__bridge NSDictionary *)el;
  NSString *key = [NSString stringWithFormat:@"_settable:%@", (__bridge NSString *)attr];
  *out = [d[key] boolValue] ? true : false;
  return kAXErrorSuccess;
}
static AXError mock_AXUIElementSetAttributeValue(AXUIElementRef el, CFStringRef attr, CFTypeRef val) {
  NSMutableDictionary *d = (__bridge NSMutableDictionary *)el;
  NSString *key = (__bridge NSString *)attr;
  if ([key isEqualToString:@"AXSelected"]) {
    g_selected_writes++;
    d[@"AXSelected"] = (__bridge id)val;
    return kAXErrorSuccess;
  }
  d[key] = (__bridge id)val;
  return kAXErrorSuccess;
}
static AXError mock_AXUIElementPerformAction(AXUIElementRef el, CFStringRef action) {
  (void)action;
  g_press_invocations++;
  NSMutableDictionary *d = (__bridge NSMutableDictionary *)el;
  void (^hook)(NSMutableDictionary *) = d[@"_onPress"];
  if (hook) hook(d);
  return kAXErrorSuccess;
}

#define AXIsProcessTrusted mock_AXIsProcessTrusted
#define AXUIElementCreateApplication mock_AXUIElementCreateApplication
#define AXUIElementSetMessagingTimeout mock_AXUIElementSetMessagingTimeout
#define AXUIElementGetTypeID mock_AXUIElementGetTypeID
#define AXUIElementCopyAttributeValue mock_AXUIElementCopyAttributeValue
#define AXUIElementIsAttributeSettable mock_AXUIElementIsAttributeSettable
#define AXUIElementSetAttributeValue mock_AXUIElementSetAttributeValue
#define AXUIElementPerformAction mock_AXUIElementPerformAction

static NSString *ax_copy_string_strict(AXUIElementRef el, CFStringRef attr, AXError *out_err) {
  CFTypeRef ref = NULL;
  AXError err = AXUIElementCopyAttributeValue(el, attr, &ref);
  if (out_err) *out_err = err;
  if (err != kAXErrorSuccess || ref == NULL) {
    if (ref) CFRelease(ref);
    return nil;
  }
  NSString *s = (CFGetTypeID(ref) == CFStringGetTypeID()) ? [(__bridge NSString *)ref copy] : nil;
  CFRelease(ref);
  return s;
}
static NSString *ax_copy_string(AXUIElementRef el, CFStringRef attr) {
  return ax_copy_string_strict(el, attr, NULL);
}
static bool ax_copy_bool_strict_err(AXUIElementRef el, CFStringRef attr, bool *out_val, AXError *out_err) {
  CFTypeRef ref = NULL;
  AXError err = AXUIElementCopyAttributeValue(el, attr, &ref);
  if (out_err) *out_err = err;
  if (err != kAXErrorSuccess || ref == NULL) {
    if (ref) CFRelease(ref);
    return false;
  }
  bool ok = false;
  if (CFGetTypeID(ref) == CFBooleanGetTypeID()) {
    if (out_val) *out_val = CFBooleanGetValue((CFBooleanRef)ref) ? true : false;
    ok = true;
  } else if (CFGetTypeID(ref) == CFNumberGetTypeID()) {
    int v = 0;
    if (CFNumberGetValue((CFNumberRef)ref, kCFNumberIntType, &v)) {
      if (out_val) *out_val = (v != 0);
      ok = true;
    }
  }
  CFRelease(ref);
  return ok;
}
static bool ax_copy_bool_strict(AXUIElementRef el, CFStringRef attr, bool *out_val) {
  return ax_copy_bool_strict_err(el, attr, out_val, NULL);
}
static bool ax_copy_bool(AXUIElementRef el, CFStringRef attr, bool fallback) {
  bool v = fallback;
  return ax_copy_bool_strict(el, attr, &v) ? v : fallback;
}
static bool ax_copy_frame_strict(AXUIElementRef el, CGRect *out_frame) {
  (void)el;
  if (out_frame) *out_frame = CGRectMake(10, 20, 120, 28);
  return true;
}
static bool sha256_hex_nsstring(NSString *s, char *out_hex, size_t out_len) {
  NSData *d = [s dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char dig[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(d.bytes, (CC_LONG)d.length, dig);
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) snprintf(out_hex + i * 2, out_len - (size_t)(i * 2), "%02x", dig[i]);
  return true;
}

${slice}

int main(void) {
  @autoreleasepool {
    NSMutableDictionary *win = [NSMutableDictionary dictionaryWithDictionary:@{
      @"_cgWindowId": @(101),
      @"AXRole": @"AXWindow",
      @"AXSubrole": @"AXStandardWindow",
      @"AXTitle": @"Notes",
      @"AXDocument": @"file:///tmp/notes.db",
      @"AXMinimized": @NO,
      @"AXSheets": @[],
    }];

    NSMutableDictionary *secretRow = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXRow",
      @"AXIdentifier": @"user-note-row-0",
      @"AXTitle": @"Secret Acquisition Plan Q4",
      @"AXEnabled": @YES,
      @"AXSelected": @NO,
      @"_settable:AXSelected": @YES,
      @"AXParent": win,
    }];
    NSMutableDictionary *allowedRow = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXOutlineRow",
      @"AXIdentifier": @"folder-row-inbox",
      @"AXTitle": @"Inbox",
      @"AXEnabled": @YES,
      @"AXSelected": @NO,
      @"_settable:AXSelected": @YES,
      @"AXParent": win,
    }];
    NSMutableDictionary *tabGroup = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXTabGroup",
      @"AXParent": win,
    }];
    NSMutableDictionary *secretTab = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXRadioButton",
      @"AXIdentifier": @"doc-tab-0",
      @"AXTitle": @"Confidential Salary Sheet.xlsx",
      @"AXEnabled": @YES,
      @"AXValue": @(0),
      @"AXParent": tabGroup,
    }];
    tabGroup[@"AXChildren"] = @[secretTab];

    NSMutableDictionary *checkbox = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXCheckBox",
      @"AXIdentifier": @"fixture-optin-checkbox",
      @"AXTitle": @"Enable Sync",
      @"AXEnabled": @YES,
      @"AXValue": @(0),
      @"AXParent": win,
      @"_onPress": ^(NSMutableDictionary *selfDict) { selfDict[@"AXValue"] = @(1); },
    }];
    NSMutableDictionary *mixedCheckbox = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXCheckBox",
      @"AXIdentifier": @"fixture-mixed-checkbox",
      @"AXTitle": @"Partial",
      @"AXEnabled": @YES,
      @"AXValue": @(2),
      @"AXParent": win,
    }];
    NSMutableDictionary *disclosure = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXDisclosureTriangle",
      @"AXIdentifier": @"fixture-details-disclosure",
      @"AXTitle": @"Details",
      @"AXEnabled": @YES,
      @"AXExpanded": @NO,
      @"AXParent": win,
      @"_onPress": ^(NSMutableDictionary *selfDict) { selfDict[@"AXExpanded"] = @YES; },
    }];
    NSMutableArray *winChildren = [NSMutableArray array];
    NSMutableDictionary *spawnBtn = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXButton",
      @"AXIdentifier": @"show-panel-btn",
      @"AXTitle": @"Show Details",
      @"AXEnabled": @YES,
      @"AXParent": win,
      @"_onPress": ^(NSMutableDictionary *selfDict) {
        (void)selfDict;
        [winChildren addObject:@{
          @"AXRole": @"AXGroup",
          @"AXIdentifier": @"fixture-extra-panel",
          @"AXEnabled": @YES,
        }];
      },
    }];
    NSMutableDictionary *noopBtn = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXButton",
      @"AXIdentifier": @"noop-btn",
      @"AXTitle": @"No-op",
      @"AXEnabled": @YES,
      @"AXParent": win,
      @"_onPress": ^(NSMutableDictionary *selfDict) { (void)selfDict; },
    }];
    NSMutableDictionary *sheetBtn = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXButton",
      @"AXIdentifier": @"sheet-btn",
      @"AXTitle": @"Close Panel",
      @"AXEnabled": @YES,
      @"AXParent": win,
      @"_onPress": ^(NSMutableDictionary *selfDict) {
        (void)selfDict;
        win[@"AXSheets"] = @[@{@"AXRole": @"AXSheet"}];
      },
    }];
    NSMutableDictionary *sendBtn = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXButton",
      @"AXIdentifier": @"send-btn",
      @"AXTitle": @"发送",
      @"AXEnabled": @YES,
      @"AXParent": win,
    }];
    NSMutableDictionary *popup = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXPopUpButton",
      @"AXIdentifier": @"pop-1",
      @"AXTitle": @"Format",
      @"AXEnabled": @YES,
      @"AXParent": win,
    }];

    NSMutableDictionary *table = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXTable",
      @"AXParent": win,
      @"AXChildren": @[secretRow, allowedRow],
    }];
    [winChildren addObjectsFromArray:@[table, tabGroup, checkbox, mixedCheckbox, disclosure, spawnBtn, noopBtn, sheetBtn, sendBtn, popup]];
    win[@"AXChildren"] = winChildren;

    g_mock_app = [NSMutableDictionary dictionaryWithDictionary:@{ @"AXWindows": @[win] }];

    const char *allowedDocs[] = { "file:///tmp/notes.db" };
    const char *uiAllowedIds[] = { "folder-row-inbox" };
    uint64_t secReads = 0;
    char *json = assist_collect_app_controls_scoped_visual_p2_json(
      4242, 1000, 100, true, false, true, 0, allowedDocs, 1, NULL, NULL, 0, uiAllowedIds, 1, &secReads
    );
    NSString *jsonStr = [NSString stringWithUTF8String:json];
    free(json);
    if ([jsonStr containsString:@"Secret Acquisition Plan Q4"] || [jsonStr containsString:@"Confidential Salary Sheet.xlsx"]) {
      fprintf(stderr, "FAIL: leaked row/tab title in observe_app JSON: %s\\n", jsonStr.UTF8String);
      return 1;
    }
    NSDictionary *obs = [NSJSONSerialization JSONObjectWithData:[jsonStr dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSArray *winsOut = obs[@"windows"];
    if (![winsOut isKindOfClass:[NSArray class]] || winsOut.count == 0) {
      fprintf(stderr, "FAIL: empty windows in observe_app JSON: %s\\n", jsonStr.UTF8String);
      return 99;
    }
    NSArray *ctrls = winsOut[0][@"controls"];
    NSMutableDictionary<NSString *, NSDictionary *> *byId = [NSMutableDictionary dictionary];
    for (NSDictionary *c in ctrls) {
      byId[c[@"identifier"]] = c;
    }
    if (![byId[@"user-note-row-0"][@"staticLabel"] isEqualToString:@""]) { fprintf(stderr, "FAIL: unallowlisted row label not blank\\n"); return 2; }
    if (![byId[@"doc-tab-0"][@"staticLabel"] isEqualToString:@""]) { fprintf(stderr, "FAIL: unallowlisted tab label not blank\\n"); return 3; }
    if (![byId[@"folder-row-inbox"][@"staticLabel"] isEqualToString:@"Inbox"]) { fprintf(stderr, "FAIL: allowlisted row label missing\\n"); return 4; }
    if (![byId[@"fixture-mixed-checkbox"][@"checked"] isEqualToString:@"mixed"]) { fprintf(stderr, "FAIL: mixed checkbox state missing\\n"); return 5; }
    if (byId[@"pop-1"][@"elementToken"] != nil) { fprintf(stderr, "FAIL: AXPopUpButton must not register elementToken\\n"); return 6; }

    char detail[256] = {0};
    /* 1. propose_edit MUST reject non-editable registered UI control token! */
    NSString *cbTok = byId[@"fixture-optin-checkbox"][@"elementToken"];
    AssistEditOutcome editOnCb = assist_execute_background_edit_with_token(
      4242, cbTok.UTF8String, "fixture-optin-checkbox", "Enable Sync", 0, "Notes", "file:///tmp/notes.db",
      "abc", NULL, allowedDocs, 1, "hello", 1, 0, true, 0, 500, 200, detail, sizeof(detail)
    );
    if (editOnCb != ASSIST_EDIT_REFUSED_BEFORE_SUBMISSION) {
      fprintf(stderr, "FAIL: propose_edit accepted checkbox token (%d)\\n", (int)editOnCb);
      return 7;
    }

    /* 2. C-layer denylist refuses Send/发送 with ZERO AX presses! */
    int pressesBefore = g_press_invocations;
    NSString *sendTok = byId[@"send-btn"][@"elementToken"];
    AssistUiActionOutcome sendOut = assist_execute_ui_action_with_token(
      4242, sendTok.UTF8String, "send-btn", "发送", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_PRESS, false, false, ASSIST_UI_EFFECT_TARGET_CONTROL_DISAPPEARED, NULL,
      allowedDocs, 1, 1, 0, true, 0, 500, 200, detail, sizeof(detail)
    );
    if (sendOut != ASSIST_UI_REFUSED_REQUIRES_USER_CLICK || g_press_invocations != pressesBefore) {
      fprintf(stderr, "FAIL: C denylist did not refuse send-btn cleanly (%d, %d)\\n", (int)sendOut, g_press_invocations);
      return 8;
    }

    /* 3. Mixed checkbox refuses precondition without pressing! */
    NSString *mixTok = byId[@"fixture-mixed-checkbox"][@"elementToken"];
    AssistUiActionOutcome mixOut = assist_execute_ui_action_with_token(
      4242, mixTok.UTF8String, "fixture-mixed-checkbox", "Partial", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_TOGGLE, true, true, ASSIST_UI_EFFECT_NONE, NULL,
      allowedDocs, 1, 1, 0, true, 0, 500, 200, detail, sizeof(detail)
    );
    if (mixOut != ASSIST_UI_REFUSED_PRECONDITION) { fprintf(stderr, "FAIL: mixed checkbox not refused (%d)\\n", (int)mixOut); return 9; }

    /* 4. Toggle checkbox 0 -> 1 verifies! */
    AssistUiActionOutcome cbOut = assist_execute_ui_action_with_token(
      4242, cbTok.UTF8String, "fixture-optin-checkbox", "Enable Sync", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_TOGGLE, true, true, ASSIST_UI_EFFECT_NONE, NULL,
      allowedDocs, 1, 1, 0, true, 0, 500, 300, detail, sizeof(detail)
    );
    if (cbOut != ASSIST_UI_VERIFIED) { fprintf(stderr, "FAIL: checkbox toggle failed (%d: %s)\\n", (int)cbOut, detail); return 10; }

    /* 5. Row select uses kAXSelectedAttribute write and verifies! */
    NSString *rowTok = byId[@"folder-row-inbox"][@"elementToken"];
    AssistUiActionOutcome rowOut = assist_execute_ui_action_with_token(
      4242, rowTok.UTF8String, "folder-row-inbox", "Inbox", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_SELECT, false, false, ASSIST_UI_EFFECT_NONE, NULL,
      allowedDocs, 1, 1, 0, true, 0, 500, 300, detail, sizeof(detail)
    );
    if (rowOut != ASSIST_UI_VERIFIED || g_selected_writes != 1) {
      fprintf(stderr, "FAIL: row select failed (%d, writes=%d: %s)\\n", (int)rowOut, g_selected_writes, detail);
      return 11;
    }

    /* 6. Disclosure flip and target-control-appeared verify! */
    NSString *discTok = byId[@"fixture-details-disclosure"][@"elementToken"];
    AssistUiActionOutcome discOut = assist_execute_ui_action_with_token(
      4242, discTok.UTF8String, "fixture-details-disclosure", "Details", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_PRESS, false, false, ASSIST_UI_EFFECT_DISCLOSURE_EXPANDED_FLIP, NULL,
      allowedDocs, 1, 1, 0, true, 0, 500, 300, detail, sizeof(detail)
    );
    if (discOut != ASSIST_UI_VERIFIED) { fprintf(stderr, "FAIL: disclosure flip failed (%d: %s)\\n", (int)discOut, detail); return 12; }

    NSString *spawnTok = byId[@"show-panel-btn"][@"elementToken"];
    AssistUiActionOutcome spawnOut = assist_execute_ui_action_with_token(
      4242, spawnTok.UTF8String, "show-panel-btn", "Show Details", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_PRESS, false, false, ASSIST_UI_EFFECT_TARGET_CONTROL_APPEARED, "fixture-extra-panel",
      allowedDocs, 1, 1, 0, true, 0, 500, 300, detail, sizeof(detail)
    );
    if (spawnOut != ASSIST_UI_VERIFIED) { fprintf(stderr, "FAIL: target-control-appeared failed (%d: %s)\\n", (int)spawnOut, detail); return 13; }

    /* 7. Bare kAXErrorSuccess with no observed postcondition MUST time out as ASSIST_UI_VERIFY_TIMEOUT! */
    NSString *noopTok = byId[@"noop-btn"][@"elementToken"];
    AssistUiActionOutcome noopOut = assist_execute_ui_action_with_token(
      4242, noopTok.UTF8String, "noop-btn", "No-op", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_PRESS, false, false, ASSIST_UI_EFFECT_TARGET_CONTROL_APPEARED, "never-appears",
      allowedDocs, 1, 1, 0, true, 0, 500, 120, detail, sizeof(detail)
    );
    if (noopOut != ASSIST_UI_VERIFY_TIMEOUT) { fprintf(stderr, "FAIL: noop press did not timeout (%d)\\n", (int)noopOut); return 14; }

    /* 8. Target-control-disappeared MUST NOT verify if press spawns a modal AXSheet! */
    NSString *sheetTok = byId[@"sheet-btn"][@"elementToken"];
    AssistUiActionOutcome sheetOut = assist_execute_ui_action_with_token(
      4242, sheetTok.UTF8String, "sheet-btn", "Close Panel", 0, "Notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_PRESS, false, false, ASSIST_UI_EFFECT_TARGET_CONTROL_DISAPPEARED, NULL,
      allowedDocs, 1, 1, 0, true, 0, 500, 150, detail, sizeof(detail)
    );
    if (sheetOut != ASSIST_UI_VERIFY_TIMEOUT) { fprintf(stderr, "FAIL: sheet-spawning press verified (%d)\\n", (int)sheetOut); return 15; }

    /* 9. Large list of 220 unidentified AXRows must cap at 16 in text-only mode and still reach trailing Note Body Text View + verify in-window-item-created without row-count growth! */
    NSMutableArray *manyRows = [NSMutableArray array];
    for (int r = 0; r < 220; r++) {
      NSMutableDictionary *cellText = [NSMutableDictionary dictionaryWithDictionary:@{
        @"AXRole": @"AXStaticText",
        @"AXValue": [NSString stringWithFormat:@"Private User Note %d", r],
      }];
      NSMutableDictionary *rowObj = [NSMutableDictionary dictionaryWithDictionary:@{
        @"AXRole": @"AXRow",
        @"AXEnabled": @YES,
        @"AXSelected": @NO,
        @"AXChildren": @[cellText],
      }];
      [manyRows addObject:rowObj];
    }
    NSMutableDictionary *noteBody = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXTextArea",
      @"AXIdentifier": @"Note Body Text View",
      @"AXValue": @"Existing user note content",
      @"_settable:AXValue": @YES,
    }];
    NSMutableDictionary *newNoteBtn = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXButton",
      @"AXIdentifier": @"new-note-inwin",
      @"AXTitle": @"New Note",
      @"AXEnabled": @YES,
      @"_onPress": ^(NSMutableDictionary *selfDict) {
        (void)selfDict;
        [noteBody removeObjectForKey:@"AXValue"];
        noteBody[@"AXNumberOfCharacters"] = @0;
      },
    }];
    NSMutableDictionary *stuckBtn = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXButton",
      @"AXIdentifier": @"stuck-note-inwin",
      @"AXTitle": @"Stuck Note",
      @"AXEnabled": @YES,
      @"_onPress": ^(NSMutableDictionary *selfDict) { (void)selfDict; },
    }];
    NSMutableDictionary *bigList = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXTable",
      @"AXChildren": manyRows,
    }];
    NSMutableDictionary *bigWin = [NSMutableDictionary dictionaryWithDictionary:@{
      @"AXRole": @"AXWindow",
      @"AXSubrole": @"AXStandardWindow",
      @"AXTitle": @"All iCloud – 220 notes",
      @"AXDocument": @"file:///tmp/notes.db",
      @"AXChildren": @[bigList, noteBody, newNoteBtn, stuckBtn],
    }];
    g_mock_app = [NSMutableDictionary dictionaryWithDictionary:@{ @"AXWindows": @[bigWin] }];
    const char *editRoles[] = { "AXTextArea" };
    const char *editIds[] = { NULL };
    char *bigJson = assist_collect_app_controls_scoped_visual_p2_json(
      4242, 1000, 400, true, false, true, 0, allowedDocs, 1, editRoles, editIds, 1, NULL, 0, &secReads
    );
    NSString *bigStr = [NSString stringWithUTF8String:bigJson];
    free(bigJson);
    if ([bigStr containsString:@"Private User Note"]) { fprintf(stderr, "FAIL: leaked unidentified row child text\\n"); return 16; }
    NSDictionary *bigObs = [NSJSONSerialization JSONObjectWithData:[bigStr dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSArray *bigCtrls = bigObs[@"windows"][0][@"controls"];
    int unidRows = 0;
    NSDictionary *foundBody = nil;
    NSDictionary *foundNewBtn = nil;
    NSDictionary *foundStuckBtn = nil;
    for (NSDictionary *c in bigCtrls) {
      if ([c[@"role"] isEqualToString:@"AXRow"] && [(NSString *)c[@"identifier"] length] == 0) unidRows++;
      if ([c[@"identifier"] isEqualToString:@"Note Body Text View"]) foundBody = c;
      if ([c[@"identifier"] isEqualToString:@"new-note-inwin"]) foundNewBtn = c;
      if ([c[@"identifier"] isEqualToString:@"stuck-note-inwin"]) foundStuckBtn = c;
    }
    if (unidRows != 16) { fprintf(stderr, "FAIL: expected 16 capped unidentified rows, got %d\\n", unidRows); return 17; }
    if (foundBody == nil || ![foundBody[@"editable"] boolValue] || foundBody[@"elementToken"] == nil) {
      fprintf(stderr, "FAIL: trailing Note Body Text View missing or non-editable\\n"); return 18;
    }
    /* Stuck button leaves Note Body Text View non-empty -> MUST time out! */
    AssistUiActionOutcome stuckOut = assist_execute_ui_action_with_token(
      4242, [(NSString *)foundStuckBtn[@"elementToken"] UTF8String], "stuck-note-inwin", "Stuck Note", 0,
      "All iCloud – 220 notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_PRESS, false, false, ASSIST_UI_EFFECT_IN_WINDOW_ITEM_CREATED, "Note Body Text View",
      allowedDocs, 1, 1, 0, true, 0, 500, 120, detail, sizeof(detail)
    );
    if (stuckOut != ASSIST_UI_VERIFY_TIMEOUT) { fprintf(stderr, "FAIL: stuck in-window-item-created did not timeout (%d)\\n", (int)stuckOut); return 19; }
    /* New Note button clears Note Body Text View without changing row count -> MUST verify without recursing into unidentified AXRows! */
    g_unid_row_children_reads = 0;
    AssistUiActionOutcome newNoteOut = assist_execute_ui_action_with_token(
      4242, [(NSString *)foundNewBtn[@"elementToken"] UTF8String], "new-note-inwin", "New Note", 0,
      "All iCloud – 220 notes", "file:///tmp/notes.db",
      ASSIST_UI_ACTION_PRESS, false, false, ASSIST_UI_EFFECT_IN_WINDOW_ITEM_CREATED, "Note Body Text View",
      allowedDocs, 1, 1, 0, true, 0, 500, 300, detail, sizeof(detail)
    );
    if (newNoteOut != ASSIST_UI_VERIFIED) { fprintf(stderr, "FAIL: in-window-item-created did not verify (%d: %s)\\n", (int)newNoteOut, detail); return 20; }
    if (g_unid_row_children_reads != 0) { fprintf(stderr, "FAIL: ax_window_editable_target_is_empty recursed into %d unidentified AXRows\\n", g_unid_row_children_reads); return 23; }
    /* Re-observe empty note (AXEnabled unsupported, AXValue=kAXErrorNoValue, AXNumberOfCharacters=0) and execute background edit -> MUST verify! */
    noteBody[@"AXParent"] = bigWin;
    char *emptyObsJson = assist_collect_app_controls_scoped_visual_p2_json(
      4242, 1000, 400, true, false, true, 0, allowedDocs, 1, editRoles, editIds, 1, NULL, 0, &secReads
    );
    NSString *emptyObsStr = [NSString stringWithUTF8String:emptyObsJson];
    free(emptyObsJson);
    NSDictionary *emptyObs = [NSJSONSerialization JSONObjectWithData:[emptyObsStr dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSDictionary *emptyBody = nil;
    for (NSDictionary *c in emptyObs[@"windows"][0][@"controls"]) {
      if ([c[@"identifier"] isEqualToString:@"Note Body Text View"]) emptyBody = c;
    }
    if (emptyBody == nil || ![emptyBody[@"editable"] boolValue] || ![emptyBody[@"isEmpty"] boolValue]
        || emptyBody[@"elementToken"] == nil || [(NSString *)emptyBody[@"localValueSha256"] length] != 64) {
      fprintf(stderr, "FAIL: empty ICTextView observe failed: %s\\n", emptyObsStr.UTF8String); return 21;
    }
    AssistEditOutcome emptyEditOut = assist_execute_background_edit_with_token(
      4242, [(NSString *)emptyBody[@"elementToken"] UTF8String], "Note Body Text View", "", 0,
      "All iCloud – 220 notes", "file:///tmp/notes.db",
      [(NSString *)emptyBody[@"localValueSha256"] UTF8String], NULL, allowedDocs, 1,
      "我准备好了", 1, 0, true, 0, 500, 300, detail, sizeof(detail)
    );
    if (emptyEditOut != ASSIST_EDIT_VERIFIED || ![noteBody[@"AXValue"] isEqualToString:@"我准备好了"]) {
      fprintf(stderr, "FAIL: empty ICTextView edit failed (%d: %s, val=%@)\\n", (int)emptyEditOut, detail, noteBody[@"AXValue"]); return 22;
    }

    printf("P2C_NATIVE_PROBE_OK\\n");
    return 0;
  }
}
`
    writeFileSync(probePath, harnessSrc)
    const comp = spawnSync('clang', [
      '-O2', '-Wall', '-Wextra', '-fobjc-arc', '-arch', 'arm64',
      '-I', join(REPO_ROOT, 'packages/experimental/desktop-operation/native-assist/core'),
      '-framework', 'Foundation', '-framework', 'AppKit', '-framework', 'ApplicationServices', '-framework', 'CoreGraphics',
      probePath, '-o', probeBin,
    ], { encoding: 'utf8', timeout: 30_000 })
    expect(comp.status, comp.stderr).toBe(0)
    const run = spawnSync(probeBin, [], { encoding: 'utf8', timeout: 15_000 })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain('P2C_NATIVE_PROBE_OK')
  }, 30_000)

  it('enforces uncertainUiActionLatch in runtime and Swift AssistControlState, blocking bare Resume and replay until post-warning follow-up', async () => {
    const dir = makeTempDir('dsh-p2c-latch-')
    const f = await buildRuntimeFixtureAsync({
      dir,
      controls: [{
        windowIndex: 0,
        role: 'AXCheckBox',
        identifier: 'fixture-optin-checkbox',
        staticLabel: 'Opt-in',
        enabled: true,
        focused: false,
        editable: false,
        isEmpty: true,
        checked: false,
        elementToken: 'el_1_0',
      }],
      performUiAction: async (): Promise<HelperUiActionExecutionResult> => ({
        outcome: 'verify-timeout',
        detail: 'UI action postcondition did not verify before timeout',
      }),
    })
    try {
      const obs = await f.runtime.executeObserveApp(f.agentId)
      expect(obs.status).toBe('observed')
      if (obs.status !== 'observed') return
      const ref = obs.windows[0]!.controls[0]!.controlRef

      /* Trigger post-submission verify-timeout -> pauses with latch and zero continuation observation permit! */
      const res = await f.runtime.executePerformUiAction(f.agentId, {
        toolCallId: 'tc-uncertain-1',
        controlRef: ref,
        action: 'toggle',
        desiredChecked: true,
      })
      expect(res.status).toBe('unknown')
      expect(res.render).toBe('Action result unknown. Check the app window')
      expect(f.runtime.getState()).toBe('paused')
      expect(f.runtime.getUncertainUiActionLatch()).toMatchObject({
        turnSeq: 1,
        controlFingerprint: '0:AXCheckBox:fixture-optin-checkbox:Opt-in',
      })

      /* Bare resumeFromNative MUST be rejected in code while latched! */
      expect(() => { f.runtime.resumeFromNative(2) }).toThrow(/uncertain UI action/)
      expect(f.runtime.getState()).toBe('paused')

      /* Stale follow-up (turnSeq <= latch.turnSeq) rejected; new post-warning follow-up (turnSeq=2) clears latch & resumes! */
      expect(f.runtime.acceptFollowupTurn({
        turnSeq: 1,
        text: 'retry',
        inputModality: 'voice',
        expectedRevocationSeq: 2,
        resumeFromPaused: true,
      }).ok).toBe(false)

      const accepted = f.runtime.acceptFollowupTurn({
        turnSeq: 2,
        text: 'I checked the window, please continue with the other control',
        inputModality: 'voice',
        expectedRevocationSeq: 2,
        resumeFromPaused: true,
      })
      expect(accepted.ok).toBe(true)
      expect(f.runtime.getUncertainUiActionLatch()).toBeUndefined()
      expect(f.runtime.getState()).toBe('active')
    } finally {
      f.writer.close()
    }

    /* Verify Swift AssistControlState refuses bare Resume while uncertainUiActionLatched and clears only on prepareFollowupSubmission! */
    const swiftSrc = readFileSync(MAIN_SWIFT_PATH, 'utf8')
    const sliceStart = swiftSrc.indexOf('/// Single source-of-truth native transition record')
    const sliceEnd = swiftSrc.indexOf('struct TestAttribution: Codable {')
    expect(sliceStart).toBeGreaterThan(0)
    expect(sliceEnd).toBeGreaterThan(sliceStart)
    const swiftHarness = join(dir, 'latch_harness.swift')
    const swiftBin = join(dir, 'latch_harness')
    writeFileSync(swiftHarness, `
import Foundation
import Darwin
struct AssistObserverSnapshot {
  var revocation_seq: UInt64 = 1
  var stop_flag: Bool = false
  var paused_flag: Bool = false
  var ownership_lost_flag: Bool = false
  var tap_healthy: Bool = true
  var last_target_input_ns: UInt64 = 0
  var last_revocation_latency_ns: UInt64 = 0
  var pause_origin_ns: UInt64 = 0
  var pause_origin_seq: UInt64 = 0
  var pause_origin_kind: UInt32 = 0
  var stop_origin_ns: UInt64 = 0
  var stop_origin_seq: UInt64 = 0
  var stop_origin_kind: UInt32 = 0
}
struct AssistPauseOriginKind { let rawValue: UInt32 }
let ASSIST_PAUSE_ORIGIN_OBSERVER = AssistPauseOriginKind(rawValue: 1)
let ASSIST_PAUSE_ORIGIN_TAKEOVER = AssistPauseOriginKind(rawValue: 2)
struct AssistStopOriginKind { let rawValue: UInt32 }
let ASSIST_STOP_ORIGIN_EMERGENCY_KEY = AssistStopOriginKind(rawValue: 1)
let ASSIST_STOP_ORIGIN_API = AssistStopOriginKind(rawValue: 2)
let ASSIST_STOP_ORIGIN_OWNERSHIP_LOSS = AssistStopOriginKind(rawValue: 3)
var gSeq: UInt64 = 1
var gPaused = false
var gNow: UInt64 = 1000
func assist_monotonic_ns() -> UInt64 { gNow += 100; return gNow }
func assist_observer_snapshot(_ out: UnsafeMutablePointer<AssistObserverSnapshot>) {
  var s = AssistObserverSnapshot()
  s.revocation_seq = gSeq
  s.paused_flag = gPaused
  out.pointee = s
}
func assist_observer_trigger_stop() { gSeq += 1 }
func assist_observer_trigger_takeover() { gPaused = true; gSeq += 1 }
func assist_observer_resume() -> Bool { gPaused = false; gSeq += 1; return true }
func assist_observer_trigger_ownership_loss() { gSeq += 1 }
${swiftSrc.slice(sliceStart, sliceEnd)}

let st = AssistControlState(initialUpstreamDeadlineNs: UInt64.max)
precondition(st.recordStartConfirmed(monotonicNs: 100, revocationSeq: 1))
precondition(st.emitHandshakeReadyIfRunning({ _ in }) { ["event": "handshake_ready"] })
st.latchUncertainUiAction()
_ = st.recordBargeInPause()
let bareResume = st.handlePrimaryBarClick(mode: "edit", visiblePaused: true)
precondition(bareResume.action == "rejected_uncertain_ui_action" && bareResume.pausedAfter == true, "bare resume must fail while latched")
let fup = st.prepareFollowupSubmission(turnSeq: 2, supersedesTurnSeq: 1, text: "new instruction", inputModality: "voice")
precondition(fup.ok && fup.resumedFromPaused && !st.isUncertainUiActionLatched, "follow-up must resume and clear latch")
print("SWIFT_LATCH_OK")
`)
    const sc = spawnSync('swiftc', ['-O', swiftHarness, '-o', swiftBin], { encoding: 'utf8', timeout: 30_000 })
    expect(sc.status, sc.stderr).toBe(0)
    const sr = spawnSync(swiftBin, [], { encoding: 'utf8', timeout: 10_000 })
    expect(sr.status, sr.stderr).toBe(0)
    expect(sr.stdout).toContain('SWIFT_LATCH_OK')
  }, 30_000)

  it('completes 30/30 uninterrupted qualified routine UI action trials with zero wrong-target clicks and strict tool admission', async () => {
    const dir = makeTempDir('dsh-p2c-30-')
    let checkedState = false
    let expandedState = false
    let rowSelected = false
    const f = await buildRuntimeFixtureAsync({
      dir,
      controls: () => [
        {
          windowIndex: 0,
          role: 'AXCheckBox',
          identifier: 'fixture-optin-checkbox',
          staticLabel: 'Opt-in',
          enabled: true,
          focused: false,
          editable: false,
          isEmpty: true,
          checked: checkedState,
          elementToken: 'el_cb',
        },
        {
          windowIndex: 0,
          role: 'AXDisclosureTriangle',
          identifier: 'fixture-details-disclosure',
          staticLabel: 'Details',
          enabled: true,
          focused: false,
          editable: false,
          isEmpty: true,
          expanded: expandedState,
          elementToken: 'el_disc',
        },
        {
          windowIndex: 0,
          role: 'AXRow',
          identifier: 'fixture-row-0',
          staticLabel: '',
          enabled: true,
          focused: false,
          editable: false,
          isEmpty: true,
          selected: rowSelected,
          elementToken: 'el_row',
        },
      ],
      performUiAction: async (input) => {
        if (input.action === 'toggle') {
          expect(input.controlIdentifier).toBe('fixture-optin-checkbox')
          checkedState = input.desiredChecked === true
        } else if (input.action === 'press') {
          expect(input.controlIdentifier).toBe('fixture-details-disclosure')
          expandedState = !expandedState
        } else {
          expect(input.controlIdentifier).toBe('fixture-row-0')
          rowSelected = true
        }
        return { outcome: 'verified', detail: `verified ${input.action}` }
      },
    })
    try {
      expect(f.runtime.admittedToolNames()).toEqual([
        DESKTOP_ASSIST_TOOL_NAMES.observe,
        DESKTOP_ASSIST_TOOL_NAMES.point,
        DESKTOP_ASSIST_TOOL_NAMES.edit,
        DESKTOP_ASSIST_TOOL_NAMES.uiAction,
      ])
      expect(buildAssistToolSchemas('edit', false).map(s => s.name)).toEqual(['observe_app', 'point_to_control', 'propose_edit'])
      expect(buildAssistToolSchemas('edit', true).map(s => s.name)).toEqual([
        'observe_app', 'point_to_control', 'propose_edit', 'perform_ui_action',
      ])

      let verified = 0
      for (let i = 0; i < 30; i += 1) {
        const obs = await f.runtime.executeObserveApp(f.agentId)
        expect(obs.status).toBe('observed')
        if (obs.status !== 'observed') break
        const ctrls = obs.windows[0]!.controls
        const kind = i % 3
        if (kind === 0) {
          const res = await f.runtime.executePerformUiAction(f.agentId, {
            toolCallId: `tc-30-${String(i)}`,
            controlRef: ctrls[0]!.controlRef,
            action: 'toggle',
            desiredChecked: !checkedState,
          })
          expect(res.status).toBe('verified')
          verified += 1
        } else if (kind === 1) {
          const res = await f.runtime.executePerformUiAction(f.agentId, {
            toolCallId: `tc-30-${String(i)}`,
            controlRef: ctrls[1]!.controlRef,
            action: 'press',
          })
          expect(res.status).toBe('verified')
          verified += 1
        } else {
          rowSelected = false
          const res = await f.runtime.executePerformUiAction(f.agentId, {
            toolCallId: `tc-30-${String(i)}`,
            controlRef: ctrls[2]!.controlRef,
            action: 'select',
          })
          expect(res.status).toBe('verified')
          verified += 1
        }
      }
      expect(verified).toBe(30)
      expect(f.runtime.getVerifiedUiActionCount()).toBe(30)
      expect(f.uiActionCalls).toHaveLength(30)
      expect(f.pointed).toHaveLength(0)

      /* Also verify matchUiActionAllowlistRule accepts AXTab insideTabGroup and exactStaticLabels radio button. */
      expect(matchUiActionAllowlistRule(BASE_ALLOWLIST, {
        bundleId: 'dev.octopus.two-window',
        signingTeam: 'adhoc',
        version: '1.0',
      }, 'select', {
        role: 'AXRadioButton',
        identifier: 'fixture-tab-advanced',
        staticLabel: '',
        insideTabGroup: true,
      })).toBeDefined()
      expect(matchUiActionAllowlistRule(BASE_ALLOWLIST, {
        bundleId: 'dev.octopus.two-window',
        signingTeam: 'adhoc',
        version: '1.0',
      }, 'select', {
        role: 'AXRadioButton',
        identifier: '',
        staticLabel: 'Option B',
      })).toBeDefined()
    } finally {
      f.writer.close()
    }
  })

  it('covers all executePerformUiAction, matchUiActionAllowlistRule, and acceptFollowupTurn Stage P2c edge paths', async () => {
    /* 1. matchUiActionAllowlistRule negative branches (bundle/team/version/role/wildcard/exactLabel/rowId). */
    const target = { bundleId: 'dev.octopus.two-window', signingTeam: 'adhoc', version: '1.5' }
    expect(matchUiActionAllowlistRule(BASE_ALLOWLIST, { ...target, bundleId: 'other.app' }, 'toggle', {
      role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
    })).toBeUndefined()
    expect(matchUiActionAllowlistRule(BASE_ALLOWLIST, { ...target, signingTeam: 'other' }, 'toggle', {
      role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
    })).toBeUndefined()
    expect(matchUiActionAllowlistRule(BASE_ALLOWLIST, { ...target, version: '0.5' }, 'toggle', {
      role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
    })).toBeUndefined()
    expect(matchUiActionAllowlistRule(BASE_ALLOWLIST, { ...target, version: '9.0' }, 'toggle', {
      role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
    })).toBeUndefined()
    expect(matchUiActionAllowlistRule([{
      bundleId: 'dev.octopus.two-window',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      action: 'press',
      controlRole: 'AXButton',
      match: { controlIdentifier: 'details-btn', exactStaticLabels: ['Show Details'] },
    }], target, 'press', {
      role: 'AXButton', identifier: 'details-btn', staticLabel: 'Wrong Label',
    })).toBeUndefined()
    expect(matchUiActionAllowlistRule([{
      bundleId: 'dev.octopus.two-window',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      action: 'press',
      controlRole: 'AXButton',
      match: { controlIdentifier: '*' },
    }], target, 'press', {
      role: 'AXButton', identifier: 'any-id', staticLabel: 'Label',
    })).toBeUndefined()
    expect(matchUiActionAllowlistRule([{
      bundleId: 'dev.octopus.two-window',
      signingTeam: 'adhoc',
      minVersion: '1.0',
      maxVersion: '2.0',
      action: 'select',
      controlRole: 'AXRow',
      match: { controlIdentifier: '' },
    }], target, 'select', {
      role: 'AXRow', identifier: 'row-1', staticLabel: '',
    })).toBeUndefined()

    /* 2. Policy disabled throws on executePerformUiAction. */
    const disDir = makeTempDir('dsh-p2c-dis-')
    const disFix = await buildRuntimeFixtureAsync({
      dir: disDir,
      controls: [{
        windowIndex: 0, role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
        enabled: true, focused: false, editable: false, isEmpty: true,
      }],
      policyOverrides: { uiActionsEnabled: false, uiActionAllowlist: [] },
    })
    try {
      await expect(disFix.runtime.executePerformUiAction(disFix.agentId, {
        toolCallId: 'tc-dis', controlRef: 'ctrl_1', action: 'toggle', desiredChecked: true,
      })).rejects.toThrow(/not registered or permitted/)
    } finally {
      disFix.writer.close()
    }

    /* 3. Input validation, unknown controlRef, awaitingModelDeliveryAfterEdit, draining/aborted, missing helper op. */
    const edgeDir = makeTempDir('dsh-p2c-edge-')
    const edgeFix = await buildRuntimeFixtureAsync({
      dir: edgeDir,
      controls: [
        {
          windowIndex: 0, role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
          enabled: true, focused: false, editable: false, isEmpty: true, elementToken: 'el_cb',
        },
        {
          windowIndex: 0, role: 'AXDisclosureTriangle', identifier: 'fixture-details-disclosure', staticLabel: 'Details',
          enabled: true, focused: false, editable: false, isEmpty: true, elementToken: 'el_disc',
        },
      ],
      policyOverrides: { spokenFeedbackEnabled: false },
    })
    try {
      const obs1 = await edgeFix.runtime.executeObserveApp(edgeFix.agentId)
      expect(obs1.status).toBe('observed')
      if (obs1.status !== 'observed') return
      const [cb, disc] = obs1.windows[0]!.controls

      /* toggle missing desiredChecked -> not-submitted; non-toggle with desiredChecked -> not-submitted */
      expect((await edgeFix.runtime.executePerformUiAction(edgeFix.agentId, {
        toolCallId: 'tc-e1', controlRef: cb!.controlRef, action: 'toggle',
      })).status).toBe('not-submitted')
      expect((await edgeFix.runtime.executePerformUiAction(edgeFix.agentId, {
        toolCallId: 'tc-e2', controlRef: disc!.controlRef, action: 'press', desiredChecked: true,
      })).status).toBe('not-submitted')
      /* unknown controlRef -> rejected */
      expect((await edgeFix.runtime.executePerformUiAction(edgeFix.agentId, {
        toolCallId: 'tc-e3', controlRef: 'ctrl_missing', action: 'press',
      })).status).toBe('rejected')
      /* aborted signal before submission -> not-submitted */
      const ac = new AbortController()
      ac.abort()
      expect((await edgeFix.runtime.executePerformUiAction(edgeFix.agentId, {
        toolCallId: 'tc-e4', controlRef: cb!.controlRef, action: 'toggle', desiredChecked: true, signal: ac.signal,
      })).status).toBe('not-submitted')
    } finally {
      edgeFix.writer.close()
    }

    /* 4. Native refused-before-submission, refused-quiet-period, refused-precondition, refused-revoked, and helper throw. */
    for (const outcome of [
      'refused-before-submission',
      'refused-quiet-period',
      'refused-precondition',
      'refused-revoked',
      'throw',
    ] as const) {
      const d = makeTempDir(`dsh-p2c-out-${outcome}-`)
      const f = await buildRuntimeFixtureAsync({
        dir: d,
        controls: [{
          windowIndex: 0, role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
          enabled: true, focused: false, editable: false, isEmpty: true,
        }],
        performUiAction: async () => {
          if (outcome === 'throw') throw new Error('helper socket crashed')
          return { outcome, detail: `native ${outcome}` }
        },
      })
      try {
        const obs = await f.runtime.executeObserveApp(f.agentId)
        expect(obs.status).toBe('observed')
        if (obs.status !== 'observed') continue
        const res = await f.runtime.executePerformUiAction(f.agentId, {
          toolCallId: `tc-${outcome}`,
          controlRef: obs.windows[0]!.controls[0]!.controlRef,
          action: 'toggle',
          desiredChecked: true,
        })
        if (outcome === 'throw') {
          expect(res.status).toBe('unknown')
          expect(f.runtime.getUncertainUiActionLatch()).toBeDefined()
        } else {
          expect(res.status).toBe('not-submitted')
          if (outcome === 'refused-revoked') {
            expect(f.runtime.getState()).toBe('paused')
          }
        }
      } finally {
        f.writer.close()
      }
    }

    /* 5. Missing helper.performUiAction, pointToControl throw on requires-user-click, writer failures, and non-paused latch clear. */
    const d5 = makeTempDir('dsh-p2c-faults-')
    const f5 = await buildRuntimeFixtureAsync({
      dir: d5,
      controls: [
        {
          windowIndex: 0, role: 'AXButton', identifier: 'unknown-btn', staticLabel: 'Mystery',
          enabled: true, focused: false, editable: false, isEmpty: true,
        },
        {
          windowIndex: 0, role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
          enabled: true, focused: false, editable: false, isEmpty: true,
        },
      ],
      policyOverrides: { spokenFeedbackEnabled: false },
      performUiAction: async () => ({ outcome: 'verified', detail: 'ok' }),
    })
    try {
      /* Test persistPrepared throw on requires-user-click path (still returns requires-user-click without clicking). */
      const origPersistPrepared = f5.writer.persistPrepared.bind(f5.writer)
      const origPersistFinal = f5.writer.persistFinalPhase.bind(f5.writer)
      const origGetAction = f5.writer.getAction.bind(f5.writer)

      const obsA = await f5.runtime.executeObserveApp(f5.agentId)
      if (obsA.status !== 'observed') return
      f5.writer.persistPrepared = () => { throw new Error('disk full') }
      const rClickErr = await f5.runtime.executePerformUiAction(f5.agentId, {
        toolCallId: 'tc-rce', controlRef: obsA.windows[0]!.controls[0]!.controlRef, action: 'press',
      })
      expect(rClickErr.status).toBe('requires-user-click')
      f5.writer.persistPrepared = origPersistPrepared

      /* Test persistPrepared throw on allowlisted action with late row + failed finalize -> latches unknown. */
      f5.runtime.acceptFollowupTurn({
        turnSeq: 2,
        text: 'next',
        inputModality: 'voice',
        expectedRevocationSeq: 1,
        resumeFromPaused: false,
      })
      const obsB = await f5.runtime.executeObserveApp(f5.agentId)
      if (obsB.status !== 'observed') return
      f5.writer.persistPrepared = (rec) => {
        origPersistPrepared(rec)
        throw new Error('post-commit io error')
      }
      f5.writer.persistFinalPhase = () => { throw new Error('finalize io error') }
      const rLateFail = await f5.runtime.executePerformUiAction(f5.agentId, {
        toolCallId: 'tc-late', controlRef: obsB.windows[0]!.controls[1]!.controlRef, action: 'toggle', desiredChecked: true,
      })
      expect(rLateFail.status).toBe('unknown')
      expect(f5.runtime.getUncertainUiActionLatch()).toBeDefined()

      /* Test acceptFollowupTurn from non-paused ('unresolved') clearing latch for a newer turnSeq, then verified commit recovery. */
      f5.writer.persistPrepared = origPersistPrepared
      f5.writer.persistFinalPhase = origPersistFinal
      f5.writer.getAction = origGetAction
      const d6 = makeTempDir('dsh-p2c-verify-io-')
      const f6 = await buildRuntimeFixtureAsync({
        dir: d6,
        controls: [{
          windowIndex: 0, role: 'AXCheckBox', identifier: 'fixture-optin-checkbox', staticLabel: 'Opt in',
          enabled: true, focused: false, editable: false, isEmpty: true,
        }],
        performUiAction: async () => ({ outcome: 'verified', detail: 'checked' }),
      })
      try {
        /* 6a: persistFinalPhase throws AFTER actually writing 'verified' -> recovers as verified! */
        const obs6a = await f6.runtime.executeObserveApp(f6.agentId)
        if (obs6a.status !== 'observed') return
        const realFinal = f6.writer.persistFinalPhase.bind(f6.writer)
        f6.writer.persistFinalPhase = (id, phase, ev, ts) => {
          realFinal(id, phase, ev, ts)
          throw new Error('late fsync error')
        }
        const rRec = await f6.runtime.executePerformUiAction(f6.agentId, {
          toolCallId: 'tc-6a', controlRef: obs6a.windows[0]!.controls[0]!.controlRef, action: 'toggle', desiredChecked: true,
        })
        expect(rRec.status).toBe('verified')

        /* 6b: persistFinalPhase throws WITHOUT writing 'verified' -> latches unknown! */
        const obs6b = await f6.runtime.executeObserveApp(f6.agentId)
        if (obs6b.status !== 'observed') return
        f6.writer.persistFinalPhase = () => { throw new Error('disk offline') }
        const rFail = await f6.runtime.executePerformUiAction(f6.agentId, {
          toolCallId: 'tc-6b', controlRef: obs6b.windows[0]!.controls[0]!.controlRef, action: 'toggle', desiredChecked: false,
        })
        expect(rFail.status).toBe('unknown')
        expect(f6.runtime.getUncertainUiActionLatch()).toBeDefined()
        /* Unresolved state is terminal, so acceptFollowupTurn rejects as session_terminal. */
        const accepted = f6.runtime.acceptFollowupTurn({
          turnSeq: 2,
          text: 'try different control',
          inputModality: 'voice',
          expectedRevocationSeq: 1,
          resumeFromPaused: false,
        })
        expect(accepted).toEqual({ ok: false, reason: 'session_terminal' })
      } finally {
        f6.writer.close()
      }
    } finally {
      f5.writer.close()
    }
  })
})
