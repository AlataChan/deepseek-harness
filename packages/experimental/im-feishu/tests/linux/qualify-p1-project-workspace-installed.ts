/**
 * Disposable clean-Linux ARM64/x64 systemd qualification for Core P1 Project Workspace
 * and standing-team execution on the real signed Linux release bundle:
 * - Deletes pre-installed system Node, system Python, and compilers before install to prove
 *   zero host Node, zero implicit host Python, and zero runtime network dependencies.
 * - Installs the QA-signed v6 Linux release bundle via `octopus-linux-install.mjs` and boots
 *   the real systemd resident service (`dsh-im-a-resident.service`) with a keyless local mock LLM
 *   adapter (no real credentials, live models, live channels, or outbound network).
 * - Exercises over real TLS 1.3 enrolled-device HTTPS + real packaged `kb-runtime` + real Linux
 *   `landlock-run` + `prlimit`:
 *   1. SQLite domains (`im_cloud_deployment` v6, `im_cloud_project_workspace` v1), v1-v6 manifest
 *      negotiation, real `kbProviderReady: true`, real `confinedWorkerReady: true` (Landlock +
 *      `prlimit` enforced), real `standingTeamsQualified: true` (`document`/`case`/`comms`), and
 *      cross-UID / Landlock cross-project filesystem denial.
 *   2. Two authorized identities (ordinary member Bob + designated project manager Carol) plus
 *      host admin Alice and out-of-project member Dave; project-manager separation rejecting
 *      undesignated host admin approvals (`HOST_ADMIN_NOT_MANAGER`).
 *   3. Transactional Plan `expectedRevision` CAS, actor-scoped payload-bound idempotency (`op-1`
 *      shared safely across independent callers, `409 OPERATION_CONFLICT` on changed payload),
 *      and private task metadata hidden from shared Plan/Activity projections.
 *   4. Resumable chunked Asset Vault transfers, concurrent CAS conflict, actor-scoped `'upload-1'`
 *      idempotency & conflict, post-chunk pre-commit revocation leaving prior version intact,
 *      mid-download and post-final-chunk revocation cleaning `.part-*` & preserving existing local
 *      destination files.
 *   5. Real packaged headless `octopus-kb` under Landlock + `prlimit`: explicit `raw` & `all`
 *      layers, verified reads by BOTH `path` and `passageId`, unverified `wiki/` denial,
 *      `source-removed` derivative denial, and employee `pinnedAssetDigests` isolation excluding
 *      newer vault uploads.
 *   6. Unified 5-route disclosure (personal-connector blocked, modified continuation requiring
 *      designated manager renewed review) and digest-bound handoff redaction preview -> confirm ->
 *      designated manager approval.
 *   7. Multi-project active target isolation (`proj-alpha` vs `proj-beta`), supersession keeping
 *      admitted runs pinned, private content-bound idempotent/conflicting assignments, forged
 *      ownership denial, standing-team (`document`) execution with pinned seat models, live
 *      capability disable preserved across rollback, and persistence across real `systemctl restart`.
 *
 * Uses only ephemeral-QA-signed Linux release bundles and disposable containers; never touches
 * production hosts, production signing keys, or live external services.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import {
  DEFAULT_ASSIGNMENT_POLL_INTERVAL_MS,
  DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS,
  DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS,
  cleanupQualificationContainer,
  formatQualificationStageError,
  isEmulatedX64Tarball,
  resolveAdminClientTimeoutMs,
  resolveAssignmentSettleTimeoutMs,
  resolveBoundedTimeoutMs,
  resolveContainerCleanupTimeoutMs,
  resolveQualificationStageExecTimeoutMs,
  runQualificationStage,
  sanitizeQualificationFailureDetail,
} from './p1-qualification-timeouts.ts'

export {
  DEFAULT_ASSIGNMENT_POLL_INTERVAL_MS,
  DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS,
  cleanupQualificationContainer,
  formatQualificationStageError,
  isEmulatedX64Tarball,
  resolveAdminClientTimeoutMs,
  resolveAssignmentSettleTimeoutMs,
  resolveBoundedTimeoutMs,
  resolveContainerCleanupTimeoutMs,
  resolveQualificationStageExecTimeoutMs,
  runQualificationStage,
  sanitizeQualificationFailureDetail,
}

const SUITE_NAME = 'qualify-p1-project-workspace-installed'
const execute = promisify(execFile)
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const containerName = `dsh-p1-inst-${randomUUID().slice(0, 8)}`

let context = 'desktop-linux'
let container: string | undefined
let containerLaunchAttempted = false
let containerCleanupTimeoutMs = DEFAULT_NATIVE_CLEANUP_TIMEOUT_MS
const checks: string[] = []
const report: Record<string, unknown> = {}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function recordCheck(name: string, detail?: Record<string, unknown>): void {
  checks.push(name)
  if (detail) report[name] = detail
}

const DOCKER_CMD_TIMEOUT_MS = resolveBoundedTimeoutMs('DSH_QUALIFY_DOCKER_TIMEOUT_MS', 300_000)
const DOCKER_INSTALL_TIMEOUT_MS = resolveBoundedTimeoutMs(
  'DSH_QUALIFY_INSTALL_TIMEOUT_MS',
  Math.max(DOCKER_CMD_TIMEOUT_MS, 600_000),
)

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

const installedEndToEndReportSchema = z.object({
  ok: z.literal(true),
  projectReadiness: z.record(z.string(), z.unknown()),
  planRev: z.number().int().positive(),
  kbHits: z.number().int().positive(),
  employeeResultSummary: z.literal('INSTALLED_EMP_OK:zinnia314:5719:UNPINNED_DENIED:PLAN_UPDATED'),
  employeeExecutedTools: z.array(z.string().min(1)).min(6),
  standingTeamResults: z.record(z.string(), z.unknown()),
  concurrentModelCalls: z.literal(1),
  withdrawStatus: z.enum(['suppressed', 'TARGET_WITHDRAWN']),
  personalCredBlockedCount: z.number().int().min(1),
  handoffDelivered: z.literal(true),
  deliveredHandoffId: z.string().min(1),
  deliveredHandoffStatus: z.literal('delivered'),
  deliveredHandoffAt: z.string().min(1),
  deliveredHandoffDigest: z.string().regex(SHA256_HEX_RE),
  linkedHandoffPublicationId: z.string().min(1),
  approvedHandoffPublicationId: z.string().min(1),
  approvedHandoffPublicationState: z.literal('sent'),
  approvedHandoffBindingDigest: z.string().regex(SHA256_HEX_RE),
  removedSourceHandoffId: z.string().min(1),
  removedSourceHandoffDeliveredBeforeRemoval: z.literal(true),
  removedSourceHandoffDenied: z.literal('SOURCE_UNAVAILABLE'),
  alphaR1: z.string().min(1),
  alphaR2: z.string().min(1),
  betaR1: z.string().min(1),
  lateDownloadRevokedCleanly: z.literal(true),
}).strict()

/** Verified JSON report emitted by the installed P1 end-to-end verifier script. */
export type InstalledEndToEndReport = z.infer<typeof installedEndToEndReportSchema>

/**
 * Validate the parsed JSON report emitted by the installed P1 end-to-end verifier script,
 * failing closed on missing, unapproved, undelivered, or digest/publication-mismatched observations.
 *
 * @param raw - Parsed JSON value returned by the embedded end-to-end script.
 * @returns Validated installed end-to-end report.
 */
export function assertInstalledEndToEndReport(raw: unknown): InstalledEndToEndReport {
  const parsed = installedEndToEndReportSchema.parse(raw)
  requireCondition(
    parsed.projectReadiness.planServiceMounted === true
      && parsed.projectReadiness.vaultServiceMounted === true
      && parsed.projectReadiness.kbProviderReady === true
      && parsed.projectReadiness.confinedWorkerReady === true
      && parsed.projectReadiness.standingTeamsQualified === true,
    `P1 installed end-to-end readiness incomplete: ${JSON.stringify(parsed.projectReadiness)}`,
  )
  requireCondition(
    ['document', 'case', 'comms'].every(team => Object.hasOwn(parsed.standingTeamResults, team)),
    `P1 installed end-to-end missing standing team results: ${JSON.stringify(Object.keys(parsed.standingTeamResults))}`,
  )
  requireCondition(
    parsed.linkedHandoffPublicationId === parsed.approvedHandoffPublicationId,
    `Delivered handoff linked publication '${parsed.linkedHandoffPublicationId}' did not match approved publication '${parsed.approvedHandoffPublicationId}'`,
  )
  requireCondition(
    parsed.deliveredHandoffDigest === parsed.approvedHandoffBindingDigest,
    `Delivered handoff digest '${parsed.deliveredHandoffDigest}' did not match approved publication digest '${parsed.approvedHandoffBindingDigest}'`,
  )
  requireCondition(
    parsed.deliveredHandoffId !== parsed.removedSourceHandoffId,
    `Primary delivered handoff '${parsed.deliveredHandoffId}' must be distinct from the source-removal handoff`,
  )
  requireCondition(
    parsed.alphaR1 !== parsed.alphaR2,
    `Expected superseded proj-alpha revisions to differ, got '${parsed.alphaR1}'`,
  )
  return parsed
}

const installedPostRestartReportSchema = z.object({
  ok: z.literal(true),
  planRevision: z.number().int().positive(),
  cardAlpha1Status: z.literal('review'),
  cardAlpha1PrivateMetadataConcealed: z.literal(true),
  kbHits: z.number().int().positive(),
  alphaTarget: z.string().min(1),
  allThreeStandingTeamsActive: z.literal(true),
  betaTarget: z.string().min(1),
  mutateStillDisabled: z.literal(true),
  revokedBobStatus: z.literal(401),
  recoveredCrashProjectCode: z.literal('proj-beta'),
  recoveredCrashTargetId: z.literal('emp-beta'),
  recoveredCrashRevisionId: z.string().min(1),
  recoveredCrashStatus: z.literal('completed'),
  recoveredCrashSummary: z.string().min(1),
  totalCallsBeforeRestart: z.number().int().positive(),
  totalCallsAfterRestart: z.number().int().positive(),
  revokedAssignmentReadStatus: z.literal(403),
  revokedAssignmentReadCode: z.literal('CAPABILITY_DISABLED'),
  revokedAssignmentReplayStatus: z.literal(403),
  revokedAssignmentReplayCode: z.literal('CAPABILITY_DISABLED'),
  revokedAssignmentConcealedInList: z.literal(true),
  recoveredCrashConcealedFromDaveStatus: z.literal(403),
  recoveredCrashConcealedFromDaveCode: z.literal('NOT_PRIVATE_TASK_OWNER'),
  recoveredCrashConcealedInDaveList: z.literal(true),
  rollbackAuthorityCheckRevisionId: z.string().min(1),
  rollbackAuthorityCheckSummary: z.literal('INSTALLED_ROLLBACK_MUTATE_BLOCKED:LISTED=false:DENIED=true'),
  rollbackAuthorityPlanUnchanged: z.literal(true),
}).strict()

/** Verified JSON report emitted by the post-restart crash recovery verifier script. */
export type InstalledPostRestartReport = z.infer<typeof installedPostRestartReportSchema>

/**
 * Validate the parsed JSON report emitted by the post-restart durability, crash-recovery,
 * revoked-assignment refusal, rollback non-revival, and concealment verifier script.
 *
 * @param raw - Parsed JSON value returned by the embedded post-restart script.
 * @returns Validated post-restart report.
 */
export function assertInstalledPostRestartReport(raw: unknown): InstalledPostRestartReport {
  const parsed = installedPostRestartReportSchema.parse(raw)
  requireCondition(
    parsed.totalCallsAfterRestart === parsed.totalCallsBeforeRestart,
    `Post-restart crash recovery executed extra model calls (${parsed.totalCallsBeforeRestart} -> ${parsed.totalCallsAfterRestart})`,
  )
  requireCondition(
    parsed.recoveredCrashRevisionId === parsed.betaTarget,
    `Recovered unrevoked crash assignment revision '${parsed.recoveredCrashRevisionId}' did not match active beta target '${parsed.betaTarget}'`,
  )
  requireCondition(
    parsed.recoveredCrashSummary.startsWith('INSTALLED_CRASH_CAROL_OK:'),
    `Unexpected unrevoked crash recovery summary '${parsed.recoveredCrashSummary}'`,
  )
  requireCondition(
    parsed.rollbackAuthorityCheckRevisionId === parsed.alphaTarget,
    `Rollback authority probe ran on '${parsed.rollbackAuthorityCheckRevisionId}' instead of rolled-back alpha target '${parsed.alphaTarget}'`,
  )
  requireCondition(
    parsed.alphaTarget !== parsed.betaTarget,
    `Expected distinct alpha and beta target revisions, both were '${parsed.alphaTarget}'`,
  )
  return parsed
}

async function docker(args: readonly string[], timeout = DOCKER_CMD_TIMEOUT_MS): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(),
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
}

async function insideWithTimeout(timeoutMs: number, ...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], timeoutMs)
}

async function inside(...command: string[]): Promise<string> {
  const isInstallCmd = command.some(arg => arg.includes('octopus-linux-install.mjs'))
  return insideWithTimeout(isInstallCmd ? DOCKER_INSTALL_TIMEOUT_MS : DOCKER_CMD_TIMEOUT_MS, ...command)
}

async function insideExit(
  command: readonly string[],
  timeoutOverrideMs?: number,
): Promise<{ code: number; timedOut: boolean; signal: string | null; stdout: string; stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  const isInstallCmd = command.some(arg => arg.includes('octopus-linux-install.mjs'))
  const timeout = timeoutOverrideMs ?? (isInstallCmd ? DOCKER_INSTALL_TIMEOUT_MS : DOCKER_CMD_TIMEOUT_MS)
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, ...command],
      { env: scrubbedParentEnv(), timeout, maxBuffer: 16 * 1024 * 1024 },
    )
    return { code: 0, timedOut: false, signal: null, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    const err = error as { code?: number | string; killed?: boolean; signal?: string | null; stdout?: string; stderr?: string }
    const timedOut = err.killed === true && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL')
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      timedOut,
      signal: typeof err.signal === 'string' ? err.signal : null,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? '').trim(),
    }
  }
}

const LOOPBACK_MODEL_PORT = 18445

const LOOPBACK_MODEL_SERVER_SCRIPT = `
import { createServer } from 'node:http';

const PORT = ${LOOPBACK_MODEL_PORT};
const SEATS_BY_TEAM = {
  document: ['archivist', 'drafter', 'metric-checker', 'reviewer'],
  case: ['notetaker', 'redactor', 'case-writer', 'librarian'],
  comms: ['sourcer', 'outliner', 'copywriter', 'compliance-reviewer'],
};

let totalCalls = 0;
let concurrentCalls = 0;
let withdrawEntered = 0;
let personalCredBlockedCount = 0;
const callsByPromptTag = {};
const withdrawWaiters = [];

function bumpTag(tag) {
  callsByPromptTag[tag] = (callsByPromptTag[tag] ?? 0) + 1;
}

async function decideReply(req) {
  totalCalls += 1;
  if (req.personalCredBlocked === true) {
    personalCredBlockedCount += 1;
  }
  const promptText = String(req.promptText ?? '');
  const toolResults = Array.isArray(req.toolResults) ? req.toolResults : [];
  const stepIndex = Number(req.stepIndex ?? 0);
  const model = String(req.model ?? 'unknown');

  if (promptText.includes('EXEC_EMP_REAL_TOOLS')) {
    bumpTag('EXEC_EMP_REAL_TOOLS');
    if (stepIndex === 0) {
      return { kind: 'tool_call', toolName: 'project_plan_query', toolArgs: {} };
    }
    if (stepIndex === 1) {
      return { kind: 'tool_call', toolName: 'project_asset_pull', toolArgs: { relativePath: 'materials/orchard.md' } };
    }
    if (stepIndex === 2) {
      return { kind: 'tool_call', toolName: 'project_asset_pull', toolArgs: { relativePath: 'reports/cont.md' } };
    }
    if (stepIndex === 3) {
      return { kind: 'tool_call', toolName: 'project_kb_retrieve', toolArgs: { query: 'zinnia314', layer: 'raw' } };
    }
    if (stepIndex === 4) {
      const kbSearchText = toolResults.find(r => r.toolName === 'project_kb_retrieve')?.text ?? '{}';
      let passageId;
      try {
        const parsed = JSON.parse(kbSearchText);
        passageId = parsed?.hits?.[0]?.passageId;
      } catch {
        passageId = undefined;
      }
      return {
        kind: 'tool_call',
        toolName: 'project_kb_read',
        toolArgs: passageId ? { passageId } : { path: 'raw/materials/orchard.md' },
      };
    }
    if (stepIndex === 5) {
      return {
        kind: 'tool_call',
        toolName: 'project_asset_push',
        toolArgs: {
          relativePath: 'reports/emp-verified.md',
          mediaType: 'text/markdown',
          content: '# Verified Orchard Report\\n\\nDerived from zinnia314 sowing cycle 5719.\\n',
          operationId: 'emp-push-inst-1',
        },
      };
    }
    if (stepIndex === 6) {
      const planText = toolResults.find(r => r.toolName === 'project_plan_query')?.text ?? '{}';
      let currentRevision = 1;
      try {
        const parsed = JSON.parse(planText);
        if (typeof parsed.revision === 'number') currentRevision = parsed.revision;
      } catch {
        currentRevision = 1;
      }
      return {
        kind: 'tool_call',
        toolName: 'project_plan_mutate',
        toolArgs: {
          expectedRevision: currentRevision,
          operationId: 'emp-plan-mutate-inst-1',
          operationsJson: JSON.stringify([{
            kind: 'update_item',
            itemId: 'card-alpha-1',
            status: 'review',
          }]),
        },
      };
    }
    const assetPulls = toolResults.filter(r => r.toolName === 'project_asset_pull');
    const pullText = assetPulls[0]?.text ?? '{}';
    const contPullText = assetPulls[1]?.text ?? '';
    let pulled = '';
    try {
      const parsed = JSON.parse(pullText);
      if (parsed.dataBase64) pulled = Buffer.from(parsed.dataBase64, 'base64').toString('utf8');
    } catch {
      pulled = '';
    }
    const kbReadText = toolResults.find(r => r.toolName === 'project_kb_read')?.text ?? '';
    const hasZinnia = pulled.includes('zinnia314') && kbReadText.includes('zinnia314');
    const hasCycle = pulled.includes('5719') && kbReadText.includes('5719');
    const unpinnedDenied = contPullText.includes('outside the employee') || contPullText.includes('ASSET_OUTSIDE_PINNED_SNAPSHOT');
    return {
      kind: 'text',
      text: hasZinnia && hasCycle && unpinnedDenied
        ? 'INSTALLED_EMP_OK:zinnia314:5719:UNPINNED_DENIED:PLAN_UPDATED'
        : 'INSTALLED_EMP_MISMATCH:' + JSON.stringify({ hasZinnia, hasCycle, unpinnedDenied, pullText: pullText.slice(0, 120), contPullText: contPullText.slice(0, 120), kbReadText: kbReadText.slice(0, 120) }),
    };
  }

  if (promptText.includes('EXEC_TEAM_')) {
    const match = promptText.match(/EXEC_TEAM_(document|case|comms)/);
    const teamName = match?.[1] ?? 'unknown';
    bumpTag('EXEC_TEAM_' + teamName);
    if (stepIndex === 0) {
      return { kind: 'tool_call', toolName: 'project_plan_query', toolArgs: {} };
    }
    if (stepIndex === 1) {
      return { kind: 'tool_call', toolName: 'list_agents', toolArgs: {} };
    }
    const agentsText = toolResults.find(r => r.toolName === 'list_agents')?.text ?? '';
    const expectedSeats = SEATS_BY_TEAM[teamName] ?? [];
    const visible = expectedSeats.filter(s => agentsText.includes(s)).length;
    return {
      kind: 'text',
      text: 'INSTALLED_TEAM_' + teamName.toUpperCase() + ':MODEL=' + model + ':SEATS_VISIBLE=' + visible,
    };
  }

  if (promptText.includes('CONCURRENT_RETRY_TEST')) {
    bumpTag('CONCURRENT_RETRY_TEST');
    concurrentCalls += 1;
    await new Promise(resolveWait => setTimeout(resolveWait, 250));
    return { kind: 'text', text: 'INSTALLED_CONCURRENT_OK:' + model };
  }

  if (promptText.includes('WITHDRAW_LIVE_TEST')) {
    bumpTag('WITHDRAW_LIVE_TEST');
    withdrawEntered += 1;
    await new Promise((resolveWait) => {
      const timer = setTimeout(resolveWait, 8000);
      withdrawWaiters.push(() => {
        clearTimeout(timer);
        resolveWait();
      });
    });
    return { kind: 'text', text: 'WITHDRAW_LEAK_SHOULD_NEVER_RETURN' };
  }

  if (promptText.includes('REVOKED_TARGET_CAROL')) {
    bumpTag('REVOKED_TARGET_CAROL');
    return { kind: 'text', text: 'INSTALLED_REVOKED_CAROL_OK:' + model };
  }

  if (promptText.includes('CRASH_RECOVERY_CAROL')) {
    bumpTag('CRASH_RECOVERY_CAROL');
    return { kind: 'text', text: 'INSTALLED_CRASH_CAROL_OK:' + model };
  }

  if (promptText.includes('ROLLBACK_MUTATE_BLOCKED_TEST')) {
    bumpTag('ROLLBACK_MUTATE_BLOCKED_TEST');
    const toolNames = Array.isArray(req.toolNames) ? req.toolNames : [];
    const revMatch = promptText.match(/EXPECTED_REV=(\\d+)/);
    const expectedRev = revMatch ? Number(revMatch[1]) : 0;
    if (stepIndex === 0) {
      return {
        kind: 'tool_call',
        toolName: 'project_plan_mutate',
        toolArgs: {
          expectedRevision: expectedRev,
          operationId: 'emp-mutate-after-rollback-blocked',
          operationsJson: JSON.stringify([{
            kind: 'update_item',
            itemId: 'card-alpha-1',
            status: 'done',
          }]),
        },
      };
    }
    const mutateListed = toolNames.includes('project_plan_mutate');
    const mutateResultText = toolResults.find(r => r.toolName === 'project_plan_mutate')?.text ?? '';
    const deniedMutate = mutateResultText.length > 0
      && !mutateResultText.includes('"revision"')
      && !mutateResultText.includes('PLAN_REVISION_CONFLICT')
      && (mutateResultText.includes('not allowed') || mutateResultText.includes('disabled'));
    return {
      kind: 'text',
      text: 'INSTALLED_ROLLBACK_MUTATE_BLOCKED:LISTED=' + String(mutateListed) + ':DENIED=' + String(deniedMutate),
    };
  }

  bumpTag('OTHER');
  return { kind: 'text', text: 'P1_INSTALLED_LOOPBACK_OK:' + model };
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      totalCalls,
      concurrentCalls,
      withdrawEntered,
      personalCredBlockedCount,
      callsByPromptTag,
    }));
    return;
  }
  if (req.method === 'POST' && req.url === '/release-withdraw-gate') {
    while (withdrawWaiters.length > 0) {
      const fn = withdrawWaiters.shift();
      fn?.();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const reply = await decideReply(parsed);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(reply));
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      })();
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write('LOOPBACK_MODEL_READY:' + PORT + '\\n');
});
`

const MOCK_LLM_PLUGIN = `
import { LlmAdapter, ToolCallId } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-llm/lib/index.js';
import { CredentialAccessDeniedError, credentialRef } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-credentials/lib/index.js';

export const name = 'p1-installed-mock-llm';
export const inject = ['llm'];

class P1LoopbackLlmAdapter extends LlmAdapter {
  #ctx;
  #seq = 0;

  constructor(ctx) {
    super();
    this.#ctx = ctx;
  }

  async listModels() {
    return [
      { provider: 'deepseek-official', id: 'deepseek-flash', name: 'Loopback Flash' },
      { provider: 'deepseek-official', id: 'deepseek-chat', name: 'Loopback Chat' },
      { provider: 'deepseek-official', id: 'deepseek-reasoner', name: 'Loopback Reasoner' },
    ];
  }

  async *stream(options) {
    let personalCredBlocked = false;
    const creds = this.#ctx.get('credentials');
    if (creds) {
      try {
        await creds.resolve(credentialRef('PERSONAL_GITHUB_TOKEN'));
      } catch (error) {
        if (error instanceof CredentialAccessDeniedError && error.code === 'PERSONAL_CREDENTIAL_BLOCKED') {
          personalCredBlocked = true;
        }
      }
    }

    const promptParts = [];
    const toolResults = [];
    const callNames = new Map();
    let assistantTurns = 0;
    for (const msg of options.messages ?? []) {
      if (msg.role === 'user') {
        for (const block of msg.content ?? []) {
          if (block.type === 'text') promptParts.push(block.text);
        }
      } else if (msg.role === 'assistant') {
        assistantTurns += 1;
        for (const block of msg.content ?? []) {
          if (block.type === 'tool-call') {
            callNames.set(block.id, block.name);
          }
        }
      } else if (msg.role === 'tool') {
        const text = (msg.content ?? []).map(c => (c.type === 'text' ? c.text : '')).join('\\n');
        toolResults.push({ toolName: callNames.get(msg.toolCallId) ?? 'unknown', text });
      }
    }

    const response = await fetch('http://127.0.0.1:${LOOPBACK_MODEL_PORT}/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: options.model,
        sessionId: options.sessionId,
        promptText: promptParts.join('\\n'),
        toolNames: (options.tools ?? []).map(t => t.name),
        toolResults,
        stepIndex: assistantTurns,
        personalCredBlocked,
      }),
      signal: options.signal,
    });
    if (!response.ok) {
      throw new Error('Loopback model HTTP ' + response.status);
    }
    const reply = await response.json();
    if (reply.kind === 'tool_call' && reply.toolName) {
      this.#seq += 1;
      const callId = ToolCallId('inst-call-' + this.#seq + '-' + assistantTurns);
      const argumentsJson = JSON.stringify(reply.toolArgs ?? {});
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: callId, name: reply.toolName, arguments: argumentsJson },
      };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    const text = String(reply.text ?? 'LOOPBACK_EMPTY');
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['deepseek-official'], new P1LoopbackLlmAdapter(ctx));
}
`

async function waitForResidentReady(): Promise<{
  readonly manifestVersions: readonly number[]
  readonly units: Record<string, number>
  readonly projectReadiness: Record<string, unknown> | null
}> {
  for (let i = 0; i < 90; i += 1) {
    const probe = await insideExit([
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import https from 'node:https';
       import { readFileSync } from 'node:fs';
       import { DatabaseSync } from 'node:sqlite';
       const ca = readFileSync('/var/lib/dsh-im/a/state/admin-cert.pem');
       const caps = await new Promise((resolveProbe, rejectProbe) => {
         const req = https.request('https://127.0.0.1:8444/v1/admin/capabilities', {
           method: 'POST', ca, minVersion: 'TLSv1.3', headers: { 'content-type': 'application/json', 'content-length': 2 }
         }, r => {
           const chunks = [];
           r.on('data', c => chunks.push(c));
           r.on('end', () => resolveProbe({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
         });
         req.on('error', rejectProbe);
         req.end('{}');
       });
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite', { readOnly: true });
       const rows = db.prepare('SELECT name, version FROM units').all();
       db.close();
       console.log(JSON.stringify({
         status: caps.status,
         manifestVersions: caps.body?.capabilities?.manifestVersions ?? [],
         projectReadiness: caps.body?.projectReadiness ?? null,
         units: Object.fromEntries(rows.map(r => [r.name, r.version])),
       }));`,
    ])
    if (probe.code === 0 && probe.stdout.length > 0) {
      const parsed = JSON.parse(probe.stdout) as {
        readonly status: number
        readonly manifestVersions: readonly number[]
        readonly projectReadiness: Record<string, unknown> | null
        readonly units: Record<string, number>
      }
      if (
        parsed.status === 200
        && parsed.units.im_cloud_deployment === 6
        && parsed.units.im_cloud_project_workspace === 1
      ) {
        return parsed
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  const resLog = await insideExit(['journalctl', '-u', 'dsh-im-a-resident.service', '-n', '80', '--no-pager'])
  throw new Error(`Installed P1 resident service did not become ready.\nRESIDENT:\n${resLog.stdout}`)
}

async function main(): Promise<void> {
  context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
  const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
  const tarballPath = resolve(
    process.argv[4] ?? `${repo}/dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz`,
  )
  const adminClientTimeoutMs = resolveAdminClientTimeoutMs(tarballPath, DOCKER_CMD_TIMEOUT_MS)
  const assignmentWaitTimeoutMs = resolveAssignmentSettleTimeoutMs(tarballPath, DOCKER_CMD_TIMEOUT_MS)
  const stageExecTimeoutMs = resolveQualificationStageExecTimeoutMs(
    tarballPath,
    DOCKER_CMD_TIMEOUT_MS,
    DOCKER_INSTALL_TIMEOUT_MS,
  )
  containerCleanupTimeoutMs = resolveContainerCleanupTimeoutMs(tarballPath, adminClientTimeoutMs)

  await runQualificationStage(SUITE_NAME, 'boot_container_and_install_release', async () => {
    containerLaunchAttempted = true
    container = await docker([
      'run', '-d', '--name', containerName,
      '--privileged', '--cgroupns=private',
      '--tmpfs', '/run:mode=755',
      '--tmpfs', '/run/lock',
      '--tmpfs', '/tmp',
      image,
    ])

    for (let i = 0; i < 60; i += 1) {
      const st = await insideExit(['systemctl', 'is-system-running'])
      if (st.stdout === 'running' || st.stdout === 'degraded') break
      await new Promise(resolveWait => setTimeout(resolveWait, 300))
    }

    // Prove zero host Node, zero host Python on PATH, and zero host compilers.
    await inside(
      'bash',
      '-lc',
      'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node /usr/bin/python3 /usr/bin/python3.* /usr/local/bin/python3*',
    )
    await inside('mkdir', '-p', '/var/tmp/bundle', '/etc/dsh-im', '/opt/qualification')
    await docker(['cp', tarballPath, `${container}:/var/tmp/bundle/release.tar.gz`])
    await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/p1-loopback-model-server.mjs\n${LOOPBACK_MODEL_SERVER_SCRIPT}\nEOF`)
    await inside('chmod', '0644', '/opt/qualification/p1-loopback-model-server.mjs')
    await inside('bash', '-lc', `cat <<'EOF' > /opt/qualification/p1-mock-llm.mjs\n${MOCK_LLM_PLUGIN}\nEOF`)
    await inside('chmod', '0644', '/opt/qualification/p1-mock-llm.mjs')

    const residentPatch = JSON.stringify([
      { id: 'llm-deepseek', disabled: true },
      { id: 'llm-deepseek-account', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { id: 'session-title-llm', disabled: true },
      { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
      { insert: [{ id: 'p1-installed-mock-llm', name: '/opt/qualification/p1-mock-llm.mjs' }] },
    ], null, 2)
    await inside('bash', '-lc', `cat <<'EOF' > /etc/dsh-im/tenant-a-resident.patch.yml\n${residentPatch}\nEOF`)
    await inside('chmod', '0644', '/etc/dsh-im/tenant-a-resident.patch.yml')

    // 1. Fresh install on clean Linux host without host Node or host Python.
    await inside('bash', '-lc', 'mkdir -p /var/tmp/unpack-p1 && tar -xzf /var/tmp/bundle/release.tar.gz -C /var/tmp/unpack-p1')
    // Launch the deterministic loopback HTTP model server (127.0.0.1 only, survives resident restarts for call accounting).
    await inside(
      'bash',
      '-lc',
      'nohup /var/tmp/unpack-p1/release/bin/node /opt/qualification/p1-loopback-model-server.mjs >/var/tmp/p1-loopback.log 2>&1 &',
    )
    for (let i = 0; i < 40; i += 1) {
      const ping = await insideExit([
        '/var/tmp/unpack-p1/release/bin/node', '--input-type=module', '-e',
        `const r = await fetch('http://127.0.0.1:${LOOPBACK_MODEL_PORT}/stats'); if (!r.ok) process.exit(1);`,
      ])
      if (ping.code === 0) break
      await new Promise(resolveWait => setTimeout(resolveWait, 150))
    }
    const freshInstall = JSON.parse(await inside(
      '/var/tmp/unpack-p1/release/bin/node',
      '/var/tmp/unpack-p1/release/scripts/octopus-linux-install.mjs',
      '--release-dir', '/var/tmp/unpack-p1/release',
      '--org-name', 'Octopus P1 Installed QA',
      '--first-admin-member', 'alice',
      '--first-admin-principal', 'alice@host',
      '--authorized-projects', 'proj-alpha,proj-beta',
      '--credential-refs', 'cred-deepseek-prod',
    )) as { readonly ok: boolean; readonly tenantId: string; readonly serverCertSha256: string }
    requireCondition(freshInstall.ok, 'P1 fresh Linux install must succeed')

    const ready = await waitForResidentReady()
    requireCondition(
      [1, 2, 3, 4, 5, 6].every(v => ready.manifestVersions.includes(v)),
      `Expected manifestVersions including [1..6], got ${JSON.stringify(ready.manifestVersions)}`,
    )
    requireCondition(
      ready.units.im_cloud_deployment === 6 && ready.units.im_cloud_project_workspace === 1,
      `Expected SQLite v6 deployment + v1 project workspace domains, got ${JSON.stringify(ready.units)}`,
    )
    recordCheck('installed_v6_systemd_domains_and_manifest_versions', {
      manifestVersions: ready.manifestVersions,
      units: ready.units,
    })
  })

  // 2. Verify real Landlock confinement denies cross-project read inside the installed kb-runtime.
  await runQualificationStage(SUITE_NAME, 'landlock_and_prlimit_cross_project_denial', async () => {
    await inside('bash', '-lc', 'mkdir -p /tmp/ll-p1/kb /tmp/ll-p1/tmp /tmp/ll-p2 && echo SECRET_P2 > /tmp/ll-p2/secret.txt && chmod 777 /tmp/ll-p1/kb /tmp/ll-p1/tmp && chmod a+rX /tmp/ll-p1 /tmp/ll-p2')
    const llDeny = await insideExit([
      'su', '-s', '/bin/sh', 'dsh-im-a', '-c',
      'LL=$(find /opt/octopus/current/ -name landlock-run -type f | head -n 1); '
      + 'PYTHONHOME=/opt/octopus/current/kb-runtime/usr '
      + 'LD_LIBRARY_PATH=/opt/octopus/current/kb-runtime/usr/lib/aarch64-linux-gnu:/opt/octopus/current/kb-runtime/lib/aarch64-linux-gnu:/opt/octopus/current/kb-runtime/usr/lib/x86_64-linux-gnu:/opt/octopus/current/kb-runtime/lib/x86_64-linux-gnu '
      + 'prlimit --as=536870912 --cpu=10 --fsize=16777216 --nofile=128 -- '
      + '"$LL" --ro /opt/octopus/current/kb-runtime --ro /usr/lib --ro /lib --ro /etc/ld.so.cache --rw /tmp/ll-p1/kb --rw /tmp/ll-p1/tmp --rw /dev/null '
      + '-- /opt/octopus/current/kb-runtime/usr/bin/python3.11 -B -s -S -c \'open("/tmp/ll-p2/secret.txt").read()\'',
    ])
    requireCondition(
      llDeny.code !== 0 && `${llDeny.stdout}\n${llDeny.stderr}`.includes('PermissionError'),
      `Expected Landlock + prlimit PermissionError on cross-project read, got ${JSON.stringify(llDeny)}`,
    )
    recordCheck('landlock_and_prlimit_cross_project_filesystem_denial', { exitCode: llDeny.code, denied: true })
  })

  // 3. End-to-end TLS 1.3 enrolled-device verification across two identities + manager + out-of-project member!
  await runQualificationStage(SUITE_NAME, 'installed_e2e_verification', async () => {
    const endToEndScript = buildInstalledEndToEndScript({
      adminClientTimeoutMs,
      assignmentWaitTimeoutMs,
      loopbackModelPort: LOOPBACK_MODEL_PORT,
    })
    const e2eOut = assertInstalledEndToEndReport(
      JSON.parse(await insideWithTimeout(stageExecTimeoutMs, '/opt/octopus/current/bin/node', '--input-type=module', '-e', endToEndScript)),
    )
    recordCheck('installed_e2e_real_execution_plan_assets_kb_handoff_multiproject_teams', e2eOut)
  })

  // 4. Crash recovery across real `systemctl stop` + SQLite in-flight simulation + `systemctl start`:
  //    separately exercise unrevoked recovery (`emp-beta` / `proj-beta`), revoked assignment refusal
  //    (`emp-alpha` / `proj-alpha`), rollback non-revival, zero duplicate execution, and concealment!
  await runQualificationStage(SUITE_NAME, 'post_restart_crash_recovery_verification', async () => {
    await inside('systemctl', 'stop', 'dsh-im-a-resident.service')
    await inside(
      '/opt/octopus/current/bin/node', '--input-type=module', '-e',
      `import { DatabaseSync } from 'node:sqlite';
       const db = new DatabaseSync('/var/lib/dsh-im/a/state/tenant-runtime.sqlite');
       const rows = db.prepare('SELECT key, value FROM u_im_cloud_project_workspace_project_assignments').all();
       let patchedUnrevoked = 0;
       let patchedRevoked = 0;
       for (const row of rows) {
         const rec = JSON.parse(row.value);
         if (rec.assignmentId === 'assign-inst-crash-carol' && rec.projectCode === 'proj-beta') {
           rec.status = 'running';
           rec.resultSummary = null;
           rec.completedAt = null;
           db.prepare('UPDATE u_im_cloud_project_workspace_project_assignments SET value = ? WHERE key = ?').run(JSON.stringify(rec), row.key);
           patchedUnrevoked += 1;
         } else if (rec.assignmentId === 'assign-inst-revoked-carol' && rec.projectCode === 'proj-alpha') {
           rec.status = 'running';
           rec.resultSummary = null;
           rec.completedAt = null;
           db.prepare('UPDATE u_im_cloud_project_workspace_project_assignments SET value = ? WHERE key = ?').run(JSON.stringify(rec), row.key);
           patchedRevoked += 1;
         }
       }
       db.close();
       if (patchedUnrevoked !== 1 || patchedRevoked !== 1) {
         throw new Error('Expected to patch 1 unrevoked and 1 revoked crash-recovery row, patched ' + JSON.stringify({ patchedUnrevoked, patchedRevoked }));
       }`,
    )
    await inside('systemctl', 'start', 'dsh-im-a-resident.service')
    await waitForResidentReady()
    const postRestartScript = buildInstalledPostRestartScript({
      adminClientTimeoutMs,
      assignmentWaitTimeoutMs,
      loopbackModelPort: LOOPBACK_MODEL_PORT,
    })
    const postRestartOut = assertInstalledPostRestartReport(
      JSON.parse(await insideWithTimeout(stageExecTimeoutMs, '/opt/octopus/current/bin/node', '--input-type=module', '-e', postRestartScript)),
    )
    recordCheck('post_systemctl_restart_crash_recovery_zero_duplicate_exec', postRestartOut)
  })

  process.stdout.write(`${JSON.stringify({ ok: true, checksCount: checks.length, checks, report }, null, 2)}\n`)
}

/**
 * Build the embedded ESM post-restart verification script executed after `systemctl start`.
 *
 * @param options - Admin HTTPS client timeout, bounded assignment settlement wait deadline, and loopback model server port.
 * @returns Executable ESM JavaScript source string.
 */
export function buildInstalledPostRestartScript(options: {
  readonly adminClientTimeoutMs: number
  readonly assignmentWaitTimeoutMs?: number
  readonly loopbackModelPort?: number
}): string {
  const adminClientTimeoutMs = options.adminClientTimeoutMs
  const assignmentWaitTimeoutMs = options.assignmentWaitTimeoutMs ?? DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS
  const loopbackModelPort = options.loopbackModelPort ?? LOOPBACK_MODEL_PORT
  return `
import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { RemoteResidentAdminClient } from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

function buildInstalledPostRestartReport({
  planRevision,
  expectedPlanRevision,
  cardAlpha1Status,
  cardAlpha1PrivateMetadataConcealed,
  kbHits,
  alphaTarget,
  expectedAlphaTarget,
  allThreeStandingTeamsActive,
  betaTarget,
  expectedBetaTarget,
  mutateStillDisabled,
  revokedBobStatus,
  recoveredCrashProjectCode,
  recoveredCrashTargetId,
  recoveredCrashRevisionId,
  recoveredCrashStatus,
  recoveredCrashSummary,
  expectedCarolCrashSummary,
  totalCallsBeforeRestart,
  totalCallsAfterRestart,
  revokedAssignmentReadStatus,
  revokedAssignmentReadCode,
  revokedAssignmentReplayStatus,
  revokedAssignmentReplayCode,
  revokedAssignmentConcealedInList,
  recoveredCrashConcealedFromDaveStatus,
  recoveredCrashConcealedFromDaveCode,
  recoveredCrashConcealedInDaveList,
  rollbackAuthorityCheckRevisionId,
  rollbackAuthorityCheckSummary,
  rollbackAuthorityPlanUnchanged,
}) {
  const ok = planRevision === expectedPlanRevision
    && cardAlpha1Status === 'review'
    && cardAlpha1PrivateMetadataConcealed === true
    && kbHits > 0
    && alphaTarget === expectedAlphaTarget
    && allThreeStandingTeamsActive === true
    && betaTarget === expectedBetaTarget
    && mutateStillDisabled === true
    && revokedBobStatus === 401
    && recoveredCrashProjectCode === 'proj-beta'
    && recoveredCrashTargetId === 'emp-beta'
    && recoveredCrashRevisionId === expectedBetaTarget
    && recoveredCrashStatus === 'completed'
    && recoveredCrashSummary === expectedCarolCrashSummary
    && totalCallsAfterRestart === totalCallsBeforeRestart
    && revokedAssignmentReadStatus === 403
    && revokedAssignmentReadCode === 'CAPABILITY_DISABLED'
    && revokedAssignmentReplayStatus === 403
    && revokedAssignmentReplayCode === 'CAPABILITY_DISABLED'
    && revokedAssignmentConcealedInList === true
    && recoveredCrashConcealedFromDaveStatus === 403
    && recoveredCrashConcealedFromDaveCode === 'NOT_PRIVATE_TASK_OWNER'
    && recoveredCrashConcealedInDaveList === true
    && rollbackAuthorityCheckRevisionId === expectedAlphaTarget
    && rollbackAuthorityCheckSummary === 'INSTALLED_ROLLBACK_MUTATE_BLOCKED:LISTED=false:DENIED=true'
    && rollbackAuthorityPlanUnchanged === true;
  if (!ok) {
    throw new Error('Post-restart recovery, revocation, rollback, or concealment check failed: ' + JSON.stringify({
      planRevision,
      expectedPlanRevision,
      cardAlpha1Status,
      cardAlpha1PrivateMetadataConcealed,
      kbHits,
      alphaTarget,
      expectedAlphaTarget,
      allThreeStandingTeamsActive,
      betaTarget,
      expectedBetaTarget,
      mutateStillDisabled,
      revokedBobStatus,
      recoveredCrashProjectCode,
      recoveredCrashTargetId,
      recoveredCrashRevisionId,
      recoveredCrashStatus,
      recoveredCrashSummary,
      expectedCarolCrashSummary,
      totalCallsBeforeRestart,
      totalCallsAfterRestart,
      revokedAssignmentReadStatus,
      revokedAssignmentReadCode,
      revokedAssignmentReplayStatus,
      revokedAssignmentReplayCode,
      revokedAssignmentConcealedInList,
      recoveredCrashConcealedFromDaveStatus,
      recoveredCrashConcealedFromDaveCode,
      recoveredCrashConcealedInDaveList,
      rollbackAuthorityCheckRevisionId,
      rollbackAuthorityCheckSummary,
      rollbackAuthorityPlanUnchanged,
    }));
  }
  return {
    ok: true,
    planRevision,
    cardAlpha1Status,
    cardAlpha1PrivateMetadataConcealed,
    kbHits,
    alphaTarget,
    allThreeStandingTeamsActive,
    betaTarget,
    mutateStillDisabled,
    revokedBobStatus,
    recoveredCrashProjectCode,
    recoveredCrashTargetId,
    recoveredCrashRevisionId,
    recoveredCrashStatus,
    recoveredCrashSummary,
    totalCallsBeforeRestart,
    totalCallsAfterRestart,
    revokedAssignmentReadStatus,
    revokedAssignmentReadCode,
    revokedAssignmentReplayStatus,
    revokedAssignmentReplayCode,
    revokedAssignmentConcealedInList,
    recoveredCrashConcealedFromDaveStatus,
    recoveredCrashConcealedFromDaveCode,
    recoveredCrashConcealedInDaveList,
    rollbackAuthorityCheckRevisionId,
    rollbackAuthorityCheckSummary,
    rollbackAuthorityPlanUnchanged,
  };
}

const st = JSON.parse(await readFile('/var/tmp/p1-inst-state.json', 'utf8'));
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256, timeoutMs: ${adminClientTimeoutMs} });

const plan = await client.queryProjectPlan(st.carolToken, { projectCode: 'proj-alpha' });
const kb = await client.retrieveProjectKb(st.carolToken, { projectCode: 'proj-alpha', query: 'zinnia314', layer: 'raw' });
const targets = await client.listProjectPublishedTargets(st.carolToken, 'proj-alpha');
const betaTargets = await client.listProjectPublishedTargets(st.carolToken, 'proj-beta');
const alphaEmp = targets.find(t => t.publishedTargetId === 'emp-alpha');
const alphaTeams = ['document', 'case', 'comms'].every(id => Boolean(targets.find(t => t.publishedTargetId === id)?.activeRevisionId));
const betaEmp = betaTargets.find(t => t.publishedTargetId === 'emp-beta');
const capAfter = await client.getCapabilityStatus(st.carolToken, { includeProjectDetails: true });
const mutateStillDisabled = (capAfter?.disabledProjectCapabilities ?? []).some(
  d => d.employeeId === 'emp-alpha' && d.projectCode === 'proj-alpha' && d.capability === 'project_plan_mutate',
);

// 1. Unrevoked target crash recovery: Carol's proj-beta / emp-beta assignment recovers to completed with ZERO duplicate execution!
const recoveredAssign = await client.getProjectAssignment(st.carolToken, {
  projectCode: 'proj-beta',
  assignmentId: 'assign-inst-crash-carol',
});

// 2. Revoked target assignment refusal: Carol's pre-revocation proj-alpha / emp-alpha assignment stays suppressed and denied (403 CAPABILITY_DISABLED)!
let revokedAssignmentReadStatus = 0;
let revokedAssignmentReadCode = '';
try {
  await client.getProjectAssignment(st.carolToken, {
    projectCode: 'proj-alpha',
    assignmentId: 'assign-inst-revoked-carol',
  });
} catch (e) {
  revokedAssignmentReadStatus = e.statusCode ?? -1;
  revokedAssignmentReadCode = e.code ?? '';
}

let revokedAssignmentReplayStatus = 0;
let revokedAssignmentReplayCode = '';
try {
  await client.submitProjectAssignment(st.carolToken, {
    projectCode: 'proj-alpha',
    assignmentId: 'assign-inst-revoked-carol',
    targetKind: 'employee',
    targetId: 'emp-alpha',
    prompt: st.revokedCarolPrompt,
  });
} catch (e) {
  revokedAssignmentReplayStatus = e.statusCode ?? -1;
  revokedAssignmentReplayCode = e.code ?? '';
}

// 3. Measure no-duplicate-execution across restart BEFORE submitting the post-restart rollback authority probe!
const statsAfterRestart = await (await fetch('http://127.0.0.1:${loopbackModelPort}/stats')).json();

// 4. Revoked device and concealment checks across restart!
let revokedBobStatus = 0;
try { await client.queryProjectPlan(st.bobToken, { projectCode: 'proj-alpha' }); } catch (e) { revokedBobStatus = e.statusCode ?? -1; }

const cardAlpha1 = plan.items.find(i => i.itemId === 'card-alpha-1');
const cardAlpha1PrivateMetadataConcealed = Boolean(
  cardAlpha1 && cardAlpha1.privateTaskId === null && cardAlpha1.privateTaskTitle === null,
);

const carolAlphaAssignments = await client.listProjectAssignments(st.carolToken, 'proj-alpha');
const revokedListRow = carolAlphaAssignments.find(a => a.assignmentId === 'assign-inst-revoked-carol');
const revokedAssignmentConcealedInList = Boolean(
  (!revokedListRow || (revokedListRow.status === 'suppressed' && revokedListRow.resultSummary === null))
  && !JSON.stringify(carolAlphaAssignments).includes(st.expectedCarolRevokedSummary)
  && !carolAlphaAssignments.some(a => a.assignmentId === 'assign-inst-1')
  && !JSON.stringify(carolAlphaAssignments).includes('INSTALLED_EMP_OK'),
);

let recoveredCrashConcealedFromDaveStatus = 0;
let recoveredCrashConcealedFromDaveCode = '';
try {
  await client.getProjectAssignment(st.daveToken, {
    projectCode: 'proj-beta',
    assignmentId: 'assign-inst-crash-carol',
  });
} catch (e) {
  recoveredCrashConcealedFromDaveStatus = e.statusCode ?? -1;
  recoveredCrashConcealedFromDaveCode = e.code ?? '';
}
const daveBetaAssignments = await client.listProjectAssignments(st.daveToken, 'proj-beta');
const recoveredCrashConcealedInDaveList = !daveBetaAssignments.some(a => a.assignmentId === 'assign-inst-crash-carol')
  && !JSON.stringify(daveBetaAssignments).includes(st.expectedCarolCrashSummary);

// 5. Prove rollback of emp-alpha to alphaR1 does NOT revive disabled project_plan_mutate authority across restart!
/**
 * Wait for a project assignment to leave in-flight states up to a bounded deadline,
 * supporting caller cancellation and throwing a diagnostic error on timeout.
 *
 * @param {string} deviceToken
 * @param {string} projectCode
 * @param {any} initial
 * @param {{
 *   timeoutMs?: number,
 *   pollIntervalMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   signal?: AbortSignal,
 *   pollAssignment?: (assignmentId: string, signal?: AbortSignal) => Promise<any>,
 * }} [waitOptions]
 */
async function awaitAssignmentSettled(deviceToken, projectCode, initial, waitOptions) {
  const opts = waitOptions ?? {};
  const VALID_STATUSES = ['pending_admission', 'admitted', 'running', 'completed', 'failed', 'cancelled', 'suppressed'];
  const IN_FLIGHT_STATUSES = ['pending_admission', 'admitted', 'running'];
  if (!initial || !VALID_STATUSES.includes(initial.status)) {
    throw new Error('Unexpected immediate assignment status: ' + JSON.stringify(initial));
  }
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : ${assignmentWaitTimeoutMs};
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error('Invalid assignment wait timeoutMs: ' + String(timeoutMs));
  }
  const pollIntervalMs = typeof opts.pollIntervalMs === 'number' && opts.pollIntervalMs > 0
    ? opts.pollIntervalMs
    : ${DEFAULT_ASSIGNMENT_POLL_INTERVAL_MS};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const signal = opts.signal;
  const makeAbortError = (abortSignal) => {
    const reason = abortSignal?.reason;
    if (reason instanceof Error) return reason;
    const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Assignment wait aborted');
    err.name = 'AbortError';
    return err;
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw makeAbortError(signal);
  };
  const raceWithAbort = (promise, abortSignal) => {
    if (!abortSignal) return promise;
    if (abortSignal.aborted) return Promise.reject(makeAbortError(abortSignal));
    return new Promise((resolveRace, rejectRace) => {
      const onAbort = () => rejectRace(makeAbortError(abortSignal));
      abortSignal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => { abortSignal.removeEventListener('abort', onAbort); resolveRace(value); },
        (err) => { abortSignal.removeEventListener('abort', onAbort); rejectRace(err); },
      );
    });
  };
  const sleep = typeof opts.sleep === 'function'
    ? opts.sleep
    : (ms, abortSignal) => new Promise((resolveWait, rejectWait) => {
      if (abortSignal?.aborted) {
        rejectWait(makeAbortError(abortSignal));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        rejectWait(makeAbortError(abortSignal));
      };
      const timer = setTimeout(() => {
        abortSignal?.removeEventListener('abort', onAbort);
        resolveWait(undefined);
      }, ms);
      abortSignal?.addEventListener('abort', onAbort, { once: true });
    });
  const pollAssignment = typeof opts.pollAssignment === 'function'
    ? opts.pollAssignment
    : (assignmentId) => client.getProjectAssignment(deviceToken, { projectCode, assignmentId });
  throwIfAborted();
  let cur = initial;
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  let attempts = 0;
  while (IN_FLIGHT_STATUSES.includes(cur.status)) {
    throwIfAborted();
    const remaining = deadline - now();
    if (remaining <= 0) {
      const elapsedMs = Math.max(0, now() - startedAt);
      throw new Error(
        "Assignment '" + String(cur.assignmentId ?? 'unknown') + "' in project '" + projectCode
        + "' did not settle within " + timeoutMs + 'ms '
        + '(elapsedMs=' + elapsedMs + ', attempts=' + attempts
        + ', status=' + String(cur.status)
        + ', errorCode=' + String(cur.errorCode ?? null)
        + ', completedAt=' + String(cur.completedAt ?? null)
        + ', executedTools=' + JSON.stringify(cur.executedTools ?? []) + ')',
      );
    }
    await sleep(Math.min(pollIntervalMs, remaining), signal);
    throwIfAborted();
    attempts += 1;
    cur = await raceWithAbort(pollAssignment(cur.assignmentId, signal), signal);
    throwIfAborted();
    if (!cur || !VALID_STATUSES.includes(cur.status)) {
      throw new Error('Unexpected polled assignment status: ' + JSON.stringify(cur));
    }
  }
  return cur;
}
const rollbackCheckSubmit = await client.submitProjectAssignment(st.carolToken, {
  projectCode: 'proj-alpha',
  assignmentId: 'assign-inst-rollback-mutate-check',
  targetKind: 'employee',
  targetId: 'emp-alpha',
  prompt: 'ROLLBACK_MUTATE_BLOCKED_TEST EXPECTED_REV=' + plan.revision + ' verify disabled project_plan_mutate stays blocked after rollback and restart',
});
const rollbackCheckAssign = await awaitAssignmentSettled(st.carolToken, 'proj-alpha', rollbackCheckSubmit.assignment);
const planAfterRollbackAttempt = await client.queryProjectPlan(st.carolToken, { projectCode: 'proj-alpha' });
const cardAlpha1AfterAttempt = planAfterRollbackAttempt.items.find(i => i.itemId === 'card-alpha-1');
const rollbackAuthorityPlanUnchanged = planAfterRollbackAttempt.revision === st.expectedPlanRevision
  && cardAlpha1AfterAttempt?.status === 'review';

console.log(JSON.stringify(buildInstalledPostRestartReport({
  planRevision: plan.revision,
  expectedPlanRevision: st.expectedPlanRevision,
  cardAlpha1Status: cardAlpha1?.status,
  cardAlpha1PrivateMetadataConcealed,
  kbHits: kb.hits.length,
  alphaTarget: alphaEmp?.activeRevisionId,
  expectedAlphaTarget: st.alphaR1,
  allThreeStandingTeamsActive: alphaTeams,
  betaTarget: betaEmp?.activeRevisionId,
  expectedBetaTarget: st.betaR1,
  mutateStillDisabled,
  revokedBobStatus,
  recoveredCrashProjectCode: recoveredAssign.projectCode,
  recoveredCrashTargetId: recoveredAssign.targetId,
  recoveredCrashRevisionId: recoveredAssign.pinnedRevisionId,
  recoveredCrashStatus: recoveredAssign.status,
  recoveredCrashSummary: recoveredAssign.resultSummary,
  expectedCarolCrashSummary: st.expectedCarolCrashSummary,
  totalCallsBeforeRestart: st.totalCallsBeforeRestart,
  totalCallsAfterRestart: statsAfterRestart.totalCalls,
  revokedAssignmentReadStatus,
  revokedAssignmentReadCode,
  revokedAssignmentReplayStatus,
  revokedAssignmentReplayCode,
  revokedAssignmentConcealedInList,
  recoveredCrashConcealedFromDaveStatus,
  recoveredCrashConcealedFromDaveCode,
  recoveredCrashConcealedInDaveList,
  rollbackAuthorityCheckRevisionId: rollbackCheckAssign.pinnedRevisionId,
  rollbackAuthorityCheckSummary: rollbackCheckAssign.resultSummary,
  rollbackAuthorityPlanUnchanged,
})));
`
}

/**
 * Build the embedded ESM end-to-end verification script executed inside the installed Linux container.
 *
 * @param options - Admin HTTPS client timeout, bounded assignment settlement wait deadline, and loopback model server port.
 * @returns Executable ESM JavaScript source string.
 */
export function buildInstalledEndToEndScript(options: {
  readonly adminClientTimeoutMs: number
  readonly assignmentWaitTimeoutMs?: number
  readonly loopbackModelPort?: number
}): string {
  const adminClientTimeoutMs = options.adminClientTimeoutMs
  const assignmentWaitTimeoutMs = options.assignmentWaitTimeoutMs ?? DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS
  const withdrawGateWaitTimeoutMs = assignmentWaitTimeoutMs > DEFAULT_NATIVE_ASSIGNMENT_WAIT_TIMEOUT_MS
    ? Math.min(60_000, assignmentWaitTimeoutMs)
    : 6_000
  const loopbackModelPort = options.loopbackModelPort ?? LOOPBACK_MODEL_PORT
  return `
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AdminControlIpcClient,
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  RemoteResidentAdminClient,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
  V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  signDeviceProof,
  standingTeamSeats,
} from '/opt/octopus/current/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js';

const sha256 = v => createHash('sha256').update(v).digest('hex');
const caCertPem = await readFile('/var/lib/dsh-im/a/state/admin-cert.pem', 'utf8');
const serverCertSha256 = createHash('sha256').update(new X509Certificate(caCertPem).raw).digest('hex');
const client = new RemoteResidentAdminClient({ endpointUrl: 'https://127.0.0.1:8444', caCertPem, serverCertSha256, timeoutMs: ${adminClientTimeoutMs} });
const ipc = new AdminControlIpcClient('/run/dsh-im-admin/a/control.sock', 'tenant-a', ${adminClientTimeoutMs});
const caps = (await client.probeCapabilities()).capabilities;
const ROUTE_A = caps.availableModelRoutes[0];
const ROUTE_B = caps.availableModelRoutes[1] ?? ROUTE_A;
if (!ROUTE_A) throw new Error('Expected live installed resident to advertise availableModelRoutes: ' + JSON.stringify(caps));

// 3a. Enroll host admin Alice via real control.sock SSH-verified flow.
const aliceKeys = generateDeviceKeyPair();
const begin = await client.beginFirstAdminEnrollment({
  memberId: 'alice',
  deviceLabel: 'Alice Admin Host',
  publicKeyPem: aliceKeys.publicKeyPem,
});
await ipc.verifySshChallenge({
  tenantId: 'tenant-a',
  challengeId: begin.challengeId,
  nonce: begin.nonce,
  memberId: 'alice',
  deviceId: begin.deviceId,
  publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
  verifiedSshPrincipal: 'alice@host',
  sshKeyKind: 'admin_personal',
});
const aliceSess = await client.completeFirstAdminEnrollment({
  enrollmentId: begin.enrollmentId,
  challengeId: begin.challengeId,
  signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
});
const adminToken = aliceSess.adminSession.sessionToken;
const aliceDeviceToken = aliceSess.deviceToken;

async function enrollMember(memberId, displayName, authorizedProjects) {
  const keys = generateDeviceKeyPair();
  const inv = await client.createInvitation(adminToken, {
    intendedMemberId: memberId,
    intendedDisplayName: displayName,
    authorizedProjects,
  });
  const claim = await client.claimInvitation({
    inviteCode: inv.inviteCode,
    deviceLabel: displayName + ' Device',
    publicKeyPem: keys.publicKeyPem,
  });
  await client.confirmMemberEnrollment(adminToken, {
    enrollmentId: claim.enrollmentId,
    verificationCode: claim.verificationCode,
  });
  const approved = await client.completeMemberEnrollment({
    enrollmentId: claim.enrollmentId,
    signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
  });
  return {
    memberId,
    deviceId: approved.device.deviceId,
    deviceToken: approved.deviceToken,
    privateKeyPem: keys.privateKeyPem,
  };
}

const bob = await enrollMember('bob', 'Bob Member', ['proj-alpha', 'proj-beta']);
const carol = await enrollMember('carol', 'Carol Manager', ['proj-alpha', 'proj-beta']);
const dave = await enrollMember('dave', 'Dave Beta Only', ['proj-beta']);

// Verify real authenticated /v1/org/projects/capabilities reports real Landlock + KB + Standing Team readiness!
const pr = await client.getProjectCapabilities(bob.deviceToken);
if (
  !pr
  || !pr.planServiceMounted
  || !pr.vaultServiceMounted
  || !pr.kbProviderReady
  || !pr.confinedWorkerReady
  || !pr.standingTeamsQualified
  || !['document', 'case', 'comms'].every(t => pr.supportedStandingTeams.includes(t))
) {
  throw new Error('Expected live installed KB/Landlock + standing-team readiness, got: ' + JSON.stringify(pr));
}

// Designate Carol (NOT host admin Alice) as project manager of proj-alpha!
await client.setProjectManager(adminToken, { projectCode: 'proj-alpha', memberId: 'carol', status: 'active' });

// Joined project discovery returns strictly authorized projects.
const daveJoined = await client.listJoinedCloudProjects(dave.deviceToken);
if (daveJoined.map(p => p.projectCode).join(',') !== 'proj-beta') {
  throw new Error('Dave joined projects leak: ' + JSON.stringify(daveJoined));
}
const carolJoined = await client.listJoinedCloudProjects(carol.deviceToken);
const carolAlpha = carolJoined.find(p => p.projectCode === 'proj-alpha');
if (!carolAlpha?.isDesignatedManager) throw new Error('Expected Carol designated manager on proj-alpha');

// Cross-project denial: Dave cannot read proj-alpha Plan!
let daveDenied = false;
try { await client.queryProjectPlan(dave.deviceToken, { projectCode: 'proj-alpha' }); } catch (e) { daveDenied = e.statusCode === 403; }
if (!daveDenied) throw new Error('Dave was not denied on proj-alpha');

// 3b. Transactional Plan CAS, actor-scoped payload-bound idempotency, conflict, and private hiding!
const m1 = await client.mutateProjectPlan(bob.deviceToken, {
  projectCode: 'proj-alpha',
  expectedRevision: 0,
  operationId: 'op-1',
  operations: [{
    kind: 'add_item',
    itemId: 'card-alpha-1',
    title: 'Survey orchard ledger',
    status: 'in_progress',
    assigneeKind: 'human',
    assigneeId: 'bob',
    assigneeLabel: 'Bob Member',
    privateTaskId: 'priv-bob-1',
    privateTaskTitle: 'Bob Confidential Notes',
  }],
});
if (m1.revision !== 1 || m1.idempotentReplay) throw new Error('Unexpected m1: ' + JSON.stringify(m1));
const m1Replay = await client.mutateProjectPlan(bob.deviceToken, {
  projectCode: 'proj-alpha',
  expectedRevision: 0,
  operationId: 'op-1',
  operations: [{
    kind: 'add_item',
    itemId: 'card-alpha-1',
    title: 'Survey orchard ledger',
    status: 'in_progress',
    assigneeKind: 'human',
    assigneeId: 'bob',
    assigneeLabel: 'Bob Member',
    privateTaskId: 'priv-bob-1',
    privateTaskTitle: 'Bob Confidential Notes',
  }],
});
if (!m1Replay.idempotentReplay || m1Replay.revision !== 1) throw new Error('Expected Plan idempotent replay');
let planConflict = '';
try {
  await client.mutateProjectPlan(bob.deviceToken, {
    projectCode: 'proj-alpha',
    expectedRevision: 0,
    operationId: 'op-1',
    operations: [{ kind: 'add_item', title: 'Changed conflicting payload' }],
  });
} catch (e) { planConflict = e.code; }
if (planConflict !== 'OPERATION_CONFLICT') throw new Error('Expected OPERATION_CONFLICT on reused op-1, got ' + planConflict);

// Independent second caller Carol reusing 'op-1' succeeds at revision 2 without colliding!
const m2Carol = await client.mutateProjectPlan(carol.deviceToken, {
  projectCode: 'proj-alpha',
  expectedRevision: 1,
  operationId: 'op-1',
  operations: [{ kind: 'add_item', itemId: 'card-carol-2', title: 'Review shoreline metrics' }],
});
if (m2Carol.idempotentReplay || m2Carol.revision !== 2) throw new Error('Expected Carol independent op-1 at rev 2');

// Carol cannot see Bob's private task title or ID!
const carolPlan = await client.queryProjectPlan(carol.deviceToken, { projectCode: 'proj-alpha' });
const sharedCard1 = carolPlan.items.find(i => i.itemId === 'card-alpha-1');
if (!sharedCard1 || sharedCard1.privateTaskId !== null || sharedCard1.privateTaskTitle !== null) {
  throw new Error('Private task metadata leaked to Carol: ' + JSON.stringify(sharedCard1));
}

// 3c. Resumable chunked Asset upload + REAL packaged octopus-kb under Landlock + prlimit!
const orchardBuf = Buffer.from('# Orchard Ledger\\n\\nThe orchard team confirmed zinnia314 marks sowing cycle 5719.\\n', 'utf8');
const orchardSha = sha256(orchardBuf);
const up1 = await client.beginProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha',
  relativePath: 'materials/orchard.md',
  mediaType: 'text/markdown',
  expectedByteLength: orchardBuf.length,
  expectedSha256: orchardSha,
  expectedBaseDigest: null,
});
await client.uploadProjectAssetChunk(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: up1.uploadId, offset: 0, dataBase64: orchardBuf.subarray(0, 32).toString('base64'),
});
await client.uploadProjectAssetChunk(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: up1.uploadId, offset: 32, dataBase64: orchardBuf.subarray(32).toString('base64'),
});
const comm1 = await client.commitProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: up1.uploadId, expectedBaseDigest: null, operationId: 'upload-1',
});
if (!comm1.kbIndexed || comm1.asset.currentDigest !== orchardSha) {
  throw new Error('Expected real packaged KB indexing of orchard.md: ' + JSON.stringify(comm1));
}

// Independent caller Carol using 'upload-1' commits materials/extra.md cleanly without colliding with Bob!
const extraBuf = Buffer.from('# Extra Field Notes\\n\\nToken marigold902 was uploaded after snapshot pinning.\\n', 'utf8');
const extraSha = sha256(extraBuf);
const upExtra = await client.beginProjectAssetUpload(carol.deviceToken, {
  projectCode: 'proj-alpha',
  relativePath: 'materials/extra.md',
  mediaType: 'text/markdown',
  expectedByteLength: extraBuf.length,
  expectedSha256: extraSha,
  expectedBaseDigest: null,
});
await client.uploadProjectAssetChunk(carol.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upExtra.uploadId, offset: 0, dataBase64: extraBuf.toString('base64'),
});
const commExtra = await client.commitProjectAssetUpload(carol.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upExtra.uploadId, expectedBaseDigest: null, operationId: 'upload-1',
});
if (commExtra.idempotentReplay || commExtra.asset.relativePath !== 'materials/extra.md') {
  throw new Error('Expected Carol upload-1 independent commit');
}

// Inject an unverified wiki page into proj-alpha KB to confirm BOTH layer=all denies it AND raw hits survive!
await mkdir('/var/lib/dsh-im/a/state/projects/proj-alpha/kb/wiki', { recursive: true });
await writeFile('/var/lib/dsh-im/a/state/projects/proj-alpha/kb/wiki/summary.md', '# Unverified Wiki\\n\\nzinnia314 unverified summary prose\\n', 'utf8');

const kbRaw = await client.retrieveProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', query: 'zinnia314', layer: 'raw' });
if (kbRaw.hits.length === 0 || !kbRaw.hits[0].text.includes('zinnia314')) {
  throw new Error('Expected real packaged KB raw hit for zinnia314: ' + JSON.stringify(kbRaw));
}
const readByPath = await client.readProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', path: kbRaw.hits[0].path });
const readByPassage = await client.readProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', passageId: kbRaw.hits[0].passageId });
if (!readByPath.text.includes('zinnia314') || !readByPassage.text.includes('zinnia314')) {
  throw new Error('Expected real KB verified read by BOTH path and passageId');
}
let wikiDenied = '';
try { await client.readProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', path: 'wiki/summary.md' }); } catch (e) { wikiDenied = e.code; }
if (wikiDenied !== 'KB_UNVERIFIED_WIKI_DENIED') throw new Error('Expected KB_UNVERIFIED_WIKI_DENIED, got ' + wikiDenied);

// Remove materials/extra.md and verify source-removed denial!
await client.removeProjectAsset(carol.deviceToken, { projectCode: 'proj-alpha', relativePath: 'materials/extra.md', reason: 'Superseded' });
const kbAfterRemove = await client.retrieveProjectKb(bob.deviceToken, { projectCode: 'proj-alpha', query: 'marigold902', layer: 'raw' });
if (kbAfterRemove.hits.length !== 0) throw new Error('Removed source still returned in KB search');

// 3d. Modified continuation artifact disclosure + digest-bound handoff through designated manager Carol!
const modBuf = Buffer.from('# Locally modified continuation report\\n', 'utf8');
const modSha = sha256(modBuf);
let renewBlocked = '';
try {
  await client.beginProjectAssetUpload(bob.deviceToken, {
    projectCode: 'proj-alpha',
    relativePath: 'reports/cont.md',
    mediaType: 'text/markdown',
    expectedByteLength: modBuf.length,
    expectedSha256: modSha,
    expectedBaseDigest: null,
    destinationAudienceScope: 'project_members',
    disclosure: { origin: 'continuation_artifact', locallyModifiedContinuation: true, sourceAudienceScope: 'project_members' },
  });
} catch (e) { renewBlocked = e.code; }
if (renewBlocked !== 'RENEWED_PUBLICATION_REVIEW_REQUIRED') throw new Error('Expected RENEWED_PUBLICATION_REVIEW_REQUIRED, got ' + renewBlocked);

async function confirmInboxApproval(manager, publicationId, decision = 'approve', reason = 'Qualified in container') {
  const rec = await client.getProjectPublication(manager.deviceToken, publicationId, {
    includeProjectDetails: true,
  });
  const challenge = await client.issueProjectPublicationChallenge(manager.deviceToken, {
    publicationId: rec.publicationId,
    action: decision,
    expectedTaskId: rec.taskId,
    expectedRevisionId: rec.revisionId,
    expectedDestinationChatId: rec.destinationChatId,
    expectedBindingDigest: rec.bindingDigest,
    expectedSummarySha256: rec.summarySha256,
  });
  return client.decideProjectPublication(undefined, {
    publicationId: rec.publicationId,
    decision,
    expectedTaskId: rec.taskId,
    expectedRevisionId: rec.revisionId,
    expectedDestinationChatId: rec.destinationChatId,
    expectedBindingDigest: rec.bindingDigest,
    expectedSummarySha256: rec.summarySha256,
    reason,
    actionProof: {
      deviceId: challenge.deviceId,
      challengeId: challenge.challengeId,
      signatureBase64: signDeviceProof(manager.privateKeyPem, challenge.proofPayload),
    },
  });
}

function assertDeliveredHandoffObservation({
  expectedHandoff,
  approvedPublication,
  observedHandoff,
  expectedApproverMemberId,
  expectedDeliverablePath,
  expectedDeliverableSha256,
}) {
  const shaRe = /^[0-9a-f]{64}$/;
  const pub = approvedPublication?.record;
  if (
    !expectedHandoff
    || typeof expectedHandoff.handoffId !== 'string'
    || expectedHandoff.handoffId.length === 0
    || typeof expectedHandoff.linkedPublicationId !== 'string'
    || expectedHandoff.linkedPublicationId.length === 0
    || typeof expectedHandoff.exportDigest !== 'string'
    || !shaRe.test(expectedHandoff.exportDigest)
  ) {
    throw new Error('Missing expected handoff submission metadata: ' + JSON.stringify(expectedHandoff));
  }
  if (
    !pub
    || pub.publicationId !== expectedHandoff.linkedPublicationId
    || pub.state !== 'sent'
    || pub.bindingDigest !== expectedHandoff.exportDigest
    || pub.summarySha256 !== expectedHandoff.exportDigest
    || pub.taskId !== 'handoff:' + expectedHandoff.handoffId
    || pub.destinationChatId !== 'project:' + expectedHandoff.destinationProjectCode
    || pub.approval?.decision !== 'approve'
    || pub.approval?.approvedByMemberId !== expectedApproverMemberId
    || pub.approval?.bindingDigest !== expectedHandoff.exportDigest
  ) {
    throw new Error('Expected single-inbox approval to commit and bind handoff publication: ' + JSON.stringify({
      expectedHandoffId: expectedHandoff.handoffId,
      expectedPublicationId: expectedHandoff.linkedPublicationId,
      expectedExportDigest: expectedHandoff.exportDigest,
      approvedPublication,
    }));
  }
  if (
    !observedHandoff
    || observedHandoff.handoffId !== expectedHandoff.handoffId
    || observedHandoff.status !== 'delivered'
    || typeof observedHandoff.deliveredAt !== 'string'
    || observedHandoff.deliveredAt.length === 0
    || observedHandoff.linkedPublicationId !== pub.publicationId
    || observedHandoff.exportDigest !== expectedHandoff.exportDigest
    || observedHandoff.exportDigest !== pub.bindingDigest
    || observedHandoff.sourceProjectCode !== expectedHandoff.sourceProjectCode
    || observedHandoff.destinationProjectCode !== expectedHandoff.destinationProjectCode
    || observedHandoff.destinationAudienceScope !== expectedHandoff.destinationAudienceScope
    || !Array.isArray(observedHandoff.selectedDeliverables)
    || observedHandoff.selectedDeliverables.length !== 1
    || observedHandoff.selectedDeliverables[0]?.relativePath !== expectedDeliverablePath
    || observedHandoff.selectedDeliverables[0]?.sha256 !== expectedDeliverableSha256
    || !Array.isArray(observedHandoff.permittedCitations)
    || observedHandoff.permittedCitations.length !== 1
    || observedHandoff.permittedCitations[0]?.sourceDigest !== expectedDeliverableSha256
  ) {
    throw new Error('Expected destination member to read delivered handoff bound to approved publication and digest: ' + JSON.stringify({
      expectedHandoffId: expectedHandoff.handoffId,
      expectedPublicationId: pub.publicationId,
      expectedExportDigest: expectedHandoff.exportDigest,
      expectedDeliverablePath,
      expectedDeliverableSha256,
      observedHandoff,
    }));
  }
  return {
    handoffId: observedHandoff.handoffId,
    status: observedHandoff.status,
    deliveredAt: observedHandoff.deliveredAt,
    exportDigest: observedHandoff.exportDigest,
    linkedPublicationId: observedHandoff.linkedPublicationId,
    approvedPublicationId: pub.publicationId,
    approvedPublicationState: pub.state,
    approvedBindingDigest: pub.bindingDigest,
  };
}

function buildInstalledEndToEndReport({
  projectReadiness,
  planRev,
  kbHits,
  employeeResultSummary,
  employeeExecutedTools,
  standingTeamResults,
  concurrentModelCalls,
  withdrawStatus,
  personalCredBlockedCount,
  deliveredHandoff,
  removedSourceHandoff,
  removedSourceHandoffDenied,
  alphaR1,
  alphaR2,
  betaR1,
  lateDownloadRevokedCleanly,
}) {
  const shaRe = /^[0-9a-f]{64}$/;
  const handoffDelivered = Boolean(
    deliveredHandoff
    && deliveredHandoff.status === 'delivered'
    && typeof deliveredHandoff.handoffId === 'string'
    && deliveredHandoff.handoffId.length > 0
    && typeof deliveredHandoff.deliveredAt === 'string'
    && deliveredHandoff.deliveredAt.length > 0
    && typeof deliveredHandoff.linkedPublicationId === 'string'
    && deliveredHandoff.linkedPublicationId.length > 0
    && deliveredHandoff.linkedPublicationId === deliveredHandoff.approvedPublicationId
    && deliveredHandoff.approvedPublicationState === 'sent'
    && typeof deliveredHandoff.exportDigest === 'string'
    && shaRe.test(deliveredHandoff.exportDigest)
    && deliveredHandoff.exportDigest === deliveredHandoff.approvedBindingDigest,
  );
  if (!handoffDelivered) {
    throw new Error('Refusing to report success without a real delivered handoff bound to approved publication and digest: ' + JSON.stringify(deliveredHandoff));
  }
  const removedSourceDeliveredBeforeRemoval = Boolean(
    removedSourceHandoff
    && removedSourceHandoff.status === 'delivered'
    && typeof removedSourceHandoff.handoffId === 'string'
    && removedSourceHandoff.handoffId.length > 0
    && removedSourceHandoff.handoffId !== deliveredHandoff.handoffId
    && removedSourceHandoff.linkedPublicationId === removedSourceHandoff.approvedPublicationId
    && removedSourceHandoff.exportDigest === removedSourceHandoff.approvedBindingDigest,
  );
  if (!removedSourceDeliveredBeforeRemoval || removedSourceHandoffDenied !== 'SOURCE_UNAVAILABLE') {
    throw new Error('Refusing to report success without verified delivery-then-removal SOURCE_UNAVAILABLE check: ' + JSON.stringify({
      removedSourceHandoff,
      removedSourceHandoffDenied,
    }));
  }
  return {
    ok: true,
    projectReadiness,
    planRev,
    kbHits,
    employeeResultSummary,
    employeeExecutedTools,
    standingTeamResults,
    concurrentModelCalls,
    withdrawStatus,
    personalCredBlockedCount,
    handoffDelivered,
    deliveredHandoffId: deliveredHandoff.handoffId,
    deliveredHandoffStatus: deliveredHandoff.status,
    deliveredHandoffAt: deliveredHandoff.deliveredAt,
    deliveredHandoffDigest: deliveredHandoff.exportDigest,
    linkedHandoffPublicationId: deliveredHandoff.linkedPublicationId,
    approvedHandoffPublicationId: deliveredHandoff.approvedPublicationId,
    approvedHandoffPublicationState: deliveredHandoff.approvedPublicationState,
    approvedHandoffBindingDigest: deliveredHandoff.approvedBindingDigest,
    removedSourceHandoffId: removedSourceHandoff.handoffId,
    removedSourceHandoffDeliveredBeforeRemoval: removedSourceDeliveredBeforeRemoval,
    removedSourceHandoffDenied,
    alphaR1,
    alphaR2,
    betaR1,
    lateDownloadRevokedCleanly,
  };
}

const renewReq = await client.requestRenewedDisclosureReview(bob.deviceToken, {
  projectCode: 'proj-alpha',
  boundDigest: modSha,
  destinationAudienceScope: 'project_members',
  sourcePath: 'reports/cont.md',
});
if (!renewReq.publicationId) throw new Error('Expected renewed disclosure review linked in single inbox');

let plainRenewDenied = '';
try {
  await client.approveRenewedDisclosureReview(carol.deviceToken, {
    projectCode: 'proj-alpha',
    boundDigest: modSha,
    destinationAudienceScope: 'project_members',
    approvalId: renewReq.approval.approvalId,
  });
} catch (e) { plainRenewDenied = e.code ?? ''; }
if (plainRenewDenied !== 'PROOF_REQUIRED') throw new Error('Expected PROOF_REQUIRED on unchallenged disclosure approval, got ' + plainRenewDenied);

let hostAdminDenied = '';
try {
  await client.issueProjectPublicationChallenge(aliceDeviceToken, {
    publicationId: renewReq.publicationId,
    action: 'approve',
    expectedTaskId: 'disclosure:' + renewReq.approval.approvalId,
    expectedRevisionId: 'disclosure-rev:' + renewReq.approval.approvalId,
    expectedDestinationChatId: 'audience:project_members',
    expectedBindingDigest: modSha,
    expectedSummarySha256: modSha,
  });
} catch (e) { hostAdminDenied = e.code ?? ''; }
if (hostAdminDenied !== 'HOST_ADMIN_NOT_MANAGER') throw new Error('Expected HOST_ADMIN_NOT_MANAGER, got ' + hostAdminDenied);

const renewApproved = await confirmInboxApproval(carol, renewReq.publicationId, 'approve', 'Approved continuation edit');
if (
  renewApproved.record.publicationId !== renewReq.publicationId
  || renewApproved.record.state !== 'sent'
  || renewApproved.record.bindingDigest !== modSha
) {
  throw new Error('Expected renewed disclosure approval to commit in single inbox: ' + JSON.stringify(renewApproved));
}
const approvedRenew = renewReq.approval;
const upMod = await client.beginProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha',
  relativePath: 'reports/cont.md',
  mediaType: 'text/markdown',
  expectedByteLength: modBuf.length,
  expectedSha256: modSha,
  expectedBaseDigest: null,
  destinationAudienceScope: 'project_members',
  disclosure: {
    origin: 'continuation_artifact',
    locallyModifiedContinuation: true,
    sourceAudienceScope: 'project_members',
    renewedReviewApprovalId: approvedRenew.approvalId,
    renewedReviewBoundDigest: modSha,
  },
});
await client.uploadProjectAssetChunk(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upMod.uploadId, offset: 0, dataBase64: modBuf.toString('base64'),
});
await client.commitProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upMod.uploadId, expectedBaseDigest: null, operationId: 'upload-cont-1',
});

// Handoff negative check: personal-connector snippets MUST be rejected locally BEFORE Linux transmission!
const personalMarker = 'Personal connector fixture 91234';
let personalBlockedCode = '';
try {
  await client.previewProjectHandoff(bob.deviceToken, {
    sourceProjectCode: 'proj-alpha',
    destinationProjectCode: 'proj-beta',
    destinationAudienceScope: 'project_members',
    rawSummary: 'Attempted leak ' + personalMarker,
    rawPersonalConnectorSnippets: [personalMarker],
    selectedDeliverables: [{
      relativePath: 'materials/orchard.md',
      sha256: orchardSha,
      byteLength: orchardBuf.length,
      mediaType: 'text/markdown',
      origin: 'project_vault',
    }],
    permittedCitations: [{ sourcePath: kbRaw.hits[0].path, sourceDigest: orchardSha, excerpt: 'Verified orchard ledger' }],
  });
} catch (e) { personalBlockedCode = e.code ?? ''; }
if (personalBlockedCode !== 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED') {
  throw new Error('Expected local PERSONAL_CONNECTOR_OUTPUT_BLOCKED before Linux transmission, got: ' + personalBlockedCode);
}
const handoffsBeforeClean = await client.listProjectHandoffs(bob.deviceToken, 'proj-alpha');
if (handoffsBeforeClean.length !== 0) {
  throw new Error('Rejected personal-connector handoff should never reach Linux server');
}

// Clean handoff preview (redacting credentials and private local paths) -> confirm -> single-inbox check -> designated manager approve -> read!
const hoffPrev = await client.previewProjectHandoff(bob.deviceToken, {
  sourceProjectCode: 'proj-alpha',
  destinationProjectCode: 'proj-beta',
  destinationAudienceScope: 'project_members',
  rawSummary: 'Handoff with /Users/dev/secret and sk-testsecret12345678901234 summary',
  selectedDeliverables: [{
    relativePath: 'materials/orchard.md',
    sha256: orchardSha,
    byteLength: orchardBuf.length,
    mediaType: 'text/markdown',
    origin: 'project_vault',
  }],
  permittedCitations: [{ sourcePath: kbRaw.hits[0].path, sourceDigest: orchardSha, excerpt: 'Verified orchard ledger' }],
});
if (
  hoffPrev.redactionPreview.strippedCredentialMatches < 1
  || hoffPrev.redactionPreview.strippedPrivateLocalPaths < 1
  || JSON.stringify(hoffPrev).includes('sk-testsecret12345678901234')
  || JSON.stringify(hoffPrev).includes('/Users/dev/secret')
) {
  throw new Error('Expected complete redaction of secret/path in handoff preview: ' + JSON.stringify(hoffPrev));
}
const hoffSub = await client.submitProjectHandoff(bob.deviceToken, {
  handoffId: hoffPrev.handoffId,
  expectedExportDigest: hoffPrev.exportDigest,
  expectedDestinationProjectCode: 'proj-beta',
  expectedDestinationAudienceScope: 'project_members',
});
if (!hoffSub.linkedPublicationId) {
  throw new Error('Expected handoff submission to register inside existing CloudProjectPublicationService inbox');
}
const legacyV5Inbox = await client.listProjectPublications(carol.deviceToken, { projectCode: 'proj-alpha' });
if (legacyV5Inbox.requests.some(r => r.publicationId === hoffSub.linkedPublicationId)) {
  throw new Error('Legacy v5 inbox list must not leak v6 handoff records: ' + JSON.stringify(legacyV5Inbox));
}
const singleInbox = await client.listProjectPublications(carol.deviceToken, {
  projectCode: 'proj-alpha',
  includeProjectDetails: true,
});
if (!singleInbox.requests.some(r => r.publicationId === hoffSub.linkedPublicationId)) {
  throw new Error('Expected linked handoff publication inside single project review inbox: ' + JSON.stringify(singleInbox));
}
let plainHandoffDenied = '';
try {
  await client.decideProjectHandoff(carol.deviceToken, {
    handoffId: hoffSub.handoffId,
    decision: 'approve',
    expectedExportDigest: hoffSub.exportDigest,
    expectedDestinationProjectCode: 'proj-beta',
    expectedDestinationAudienceScope: 'project_members',
  });
} catch (e) { plainHandoffDenied = e.code ?? ''; }
if (plainHandoffDenied !== 'PROOF_REQUIRED') {
  throw new Error('Expected PROOF_REQUIRED on plain-Bearer handoff decide, got ' + plainHandoffDenied);
}
let hostAdminHandoffDenied = '';
try {
  await client.issueProjectPublicationChallenge(aliceDeviceToken, {
    publicationId: hoffSub.linkedPublicationId,
    action: 'approve',
    expectedTaskId: 'handoff:' + hoffSub.handoffId,
    expectedRevisionId: 'handoff-rev:' + hoffSub.handoffId,
    expectedDestinationChatId: 'project:proj-beta',
    expectedBindingDigest: hoffSub.exportDigest,
    expectedSummarySha256: hoffSub.exportDigest,
  });
} catch (e) { hostAdminHandoffDenied = e.code ?? ''; }
if (hostAdminHandoffDenied !== 'HOST_ADMIN_NOT_MANAGER') {
  throw new Error('Expected undesignated host admin Alice blocked on handoff challenge, got ' + hostAdminHandoffDenied);
}
const handoffApproval = await confirmInboxApproval(carol, hoffSub.linkedPublicationId, 'approve', 'Approved handoff in single inbox');
const daveReadHandoff = await client.readProjectHandoff(dave.deviceToken, hoffSub.handoffId);
const verifiedHandoffDelivery = assertDeliveredHandoffObservation({
  expectedHandoff: hoffSub,
  approvedPublication: handoffApproval,
  observedHandoff: daveReadHandoff,
  expectedApproverMemberId: 'carol',
  expectedDeliverablePath: 'materials/orchard.md',
  expectedDeliverableSha256: orchardSha,
});

// Source-removal read re-check: upload disposable cited source, deliver handoff, remove source, confirm subsequent read denies!
const citeBuf = Buffer.from('# Disposable Cited Brief\\n\\nTemporary citation token lotus771.\\n', 'utf8');
const citeSha = sha256(citeBuf);
const upCite = await client.beginProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha',
  relativePath: 'materials/handoff-cite.md',
  mediaType: 'text/markdown',
  expectedByteLength: citeBuf.length,
  expectedSha256: citeSha,
  expectedBaseDigest: null,
});
await client.uploadProjectAssetChunk(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upCite.uploadId, offset: 0, dataBase64: citeBuf.toString('base64'),
});
await client.commitProjectAssetUpload(bob.deviceToken, {
  projectCode: 'proj-alpha', uploadId: upCite.uploadId, expectedBaseDigest: null, operationId: 'upload-cite-1',
});
const citePrev = await client.previewProjectHandoff(bob.deviceToken, {
  sourceProjectCode: 'proj-alpha',
  destinationProjectCode: 'proj-beta',
  destinationAudienceScope: 'project_members',
  rawSummary: 'Disposable cited handoff',
  selectedDeliverables: [{
    relativePath: 'materials/handoff-cite.md',
    sha256: citeSha,
    byteLength: citeBuf.length,
    mediaType: 'text/markdown',
    origin: 'project_vault',
  }],
  permittedCitations: [{ sourcePath: 'materials/handoff-cite.md', sourceDigest: citeSha, excerpt: 'lotus771' }],
});
const citeSub = await client.submitProjectHandoff(bob.deviceToken, {
  handoffId: citePrev.handoffId,
  expectedExportDigest: citePrev.exportDigest,
  expectedDestinationProjectCode: 'proj-beta',
  expectedDestinationAudienceScope: 'project_members',
});
const citeApproval = await confirmInboxApproval(carol, citeSub.linkedPublicationId, 'approve', 'Approved disposable cited handoff');
const daveReadCiteBeforeRemove = await client.readProjectHandoff(dave.deviceToken, citeSub.handoffId);
const verifiedCiteHandoffDelivery = assertDeliveredHandoffObservation({
  expectedHandoff: citeSub,
  approvedPublication: citeApproval,
  observedHandoff: daveReadCiteBeforeRemove,
  expectedApproverMemberId: 'carol',
  expectedDeliverablePath: 'materials/handoff-cite.md',
  expectedDeliverableSha256: citeSha,
});
await client.removeProjectAsset(carol.deviceToken, {
  projectCode: 'proj-alpha', relativePath: 'materials/handoff-cite.md', reason: 'Removed cited source',
});
let removedHandoffReadCode = '';
try {
  await client.readProjectHandoff(dave.deviceToken, citeSub.handoffId);
} catch (e) { removedHandoffReadCode = e.code ?? ''; }
if (removedHandoffReadCode !== 'SOURCE_UNAVAILABLE') {
  throw new Error('Expected SOURCE_UNAVAILABLE on handoff read after cited source removal, got ' + removedHandoffReadCode);
}

// 3e. Multi-project active targets, REAL resident execution for employee + ALL 3 standing teams (document/case/comms), supersession, concurrency, withdrawal, disable + rollback!
const inv = createLinuxCapabilityInventory({
  tenantId: caps.tenantId,
  installedTools: [
    ...PRIVATE_PILOT_TOOLS, ...TEAM_LEAD_PILOT_TOOLS, ...TEAM_SEAT_PILOT_TOOLS, ...PROJECT_MATERIAL_TOOLS,
    PROJECT_PLAN_QUERY_TOOL, PROJECT_PLAN_MUTATE_TOOL, PROJECT_KB_RETRIEVE_TOOL, PROJECT_KB_READ_TOOL,
    PROJECT_ASSET_PULL_TOOL, PROJECT_ASSET_PUSH_TOOL,
  ],
  supportedStandingTeams: ['document', 'case', 'comms'],
  availableModelRoutes: [...caps.availableModelRoutes],
  provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  authorizedProjects: ['proj-alpha', 'proj-beta'],
  manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
  projectsQualified: true,
});

async function publishEmp(projectCode, empId, revNum, subId, allowAssetPush = true) {
  const ws = '/tmp/ws-' + subId;
  await mkdir(ws, { recursive: true });
  await writeFile(join(ws, 'guidelines.md'), '# ' + empId + ' r' + revNum + '\\n', 'utf8');
  const d = await deriveCloudReleaseFromLocalAuthoring({
    source: {
      kind: 'employee',
      profile: {
        id: empId, name: empId, responsibility: 'Work on ' + projectCode,
        defaultModel: ROUTE_A, capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] }, revision: revNum,
      },
    },
    workspaceDir: ws, selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
    tenantId: caps.tenantId, projectCode, defaultModelRoute: ROUTE_A, defaultModelCredentialRef: 'cred-deepseek-prod',
    inventory: inv,
    projectGrants: {
      private: { planQuery: true, planMutate: true, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: allowAssetPush },
      group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
    },
  });
  const sub = await client.submitPublicationRequest(bob.deviceToken, {
    submissionRequestId: subId, manifest: d.manifest, files: d.files, audienceScope: 'project_members', includeProjectDetails: true,
  });
  const app = await client.decidePublicationRequest(adminToken, {
    requestId: sub.request.requestId, decision: 'approve',
    expectedCandidateRevisionId: sub.request.candidateRevisionId,
    expectedManifestDigest: sub.request.manifestDigest,
    expectedAudienceDigest: sub.request.requestedAudienceDigest,
    expectedAudienceScope: 'project_members', autoActivate: true, includeProjectDetails: true,
  });
  return app.revision.revisionId;
}

async function getLoopbackStats() {
  const res = await fetch('http://127.0.0.1:${loopbackModelPort}/stats');
  if (!res.ok) throw new Error('Loopback stats failed: ' + res.status);
  return await res.json();
}

const alphaR1 = await publishEmp('proj-alpha', 'emp-alpha', 1, 'sub-inst-a1', true);
const betaR1 = await publishEmp('proj-beta', 'emp-beta', 1, 'sub-inst-b1', false);
const alphaTargets = await client.listProjectPublishedTargets(bob.deviceToken, 'proj-alpha');
const betaTargets = await client.listProjectPublishedTargets(bob.deviceToken, 'proj-beta');
if (alphaTargets[0]?.activeRevisionId !== alphaR1 || betaTargets[0]?.activeRevisionId !== betaR1) {
  throw new Error('Multi-project targets did not isolate cleanly');
}

// Excluded member Dave cannot execute emp-alpha on proj-alpha!
let daveExecDenied = 0;
try {
  await client.submitProjectAssignment(dave.deviceToken, {
    projectCode: 'proj-alpha', assignmentId: 'assign-dave-denied',
    targetKind: 'employee', targetId: 'emp-alpha', prompt: 'Unauthorized check',
  });
} catch (e) { daveExecDenied = e.statusCode ?? -1; }
if (daveExecDenied !== 403) throw new Error('Expected excluded member Dave denied 403 on assignment, got ' + daveExecDenied);

/**
 * Wait for a project assignment to leave in-flight states up to a bounded deadline,
 * supporting caller cancellation and throwing a diagnostic error on timeout.
 *
 * @param {string} deviceToken
 * @param {string} projectCode
 * @param {any} initial
 * @param {{
 *   timeoutMs?: number,
 *   pollIntervalMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   signal?: AbortSignal,
 *   pollAssignment?: (assignmentId: string, signal?: AbortSignal) => Promise<any>,
 * }} [waitOptions]
 */
async function awaitAssignmentSettled(deviceToken, projectCode, initial, waitOptions) {
  const opts = waitOptions ?? {};
  const VALID_STATUSES = ['pending_admission', 'admitted', 'running', 'completed', 'failed', 'cancelled', 'suppressed'];
  const IN_FLIGHT_STATUSES = ['pending_admission', 'admitted', 'running'];
  if (!initial || !VALID_STATUSES.includes(initial.status)) {
    throw new Error('Unexpected immediate assignment status: ' + JSON.stringify(initial));
  }
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : ${assignmentWaitTimeoutMs};
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error('Invalid assignment wait timeoutMs: ' + String(timeoutMs));
  }
  const pollIntervalMs = typeof opts.pollIntervalMs === 'number' && opts.pollIntervalMs > 0
    ? opts.pollIntervalMs
    : ${DEFAULT_ASSIGNMENT_POLL_INTERVAL_MS};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const signal = opts.signal;
  const makeAbortError = (abortSignal) => {
    const reason = abortSignal?.reason;
    if (reason instanceof Error) return reason;
    const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Assignment wait aborted');
    err.name = 'AbortError';
    return err;
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw makeAbortError(signal);
  };
  const raceWithAbort = (promise, abortSignal) => {
    if (!abortSignal) return promise;
    if (abortSignal.aborted) return Promise.reject(makeAbortError(abortSignal));
    return new Promise((resolveRace, rejectRace) => {
      const onAbort = () => rejectRace(makeAbortError(abortSignal));
      abortSignal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => { abortSignal.removeEventListener('abort', onAbort); resolveRace(value); },
        (err) => { abortSignal.removeEventListener('abort', onAbort); rejectRace(err); },
      );
    });
  };
  const sleep = typeof opts.sleep === 'function'
    ? opts.sleep
    : (ms, abortSignal) => new Promise((resolveWait, rejectWait) => {
      if (abortSignal?.aborted) {
        rejectWait(makeAbortError(abortSignal));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        rejectWait(makeAbortError(abortSignal));
      };
      const timer = setTimeout(() => {
        abortSignal?.removeEventListener('abort', onAbort);
        resolveWait(undefined);
      }, ms);
      abortSignal?.addEventListener('abort', onAbort, { once: true });
    });
  const pollAssignment = typeof opts.pollAssignment === 'function'
    ? opts.pollAssignment
    : (assignmentId) => client.getProjectAssignment(deviceToken, { projectCode, assignmentId });
  throwIfAborted();
  let cur = initial;
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  let attempts = 0;
  while (IN_FLIGHT_STATUSES.includes(cur.status)) {
    throwIfAborted();
    const remaining = deadline - now();
    if (remaining <= 0) {
      const elapsedMs = Math.max(0, now() - startedAt);
      throw new Error(
        "Assignment '" + String(cur.assignmentId ?? 'unknown') + "' in project '" + projectCode
        + "' did not settle within " + timeoutMs + 'ms '
        + '(elapsedMs=' + elapsedMs + ', attempts=' + attempts
        + ', status=' + String(cur.status)
        + ', errorCode=' + String(cur.errorCode ?? null)
        + ', completedAt=' + String(cur.completedAt ?? null)
        + ', executedTools=' + JSON.stringify(cur.executedTools ?? []) + ')',
      );
    }
    await sleep(Math.min(pollIntervalMs, remaining), signal);
    throwIfAborted();
    attempts += 1;
    cur = await raceWithAbort(pollAssignment(cur.assignmentId, signal), signal);
    throwIfAborted();
    if (!cur || !VALID_STATUSES.includes(cur.status)) {
      throw new Error('Unexpected polled assignment status: ' + JSON.stringify(cur));
    }
  }
  return cur;
}

// REAL single-employee execution on alphaR1 with ALL 6 project workspace tools!
const a1Submit = await client.submitProjectAssignment(bob.deviceToken, {
  projectCode: 'proj-alpha', assignmentId: 'assign-inst-1', planItemId: 'card-alpha-1',
  targetKind: 'employee', targetId: 'emp-alpha', prompt: 'EXEC_EMP_REAL_TOOLS Summarize orchard cycle and update plan',
  pinnedAssetDigests: [orchardSha],
});
const a1 = { ...a1Submit, assignment: await awaitAssignmentSettled(bob.deviceToken, 'proj-alpha', a1Submit.assignment) };
if (
  a1.assignment.status !== 'completed'
  || a1.assignment.resultSummary !== 'INSTALLED_EMP_OK:zinnia314:5719:UNPINNED_DENIED:PLAN_UPDATED'
  || !a1.assignment.sessionId
) {
  throw new Error('Expected real completed employee execution with verifiable tool answer: ' + JSON.stringify(a1));
}
for (const requiredTool of [
  PROJECT_PLAN_QUERY_TOOL, PROJECT_ASSET_PULL_TOOL, PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_KB_READ_TOOL, PROJECT_ASSET_PUSH_TOOL, PROJECT_PLAN_MUTATE_TOOL,
]) {
  if (!a1.assignment.executedTools.includes(requiredTool)) {
    throw new Error('Missing executed tool ' + requiredTool + ' in ' + JSON.stringify(a1.assignment.executedTools));
  }
}
const vaultAfterEmp = await client.listProjectAssets(bob.deviceToken, { projectCode: 'proj-alpha' });
if (!vaultAfterEmp.some(a => a.relativePath === 'reports/emp-verified.md')) {
  throw new Error('Expected employee-pushed vault asset reports/emp-verified.md: ' + JSON.stringify(vaultAfterEmp));
}
const planAfterEmp = await client.queryProjectPlan(carol.deviceToken, { projectCode: 'proj-alpha' });
const updatedCard = planAfterEmp.items.find(i => i.itemId === 'card-alpha-1');
if (updatedCard?.status !== 'review') {
  throw new Error('Expected employee project_plan_mutate to update card-alpha-1 to review: ' + JSON.stringify(updatedCard));
}

// Carol cannot read Bob's private assignment!
let carolReadBobDenied = 0;
try {
  await client.getProjectAssignment(carol.deviceToken, { projectCode: 'proj-alpha', assignmentId: 'assign-inst-1' });
} catch (e) { carolReadBobDenied = e.statusCode ?? -1; }
if (carolReadBobDenied !== 403) throw new Error('Expected Carol denied 403 reading Bob private assignment, got ' + carolReadBobDenied);

// Supersede emp-alpha to alphaR2 -> retry stays pinned to alphaR1 with ZERO extra model calls; conflict returns 409!
const alphaR2 = await publishEmp('proj-alpha', 'emp-alpha', 2, 'sub-inst-a2', true);
const statsBeforeRetry = await getLoopbackStats();
const a1Retry = await client.submitProjectAssignment(bob.deviceToken, {
  projectCode: 'proj-alpha', assignmentId: 'assign-inst-1', planItemId: 'card-alpha-1',
  targetKind: 'employee', targetId: 'emp-alpha', prompt: 'EXEC_EMP_REAL_TOOLS Summarize orchard cycle and update plan',
  pinnedAssetDigests: [orchardSha],
});
const statsAfterRetry = await getLoopbackStats();
if (
  !a1Retry.idempotentReplay
  || a1Retry.assignment.pinnedRevisionId !== alphaR1
  || a1Retry.assignment.resultSummary !== 'INSTALLED_EMP_OK:zinnia314:5719:UNPINNED_DENIED:PLAN_UPDATED'
  || statsAfterRetry.totalCalls !== statsBeforeRetry.totalCalls
) {
  throw new Error('Idempotent retry did not stay pinned to alphaR1 without extra execution: ' + JSON.stringify({ a1Retry, statsBeforeRetry, statsAfterRetry }));
}
let assignConflict = '';
try {
  await client.submitProjectAssignment(bob.deviceToken, {
    projectCode: 'proj-alpha', assignmentId: 'assign-inst-1', planItemId: 'card-alpha-1',
    targetKind: 'employee', targetId: 'emp-alpha', prompt: 'CHANGED PROMPT',
    pinnedAssetDigests: [orchardSha],
  });
} catch (e) { assignConflict = e.code; }
if (assignConflict !== 'ASSIGNMENT_PAYLOAD_CONFLICT') throw new Error('Expected ASSIGNMENT_PAYLOAD_CONFLICT, got ' + assignConflict);

// REAL standing-team execution for ALL THREE templates ('document', 'case', 'comms') on live qualified Linux TeamService provisioner!
const standingTeamResults = {};
for (const template of ['document', 'case', 'comms']) {
  const seats = standingTeamSeats(template);
  const wsTeam = '/tmp/ws-inst-team-' + template;
  await mkdir(wsTeam, { recursive: true });
  await writeFile(join(wsTeam, 'guidelines.md'), '# ' + template + ' Standing Team\\n', 'utf8');
  const dTeam = await deriveCloudReleaseFromLocalAuthoring({
    source: {
      kind: 'standing_team',
      team: { id: template, name: template + '-squad', coordinatorProfileId: template + '-lead', templateOrigin: template, revision: 1 },
      seats: [
        { id: 's-' + template + '-lead', teamId: template, profileId: template + '-lead', role: 'coordinator', name: 'Lead', duty: '统筹', routeMode: 'fixed', modelOverride: ROUTE_B },
        ...seats.map((seatName, idx) => ({
          id: 's-' + template + '-' + seatName,
          teamId: template,
          profileId: template + '-w',
          role: 'teammate',
          name: seatName,
          duty: 'Seat ' + seatName,
          routeMode: 'fixed',
          modelOverride: idx % 2 === 0 ? ROUTE_A : ROUTE_B,
        })),
      ],
      profiles: [
        { id: template + '-lead', name: template + ' Lead', responsibility: '统筹', defaultModel: ROUTE_B, capabilities: { allowedTools: [...TEAM_LEAD_PILOT_TOOLS] }, revision: 1 },
        { id: template + '-w', name: template + ' Seat', responsibility: '执行', defaultModel: ROUTE_A, capabilities: { allowedTools: [...TEAM_SEAT_PILOT_TOOLS] }, revision: 1 },
      ],
    },
    workspaceDir: wsTeam, selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
    tenantId: caps.tenantId, projectCode: 'proj-alpha', defaultModelRoute: ROUTE_A, defaultModelCredentialRef: 'cred-deepseek-prod',
    inventory: inv,
    projectGrants: {
      private: { planQuery: true, planMutate: false, kbRetrieve: true, kbRead: true, assetPull: true, assetPush: false },
      group: { planQuery: false, planMutate: false, kbRetrieve: false, kbRead: false, assetPull: false, assetPush: false },
    },
  });
  const subTeam = await client.submitPublicationRequest(bob.deviceToken, {
    submissionRequestId: 'sub-inst-team-' + template, manifest: dTeam.manifest, files: dTeam.files, audienceScope: 'project_members', includeProjectDetails: true,
  });
  await client.decidePublicationRequest(adminToken, {
    requestId: subTeam.request.requestId, decision: 'approve',
    expectedCandidateRevisionId: subTeam.request.candidateRevisionId,
    expectedManifestDigest: subTeam.request.manifestDigest,
    expectedAudienceDigest: subTeam.request.requestedAudienceDigest,
    expectedAudienceScope: 'project_members', autoActivate: true, includeProjectDetails: true,
  });
  const teamAssignSubmit = await client.submitProjectAssignment(bob.deviceToken, {
    projectCode: 'proj-alpha', assignmentId: 'assign-inst-team-' + template,
    targetKind: 'standing_team', targetId: template, standingTeamTemplate: template,
    prompt: 'EXEC_TEAM_' + template + ' Prepare ' + template + ' deliverable',
  });
  const teamAssign = {
    ...teamAssignSubmit,
    assignment: await awaitAssignmentSettled(bob.deviceToken, 'proj-alpha', teamAssignSubmit.assignment),
  };
  const expectedAnswer = 'INSTALLED_TEAM_' + template.toUpperCase() + ':MODEL=' + ROUTE_B.model + ':SEATS_VISIBLE=' + seats.length;
  if (
    teamAssign.assignment.status !== 'completed'
    || teamAssign.assignment.pinnedSeats.length !== seats.length + 1
    || teamAssign.assignment.resultSummary !== expectedAnswer
    || !teamAssign.assignment.executedTools.includes(PROJECT_PLAN_QUERY_TOOL)
    || !teamAssign.assignment.executedTools.includes('list_agents')
  ) {
    throw new Error('Standing team ' + template + ' real execution mismatch: ' + JSON.stringify({ expectedAnswer, assignment: teamAssign.assignment }));
  }
  standingTeamResults[template] = {
    pinnedSeats: teamAssign.assignment.pinnedSeats.length,
    resultSummary: teamAssign.assignment.resultSummary,
    executedTools: teamAssign.assignment.executedTools,
  };
}

// Concurrent retry deduplication: 2 concurrent identical submits receive same taskId and execute the model EXACTLY ONCE!
const [conc1, conc2] = await Promise.all([
  client.submitProjectAssignment(bob.deviceToken, {
    projectCode: 'proj-alpha', assignmentId: 'assign-inst-concurrent-1',
    targetKind: 'employee', targetId: 'emp-alpha', prompt: 'CONCURRENT_RETRY_TEST verify single execution',
  }),
  client.submitProjectAssignment(bob.deviceToken, {
    projectCode: 'proj-alpha', assignmentId: 'assign-inst-concurrent-1',
    targetKind: 'employee', targetId: 'emp-alpha', prompt: 'CONCURRENT_RETRY_TEST verify single execution',
  }),
]);
const concSettled = await awaitAssignmentSettled(bob.deviceToken, 'proj-alpha', conc1.assignment);
const statsAfterConc = await getLoopbackStats();
if (
  conc1.assignment.taskId !== conc2.assignment.taskId
  || conc1.idempotentReplay === conc2.idempotentReplay
  || concSettled.status !== 'completed'
  || concSettled.resultSummary !== 'INSTALLED_CONCURRENT_OK:' + ROUTE_A.model
  || statsAfterConc.concurrentCalls !== 1
) {
  throw new Error('Concurrent retry deduplication failed: ' + JSON.stringify({ conc1, conc2, concSettled, statsAfterConc }));
}

// Live mid-run target withdrawal: abort in-flight execution and suppress result!
await publishEmp('proj-alpha', 'emp-withdraw', 1, 'sub-inst-withdraw-1', false);
const withdrawPromise = client.submitProjectAssignment(bob.deviceToken, {
  projectCode: 'proj-alpha', assignmentId: 'assign-inst-withdraw-1',
  targetKind: 'employee', targetId: 'emp-withdraw', prompt: 'WITHDRAW_LIVE_TEST hold until withdrawn',
}).then(
  res => ({ ok: true, res }),
  err => ({ ok: false, code: err.code ?? '', status: err.statusCode ?? -1 }),
);
let enteredWithdraw = false;
const withdrawWaitStartedAt = Date.now();
const withdrawWaitDeadline = withdrawWaitStartedAt + ${withdrawGateWaitTimeoutMs};
while (true) {
  const st = await getLoopbackStats();
  if (st.withdrawEntered >= 1) { enteredWithdraw = true; break; }
  const remaining = withdrawWaitDeadline - Date.now();
  if (remaining <= 0) break;
  await new Promise(resolveWait => setTimeout(resolveWait, Math.min(100, remaining)));
}
if (!enteredWithdraw) {
  throw new Error(
    'Timed out waiting for resident to enter WITHDRAW_LIVE_TEST model turn '
    + '(elapsedMs=' + Math.max(0, Date.now() - withdrawWaitStartedAt)
    + ', timeoutMs=' + ${withdrawGateWaitTimeoutMs} + ')',
  );
}
await client.withdrawProjectTarget(carol.deviceToken, {
  projectCode: 'proj-alpha', publishedTargetId: 'emp-withdraw', reason: 'Live withdrawal QA',
});
await fetch('http://127.0.0.1:${loopbackModelPort}/release-withdraw-gate', { method: 'POST' });
const withdrawOutcome = await withdrawPromise;
let withdrawReadResult;
try {
  withdrawReadResult = {
    ok: true,
    record: await client.getProjectAssignment(bob.deviceToken, {
      projectCode: 'proj-alpha', assignmentId: 'assign-inst-withdraw-1',
    }),
  };
} catch (e) {
  withdrawReadResult = { ok: false, status: e.statusCode ?? -1, code: e.code ?? '' };
}
const withdrawSuppressedCleanly = withdrawReadResult.ok
  ? (
    withdrawReadResult.record.status === 'suppressed'
    && !(withdrawReadResult.record.resultSummary ?? '').includes('WITHDRAW_LEAK_SHOULD_NEVER_RETURN')
  )
  : (withdrawReadResult.status === 403 && withdrawReadResult.code === 'TARGET_WITHDRAWN');
if (
  !withdrawSuppressedCleanly
  || ('res' in withdrawOutcome && withdrawOutcome.res.assignment.status === 'completed')
  || JSON.stringify(withdrawOutcome).includes('WITHDRAW_LEAK_SHOULD_NEVER_RETURN')
) {
  throw new Error('Live withdrawal leaked completed result: ' + JSON.stringify({ withdrawOutcome, withdrawReadResult }));
}
let afterWithdrawDenied = '';
try {
  await client.submitProjectAssignment(bob.deviceToken, {
    projectCode: 'proj-alpha', assignmentId: 'assign-after-withdraw-1',
    targetKind: 'employee', targetId: 'emp-withdraw', prompt: 'Should fail after withdrawal',
  });
} catch (e) { afterWithdrawDenied = e.code ?? ''; }
if (!afterWithdrawDenied) throw new Error('Expected post-withdrawal assignment submission to fail');

// Seed TWO distinct Carol-owned assignments BEFORE disabling emp-alpha and restarting:
// 1) Revoked-target assignment on emp-alpha (proj-alpha): capability disabled before restart, MUST be suppressed and refused after restart/rollback.
const revokedCarolPrompt = 'REVOKED_TARGET_CAROL verify capability disable suppresses after rollback and restart';
const carolRevokedSubmit = await client.submitProjectAssignment(carol.deviceToken, {
  projectCode: 'proj-alpha', assignmentId: 'assign-inst-revoked-carol',
  targetKind: 'employee', targetId: 'emp-alpha', prompt: revokedCarolPrompt,
});
const carolRevokedAssign = {
  ...carolRevokedSubmit,
  assignment: await awaitAssignmentSettled(carol.deviceToken, 'proj-alpha', carolRevokedSubmit.assignment),
};
if (
  carolRevokedAssign.assignment.status !== 'completed'
  || carolRevokedAssign.assignment.pinnedRevisionId !== alphaR2
  || carolRevokedAssign.assignment.resultSummary !== 'INSTALLED_REVOKED_CAROL_OK:' + ROUTE_A.model
) {
  throw new Error('Expected Carol revoked-target seed assignment on emp-alpha to complete: ' + JSON.stringify(carolRevokedAssign));
}

// 2) Unrevoked-target crash-recovery assignment on emp-beta (proj-beta): MUST recover cleanly across restart with zero duplicate execution!
const carolCrashSubmit = await client.submitProjectAssignment(carol.deviceToken, {
  projectCode: 'proj-beta', assignmentId: 'assign-inst-crash-carol',
  targetKind: 'employee', targetId: 'emp-beta', prompt: 'CRASH_RECOVERY_CAROL verify durable reconciliation',
});
const carolCrashAssign = {
  ...carolCrashSubmit,
  assignment: await awaitAssignmentSettled(carol.deviceToken, 'proj-beta', carolCrashSubmit.assignment),
};
if (
  carolCrashAssign.assignment.status !== 'completed'
  || carolCrashAssign.assignment.pinnedRevisionId !== betaR1
  || carolCrashAssign.assignment.resultSummary !== 'INSTALLED_CRASH_CAROL_OK:' + ROUTE_A.model
) {
  throw new Error('Expected Carol unrevoked crash-recovery seed assignment on emp-beta to complete: ' + JSON.stringify(carolCrashAssign));
}

// Pre-restart concealment check: active proj-beta member Dave cannot read Carol's private assignment!
let daveReadCarolPreRestartStatus = 0;
try {
  await client.getProjectAssignment(dave.deviceToken, {
    projectCode: 'proj-beta', assignmentId: 'assign-inst-crash-carol',
  });
} catch (e) { daveReadCarolPreRestartStatus = e.statusCode ?? -1; }
if (daveReadCarolPreRestartStatus !== 403) {
  throw new Error('Expected Dave denied 403 reading Carol private proj-beta assignment, got ' + daveReadCarolPreRestartStatus);
}

// Verify LiveCredentialTaskScope blocked personal credentials inside the live systemd resident llm/stream scope!
const statsBeforeRestart = await getLoopbackStats();
if (statsBeforeRestart.personalCredBlockedCount < 1) {
  throw new Error('Expected LiveCredentialTaskScope PERSONAL_CREDENTIAL_BLOCKED inside live resident: ' + JSON.stringify(statsBeforeRestart));
}

// Disable project_plan_mutate live, then rollback proj-alpha target to alphaR1 -> disable stays masked!
const curCap = await client.getCapabilityStatus(bob.deviceToken, { includeProjectDetails: true });
await client.disableProjectCapability(adminToken, {
  employeeId: 'emp-alpha', projectCode: 'proj-alpha', capability: PROJECT_PLAN_MUTATE_TOOL, audience: 'private',
  expectedAuthorizationSeq: curCap.authorizationSeq, operationId: 'op-inst-disable-mutate', reason: 'Live disable check',
});
const rbTarget = await client.rollbackProjectTarget(carol.deviceToken, {
  projectCode: 'proj-alpha', publishedTargetId: 'emp-alpha', targetRevisionId: alphaR1, expectedActiveRevisionId: alphaR2, reason: 'Rollback check',
});
if (rbTarget.activeRevisionId !== alphaR1) throw new Error('Target rollback did not restore alphaR1');

// Late-revocation download check: preserve existing local file when revoked AFTER final chunk!
const dlDir = '/tmp/inst-dl-check';
await mkdir(dlDir, { recursive: true });
const existingLocal = join(dlDir, 'existing-local.md');
await writeFile(existingLocal, 'KEEP_LOCAL_BYTES', 'utf8');
try {
  await client.downloadProjectAssetToLocal(dave.deviceToken, {
    projectCode: 'proj-beta', relativePath: 'nonexistent', destPath: existingLocal,
  });
} catch { /* ignore */ }
let lastChunkErr = 0;
try {
  await client.downloadProjectAssetToLocal(bob.deviceToken, {
    projectCode: 'proj-alpha', relativePath: 'materials/orchard.md', destPath: existingLocal, chunkBytes: 40,
    onAfterChunk: async (idx) => {
      if (idx === 1) {
        await client.revokeDeviceAsAdmin(adminToken, bob.deviceId, 'Revoked after final chunk');
      }
    },
  });
} catch (e) { lastChunkErr = e.statusCode ?? -1; }
const keptBytes = await readFile(existingLocal, 'utf8');
const dlEntries = await readdir(dlDir);
if (lastChunkErr !== 401 || keptBytes !== 'KEEP_LOCAL_BYTES' || dlEntries.join(',') !== 'existing-local.md') {
  throw new Error('Late download revocation failed: ' + JSON.stringify({ lastChunkErr, keptBytes, dlEntries }));
}

await writeFile('/var/tmp/p1-inst-state.json', JSON.stringify({
  carolToken: carol.deviceToken,
  bobToken: bob.deviceToken,
  daveToken: dave.deviceToken,
  alphaR1,
  alphaR2,
  betaR1,
  orchardSha,
  kbPassageId: kbRaw.hits[0].passageId,
  expectedPlanRevision: planAfterEmp.revision,
  expectedCarolCrashSummary: carolCrashAssign.assignment.resultSummary,
  expectedCarolRevokedSummary: carolRevokedAssign.assignment.resultSummary,
  revokedCarolPrompt,
  totalCallsBeforeRestart: statsBeforeRestart.totalCalls,
}), 'utf8');

console.log(JSON.stringify(buildInstalledEndToEndReport({
  projectReadiness: pr,
  planRev: planAfterEmp.revision,
  kbHits: kbRaw.hits.length,
  employeeResultSummary: a1.assignment.resultSummary,
  employeeExecutedTools: a1.assignment.executedTools,
  standingTeamResults,
  concurrentModelCalls: statsAfterConc.concurrentCalls,
  withdrawStatus: withdrawReadResult.ok ? withdrawReadResult.record.status : withdrawReadResult.code,
  personalCredBlockedCount: statsBeforeRestart.personalCredBlockedCount,
  deliveredHandoff: verifiedHandoffDelivery,
  removedSourceHandoff: verifiedCiteHandoffDelivery,
  removedSourceHandoffDenied: removedHandoffReadCode,
  alphaR1,
  alphaR2,
  betaR1,
  lateDownloadRevokedCleanly: true,
})));
`
}

async function run(): Promise<void> {
  try {
    await main()
  } catch (error: unknown) {
    const safeMessage = sanitizeQualificationFailureDetail(
      error instanceof Error ? error.message : String(error),
    )
    process.stderr.write(`${safeMessage}\n`)
    process.exitCode = 1
  } finally {
    const cleanupRef = container ?? (containerLaunchAttempted ? containerName : undefined)
    await cleanupQualificationContainer({
      containerRef: cleanupRef,
      timeoutMs: containerCleanupTimeoutMs,
      removeContainer: async (ref, timeoutMs) => {
        await docker(['rm', '-f', ref], timeoutMs)
      },
      onWarning: (warning) => {
        process.stderr.write(`[${SUITE_NAME}] Cleanup warning: ${warning}\n`)
      },
    })
  }
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  void run()
}
