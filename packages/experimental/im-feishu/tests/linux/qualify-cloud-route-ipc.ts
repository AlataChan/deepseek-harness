/**
 * Real Linux systemd qualification for cross-user protected per-tenant route IPC
 * under the actual built `im-ingress` and `tenant-a-resident` release profiles.
 *
 * Exercises distinct Linux identities (`dsh-im-ingress` uid/gid 22001, `dsh-im-a` uid/gid 22002,
 * `dsh-im-b` uid/gid 22003, `dsh-im-outsider` uid/gid 22004) inside the pinned systemd Docker image:
 * - tmpfiles provisioning (`/run/dsh-im-routes`, `2750 dsh-im-ingress:dsh-im-a`, `2750 dsh-im-ingress:dsh-im-b`)
 * - shipped `--dump-config` verification on both profiles without overrides
 * - bound `0660` per-tenant route sockets with group ownership inherited via setgid
 * - denied wrong tenant (`dsh-im-b` on `a`, `dsh-im-a` on `b`), outsider (`dsh-im-outsider`),
 *   unlink refusal, and wrong-tenant handshake rejection
 * - cross-user TLS 1.3 admin enrollment, staged upload, and route activation converging both SQLite stores
 * - ingress restart, SIGKILL stale-socket recovery, resident restart, rollback, and clean socket unlink on stop
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2])
const image = z.string().min(1).parse(process.argv[3])
const artifact = z.string().min(1).parse(process.argv[4])
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const here = fileURLToPath(new URL('.', import.meta.url))
const cli = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const temporary = await mkdtemp(join(tmpdir(), 'dsh-im-cloud-route-qual-'))
const containerName = `dsh-cloud-route-qual-${randomUUID().slice(0, 8)}`

let container: string | undefined
let failure: unknown
let unitsMounted = false
const checks: string[] = []

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function docker(args: readonly string[], timeout = 60000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(), timeout, maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
}

async function inside(...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], 60000)
}

async function asUser(
  user: string,
  env: Record<string, string>,
  command: readonly string[],
  timeout = 60000,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  const envArgs = Object.entries(env).map(([k, v]) => `${k}=${v}`)
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, 'runuser', '-u', user, '--', 'env', '-i', ...envArgs, ...command],
      { env: scrubbedParentEnv(), timeout, maxBuffer: 16 * 1024 * 1024 },
    )
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string }
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: (err.stdout ?? '').trim(), stderr: (err.stderr ?? '').trim() }
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function activeState(unit: string): Promise<string> {
  return inside('bash', '-c', `systemctl is-active ${unit} 2>/dev/null || true`)
}

async function mainPid(unit: string): Promise<string> {
  return inside('systemctl', 'show', '--value', '--property=MainPID', unit)
}

function systemdEnvLine(key: string, value: string): string {
  return `${key}=${JSON.stringify(value)}`
}

try {
  const endpoints: unknown = JSON.parse(await docker(['context', 'inspect', context, '--format', '{{json .Endpoints}}']))
  requireCondition(
    z.object({ docker: z.object({ Host: z.string() }) }).parse(endpoints).docker.Host.startsWith('unix://'),
    'Qualification requires a local Docker endpoint',
  )
  await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh/lib/bin.js'))
  await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/ingress-plugin.js'))
  await readFile(join(artifact, 'node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/runtime-plugin.js'))

  // Generate ephemeral localhost TLS 1.3 keypair for tenant-a-resident adminTls.
  const certPath = join(temporary, 'admin-cert.pem')
  const keyPath = join(temporary, 'admin-key.pem')
  await execute('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
    '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { env: scrubbedParentEnv(), timeout: 30000 })
  const certPem = await readFile(certPath, 'utf8')
  const certSha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')

  // Prepare shipped systemd units, tmpfiles, and profiles with only /var/lib/dsh-im -> /srv path remap.
  const assetRoot = join(repo, 'packages/experimental/im-feishu/examples/systemd/system')
  await copyFile(join(here, 'cloud-route-ingress-provider.mjs'), join(temporary, 'cloud-route-ingress-provider.mjs'))
  await writeFile(
    join(temporary, 'dsh-im.conf'),
    (await readFile(join(repo, 'packages/experimental/im-feishu/examples/tmpfiles.d/dsh-im.conf'), 'utf8'))
      .replaceAll('/var/lib/dsh-im', '/srv'),
  )
  await writeFile(join(temporary, 'dsh-im-a-resident.socket'), await readFile(join(assetRoot, 'dsh-im-a-resident.socket')))
  const shippedResident = await readFile(join(assetRoot, 'dsh-im-a-resident.service'), 'utf8')
  requireCondition(
    shippedResident.includes('User=dsh-im-a')
      && shippedResident.includes('EnvironmentFile=-/etc/dsh-im/tenant-a-resident.env')
      && shippedResident.includes('ExecStart=/usr/local/bin/dsh --profile tenant-a-resident'),
    'Shipped resident unit is missing User, optional EnvironmentFile, or ExecStart',
  )
  await writeFile(
    join(temporary, 'dsh-im-a-resident.service'),
    shippedResident
      .replaceAll('/var/lib/dsh-im/a', '/srv/a')
      .replace(
        'ExecStart=/usr/local/bin/dsh --profile tenant-a-resident',
        'ExecStart=/usr/local/bin/dsh --profile tenant-a-resident --patch /etc/dsh-im/cloud-resident-qual.patch.yml',
      ),
  )
  const shippedIngress = await readFile(join(assetRoot, 'dsh-im-ingress.service'), 'utf8')
  requireCondition(
    shippedIngress.includes('User=dsh-im-ingress')
      && shippedIngress.includes('ReadWritePaths=/var/lib/dsh-im/ingress -/run/dsh-im-routes')
      && shippedIngress.includes('ExecStart=/usr/local/bin/dsh --profile im-ingress'),
    'Shipped ingress unit is missing User, ReadWritePaths for /run/dsh-im-routes, or ExecStart',
  )
  await writeFile(
    join(temporary, 'dsh-im-ingress.service'),
    shippedIngress
      .replaceAll('/var/lib/dsh-im/ingress', '/srv/ingress')
      .replace(
        'ExecStart=/usr/local/bin/dsh --profile im-ingress',
        'ExecStart=/usr/local/bin/dsh --profile im-ingress --patch /etc/dsh-im/cloud-ingress-qual.patch.yml',
      ),
  )

  const ingressProfileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/ingress')
  await mkdir(join(temporary, 'ingress-profile'), { recursive: true })
  await writeFile(join(temporary, 'ingress-profile/package.json'), await readFile(join(ingressProfileDir, 'package.json')))
  await writeFile(
    join(temporary, 'ingress-profile/cordis.patch.yml'),
    (await readFile(join(ingressProfileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/ingress', '/srv/ingress'),
  )

  const residentProfileDir = join(repo, 'packages/experimental/im-feishu/examples/profiles/tenant-a-resident')
  await mkdir(join(temporary, 'resident-profile'), { recursive: true })
  await writeFile(join(temporary, 'resident-profile/package.json'), await readFile(join(residentProfileDir, 'package.json')))
  await writeFile(
    join(temporary, 'resident-profile/cordis.patch.yml'),
    (await readFile(join(residentProfileDir, 'cordis.patch.yml'), 'utf8')).replaceAll('/var/lib/dsh-im/a', '/srv/a'),
  )

  // Keyless overlay for resident: leaves im-runtime 100% untouched (disables only network LLM plugins).
  await writeFile(join(temporary, 'cloud-resident-qual.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/srv/a/sessions', compression: 'none' } },
  ]))

  // Keyless overlay for ingress under --network none: keeps the EXACT shipped `im-ingress` row,
  // tenant endpoints, route IPC socket policy, and FeishuTransport intact; only injects synthetic Feishu I/O.
  await writeFile(join(temporary, 'cloud-ingress-qual.patch.yml'), JSON.stringify([
    {
      id: 'im-ingress',
      inject: ['storage', 'imIngressExternalFixture'],
    },
    {
      insert: [{
        id: 'cloud-route-ingress-fixture',
        name: '/opt/qualification/cloud-route-ingress-provider.mjs',
      }],
    },
  ]))

  await writeFile(join(temporary, 'ingress.env'), [
    systemdEnvLine('FEISHU_APP_ID', 'cli_qual_cloud'),
    systemdEnvLine('FEISHU_APP_SECRET', 'qual-cloud-secret'),
    systemdEnvLine('FEISHU_BOT_OPEN_ID', 'ou_qual_bot'),
    systemdEnvLine('DSH_IM_TENANT_A_ROUTE_IPC_SOCKET', '/run/dsh-im-routes/a/route.sock'),
    systemdEnvLine('DSH_IM_TENANT_B_ROUTE_IPC_SOCKET', '/run/dsh-im-routes/b/route.sock'),
  ].join('\n') + '\n')

  await writeFile(join(temporary, 'tenant-a-resident.env'), [
    systemdEnvLine('DSH_IM_ADMIN_TLS_HOST', '127.0.0.1'),
    systemdEnvLine('DSH_IM_ADMIN_TLS_PORT', '8444'),
    systemdEnvLine('DSH_IM_ADMIN_TLS_CERT', '/srv/a/state/admin-cert.pem'),
    systemdEnvLine('DSH_IM_ADMIN_TLS_KEY', '/srv/a/state/admin-key.pem'),
    systemdEnvLine('DSH_IM_ADMIN_BOOTSTRAP_SECRET', 'qual-cloud-bootstrap-secret-12345'),
    systemdEnvLine('DSH_IM_ADMIN_BOOTSTRAP_EXPIRES_AT', '2030-01-01T00:00:00.000Z'),
    systemdEnvLine('DSH_IM_ADMIN_PROJECTS', 'proj-qual'),
    systemdEnvLine('DSH_IM_ADMIN_CREDENTIAL_REFS', 'cred-qual'),
    systemdEnvLine('DSH_IM_ROUTE_IPC_SOCKET', '/run/dsh-im-routes/a/route.sock'),
  ].join('\n') + '\n')

  // In-container driver script for TLS 1.3 admin client + SQLite verification + wrong-tenant protocol check.
  await writeFile(join(temporary, 'admin-driver.mjs'), `
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const requireFromDsh = createRequire('/opt/dsh/node_modules/@deepseek-ai/dsh-app-boot/package.json')
const jsYaml = requireFromDsh('js-yaml')
const imMod = await import(pathToFileURL('/opt/dsh/node_modules/@deepseek-ai/dsh-experimental-im-feishu/lib/index.js').href)
const { RemoteResidentAdminClient, deriveCloudReleaseFromLocalAuthoring } = imMod

function findEntryRecursive(entries, targetId) {
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.id === targetId) return entry
    if (Array.isArray(entry.config)) {
      const nested = findEntryRecursive(entry.config, targetId)
      if (nested) return nested
    }
  }
  return undefined
}

const [action, ...rest] = process.argv.slice(2)
const certPem = await readFile('/opt/qualification/admin-cert.pem', 'utf8')
const certSha = ${JSON.stringify(certSha256)}
const client = new RemoteResidentAdminClient({
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: certPem,
  serverCertSha256: certSha,
})

function readIngressRouteState(tenantId) {
  const db = new DatabaseSync('/srv/ingress/ingress.sqlite', { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM u_im_ingress_deployment_routes_active_routes WHERE key = ?').get(tenantId)
    return row ? JSON.parse(row.value) : null
  } finally {
    db.close()
  }
}

function readTenantActiveState() {
  const db = new DatabaseSync('/srv/a/state/tenant-runtime.sqlite', { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM u_im_cloud_deployment_active_state WHERE key = ?').get('current')
    return row ? JSON.parse(row.value) : null
  } finally {
    db.close()
  }
}

if (action === 'enroll') {
  const res = await client.enroll({ bootstrapSecret: 'qual-cloud-bootstrap-secret-12345', label: 'linux-qual' })
  console.log(JSON.stringify({ adminToken: res.adminToken, tokenId: res.tokenId }))
} else if (action === 'stage_and_activate') {
  const [token, uploadReq, actReq, expectedRev, versionTag] = rest
  const inspected = await client.inspect(token)
  const wsDir = await mkdtemp(join(tmpdir(), 'qual-ws-'))
  try {
    await writeFile(join(wsDir, 'guidelines.md'), '# Guidelines ' + versionTag + '\\n', 'utf8')
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-qual-1',
          name: 'Cloud Qual Agent',
          responsibility: 'Qualification checks',
          instructions: 'QUAL_PROMPT_' + versionTag,
          revision: 1,
          defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
          capabilities: { allowedTools: ['read'] },
        },
      },
      tenantId: 'tenant-a',
      projectCode: 'proj-qual',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-qual',
      inventory: inspected.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group',
        approvers: [{
          provider: 'feishu',
          appId: 'cli_qual_cloud',
          tenantId: 'org_qual_cloud',
          family: 'open_id',
          value: 'ou_qual_owner',
          label: 'Qual Owner',
        }],
        readers: [{
          provider: 'feishu',
          appId: 'cli_qual_cloud',
          tenantId: 'org_qual_cloud',
          family: 'open_id',
          value: 'ou_qual_owner',
          label: 'Qual Owner',
        }],
      },
    })
    if (!derived.validation.ok) {
      throw new Error('Derived release invalid: ' + JSON.stringify(derived.validation.issues))
    }
    const staged = await client.stageRevision(token, {
      uploadRequestId: uploadReq,
      manifest: derived.manifest,
      files: derived.files,
    })
    const activated = await client.activateRevision(token, {
      activationRequestId: actReq,
      revisionId: staged.revision.revisionId,
      expectedActiveRevisionId: expectedRev,
      enableIngress: true,
    })
    console.log(JSON.stringify({
      revisionId: activated.active.activeRevisionId,
      generation: activated.active.generation,
      ingressEnabled: activated.revision.ingressEnabled,
      tenantDb: readTenantActiveState(),
      ingressDb: readIngressRouteState('tenant-a'),
    }))
  } finally {
    await rm(wsDir, { recursive: true, force: true })
  }
} else if (action === 'rollback') {
  const [token, rbReq, targetRev, expectedRev] = rest
  const rolled = await client.rollbackRevision(token, {
    rollbackRequestId: rbReq,
    targetRevisionId: targetRev,
    expectedActiveRevisionId: expectedRev,
  })
  console.log(JSON.stringify({
    revisionId: rolled.active.activeRevisionId,
    generation: rolled.active.generation,
    tenantDb: readTenantActiveState(),
    ingressDb: readIngressRouteState('tenant-a'),
  }))
} else if (action === 'inspect_state') {
  console.log(JSON.stringify({
    tenantDb: readTenantActiveState(),
    ingressDb: readIngressRouteState('tenant-a'),
  }))
} else if (action === 'eval_dump') {
  const [dumpFile, targetId] = rest
  const rawYaml = await readFile(dumpFile, 'utf8')
  const jsMarker = Symbol('js')
  const jsTag = new jsYaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct(source) {
      return { [jsMarker]: String(source) }
    },
  })
  const evalNode = (node) => {
    if (node && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, jsMarker)) {
      return vm.runInNewContext('(' + node[jsMarker] + ')', { process: { env: process.env } })
    }
    if (Array.isArray(node)) return node.map(evalNode)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(node)) {
        const val = evalNode(v)
        if (val !== undefined) out[k] = val
      }
      return out
    }
    return node
  }
  const schema = jsYaml.DEFAULT_SCHEMA.extend([jsTag])
  const parsed = jsYaml.load(rawYaml, { schema })
  const entry = Array.isArray(parsed) ? findEntryRecursive(parsed, targetId) : undefined
  if (!entry) throw new Error('Entry not found in config dump: ' + targetId)
  const resolvedEntry = evalNode(entry)
  console.log(JSON.stringify({
    id: resolvedEntry.id,
    name: resolvedEntry.name ?? null,
    disabled: Boolean(resolvedEntry.disabled),
    inject: resolvedEntry.inject ?? null,
    config: resolvedEntry.config ?? null,
  }))
} else if (action === 'wrong_tenant_handshake') {
  const socketPath = rest[0]
  const claimedTenant = rest[1]
  await new Promise((resolve, reject) => {
    const sock = createConnection(socketPath)
    let buf = ''
    sock.once('connect', () => {
      sock.write(JSON.stringify({ id: 'h1', type: 'init', protocolVersion: 1, tenantId: claimedTenant }) + '\\n')
    })
    sock.on('data', chunk => {
      buf += chunk.toString('utf8')
      const idx = buf.indexOf('\\n')
      if (idx === -1) return
      const msg = JSON.parse(buf.slice(0, idx))
      sock.destroy()
      console.log(JSON.stringify(msg))
      resolve()
    })
    sock.once('error', reject)
  })
} else {
  throw new Error('Unknown action: ' + action)
}
`)

  await writeFile(join(temporary, 'setup.sh'), `#!/bin/bash
set -euo pipefail
groupadd --gid 22001 dsh-im-ingress
useradd --uid 22001 --gid dsh-im-ingress --create-home --shell /usr/sbin/nologin dsh-im-ingress
useradd --uid 22002 --create-home --shell /usr/sbin/nologin dsh-im-a
useradd --uid 22003 --create-home --shell /usr/sbin/nologin dsh-im-b
useradd --uid 22004 --create-home --shell /usr/sbin/nologin dsh-im-outsider
chmod -R a+rX /opt/dsh /opt/qualification
install -d -m 0755 /etc/dsh-im
ln -sfn ${cli} /usr/local/bin/dsh
install -m 0644 /opt/qualification/dsh-im.conf /etc/tmpfiles.d/dsh-im-real.conf
install -m 0644 /opt/qualification/dsh-im-ingress.service /etc/systemd/system/dsh-im-ingress.service
install -m 0644 /opt/qualification/dsh-im-a-resident.socket /etc/systemd/system/dsh-im-a-resident.socket
install -m 0644 /opt/qualification/dsh-im-a-resident.service /etc/systemd/system/dsh-im-a-resident.service
install -m 0644 /opt/qualification/cloud-ingress-qual.patch.yml /etc/dsh-im/cloud-ingress-qual.patch.yml
install -m 0644 /opt/qualification/cloud-resident-qual.patch.yml /etc/dsh-im/cloud-resident-qual.patch.yml
install -m 0600 -o root -g root /opt/qualification/ingress.env /etc/dsh-im/ingress.env
install -m 0600 -o root -g root /opt/qualification/tenant-a-resident.env /etc/dsh-im/tenant-a-resident.env
systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im-real.conf
install -d -o dsh-im-ingress -g dsh-im-ingress -m 0700 /srv/ingress/home/profiles/im-ingress
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/package.json /srv/ingress/home/profiles/im-ingress/package.json
install -m 0600 -o dsh-im-ingress -g dsh-im-ingress /opt/qualification/ingress-profile/cordis.patch.yml /srv/ingress/home/profiles/im-ingress/cordis.patch.yml
install -d -o dsh-im-a -g dsh-im-a -m 0700 /srv/a/home/profiles/tenant-a-resident
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/resident-profile/package.json /srv/a/home/profiles/tenant-a-resident/package.json
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/resident-profile/cordis.patch.yml /srv/a/home/profiles/tenant-a-resident/cordis.patch.yml
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/admin-cert.pem /srv/a/state/admin-cert.pem
install -m 0600 -o dsh-im-a -g dsh-im-a /opt/qualification/admin-key.pem /srv/a/state/admin-key.pem
systemctl daemon-reload
systemctl enable --now dsh-im-a-resident.socket
`)

  const id = await docker([
    'run', '-d', '--name', containerName,
    '--network', 'none', '--privileged', '--cgroupns=private',
    '--tmpfs', '/run:mode=755', '--tmpfs', '/run/lock', '--tmpfs', '/tmp',
    image,
  ])
  requireCondition(/^[a-f0-9]{64}$/.test(id), 'Docker did not return a container ID')
  container = id
  await waitFor(async () => (await inside('cat', '/proc/1/comm')) === 'systemd', 30000, 'systemd pid 1')
  await docker(['cp', `${artifact}/.`, `${container}:/opt/dsh`], 180000)
  await docker(['cp', `${temporary}/.`, `${container}:/opt/qualification`], 60000)
  await inside('bash', '/opt/qualification/setup.sh')
  unitsMounted = true

  // 1. Verify tmpfiles-provisioned per-tenant route directories & existing rpc socket root!
  const dirModes = await inside(
    'stat', '-c', '%U:%G:%a',
    '/run/dsh-im-routes', '/run/dsh-im-routes/a', '/run/dsh-im-routes/b',
    '/run/dsh-im/a', '/run/dsh-im/a/rpc.sock',
  )
  requireCondition(
    dirModes === [
      'root:root:711',
      'dsh-im-ingress:dsh-im-a:2750',
      'dsh-im-ingress:dsh-im-b:2750',
      'root:dsh-im-ingress:750',
      'root:dsh-im-ingress:660',
    ].join('\n'),
    `Unexpected tmpfiles/socket permissions:\n${dirModes}`,
  )
  checks.push('Shipped dsh-im.conf provisioned /run/dsh-im-routes (root:root:711) and setgid per-tenant dirs (2750 dsh-im-ingress:dsh-im-a / dsh-im-b)')

  // 2. Verify exact resolved config values from --dump-config (both unmodified and with keyless fixture overlay)!
  const ingressEnv = {
    HOME: '/srv/ingress/home', DSH_HOME: '/srv/ingress/home', TMPDIR: '/srv/ingress/tmp',
    PATH: '/usr/local/bin:/usr/bin:/bin', DSH_TELEMETRY_DISABLED: '1',
    FEISHU_APP_ID: 'cli_qual_cloud', FEISHU_APP_SECRET: 'qual-cloud-secret', FEISHU_BOT_OPEN_ID: 'ou_qual_bot',
    DSH_IM_TENANT_A_ROUTE_IPC_SOCKET: '/run/dsh-im-routes/a/route.sock',
    DSH_IM_TENANT_B_ROUTE_IPC_SOCKET: '/run/dsh-im-routes/b/route.sock',
  }
  const residentEnv = {
    HOME: '/srv/a/home', DSH_HOME: '/srv/a/home', TMPDIR: '/srv/a/tmp',
    PATH: '/usr/local/bin:/usr/bin:/bin', DSH_TELEMETRY_DISABLED: '1',
    DSH_IM_ADMIN_TLS_HOST: '127.0.0.1',
    DSH_IM_ADMIN_TLS_PORT: '8444',
    DSH_IM_ADMIN_TLS_CERT: '/srv/a/state/admin-cert.pem',
    DSH_IM_ADMIN_TLS_KEY: '/srv/a/state/admin-key.pem',
    DSH_IM_ROUTE_IPC_SOCKET: '/run/dsh-im-routes/a/route.sock',
  }
  const evalDumpEntry = async (
    user: string,
    env: Record<string, string>,
    dshArgs: readonly string[],
    targetId: string,
  ): Promise<unknown> => {
    const dump = await asUser(user, env, ['/usr/local/bin/dsh', ...dshArgs, '--dump-config'], 120000)
    requireCondition(
      dump.code === 0,
      `dsh ${dshArgs.join(' ')} --dump-config failed (${dump.code}): ${dump.stderr.slice(0, 400)}`,
    )
    const dumpPath = `/tmp/dump-${targetId}-${randomUUID().slice(0, 8)}.yml`
    await inside('bash', '-c', `cat > ${dumpPath} <<'__DSH_DUMP_EOF__'\n${dump.stdout}\n__DSH_DUMP_EOF__`)
    const evaluated = await asUser(user, env, ['node', '/opt/qualification/admin-driver.mjs', 'eval_dump', dumpPath, targetId], 30000)
    await inside('rm', '-f', dumpPath)
    requireCondition(evaluated.code === 0, `eval_dump failed for ${targetId}: ${evaluated.stderr}`)
    return JSON.parse(evaluated.stdout)
  }

  const ingressEntrySchema = z.object({
    id: z.literal('im-ingress'),
    name: z.literal('@deepseek-ai/dsh-experimental-im-feishu/ingress'),
    disabled: z.literal(false),
    config: z.object({
      ingressId: z.literal('im-ingress-production'),
      stateDirectory: z.literal('/srv/ingress'),
      operatorBindings: z.array(z.unknown()).length(0),
      tenants: z.object({
        'tenant-a': z.object({
          socketPath: z.literal('/run/dsh-im/a/rpc.sock'),
          systemdSocketRoot: z.literal('/run/dsh-im'),
          trustedUid: z.literal(0),
          trustedGid: z.literal(22001),
          routeIpcSocketPath: z.literal('/run/dsh-im-routes/a/route.sock'),
          routeIpcSocketMode: z.literal(0o660),
          routeIpcTrustedClientGid: z.literal(22002),
        }),
        'tenant-b': z.object({
          socketPath: z.literal('/run/dsh-im/b/rpc.sock'),
          systemdSocketRoot: z.literal('/run/dsh-im'),
          trustedUid: z.literal(0),
          trustedGid: z.literal(22001),
          routeIpcSocketPath: z.literal('/run/dsh-im-routes/b/route.sock'),
          routeIpcSocketMode: z.literal(0o660),
          routeIpcTrustedClientGid: z.literal(22003),
        }),
      }),
    }),
  })
  const residentEntrySchema = z.object({
    id: z.literal('im-runtime'),
    disabled: z.literal(false),
    config: z.object({
      tenantId: z.literal('tenant-a'),
      resident: z.literal(true),
      systemdListenFd: z.literal(true),
      adminTls: z.object({
        ingressRouteSocketPath: z.literal('/run/dsh-im-routes/a/route.sock'),
        ingressRouteSocketRoot: z.literal('/run/dsh-im-routes'),
        ingressRouteTrustedUid: z.literal(22001),
        ingressRouteTrustedGid: z.literal(22002),
      }),
    }),
  })

  ingressEntrySchema.parse(await evalDumpEntry('dsh-im-ingress', ingressEnv, ['--profile', 'im-ingress'], 'im-ingress'))
  const patchedIngressEntry = ingressEntrySchema.extend({
    inject: z.array(z.string()),
  }).parse(await evalDumpEntry(
    'dsh-im-ingress',
    ingressEnv,
    ['--profile', 'im-ingress', '--patch', '/etc/dsh-im/cloud-ingress-qual.patch.yml'],
    'im-ingress',
  ))
  requireCondition(
    patchedIngressEntry.inject.includes('imIngressExternalFixture'),
    `Patched im-ingress entry did not inject imIngressExternalFixture: ${JSON.stringify(patchedIngressEntry.inject)}`,
  )
  residentEntrySchema.parse(await evalDumpEntry('dsh-im-a', residentEnv, ['--profile', 'tenant-a-resident'], 'im-runtime'))
  residentEntrySchema.parse(await evalDumpEntry(
    'dsh-im-a',
    residentEnv,
    ['--profile', 'tenant-a-resident', '--patch', '/etc/dsh-im/cloud-resident-qual.patch.yml'],
    'im-runtime',
  ))
  checks.push('Verified exact resolved route IPC values (0660, GIDs 22002/22003, root /run/dsh-im-routes, UID 22001) on unmodified and patched im-ingress and tenant-a-resident rows')

  // 3. Start BOTH real systemd services under distinct Linux users!
  await inside('systemctl', 'start', 'dsh-im-ingress.service', 'dsh-im-a-resident.service')
  await waitFor(async () => (await activeState('dsh-im-ingress.service')) === 'active', 60000, 'dsh-im-ingress.service active')
  await waitFor(async () => (await activeState('dsh-im-a-resident.service')) === 'active', 60000, 'dsh-im-a-resident.service active')
  await waitFor(async () => (await inside('bash', '-c', 'test -S /run/dsh-im-routes/a/route.sock && test -S /run/dsh-im-routes/b/route.sock && printf ok || true')) === 'ok', 30000, 'route IPC sockets bound')

  const ingressPid1 = await mainPid('dsh-im-ingress.service')
  const residentPid1 = await mainPid('dsh-im-a-resident.service')
  const ingressProcStatus = await inside('cat', `/proc/${ingressPid1}/status`)
  const residentProcStatus = await inside('cat', `/proc/${residentPid1}/status`)
  requireCondition(ingressProcStatus.includes('Uid:\t22001\t22001\t22001\t22001'), `Ingress UID mismatch: ${ingressProcStatus}`)
  requireCondition(!ingressProcStatus.includes('Groups:\t22002') && !ingressProcStatus.includes('22003'), `Ingress unexpectedly holds tenant GIDs: ${ingressProcStatus}`)
  requireCondition(residentProcStatus.includes('Uid:\t22002\t22002\t22002\t22002'), `Resident UID mismatch: ${residentProcStatus}`)

  const boundSockModes = await inside('stat', '-c', '%F:%U:%G:%a', '/run/dsh-im-routes/a/route.sock', '/run/dsh-im-routes/b/route.sock')
  requireCondition(
    boundSockModes === 'socket:dsh-im-ingress:dsh-im-a:660\nsocket:dsh-im-ingress:dsh-im-b:660',
    `Unexpected bound route socket modes/ownership:\n${boundSockModes}`,
  )
  checks.push(`Running under distinct Linux UIDs (ingress=${ingressPid1}/uid 22001 without tenant GIDs, resident=${residentPid1}/uid 22002) with bound 0660 setgid sockets`)

  // 4. Verify OS-level isolation: wrong tenant & outsider get EACCES, unlink fails, wrong-tenant handshake fails.
  const expectConnectError = async (user: string, sockPath: string, expectedCode: string): Promise<void> => {
    const out = await inside(
      'runuser', '-u', user, '--', 'node', '--input-type=module', '-e',
      `import{createConnection}from'node:net';const s=createConnection(${JSON.stringify(sockPath)});s.on('connect',()=>{s.destroy();console.log('CONNECTED');process.exitCode=1});s.on('error',e=>{console.log(e.code||'ERR');if(e.code!==${JSON.stringify(expectedCode)})process.exitCode=1});`,
    )
    requireCondition(out === expectedCode, `Expected ${expectedCode} for ${user} -> ${sockPath}, got ${out}`)
  }
  await expectConnectError('dsh-im-b', '/run/dsh-im-routes/a/route.sock', 'EACCES')
  await expectConnectError('dsh-im-outsider', '/run/dsh-im-routes/a/route.sock', 'EACCES')
  await expectConnectError('dsh-im-outsider', '/run/dsh-im-routes/b/route.sock', 'EACCES')
  await expectConnectError('dsh-im-a', '/run/dsh-im-routes/b/route.sock', 'EACCES')
  await expectConnectError('dsh-im-a', '/run/dsh-im/a/rpc.sock', 'EACCES')
  await expectConnectError('dsh-im-b', '/run/dsh-im/a/rpc.sock', 'EACCES')
  await expectConnectError('dsh-im-outsider', '/run/dsh-im/a/rpc.sock', 'EACCES')

  const unlinkAttempt = await asUser('dsh-im-a', { PATH: '/usr/bin:/bin' }, ['rm', '/run/dsh-im-routes/a/route.sock'])
  requireCondition(unlinkAttempt.code !== 0, 'Tenant dsh-im-a unexpectedly unlinked ingress-owned route.sock')

  const wrongHandshake = await asUser('dsh-im-a', { PATH: '/usr/local/bin:/usr/bin:/bin' }, [
    'node', '/opt/qualification/admin-driver.mjs', 'wrong_tenant_handshake', '/run/dsh-im-routes/a/route.sock', 'tenant-b',
  ])
  requireCondition(wrongHandshake.code === 0, `Wrong-tenant handshake probe failed: ${wrongHandshake.stderr}`)
  const wrongHandshakeResp = z.object({ type: z.literal('error'), message: z.string() }).parse(JSON.parse(wrongHandshake.stdout))
  requireCondition(
    wrongHandshakeResp.message.includes('Unauthorized tenant'),
    `Unexpected wrong-tenant handshake error: ${wrongHandshakeResp.message}`,
  )
  checks.push('Denied wrong-tenant (dsh-im-b on a, dsh-im-a on b) and outsider EACCES, refused tenant unlink, and rejected wrong-tenant protocol handshake')

  // 5. Wait for resident TLS 1.3 admin listener, enroll, and activate rev-1 across distinct Linux users!
  await waitFor(async () => {
    const out = await inside('bash', '-c', 'ss -ltn | grep -q ":8444 " && printf up || true')
    return out === 'up'
  }, 30000, 'resident admin TLS listener on :8444')
  const enrolled = z.object({ adminToken: z.string(), tokenId: z.string() })
    .parse(JSON.parse(await inside('node', '/opt/qualification/admin-driver.mjs', 'enroll')))

  const act1 = z.object({
    revisionId: z.literal('rev-1'),
    generation: z.literal(1),
    ingressEnabled: z.literal(true),
    tenantDb: z.object({ activeRevisionId: z.literal('rev-1'), generation: z.literal(1) }),
    ingressDb: z.object({ activeRevisionId: z.literal('rev-1'), activeGeneration: z.literal(1), activeIngressEnabled: z.literal(true) }),
  }).parse(JSON.parse(await inside('node', '/opt/qualification/admin-driver.mjs', 'stage_and_activate', enrolled.adminToken, 'qual-u1', 'qual-a1', 'rev-0', 'v1')))
  checks.push(`Cross-user route activation succeeded (dsh-im-a -> dsh-im-ingress): rev-1 gen=${act1.generation} converged in both SQLite stores`)

  // 6. Restart ingress cleanly -> verify new PID, rebound 0660 socket, persisted rev-1, then activate rev-2!
  await inside('systemctl', 'restart', 'dsh-im-ingress.service')
  await waitFor(async () => (await activeState('dsh-im-ingress.service')) === 'active', 60000, 'ingress restart')
  await waitFor(async () => (await inside('bash', '-c', 'test -S /run/dsh-im-routes/a/route.sock && printf ok || true')) === 'ok', 30000, 'ingress rebound route.sock')
  const ingressPid2 = await mainPid('dsh-im-ingress.service')
  requireCondition(ingressPid2 !== ingressPid1 && /^[1-9][0-9]*$/.test(ingressPid2), `Ingress PID did not change on restart: ${ingressPid1} -> ${ingressPid2}`)
  const reboundModes = await inside('stat', '-c', '%F:%U:%G:%a', '/run/dsh-im-routes/a/route.sock')
  requireCondition(reboundModes === 'socket:dsh-im-ingress:dsh-im-a:660', `Rebound route socket mode mismatch: ${reboundModes}`)

  const act2 = z.object({
    revisionId: z.literal('rev-2'),
    generation: z.literal(2),
    tenantDb: z.object({ activeRevisionId: z.literal('rev-2'), generation: z.literal(2) }),
    ingressDb: z.object({ activeRevisionId: z.literal('rev-2'), activeGeneration: z.literal(2) }),
  }).parse(JSON.parse(await inside('node', '/opt/qualification/admin-driver.mjs', 'stage_and_activate', enrolled.adminToken, 'qual-u2', 'qual-a2', 'rev-1', 'v2')))
  checks.push(`Ingress restart (${ingressPid1} -> ${ingressPid2}) rebound 0660 socket cleanly and activated rev-2 gen=${act2.generation}`)

  // 7. SIGKILL ingress (stale socket left on disk) -> systemd restarts, rebinds 0660, rollback to rev-1 (gen 3) succeeds.
  await inside('systemctl', 'kill', '--kill-whom=main', '-s', 'SIGKILL', 'dsh-im-ingress.service')
  await waitFor(async () => {
    const state = await activeState('dsh-im-ingress.service')
    const pid = await mainPid('dsh-im-ingress.service')
    return state === 'active' && pid !== ingressPid2 && /^[1-9][0-9]*$/.test(pid)
  }, 60000, 'ingress auto-recovery after SIGKILL')
  await waitFor(async () => (await inside('bash', '-c', 'test -S /run/dsh-im-routes/a/route.sock && printf ok || true')) === 'ok', 30000, 'route socket after SIGKILL recovery')
  const ingressPid3 = await mainPid('dsh-im-ingress.service')
  const rb1 = z.object({
    revisionId: z.literal('rev-1'),
    generation: z.literal(3),
    tenantDb: z.object({ activeRevisionId: z.literal('rev-1'), generation: z.literal(3) }),
    ingressDb: z.object({ activeRevisionId: z.literal('rev-1'), activeGeneration: z.literal(3) }),
  }).parse(JSON.parse(await inside('node', '/opt/qualification/admin-driver.mjs', 'rollback', enrolled.adminToken, 'qual-rb1', 'rev-1', 'rev-2')))
  checks.push(`Ingress SIGKILL stale-socket recovery (${ingressPid2} -> ${ingressPid3}) succeeded and coordinated rollback to rev-1 gen=${rb1.generation}`)

  // 8. Restart resident service -> verify new PID, persisted rev-1 gen 3, and rollback forward to rev-2 (gen 4)!
  await inside('systemctl', 'restart', 'dsh-im-a-resident.service')
  await waitFor(async () => (await activeState('dsh-im-a-resident.service')) === 'active', 60000, 'resident restart')
  await waitFor(async () => (await inside('bash', '-c', 'ss -ltn | grep -q ":8444 " && printf up || true')) === 'up', 30000, 'resident admin TLS after restart')
  const residentPid2 = await mainPid('dsh-im-a-resident.service')
  requireCondition(residentPid2 !== residentPid1 && /^[1-9][0-9]*$/.test(residentPid2), `Resident PID did not change on restart: ${residentPid1} -> ${residentPid2}`)
  const rb2 = z.object({
    revisionId: z.literal('rev-2'),
    generation: z.literal(4),
    tenantDb: z.object({ activeRevisionId: z.literal('rev-2'), generation: z.literal(4) }),
    ingressDb: z.object({ activeRevisionId: z.literal('rev-2'), activeGeneration: z.literal(4) }),
  }).parse(JSON.parse(await inside('node', '/opt/qualification/admin-driver.mjs', 'rollback', enrolled.adminToken, 'qual-rb2', 'rev-2', 'rev-1')))
  checks.push(`Resident restart (${residentPid1} -> ${residentPid2}) preserved durable state and coordinated promotion to rev-2 gen=${rb2.generation}`)

  // 9. Clean stop & socket cleanup check!
  await inside('systemctl', 'stop', 'dsh-im-ingress.service')
  await waitFor(async () => (await mainPid('dsh-im-ingress.service')) === '0', 20000, 'ingress stop')
  const ingressStopResult = await inside('systemctl', 'show', '--value', '--property=Result', 'dsh-im-ingress.service')
  requireCondition(ingressStopResult === 'success', `Ingress stop result was ${ingressStopResult}`)
  const leftoverSockets = await inside('find', '/run/dsh-im-routes/a', '/run/dsh-im-routes/b', '-mindepth', '1')
  requireCondition(leftoverSockets === '', `Expected empty route dirs after ingress stop, found:\n${leftoverSockets}`)

  await inside('systemctl', 'stop', 'dsh-im-a-resident.service', 'dsh-im-a-resident.socket')
  await waitFor(async () => (await mainPid('dsh-im-a-resident.service')) === '0', 20000, 'resident stop')
  const residentStopResult = await inside('systemctl', 'show', '--value', '--property=Result', 'dsh-im-a-resident.service')
  requireCondition(residentStopResult === 'success', `Resident stop result was ${residentStopResult}`)
  checks.push('Clean shutdown of both services exited Result=success and unlinked all per-tenant route IPC sockets cleanly')

  // 10. Negative runtime check: mismatched tenant GID causes shipped im-ingress row to fail loud without binding!
  await inside('bash', '-c', 'printf \'DSH_IM_TENANT_A_ROUTE_IPC_GID="22003"\\n\' >> /etc/dsh-im/ingress.env')
  await inside('bash', '-c', 'systemctl start dsh-im-ingress.service || true')
  await waitFor(async () => {
    const journal = await inside('journalctl', '--no-pager', '-u', 'dsh-im-ingress.service', '-n', '40')
    return journal.includes('group mismatch (expected gid 22003, got 22002)')
  }, 30000, 'ingress fail-loud group mismatch on wrong GID')
  await inside('systemctl', 'stop', 'dsh-im-ingress.service')
  const socketsAfterMismatch = await inside('find', '/run/dsh-im-routes/a', '-mindepth', '1')
  requireCondition(socketsAfterMismatch === '', `Expected no bound socket on group mismatch, found: ${socketsAfterMismatch}`)
  checks.push('Negative live check: wrong DSH_IM_TENANT_A_ROUTE_IPC_GID=22003 failed loud in shipped im-ingress with group mismatch and left no socket')

  console.log(JSON.stringify({ result: 'passed', image, checks }, null, 2))
} catch (error) {
  failure = error
  if (container && unitsMounted) {
    try {
      const logs = await inside('journalctl', '--no-pager', '-u', 'dsh-im-ingress.service', '-u', 'dsh-im-a-resident.service', '-n', '120')
      console.error('--- systemd journal ---\n' + logs)
    } catch {
      // Best-effort diagnostics before cleanup.
    }
  }
} finally {
  const errors: unknown[] = []
  if (failure) errors.push(failure)
  if (container) {
    try { await docker(['rm', '-f', container], 30000) } catch (err) { errors.push(err) }
  }
  try { await rm(temporary, { recursive: true, force: true }) } catch (err) { errors.push(err) }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'Cloud route IPC Linux qualification failed')
}
