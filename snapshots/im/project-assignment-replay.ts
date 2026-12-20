/**
 * Keyless Core P1 v6 Cloud Project Assignment replay through the real `dsh` CLI,
 * `im-runtime` resident TLS hub, `AdminControlIpcClient`, `RemoteResidentAdminClient`,
 * and deterministic local KB worker. Exercises all 6 model-visible P1 project tools,
 * immediate durable assignment receipts, idempotent retries, private-task isolation,
 * and post-change persisted conversation reconstruction without any live model calls.
 */

import { execFile as execFileCb, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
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
  initAdminRegister,
  signDeviceProof,
  type CloudProjectAssignmentRecord,
} from '@deepseek-ai/dsh-experimental-im-feishu'

const execFile = promisify(execFileCb)

const TENANT_ID = 'snapshot-p1-tenant'
const PROJECT_CODE = 'proj-snapshot'
const MODEL_ROUTE = { provider: 'deepseek-official', model: 'deepseek-v4-flash' } as const
const ASSIGNMENT_ID = 'assign-p1-snapshot-1'
const ASSIGNMENT_PROMPT = 'Audit materials/grant-brief.md, update the Plan board, and push deliverables/grant-audit.md.'
const BRIEF_V1_TEXT = '# Wetlands Grant Brief\n\nDeadline token: WETLANDS_DEADLINE_MAY15\nBudget cap: 120000 CNY\n'
const BRIEF_V2_TEXT = '# Wetlands Grant Brief (Revised)\n\nDeadline token: WETLANDS_DEADLINE_JUNE30\nBudget cap: 150000 CNY\n'

/** Observable protocol, tool, isolation, and persistence outputs from one P1 project-assignment replay. */
export interface ProjectAssignmentReplay {
  readonly initialReceiptStatus: CloudProjectAssignmentRecord['status']
  readonly duplicateReplayFlag: boolean
  readonly duplicateAssignmentId: string
  readonly settledStatus: CloudProjectAssignmentRecord['status']
  readonly pinnedRevisionId: string
  readonly publishedRevisionId: string
  readonly executedTools: readonly string[]
  readonly resultSummary: string | null
  readonly planRevisionAfterRun: number
  readonly planItemAdded: boolean
  readonly pushedAssetPath: string | null
  readonly pushedAssetSha256: string | null
  readonly expectedDeliverableSha256: string
  readonly peerVisibleAssignmentCount: number
  readonly postMutationPlanRevision: number
  readonly postMutationBriefVersion: number
  readonly sessionId: string
  readonly sessionLog: string
  readonly rawRoot: string
  readonly stderr: string
}

async function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')))
        return
      }
      const { port } = addr
      srv.close((err) => {
        if (err) reject(err)
        else resolve(port)
      })
    })
  })
}

async function generateSelfSignedCert(dir: string): Promise<{
  readonly certPath: string
  readonly keyPath: string
  readonly caPem: string
  readonly sha256: string
}> {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  await chmod(keyPath, 0o600)
  const caPem = await readFile(certPath, 'utf8')
  const sha256 = new X509Certificate(caPem).fingerprint256.replaceAll(':', '').toLowerCase()
  return { certPath, keyPath, caPem, sha256 }
}

async function waitForFile(filePath: string, stderr: () => string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return
    await delay(50)
  }
  throw new Error(`Expected runtime socket/file did not appear (${filePath}): ${stderr().slice(-2000)}`)
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()) })
  child.kill('SIGTERM')
  const force = setTimeout(() => { child.kill('SIGKILL') }, 4000)
  await exited
  clearTimeout(force)
}

async function findSessionLogs(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(entries.map(async (entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return findSessionLogs(full)
    return entry.name.endsWith('.jsonl') ? [full] : []
  }))
  return nested.flat()
}

/**
 * Boot the real `dsh` CLI with `im-runtime` + `im-model-replay`, execute one
 * keyless `v6` project assignment exercising all 6 P1 project tools over the
 * public admin control socket and HTTPS API, mutate the project afterwards,
 * and return the settled protocol state alongside the persisted Session log.
 * @param input - Repository root and scenario fixture file.
 * @returns Replay evidence and raw persisted Session JSONL.
 */
export async function replayProjectAssignment(input: {
  readonly repo: string
  readonly fixtureFile: string
}): Promise<ProjectAssignmentReplay> {
  const pythonBin = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find(p => existsSync(p))
  if (!pythonBin) {
    throw new Error('Expected python3 on macOS/Linux for deterministic P1 KB sidecar fixture')
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p1-snap-')))
  const shortTag = randomUUID().replaceAll('-', '').slice(0, 8)
  const socketPath = `/tmp/dshp${shortTag}.sock`
  const adminControlSocketPath = `/tmp/dsha${shortTag}.sock`
  const cwd = join(root, 'workspace')
  const stateDir = join(root, 'state')
  const sessionsDir = join(root, 'sessions')
  const homeDir = join(root, 'home')
  const osHomeDir = join(root, 'os-home')
  const registerPath = join(root, 'admin-register.json')
  const sidecarPath = join(root, 'deterministic-kb-sidecar.py')

  for (const dir of [cwd, stateDir, sessionsDir, homeDir, osHomeDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }

  await writeFile(sidecarPath, `import hashlib, json, os, shutil, sys
req = json.loads(sys.stdin.read() or "{}")
cmd = req.get("command")
vault = req.get("vault", "")
if cmd == "self-test":
    print(json.dumps({"ok": True, "compound": True, "sqliteRuntime": True, "convertFile": True, "pypdf": True, "xlsx": True}))
elif cmd == "runtime-check":
    print(json.dumps({"ok": True, "fts5": True, "trigram": True}))
elif cmd == "bootstrap":
    os.makedirs(os.path.join(vault, "raw"), exist_ok=True)
    print(json.dumps({"ok": True}))
elif cmd == "ingest-file":
    src = req["path"]
    os.makedirs(os.path.join(vault, "raw"), exist_ok=True)
    rel = "raw/" + os.path.basename(src)
    shutil.copyfile(src, os.path.join(vault, rel))
    print(json.dumps({"ok": True, "rawRelPath": rel}))
elif cmd == "index-vault":
    print(json.dumps({"ok": True}))
elif cmd == "passage-search":
    q = req.get("query", "")
    raw_dir = os.path.join(vault, "raw")
    items = []
    if os.path.isdir(raw_dir):
        for fn in sorted(os.listdir(raw_dir)):
            full = os.path.join(raw_dir, fn)
            if not os.path.isfile(full): continue
            txt = open(full, "r", encoding="utf-8", errors="replace").read()
            if q in txt:
                digest = hashlib.sha256(txt.encode("utf-8")).hexdigest()
                items.append({
                    "passageId": "p:" + fn,
                    "path": "raw/" + fn,
                    "text": txt,
                    "verification": "source-verified",
                    "sourceRevision": "sha256:" + digest,
                    "score": 1.0,
                })
    print(json.dumps({"ok": True, "items": items}))
elif cmd == "passage-read":
    pid = req.get("passageId", "")
    fn = pid[2:] if pid.startswith("p:") else os.path.basename(req.get("path", ""))
    full = os.path.join(vault, "raw", fn)
    txt = open(full, "r", encoding="utf-8", errors="replace").read()
    digest = hashlib.sha256(txt.encode("utf-8")).hexdigest()
    print(json.dumps({"ok": True, "items": [{
        "passageId": pid or ("p:" + fn),
        "path": "raw/" + fn,
        "kind": "raw_passage",
        "text": txt,
        "sourceRevision": "sha256:" + digest,
    }]}))
else:
    print(json.dumps({"ok": True}))
`, 'utf8')

  const cert = await generateSelfSignedCert(root)
  const adminPort = await allocateFreeLoopbackPort()
  await initAdminRegister({
    registerPath,
    tenantId: TENANT_ID,
    organizationName: 'Snapshot Wetlands Org',
    firstAdmin: {
      memberId: 'alice',
      displayName: 'Alice Admin',
      sshPrincipal: 'alice@snapshot-host',
      authorizedProjects: [PROJECT_CODE],
    },
    hostActor: 'snapshot-it',
  })

  const patches = [
    { id: 'headless-startup', disabled: true },
    { id: 'headless-runner', disabled: true },
    { id: 'llm-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: sessionsDir, compression: 'none' } },
    {
      insert: [
        {
          id: 'im-model-replay',
          name: join(input.repo, 'packages/test-support/llm-replay/src/index.ts'),
          config: {
            file: input.fixtureFile,
            providers: [{ id: MODEL_ROUTE.provider, models: [{ id: MODEL_ROUTE.model }] }],
          },
        },
        {
          id: 'tool-ask-user',
          name: join(input.repo, 'packages/interaction/tool-ask-user/src/index.ts'),
          config: { mode: 'timed', timeout: 30 },
        },
        {
          id: 'im-runtime',
          name: join(input.repo, 'packages/experimental/im-feishu/src/runtime-plugin.ts'),
          config: {
            tenantId: TENANT_ID,
            operatorIds: ['snapshot-operator'],
            stateDirectory: stateDir,
            cwd,
            socketPath,
            resident: true,
            modelSelection: MODEL_ROUTE,
            adminTls: {
              host: '127.0.0.1',
              port: adminPort,
              certPath: cert.certPath,
              keyPath: cert.keyPath,
              adminRegisterPath: registerPath,
              adminControlSocketPath,
              authorizedProjects: [PROJECT_CODE],
              availableModelRoutes: [MODEL_ROUTE],
              provisionedModelCredentialRefs: ['DEEPSEEK_ORG_KEY'],
              projectWorkspace: {
                kbWorker: {
                  explicitPythonBin: pythonBin,
                  explicitSidecarPath: sidecarPath,
                  requireConfinement: false,
                },
              },
            },
          },
        },
      ],
    },
  ]

  const patchPath = join(root, 'p1-snapshot.patch.yml')
  await writeFile(patchPath, JSON.stringify(patches), { mode: 0o600 })

  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx/esm'),
    join(input.repo, 'apps/cli/src/bin.ts'),
    '--profile', 'headless',
    '--patch', patchPath,
  ], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: osHomeDir,
      TMPDIR: process.env.TMPDIR,
      TSX_TSCONFIG_PATH: join(input.repo, 'tsconfig.base.json'),
      DSH_HOME: homeDir,
      DSH_TELEMETRY_DISABLED: '1',
      NO_PROXY: '*',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stderr = ''
  child.stdout?.resume()
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })

  try {
    await waitForFile(adminControlSocketPath, () => stderr)
    await waitForFile(socketPath, () => stderr)

    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${adminPort}`,
      caCertPem: cert.caPem,
      serverCertSha256: cert.sha256,
    })
    const adminControl = new AdminControlIpcClient(adminControlSocketPath, TENANT_ID, 10_000)

    // 1. First-admin enrollment through the public admin control socket + HTTPS TLS API.
    const aliceKeys = generateDeviceKeyPair()
    const begin = await client.beginFirstAdminEnrollment({
      memberId: 'alice',
      deviceLabel: 'Alice Snapshot Host',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await adminControl.verifySshChallenge({
      tenantId: TENANT_ID,
      challengeId: begin.challengeId,
      nonce: begin.nonce,
      memberId: 'alice',
      deviceId: begin.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@snapshot-host',
      sshKeyKind: 'admin_personal',
    })
    const aliceSession = await client.completeFirstAdminEnrollment({
      enrollmentId: begin.enrollmentId,
      challengeId: begin.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
    })
    const adminToken = aliceSession.adminSession.sessionToken

    // 2. Enroll two project members: `member-a` (owner of the private assignment) and `member-b` (peer).
    const enrollMember = async (memberId: string, displayName: string) => {
      const inv = await client.createInvitation(adminToken, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: [PROJECT_CODE],
      })
      const keys = generateDeviceKeyPair()
      const claim = await client.claimInvitation({
        inviteCode: inv.inviteCode,
        publicKeyPem: keys.publicKeyPem,
      })
      await client.confirmMemberEnrollment(adminToken, {
        enrollmentId: claim.enrollmentId,
        verificationCode: claim.verificationCode,
      })
      return client.completeMemberEnrollment({
        enrollmentId: claim.enrollmentId,
        signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
      })
    }

    const memberA = await enrollMember('member-a', 'Member A')
    const memberB = await enrollMember('member-b', 'Member B')

    // 3. Seed Plan card (`plan-snapshot-1`) and shared Vault asset (`materials/grant-brief.md` v1).
    await client.mutateProjectPlan(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      expectedRevision: 0,
      operationId: 'seed-plan-snapshot-1',
      operations: [{
        kind: 'add_item',
        itemId: 'plan-snapshot-1',
        title: 'Audit wetlands grant brief',
        description: 'Verify deadline and budget constraints before submission',
        status: 'todo',
      }],
    })

    const briefV1Bytes = Buffer.from(BRIEF_V1_TEXT, 'utf8')
    const briefV1Sha = createHash('sha256').update(briefV1Bytes).digest('hex')
    const upV1 = await client.beginProjectAssetUpload(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      relativePath: 'materials/grant-brief.md',
      mediaType: 'text/markdown',
      expectedByteLength: briefV1Bytes.length,
      expectedSha256: briefV1Sha,
      expectedBaseDigest: null,
    })
    await client.uploadProjectAssetChunk(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      uploadId: upV1.uploadId,
      offset: 0,
      dataBase64: briefV1Bytes.toString('base64'),
    })
    await client.commitProjectAssetUpload(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      uploadId: upV1.uploadId,
      expectedBaseDigest: null,
      operationId: 'seed-brief-v1',
    })

    // 4. Publish and activate a v6 cloud employee granted all 6 private P1 project tools.
    const inventory = createLinuxCapabilityInventory({
      tenantId: TENANT_ID,
      installedTools: [
        ...PRIVATE_PILOT_TOOLS,
        ...TEAM_LEAD_PILOT_TOOLS,
        ...TEAM_SEAT_PILOT_TOOLS,
        ...PROJECT_MATERIAL_TOOLS,
        PROJECT_PLAN_QUERY_TOOL,
        PROJECT_PLAN_MUTATE_TOOL,
        PROJECT_KB_RETRIEVE_TOOL,
        PROJECT_KB_READ_TOOL,
        PROJECT_ASSET_PULL_TOOL,
        PROJECT_ASSET_PUSH_TOOL,
      ],
      supportedStandingTeams: [],
      availableModelRoutes: [MODEL_ROUTE],
      provisionedModelCredentialRefs: ['DEEPSEEK_ORG_KEY'],
      authorizedProjects: [PROJECT_CODE],
      manifestVersions: V6_CLOUD_RELEASE_MANIFEST_VERSIONS,
      projectsQualified: true,
    })

    const authoringDir = join(root, 'employee-authoring')
    await mkdir(authoringDir, { recursive: true })
    await writeFile(join(authoringDir, 'guidelines.md'), '# Wetlands Auditor Guidelines\nAlways verify sources.\n', 'utf8')

    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-auditor',
          name: 'Wetlands Auditor',
          responsibility: 'Verify project briefs, update Plan items, and push audit deliverables',
          defaultModel: MODEL_ROUTE,
          capabilities: { allowedTools: [...PRIVATE_PILOT_TOOLS] },
          revision: 1,
        },
      },
      workspaceDir: authoringDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: TENANT_ID,
      projectCode: PROJECT_CODE,
      defaultModelRoute: MODEL_ROUTE,
      defaultModelCredentialRef: 'DEEPSEEK_ORG_KEY',
      inventory,
      projectGrants: {
        private: {
          planQuery: true,
          planMutate: true,
          kbRetrieve: true,
          kbRead: true,
          assetPull: true,
          assetPush: true,
        },
        group: {
          planQuery: false,
          planMutate: false,
          kbRetrieve: false,
          kbRead: false,
          assetPull: false,
          assetPush: false,
        },
      },
    })

    const submittedPub = await client.submitPublicationRequest(memberA.deviceToken, {
      submissionRequestId: 'sub-emp-auditor-r1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'project_members',
      includeProjectDetails: true,
    })
    const approvedPub = await client.decidePublicationRequest(adminToken, {
      requestId: submittedPub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: submittedPub.request.candidateRevisionId,
      expectedManifestDigest: submittedPub.request.manifestDigest,
      expectedAudienceDigest: submittedPub.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
      autoActivate: true,
      includeProjectDetails: true,
    })
    const publishedRevisionId = approvedPub.revision?.revisionId ?? ''
    if (!publishedRevisionId) throw new Error('Expected published employee revisionId')

    // 5. Submit v6 project assignment and verify immediate durable receipt + idempotent retry.
    const submitted = await client.submitProjectAssignment(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      assignmentId: ASSIGNMENT_ID,
      planItemId: 'plan-snapshot-1',
      targetKind: 'employee',
      targetId: 'emp-auditor',
      prompt: ASSIGNMENT_PROMPT,
      pinnedAssetDigests: [briefV1Sha],
    })
    const duplicateRetry = await client.submitProjectAssignment(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      assignmentId: ASSIGNMENT_ID,
      planItemId: 'plan-snapshot-1',
      targetKind: 'employee',
      targetId: 'emp-auditor',
      prompt: ASSIGNMENT_PROMPT,
      pinnedAssetDigests: [briefV1Sha],
    })

    // 6. Poll until settled through the public HTTPS GET endpoint.
    let current = submitted.assignment
    for (
      let attempt = 0;
      (current.status === 'pending_admission' || current.status === 'admitted' || current.status === 'running')
      && attempt < 240;
      attempt += 1
    ) {
      await delay(50)
      current = await client.getProjectAssignment(memberA.deviceToken, {
        projectCode: PROJECT_CODE,
        assignmentId: ASSIGNMENT_ID,
      })
    }
    if (current.status !== 'completed') {
      throw new Error(
        `Project assignment did not complete (status=${current.status}, code=${current.errorCode ?? 'none'}, msg=${current.errorMessage ?? 'none'}): ${stderr.slice(-2000)}`,
      )
    }

    // 7. Verify shared Plan mutation, Vault deliverable push, and peer private-task isolation.
    const planAfterA = await client.queryProjectPlan(memberA.deviceToken, { projectCode: PROJECT_CODE })
    const assetsAfterA = await client.listProjectAssets(memberA.deviceToken, { projectCode: PROJECT_CODE })
    const assignmentsAfterB = await client.listProjectAssignments(memberB.deviceToken, PROJECT_CODE)
    const pushedAsset = assetsAfterA.find(asset => asset.relativePath === 'deliverables/grant-audit.md') ?? null
    const expectedDeliverableContent = '# Wetlands Grant Audit\n\n- Deadline token: WETLANDS_DEADLINE_MAY15\n- Budget cap: 120000 CNY\n- Follow-up card: plan-snapshot-2\n'
    const expectedDeliverableSha256 = createHash('sha256').update(expectedDeliverableContent, 'utf8').digest('hex')

    // 8. Mutate the original Plan board AND overwrite materials/grant-brief.md -> v2 AFTER completion
    //    to prove the persisted Session log still reconstructs the original pinned run verbatim!
    const postPlan = await client.mutateProjectPlan(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      expectedRevision: planAfterA.revision,
      operationId: 'post-run-plan-change',
      operations: [{
        kind: 'update_item',
        itemId: 'plan-snapshot-1',
        status: 'done',
      }],
    })
    const briefV2Bytes = Buffer.from(BRIEF_V2_TEXT, 'utf8')
    const briefV2Sha = createHash('sha256').update(briefV2Bytes).digest('hex')
    const upV2 = await client.beginProjectAssetUpload(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      relativePath: 'materials/grant-brief.md',
      mediaType: 'text/markdown',
      expectedByteLength: briefV2Bytes.length,
      expectedSha256: briefV2Sha,
      expectedBaseDigest: briefV1Sha,
    })
    await client.uploadProjectAssetChunk(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      uploadId: upV2.uploadId,
      offset: 0,
      dataBase64: briefV2Bytes.toString('base64'),
    })
    const committedV2 = await client.commitProjectAssetUpload(memberA.deviceToken, {
      projectCode: PROJECT_CODE,
      uploadId: upV2.uploadId,
      expectedBaseDigest: briefV1Sha,
      operationId: 'post-run-brief-v2',
    })

    await stopChild(child)

    const logs = await findSessionLogs(sessionsDir)
    if (logs.length !== 1) {
      throw new Error(`Expected exactly 1 persisted Session JSONL log, found ${logs.length}: ${stderr.slice(-2000)}`)
    }
    const sessionLog = await readFile(logs[0]!, 'utf8')

    return {
      initialReceiptStatus: submitted.assignment.status,
      duplicateReplayFlag: duplicateRetry.idempotentReplay,
      duplicateAssignmentId: duplicateRetry.assignment.assignmentId,
      settledStatus: current.status,
      pinnedRevisionId: current.pinnedRevisionId,
      publishedRevisionId,
      executedTools: current.executedTools ?? [],
      resultSummary: current.resultSummary,
      planRevisionAfterRun: planAfterA.revision,
      planItemAdded: planAfterA.items.some(item => item.itemId === 'plan-snapshot-2' && item.status === 'in_progress'),
      pushedAssetPath: pushedAsset?.relativePath ?? null,
      pushedAssetSha256: pushedAsset?.currentDigest ?? null,
      expectedDeliverableSha256,
      peerVisibleAssignmentCount: assignmentsAfterB.length,
      postMutationPlanRevision: postPlan.revision,
      postMutationBriefVersion: committedV2.asset.versions.length,
      sessionId: current.sessionId ?? '',
      sessionLog,
      rawRoot: root,
      stderr,
    }
  } finally {
    await stopChild(child)
    await rm(socketPath, { force: true })
    await rm(adminControlSocketPath, { force: true })
    await rm(root, { recursive: true, force: true })
  }
}
