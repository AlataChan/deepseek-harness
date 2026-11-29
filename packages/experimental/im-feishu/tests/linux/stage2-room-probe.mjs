/** Installed TLS 1.3 participant-room probe: verifies pinning, cookie rejection, forged-body rejection, pairing, task switch, reopen persistence, unrelated denial, and revocation. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const artifact = process.env.DSH_TEST_ARTIFACT_ROOT || '/opt/dsh'
const installed = path => pathToFileURL(join(artifact, 'node_modules', path)).href
const { RemoteParticipantRoomClient } = await import(installed('@deepseek-ai/dsh-experimental-im-feishu/lib/desktop.js'))

const [command, statePath, endpointUrl, certPath, certSha256, ...rest] = process.argv.slice(2)
const caCertPem = readFileSync(certPath, 'utf8')

function rawHttpsPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const req = httpsRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname,
      method: 'POST',
      ca: caCertPem,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.once('end', () => { resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }) })
      res.once('error', reject)
    })
    req.once('error', reject)
    req.end(body)
  })
}

if (command === 'begin') {
  // 1. Wrong leaf SHA-256 fingerprint must fail TLS handshake before sending anything.
  const badPin = new RemoteParticipantRoomClient({
    endpointUrl, caCertPem, serverCertSha256: '0'.repeat(64),
  })
  await assert.rejects(() => badPin.begin(), /fingerprint/i)

  // 2. Untrusted CA must fail TLS verification.
  const untrusted = new RemoteParticipantRoomClient({ endpointUrl })
  await assert.rejects(() => untrusted.begin())

  // 3. Browser Cookie header must be ignored (no shared operator cookie auth).
  const cookieRes = await rawHttpsPost(`${endpointUrl}/v1/participant-room/read`, {
    Cookie: 'dsh_operator=forged-cookie',
  }, '{}')
  assert.equal(cookieRes.statusCode, 401, `Cookie header should be ignored, got ${cookieRes.statusCode}`)

  // 4. Legitimate pinned TLS 1.3 pairing request.
  const client = new RemoteParticipantRoomClient({ endpointUrl, caCertPem, serverCertSha256: certSha256 })
  const challenge = await client.begin()
  assert.equal(typeof challenge.connectionId, 'string')
  assert.equal(typeof challenge.connectionToken, 'string')
  assert.equal(typeof challenge.code, 'string')

  // Unpaired read must return unpaired with no task body.
  const preConfirm = await client.read(challenge.connectionId, challenge.connectionToken)
  assert.deepEqual(preConfirm, { kind: 'unpaired' })

  // Save state in desktop-owned temp path (never in runtime state dir!).
  writeFileSync(statePath, JSON.stringify({
    connectionId: challenge.connectionId,
    connectionToken: challenge.connectionToken,
    code: challenge.code,
    expiresAt: challenge.expiresAt,
  }), { mode: 0o600 })
  console.log(JSON.stringify({ ok: true, connectionId: challenge.connectionId, code: challenge.code }))
} else if (command === 'verify') {
  const saved = JSON.parse(readFileSync(statePath, 'utf8'))
  const expectedMinTasks = Number(rest[0] ?? '2')
  const client = new RemoteParticipantRoomClient({ endpointUrl, caCertPem, serverCertSha256: certSha256 })

  // Extra client-supplied identity fields must be rejected with HTTP 400.
  const forged = await rawHttpsPost(`${endpointUrl}/v1/participant-room/read`, {
    Authorization: `Bearer ${saved.connectionId}.${saved.connectionToken}`,
  }, JSON.stringify({ person: 'forged-person' }))
  assert.equal(forged.statusCode, 400, `Forged identity field should return 400, got ${forged.statusCode}`)

  // Wrong bearer token must fail closed as unpaired.
  const wrongToken = await client.read(saved.connectionId, 'invalid-token')
  assert.deepEqual(wrongToken, { kind: 'unpaired' })

  // Authorized read lists visible group tasks and returns real Lead, 4 seats, boardTasks, and resultText.
  const initial = await client.read(saved.connectionId, saved.connectionToken)
  assert.equal(initial.kind, 'ready', `Expected ready, got ${JSON.stringify(initial)}`)
  assert.ok(initial.tasks.length >= expectedMinTasks, `Expected >= ${expectedMinTasks} tasks, got ${initial.tasks.length}`)
  for (const choice of initial.tasks) {
    assert.ok(!choice.title.includes('@_user_1'), `Task title leaked raw Feishu mention placeholder: ${choice.title}`)
  }
  assert.equal(initial.view.seats.length, 4, `Expected 4 document seats, got ${initial.view.seats.length}`)
  assert.ok(initial.view.lead.sessionId.length > 0)

  // Switch between two tasks from the same roster.
  const firstChoice = initial.tasks[0]
  const secondChoice = initial.tasks[1]
  assert.notEqual(firstChoice.taskId, secondChoice.taskId)
  const firstView = await client.read(saved.connectionId, saved.connectionToken, firstChoice.taskId)
  assert.equal(firstView.kind, 'ready')
  assert.equal(firstView.view.taskId, firstChoice.taskId)

  const secondView = await client.read(saved.connectionId, saved.connectionToken, secondChoice.taskId)
  assert.equal(secondView.kind, 'ready')
  assert.equal(secondView.view.taskId, secondChoice.taskId)
  assert.notEqual(firstView.view.lead.sessionId, secondView.view.lead.sessionId)

  // Persist selected task id (simulating DesktopIm saving selectedTaskId across close & reopen).
  writeFileSync(statePath, JSON.stringify({ ...saved, selectedTaskId: secondChoice.taskId }), { mode: 0o600 })

  // Unrelated task id must be denied with zero body.
  const unrelated = await client.read(saved.connectionId, saved.connectionToken, randomUUID())
  assert.deepEqual(unrelated, { kind: 'denied' })

  // Find a task that ran team-work to assert real boardTasks/interactions projection.
  let teamBoardCount = 0
  let teamInteractionCount = 0
  const resultsByTask = {}
  for (const choice of initial.tasks) {
    const view = await client.read(saved.connectionId, saved.connectionToken, choice.taskId)
    if (view.kind === 'ready') {
      resultsByTask[choice.taskId] = view.view.resultText
      teamBoardCount = Math.max(teamBoardCount, view.view.boardTasks?.length ?? 0)
      teamInteractionCount = Math.max(teamInteractionCount, view.view.interactions?.length ?? 0)
    }
  }
  console.log(JSON.stringify({
    ok: true,
    taskCount: initial.tasks.length,
    titles: initial.tasks.map(t => t.title),
    selectedTaskId: secondChoice.taskId,
    firstTaskId: firstChoice.taskId,
    secondTaskId: secondChoice.taskId,
    teamBoardCount,
    teamInteractionCount,
    resultsByTask,
  }))
} else if (command === 'reopen') {
  // Fresh process reading persisted state (simulating Desktop close & reopen, including after systemd restart!).
  const saved = JSON.parse(readFileSync(statePath, 'utf8'))
  const client = new RemoteParticipantRoomClient({ endpointUrl, caCertPem, serverCertSha256: certSha256 })
  const restored = await client.read(saved.connectionId, saved.connectionToken, saved.selectedTaskId)
  assert.equal(restored.kind, 'ready', `Expected ready on reopen, got ${JSON.stringify(restored)}`)
  assert.equal(restored.view.taskId, saved.selectedTaskId)
  console.log(JSON.stringify({ ok: true, restoredTaskId: restored.view.taskId, resultText: restored.view.resultText }))
} else if (command === 'expect-revoked') {
  const saved = JSON.parse(readFileSync(statePath, 'utf8'))
  const client = new RemoteParticipantRoomClient({ endpointUrl, caCertPem, serverCertSha256: certSha256 })
  const denied = await client.read(saved.connectionId, saved.connectionToken, saved.selectedTaskId)
  assert.deepEqual(denied, { kind: 'revoked' })
  const deniedAgain = await client.read(saved.connectionId, saved.connectionToken)
  assert.deepEqual(deniedAgain, { kind: 'revoked' })
  console.log(JSON.stringify({ ok: true, revoked: true }))
} else {
  throw new Error(`Unknown stage2-room-probe command: ${command}`)
}
