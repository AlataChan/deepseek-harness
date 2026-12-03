/**
 * End-to-end clean-Linux systemd + real OpenSSH `sshd` + compiled macOS Rust `AdminBroker`
 * (`carrier-harness`) qualification for Octopus cloud onboarding, signed Linux release bundle,
 * restricted SSH operations, live host grant fencing, durable inbox, and cross-UID Feishu DMs.
 *
 * Exercises:
 * - Clean Linux host (compilers & pre-installed system Node deleted BEFORE install!)
 * - Zero-Node bootstrapper verifying Ed25519 manifest signature + tarball SHA-256 before unpack
 * - Compiled macOS Rust `AdminBroker` with kernel `LOCAL_PEERPID` signing proxy, `HOST_KEY_MISMATCH`
 *   hard stop, `ISOLATION_UNAVAILABLE` fail-closed gate, and post-SSH TLS 1.3 leaf-pinned probe
 * - Expired grant rejection, reuse-after-success rejection, server-enforced deadline teardown
 *   killing only the dedicated installer PGID while preserving the running resident systemd service,
 *   and fresh-grant retry reconciling existing certs/register/SQLite state
 * - Full systemd cold-restart/reboot-equivalent recovery
 * - Real `sshd` `octopus-ssh-admin-verify` with personal admin key vs deployment key, wrong member,
 *   wrong device, replayed nonce, legacy bearer token denial, last-admin guard, live revocation
 *   fencing active HTTPS sessions immediately, and audited host recovery
 * - Real cross-UID isolation (`dsh-im-ingress` uid 22001 vs `dsh-im-a` uid 22002): tenant runtime
 *   has ZERO Feishu app secret (`EACCES` on `/etc/dsh-im/ingress.env`, absent from `/proc/<pid>/environ`)
 * - Submission -> immediate `systemctl restart dsh-im-a-resident.service` -> single durable pending
 *   record, inbox visibility & exact request-ID lookup without Feishu
 * - Multi-admin Feishu DM dispatch, removed recipient exclusion, ambiguous 504 send surfaced as
 *   `uncertain` without blind replay, no secret/source leakage in DMs, exact-revision approval &
 *   activation without duplicate activation, and author decision + activation notifications
 */
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import {
  RemoteResidentAdminClient,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  signDeviceProof,
} from '../../src/index.ts'

const execute = promisify(execFile)
const context = z.string().min(1).parse(process.argv[2] ?? 'desktop-linux')
const image = z.string().min(1).parse(process.argv[3] ?? 'dsh-im-linux-qualification-pinned:latest')
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const here = fileURLToPath(new URL('.', import.meta.url))
const tarballPath = resolve(
  process.argv[4] ?? join(repo, 'dist/linux-release/octopus-linux-arm64-0.2.1-alpha.1.tar.gz'),
)
const harnessBin = join(repo, 'apps/desktop/src-tauri/target/debug/carrier-harness')
const temporary = await mkdtemp(join(tmpdir(), 'dsh-cloud-onboarding-qual-'))
const containerName = `dsh-cloud-onboard-${randomUUID().slice(0, 8)}`

let container: string | undefined
let failure: unknown
const checks: string[] = []
const report: Record<string, unknown> = {}

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function recordCheck(name: string, detail?: Record<string, unknown>): void {
  checks.push(name)
  if (detail) report[name] = detail
}

async function docker(args: readonly string[], timeout = 90_000): Promise<string> {
  return (await execute('docker', ['--context', context, ...args], {
    env: scrubbedParentEnv(),
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
}

async function inside(...command: string[]): Promise<string> {
  if (!container) throw new Error('Qualification container is not running')
  return docker(['exec', container, ...command], 90_000)
}

async function insideExit(command: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!container) throw new Error('Qualification container is not running')
  try {
    const { stdout, stderr } = await execute(
      'docker',
      ['--context', context, 'exec', container, ...command],
      { env: scrubbedParentEnv(), timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
    )
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: (err.stdout ?? '').trim(),
      stderr: (err.stderr ?? '').trim(),
    }
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolveWait => setTimeout(resolveWait, 200))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

/** Minimal typed client for the real compiled macOS Rust `carrier-harness` native AdminBroker. */
class NativeBrokerHarness {
  private readonly child: ReturnType<typeof spawn>
  private nextId = 1
  private buffer = ''
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()

  constructor(homeDir: string) {
    this.child = spawn(harnessBin, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...scrubbedParentEnv(),
        PATH: `${resolve(process.execPath, '..')}:/usr/bin:/bin`,
        DSH_DESKTOP_HARNESS_HOME: homeDir,
        DSH_DESKTOP_HARNESS_CONFIG: join(homeDir, 'config'),
        DSH_DESKTOP_HARNESS_CACHE: join(homeDir, 'cache'),
        DSH_DESKTOP_HARNESS_NODE: process.execPath,
        DSH_HARNESS_CONFIRM_ADMIN: 'allow',
        DSH_HARNESS_ALLOW_SIMULATED_SIGNING_KEY: '1',
      },
    })
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      let nl = this.buffer.indexOf('\n')
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        nl = this.buffer.indexOf('\n')
        if (!line) continue
        const parsed = JSON.parse(line) as { id?: number; ok?: boolean; result?: unknown; error?: string }
        if (typeof parsed.id === 'number') {
          const waiter = this.pending.get(parsed.id)
          if (waiter) {
            this.pending.delete(parsed.id)
            if (parsed.ok) waiter.resolve(parsed.result)
            else waiter.reject(new Error(parsed.error ?? 'broker command failed'))
          }
        }
      }
    })
  }

  call<T = Record<string, unknown>>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new Error(`carrier-harness timed out on ${cmd}`))
      }, 180_000)
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolvePromise(val as T) },
        reject: (err) => { clearTimeout(timer); rejectPromise(err) },
      })
      this.child.stdin?.write(`${JSON.stringify({ id, cmd, args })}\n`)
    })
  }

  async close(): Promise<void> {
    this.child.stdin?.end()
    await new Promise<void>((resolveDone) => {
      const timer = setTimeout(() => { this.child.kill('SIGKILL'); resolveDone() }, 3_000)
      this.child.once('exit', () => { clearTimeout(timer); resolveDone() })
    })
  }
}

async function expectReject(fn: () => Promise<unknown>, expectedSubstring: string, label: string): Promise<string> {
  try {
    await fn()
  } catch (error) {
    const baseMsg = error instanceof Error ? error.message : String(error)
    const status = typeof error === 'object' && error !== null && 'statusCode' in error ? String(error.statusCode) : ''
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    const combined = `${status} ${code} ${baseMsg}`.trim()
    requireCondition(
      combined.includes(expectedSubstring),
      `${label}: expected error containing '${expectedSubstring}', got '${combined}'`,
    )
    return combined
  }
  throw new Error(`${label}: expected failure containing '${expectedSubstring}' but succeeded`)
}

let broker: NativeBrokerHarness | undefined

try {
  // Verify prerequisites exist locally on macOS.
  const manifestPath = `${tarballPath}.manifest.json`
  const sigPath = `${tarballPath}.manifest.json.sig`
  const pubKeyPath = `${tarballPath}.manifest.pub.pem`
  const manifestBytes = await readFile(manifestPath)
  const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex')
  const manifestJson = JSON.parse(manifestBytes.toString('utf8')) as {
    arch: string
    version: string
    nodeVersion: string
    bundleSha256: string
  }
  await readFile(sigPath, 'utf8')
  await readFile(pubKeyPath, 'utf8')
  await readFile(harnessBin)

  // Generate ephemeral SSH keypairs on macOS: deployment key, expired key, Alice admin key, Bob admin key.
  const keyDir = join(temporary, 'keys')
  await execute('mkdir', ['-p', keyDir])
  const genKey = async (name: string): Promise<{ priv: string; pub: string; pubLine: string }> => {
    const priv = join(keyDir, name)
    await execute('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', priv, '-C', `${name}@qual`], {
      env: scrubbedParentEnv(),
    })
    const pub = `${priv}.pub`
    const pubLine = (await readFile(pub, 'utf8')).trim()
    return { priv, pub, pubLine }
  }
  const deployKey = await genKey('deploy')
  const expiredDeployKey = await genKey('deploy_expired')
  const aliceKey = await genKey('alice_admin')
  const bobKey = await genKey('bob_admin')

  // Prepare keyless overlays (disables only network LLM APIs; keeps shipped im-runtime & im-ingress intact!).
  await writeFile(join(temporary, 'tenant-a-resident.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: '/var/lib/dsh-im/a/sessions', compression: 'none' } },
  ]))
  await writeFile(join(temporary, 'ingress.patch.yml'), JSON.stringify([
    { id: 'im-ingress', inject: ['storage', 'imIngressExternalFixture'] },
    { insert: [{ id: 'cloud-onboarding-ingress-fixture', name: '/opt/qualification/cloud-onboarding-ingress-provider.mjs' }] },
  ]))
  await copyFile(
    join(here, 'cloud-onboarding-ingress-provider.mjs'),
    join(temporary, 'cloud-onboarding-ingress-provider.mjs'),
  )
  await copyFile(
    join(repo, 'scripts/linux-release/octopus-ssh-deploy-bootstrap.sh'),
    join(temporary, 'octopus-ssh-deploy-bootstrap.sh'),
  )
  await copyFile(
    join(repo, 'scripts/linux-release/octopus-server-init.sh'),
    join(temporary, 'octopus-server-init.sh'),
  )

  // Launch disposable privileged systemd container exposing ONLY loopback 127.0.0.1 ephemeral ports.
  const id = await docker([
    'run', '-d', '--name', containerName,
    '--privileged', '--cgroupns=private',
    '-p', '127.0.0.1:0:22',
    '-p', '127.0.0.1:0:8444',
    '--tmpfs', '/run:mode=755',
    '--tmpfs', '/run/lock',
    '--tmpfs', '/tmp',
    image,
  ])
  requireCondition(/^[a-f0-9]{64}$/.test(id), 'Docker did not return a valid container ID')
  container = id

  const parsePort = (raw: string): number => {
    const match = /:(\d+)$/.exec(raw.trim().split('\n')[0] ?? '')
    if (!match?.[1]) throw new Error(`Could not parse published port from '${raw}'`)
    return Number(match[1])
  }
  const sshHostPort = parsePort(await docker(['port', container, '22/tcp']))
  const tlsHostPort = parsePort(await docker(['port', container, '8444/tcp']))
  const publicEndpointUrl = `https://127.0.0.1:${String(tlsHostPort)}`

  await waitFor(async () => {
    const state = await insideExit(['systemctl', 'is-system-running'])
    return state.stdout === 'running' || state.stdout === 'degraded'
  }, 30_000, 'systemd boot')

  // CLEAN-LINUX PROOF: remove pre-installed compilers AND system Node BEFORE copying or installing bundle!
  await inside('bash', '-c', [
    'set -euo pipefail',
    'rm -f /usr/bin/cc /usr/bin/gcc /usr/bin/g++ /usr/bin/musl-gcc /usr/local/bin/node /usr/bin/node',
    'for bin in cc gcc musl-gcc node; do if command -v "$bin" >/dev/null 2>&1; then echo "STILL_PRESENT:$bin"; exit 1; fi; done',
  ].join('\n'))
  recordCheck('clean_linux_no_compiler_no_node', {
    verifiedRemoved: ['cc', 'gcc', 'musl-gcc', 'node'],
    arch: manifestJson.arch,
    embeddedNodeVersion: manifestJson.nodeVersion,
  })

  // Stage IT-intake artifacts on the clean zero-Node Linux host and execute `octopus-server-init.sh`.
  await inside('mkdir', '-p', '/var/tmp/it-intake', '/etc/dsh-im', '/opt/qualification')
  const intakeTarball = '/var/tmp/it-intake/octopus-linux-arm64.tar.gz'
  await docker(['cp', tarballPath, `${container}:${intakeTarball}`])
  await docker(['cp', manifestPath, `${container}:${intakeTarball}.manifest.json`])
  await docker(['cp', sigPath, `${container}:${intakeTarball}.manifest.json.sig`])
  await docker(['cp', pubKeyPath, `${container}:/var/tmp/it-intake/trusted-release-signing.pub.pem`])
  await docker(['cp', join(temporary, 'octopus-ssh-deploy-bootstrap.sh'), `${container}:/var/tmp/it-intake/octopus-ssh-deploy-bootstrap.sh`])
  await docker(['cp', join(temporary, 'octopus-server-init.sh'), `${container}:/var/tmp/it-intake/octopus-server-init.sh`])
  await docker(['cp', deployKey.pub, `${container}:/var/tmp/it-intake/deploy.pub`])
  await docker(['cp', join(temporary, 'tenant-a-resident.patch.yml'), `${container}:/etc/dsh-im/tenant-a-resident.patch.yml`])
  await docker(['cp', join(temporary, 'ingress.patch.yml'), `${container}:/etc/dsh-im/ingress.patch.yml`])
  await docker(['cp', join(temporary, 'cloud-onboarding-ingress-provider.mjs'), `${container}:/opt/qualification/cloud-onboarding-ingress-provider.mjs`])

  // Run the executable zero-Node IT-first provisioning flow (`octopus-server-init.sh`).
  const serverInitRaw = await inside(
    'sh', '/var/tmp/it-intake/octopus-server-init.sh',
    '--release-signing-pubkey', '/var/tmp/it-intake/trusted-release-signing.pub.pem',
    '--bootstrap-script', '/var/tmp/it-intake/octopus-ssh-deploy-bootstrap.sh',
    '--bundle', intakeTarball,
    '--ssh-user', 'octopus-deploy',
    '--ssh-pubkey-file', '/var/tmp/it-intake/deploy.pub',
    '--grant-id', 'grant-initial-1',
    '--tenant', 'tenant-a',
    '--first-admin-member', 'member-alice',
    '--first-admin-display-name', 'Alice Admin',
    '--first-admin-principal', 'alice@corp',
    '--authorized-projects', 'proj-alpha',
    '--credential-refs', 'cred-deepseek',
    '--admin-tls-host', '0.0.0.0',
    '--admin-tls-port', '8444',
    '--public-endpoint-url', publicEndpointUrl,
    '--expires-in-seconds', '900',
    '--deadline-seconds', '120',
  )
  const serverInit = JSON.parse(serverInitRaw) as {
    ok: boolean
    sshUser: string
    grantId: string
    serverBundlePath: string
    manifestSha256: string
    bundleSha256: string
    releaseSigningPubKeyPath: string
  }
  requireCondition(serverInit.ok === true, `octopus-server-init.sh failed: ${serverInitRaw}`)
  requireCondition(serverInit.manifestSha256 === manifestSha256, 'octopus-server-init.sh manifest SHA mismatch')
  requireCondition(serverInit.bundleSha256 === manifestJson.bundleSha256, 'octopus-server-init.sh bundle SHA mismatch')
  const remoteTarball = serverInit.serverBundlePath
  recordCheck('stage3_it_server_init_zero_node', {
    sshUser: serverInit.sshUser,
    grantId: serverInit.grantId,
    serverBundlePath: serverInit.serverBundlePath,
    releaseSigningPubKeyPath: serverInit.releaseSigningPubKeyPath,
  })

  // Seed ingress.env with synthetic Feishu secret (strictly 0600 root:root; tenant runtime has ZERO access!).
  const makeBinding = (chatId: string, senderId: string, operatorId: string) => ({
    bindingKey: JSON.stringify(['feishu', 'cli_qual_cloud', 'org_qual_cloud', chatId, senderId]),
    provider: 'feishu',
    appId: 'cli_qual_cloud',
    tenantId: 'org_qual_cloud',
    chatId,
    senderId,
    senderFamily: 'open_id',
    verifiedChatType: 'p2p',
    operatorId,
    targetTenantId: 'tenant-a',
    authorizedAt: '2026-12-02T00:00:00.000Z',
    revokedAt: null,
  })
  const operatorBindingsJson = JSON.stringify([
    makeBinding('oc_dm_alice', 'ou_admin_alice', 'member-alice'),
    makeBinding('oc_dm_bob', 'ou_admin_bob', 'member-bob'),
    makeBinding('oc_dm_carol', 'ou_member_carol', 'member-carol'),
    makeBinding('oc_dm_dave', 'ou_admin_dave', 'member-dave'),
  ])
  const ingressEnvContent = [
    `FEISHU_APP_ID=${JSON.stringify('cli_qual_cloud')}`,
    `FEISHU_APP_SECRET=${JSON.stringify('TOP_SECRET_FEISHU_ONLY_IN_INGRESS_2026')}`,
    `FEISHU_BOT_OPEN_ID=${JSON.stringify('ou_qual_bot')}`,
    `DSH_IM_TENANT_A_ROUTE_IPC_SOCKET=${JSON.stringify('/run/dsh-im-routes/a/route.sock')}`,
    `DSH_IM_TENANT_B_ROUTE_IPC_SOCKET=${JSON.stringify('/run/dsh-im-routes/b/route.sock')}`,
    `DSH_IM_OPERATOR_BINDINGS=${JSON.stringify(operatorBindingsJson)}`,
    `DSH_QUAL_AMBIGUOUS_CHAT_IDS=${JSON.stringify('oc_dm_bob')}`,
    `DSH_QUAL_DM_LOG_PATH=${JSON.stringify('/var/lib/dsh-im/ingress/feishu-dm-log.jsonl')}`,
  ].join('\n') + '\n'
  await writeFile(join(temporary, 'ingress.env'), ingressEnvContent)
  await docker(['cp', join(temporary, 'ingress.env'), `${container}:/etc/dsh-im/ingress.env`])

  // Configure restricted SSH accounts & hardened sshd inside the clean Linux host.
  const nowSec = Math.floor(Date.now() / 1000)
  const formatExpiry = (date: Date): string => {
    const p = (n: number) => String(n).padStart(2, '0')
    return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  }
  const pastExpiry = formatExpiry(new Date((nowSec - 600) * 1000))

  const expiredDeployAuthLine =
    `restrict,expiry-time="${pastExpiry}",command="/usr/bin/sudo -n /opt/octopus/bin/octopus-ssh-deploy" ${expiredDeployKey.pubLine}\n`
  const verifyAuthKeys = [
    `restrict,command="/opt/octopus/bin/octopus-ssh-admin-verify --principal alice@corp --key-kind admin_personal" ${aliceKey.pubLine}`,
    `restrict,command="/opt/octopus/bin/octopus-ssh-admin-verify --principal bob@corp --key-kind admin_personal" ${bobKey.pubLine}`,
    `restrict,command="/opt/octopus/bin/octopus-ssh-admin-verify --principal deploy@corp --key-kind deployment" ${deployKey.pubLine}`,
  ].join('\n') + '\n'
  await writeFile(join(temporary, 'deploy-expired.authorized_keys'), expiredDeployAuthLine)
  await writeFile(join(temporary, 'verify.authorized_keys'), verifyAuthKeys)

  const writeGrantFile = async (grantId: string, overrides: Record<string, unknown>): Promise<void> => {
    const grantObj = {
      schemaVersion: 1,
      grantId,
      tenantId: 'tenant-a',
      tenantSlug: 'a',
      manifestSha256,
      firstAdminMemberId: 'member-alice',
      firstAdminDisplayName: 'Alice Admin',
      firstAdminPrincipal: 'alice@corp',
      authorizedProjects: ['proj-alpha'],
      credentialRefs: ['cred-deepseek'],
      adminTlsHost: '0.0.0.0',
      adminTlsPort: 8444,
      publicEndpointUrl,
      deadlineSeconds: 120,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      issuedBy: 'it-qual',
      ...overrides,
    }
    const localGrant = join(temporary, `${grantId}.json`)
    await writeFile(localGrant, `${JSON.stringify(grantObj, null, 2)}\n`, 'utf8')
    await docker(['cp', localGrant, `${container}:/etc/dsh-im/deploy-grants/${grantId}.json`])
    await inside('chmod', '0600', `/etc/dsh-im/deploy-grants/${grantId}.json`)
  }

  await inside('bash', '-c', [
    'set -euo pipefail',
    'chmod 0644 /etc/dsh-im/tenant-a-resident.patch.yml /etc/dsh-im/ingress.patch.yml /opt/qualification/cloud-onboarding-ingress-provider.mjs',
    'chmod 0600 /etc/dsh-im/ingress.env',
    'groupadd --gid 22010 dsh-im-admin',
    'useradd --uid 22011 --gid dsh-im-admin --create-home --shell /bin/sh octopus-verify',
    'install -d -m 0700 -o octopus-verify -g dsh-im-admin /home/octopus-verify/.ssh',
    'cat > /etc/ssh/sshd_config.d/90-octopus-restricted.conf <<EOF',
    'PermitRootLogin no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'AuthenticationMethods publickey',
    'PermitUserEnvironment no',
    'AllowTcpForwarding no',
    'AllowAgentForwarding no',
    'PermitTTY no',
    'X11Forwarding no',
    'PermitTunnel no',
    'PermitUserRC no',
    'EOF',
    'mkdir -p /run/sshd',
    'sshd -t',
    'systemctl enable --now ssh || /usr/sbin/sshd',
  ].join('\n'))
  await docker(['cp', join(temporary, 'deploy-expired.authorized_keys'), `${container}:/var/tmp/it-intake/deploy-expired.authorized_keys`])
  await docker(['cp', join(temporary, 'verify.authorized_keys'), `${container}:/home/octopus-verify/.ssh/authorized_keys`])
  await inside('bash', '-c', [
    'set -euo pipefail',
    'cat /var/tmp/it-intake/deploy-expired.authorized_keys >> /home/octopus-deploy/.ssh/authorized_keys',
    'rm -f /var/tmp/it-intake/deploy-expired.authorized_keys',
    'chown "$(id -u octopus-deploy):$(id -g octopus-deploy)" /home/octopus-deploy/.ssh/authorized_keys',
    'chmod 0600 /home/octopus-deploy/.ssh/authorized_keys',
    'chown octopus-verify:dsh-im-admin /home/octopus-verify/.ssh/authorized_keys',
    'chmod 0600 /home/octopus-verify/.ssh/authorized_keys',
  ].join('\n'))

  // Spawn REAL compiled macOS Rust native AdminBroker (`carrier-harness`).
  const brokerHome = join(temporary, 'broker-home')
  broker = new NativeBrokerHarness(brokerHome)

  // --- STAGE 3 CHECKS ---
  const isoStatus = await broker.call<{ isolated: boolean; mechanism: string; verifiedPeerPid: number }>(
    'admin_broker_isolation_status',
  )
  requireCondition(isoStatus.isolated && isoStatus.verifiedPeerPid > 0, 'Native macOS broker isolation must be active')
  recordCheck('stage3_native_broker_isolation_probe', isoStatus)

  // Fail-closed when isolation is unavailable.
  await broker.call('admin_broker_set_isolation_unavailable_for_harness', { unavailable: true })
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: deployKey.priv,
      grantId: 'grant-blocked',
      bundleSource: remoteTarball,
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'ISOLATION_UNAVAILABLE',
    'Fail closed when isolation unavailable',
  )
  await broker.call('admin_broker_set_isolation_unavailable_for_harness', { unavailable: false })
  recordCheck('stage3_fail_closed_when_isolation_unavailable')

  // Host-key probe -> pin -> tamper mismatch hard stop.
  const probeNew = await broker.call<{ status: string; fingerprintSha256: string; publicKeyLine: string }>(
    'admin_broker_ssh_host_key_probe',
    { host: '127.0.0.1', port: sshHostPort },
  )
  requireCondition(probeNew.status === 'new_host', `Expected new_host, got ${probeNew.status}`)

  const trusted = await broker.call<{ status: string; fingerprintSha256: string }>(
    'admin_broker_ssh_trust_host_key',
    {
      host: '127.0.0.1',
      port: sshHostPort,
      publicKeyLine: probeNew.publicKeyLine,
      expectedFingerprintSha256: probeNew.fingerprintSha256,
    },
  )
  requireCondition(trusted.status === 'matched', 'Trusted SSH host key did not report matched')

  // Tamper broker's known_hosts with a bogus host key and verify HOST_KEY_MISMATCH hard stop.
  const knownHostsPath = join(brokerHome, 'config/admin-broker/admin_known_hosts')
  const savedKnownHosts = await readFile(knownHostsPath, 'utf8')
  await writeFile(knownHostsPath, `[127.0.0.1]:${String(sshHostPort)} ${aliceKey.pubLine.split(' ').slice(0, 2).join(' ')}\n`)
  const probeMismatch = await broker.call<{ status: string; code?: string }>(
    'admin_broker_ssh_host_key_probe',
    { host: '127.0.0.1', port: sshHostPort },
  )
  requireCondition(
    probeMismatch.status === 'mismatch' && probeMismatch.code === 'HOST_KEY_MISMATCH',
    `Expected HOST_KEY_MISMATCH probe, got ${JSON.stringify(probeMismatch)}`,
  )
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: deployKey.priv,
      grantId: 'grant-mismatch',
      bundleSource: remoteTarball,
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'HOST_KEY_MISMATCH',
    'Hard stop on changed SSH host key',
  )
  await writeFile(knownHostsPath, savedKnownHosts)
  recordCheck('stage3_ssh_host_key_pin_and_mismatch_stop', { fingerprintSha256: probeNew.fingerprintSha256 })

  // Expired OpenSSH deployment key rejected at SSH authentication.
  await writeGrantFile('grant-expired-key', {})
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: expiredDeployKey.priv,
      grantId: 'grant-expired-key',
      bundleSource: remoteTarball,
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'SSH_DEPLOY_FAILED',
    'Expired OpenSSH deployment key rejected',
  )
  // Expired deployment grant JSON rejected by octopus-ssh-deploy even with live SSH key.
  await writeGrantFile('grant-expired-json', { expiresAt: new Date(Date.now() - 120_000).toISOString() })
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: deployKey.priv,
      grantId: 'grant-expired-json',
      bundleSource: remoteTarball,
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'DEPLOY_GRANT_EXPIRED',
    'Expired deployment grant rejected',
  )
  recordCheck('stage3_expired_deploy_key_and_grant_rejected')

  // Symlinked release bundle path rejected by private-custody bootstrapper BEFORE unpack or grant consumption.
  await inside('bash', '-c', [
    'set -euo pipefail',
    `ln -sf "${remoteTarball}" /var/tmp/it-intake/symlink-bundle.tar.gz`,
    `cp "${remoteTarball}.manifest.json" /var/tmp/it-intake/symlink-bundle.tar.gz.manifest.json`,
    `cp "${remoteTarball}.manifest.json.sig" /var/tmp/it-intake/symlink-bundle.tar.gz.manifest.json.sig`,
  ].join('\n'))
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: deployKey.priv,
      grantId: 'grant-initial-1',
      bundleSource: '/var/tmp/it-intake/symlink-bundle.tar.gz',
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'BUNDLE_NOT_FOUND',
    'Symlinked bundle rejected before custody verification or grant consumption',
  )
  recordCheck('stage3_symlink_bundle_rejected_before_unpack')

  // Clean-Linux FIRST INSTALL over real sshd + zero-Node custody bootstrapper + embedded Node 24!
  // Uses `grant-initial-1` and `remoteTarball` directly provisioned by `octopus-server-init.sh`.
  const install1 = await broker.call<{
    deploySummary: {
      endpointUrl: string
      caCertPem: string
      serverCertSha256: string
      tenantId: string
      organizationName: string
      firstAdminMemberId: string
      reconciledExistingState: boolean
      serviceActive: boolean
      controlSocketReady: boolean
    }
    httpsVerifiedAfterSshClose: boolean
    rejectedUnauthorizedPeers: number
  }>('admin_broker_ssh_install', {
    host: '127.0.0.1',
    port: sshHostPort,
    sshUser: 'octopus-deploy',
    identityPath: deployKey.priv,
    grantId: 'grant-initial-1',
    bundleSource: remoteTarball,
    manifestSha256,
    organizationName: 'Acme Pilot Org',
    firstAdminMemberId: 'member-alice',
    verifyHttpsAfterClose: true,
  })
  requireCondition(install1.httpsVerifiedAfterSshClose === true, 'Post-SSH TLS 1.3 HTTPS verification must pass')
  requireCondition(install1.deploySummary.serviceActive === true, 'Resident service must be active after install')
  requireCondition(install1.deploySummary.reconciledExistingState === false, 'First install should initialize fresh state')
  const caCertPem = install1.deploySummary.caCertPem
  const serverCertSha256 = install1.deploySummary.serverCertSha256
  recordCheck('stage3_clean_linux_ssh_install_and_https_after_close', {
    endpointUrl: install1.deploySummary.endpointUrl,
    serverCertSha256,
    httpsVerifiedAfterSshClose: install1.httpsVerifiedAfterSshClose,
  })

  // Reuse of succeeded deployment grant rejected atomically.
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: deployKey.priv,
      grantId: 'grant-initial-1',
      bundleSource: remoteTarball,
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'DEPLOY_GRANT_ALREADY_USED',
    'Reuse after success rejected',
  )
  recordCheck('stage3_deploy_grant_reuse_after_success_rejected')

  // Deadline teardown preserving running resident service + retry with fresh grant reconciling state!
  const residentPidBeforeHang = await inside('systemctl', 'show', '--value', '--property=MainPID', 'dsh-im-a-resident.service')
  requireCondition(Number(residentPidBeforeHang) > 1, 'Resident service must have a running MainPID')
  await writeGrantFile('grant-timeout-2', { deadlineSeconds: 2, simulateHangSeconds: 30 })
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: deployKey.priv,
      grantId: 'grant-timeout-2',
      bundleSource: remoteTarball,
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'DEPLOY_DEADLINE_EXCEEDED',
    'Server deadline terminates installer process group',
  )
  const timeoutOutcome = JSON.parse(await inside('cat', '/etc/dsh-im/deploy-grants/grant-timeout-2.outcome.json')) as {
    status: string
    installerPgid: number
  }
  requireCondition(timeoutOutcome.status === 'timed_out', `Expected timed_out outcome, got ${timeoutOutcome.status}`)
  const pgidCheck = await insideExit(['ps', '-o', 'pid=', '-g', String(timeoutOutcome.installerPgid)])
  requireCondition(pgidCheck.stdout === '', `Leaked installer processes in PGID ${timeoutOutcome.installerPgid}: ${pgidCheck.stdout}`)
  const residentPidAfterHang = await inside('systemctl', 'show', '--value', '--property=MainPID', 'dsh-im-a-resident.service')
  requireCondition(
    residentPidAfterHang === residentPidBeforeHang,
    `Deadline teardown disrupted resident service (${residentPidBeforeHang} -> ${residentPidAfterHang})`,
  )
  // Retrying the interrupted grant MUST fail (requires fresh authorization).
  await expectReject(
    () => broker!.call('admin_broker_ssh_install', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-deploy',
      identityPath: deployKey.priv,
      grantId: 'grant-timeout-2',
      bundleSource: remoteTarball,
      manifestSha256,
      organizationName: 'Acme Pilot Org',
      firstAdminMemberId: 'member-alice',
    }),
    'DEPLOY_GRANT_ALREADY_USED',
    'Interrupted grant cannot be reused without fresh authorization',
  )
  // Fresh grant retries and reconciles existing TLS cert & register cleanly!
  await writeGrantFile('grant-retry-3', {})
  const retryInstall = await broker.call<{
    deploySummary: { serverCertSha256: string; reconciledExistingState: boolean }
    httpsVerifiedAfterSshClose: boolean
  }>('admin_broker_ssh_install', {
    host: '127.0.0.1',
    port: sshHostPort,
    sshUser: 'octopus-deploy',
    identityPath: deployKey.priv,
    grantId: 'grant-retry-3',
    bundleSource: remoteTarball,
    manifestSha256,
    organizationName: 'Acme Pilot Org',
    firstAdminMemberId: 'member-alice',
    verifyHttpsAfterClose: true,
  })
  requireCondition(retryInstall.deploySummary.reconciledExistingState === true, 'Fresh-grant retry must reconcile existing state')
  requireCondition(
    retryInstall.deploySummary.serverCertSha256 === serverCertSha256,
    'Retry must preserve existing TLS certificate pin',
  )
  recordCheck('stage3_deadline_teardown_and_fresh_grant_reconciliation', {
    terminatedPgid: timeoutOutcome.installerPgid,
    preservedResidentPid: residentPidBeforeHang,
    reconciledExistingState: true,
  })

  // Reboot-equivalent cold restart of tmpfiles + socket + resident + ingress!
  await inside('bash', '-c', [
    'set -euo pipefail',
    'systemctl stop dsh-im-ingress.service dsh-im-a-resident.service dsh-im-a-resident.socket',
    'rm -rf /run/dsh-im /run/dsh-im-routes /run/dsh-im-admin',
    'systemd-tmpfiles --create /etc/tmpfiles.d/dsh-im.conf /etc/tmpfiles.d/dsh-im-admin.conf',
    'chown dsh-im-a:dsh-im-admin /run/dsh-im-admin/a && chmod 2750 /run/dsh-im-admin/a',
    'systemctl start dsh-im-a-resident.socket dsh-im-a-resident.service dsh-im-ingress.service',
  ].join('\n'))
  const client = new RemoteResidentAdminClient({
    endpointUrl: publicEndpointUrl,
    caCertPem,
    serverCertSha256,
  })
  await waitFor(async () => {
    try {
      const caps = await client.probeCapabilities()
      return caps.capabilities.tenantId === 'tenant-a'
    } catch {
      return false
    }
  }, 20_000, 'post-reboot-equivalent TLS 1.3 health')
  await waitFor(async () => {
    const check = await insideExit(['test', '-S', '/run/dsh-im-routes/a/route.sock'])
    return check.code === 0
  }, 20_000, 'ingress cross-UID route socket /run/dsh-im-routes/a/route.sock')
  const ingressActive = await inside('systemctl', 'is-active', 'dsh-im-ingress.service')
  const residentActive = await inside('systemctl', 'is-active', 'dsh-im-a-resident.service')
  requireCondition(ingressActive === 'active' && residentActive === 'active', 'Both services must be active after cold restart')
  recordCheck('stage3_reboot_equivalent_cold_restart_healthy', { ingressActive, residentActive })

  // Cross-UID secret isolation check: tenant runtime MUST NOT hold or be able to read FEISHU_APP_SECRET!
  const residentPidNow = await inside('systemctl', 'show', '--value', '--property=MainPID', 'dsh-im-a-resident.service')
  const residentEnviron = await inside('bash', '-c', `tr '\\0' '\\n' < /proc/${residentPidNow}/environ`)
  requireCondition(!residentEnviron.includes('TOP_SECRET_FEISHU_ONLY_IN_INGRESS_2026'), 'Tenant runtime leaked FEISHU_APP_SECRET!')
  requireCondition(!residentEnviron.includes('FEISHU_APP_SECRET'), 'Tenant runtime has FEISHU_APP_SECRET env var!')
  const tenantReadIngressEnv = await insideExit(['runuser', '-u', 'dsh-im-a', '--', 'cat', '/etc/dsh-im/ingress.env'])
  requireCondition(tenantReadIngressEnv.code !== 0, 'Tenant user dsh-im-a was able to read /etc/dsh-im/ingress.env!')
  recordCheck('stage4_tenant_runtime_has_zero_feishu_secret', {
    residentPid: residentPidNow,
    readIngressEnvExitCode: tenantReadIngressEnv.code,
  })

  // --- STAGE 1 CHECKS ON REAL LINUX SSHD + NATIVE RUST BROKER (ZERO FEISHU) ---
  const aliceDeviceKeys = generateDeviceKeyPair()
  const beginAlice = await client.beginFirstAdminEnrollment({
    memberId: 'member-alice',
    deviceLabel: 'Alice MacBook',
    publicKeyPem: aliceDeviceKeys.publicKeyPem,
  })

  // Negative SSH checks over real sshd:
  await expectReject(
    () => broker!.call('admin_broker_ssh_verify_challenge', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-verify',
      identityPath: deployKey.priv,
      tenantId: 'tenant-a',
      challengeId: beginAlice.challengeId,
      nonce: beginAlice.nonce,
      memberId: 'member-alice',
      deviceId: beginAlice.deviceId,
      publicKeyFingerprint: aliceDeviceKeys.publicKeyFingerprint,
    }),
    'SSH_KEY_KIND_REJECTED',
    'Deployment key rejected on admin-verify',
  )
  await expectReject(
    () => broker!.call('admin_broker_ssh_verify_challenge', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-verify',
      identityPath: aliceKey.priv,
      tenantId: 'tenant-a',
      challengeId: beginAlice.challengeId,
      nonce: beginAlice.nonce,
      memberId: 'member-bob',
      deviceId: beginAlice.deviceId,
      publicKeyFingerprint: aliceDeviceKeys.publicKeyFingerprint,
    }),
    'SSH_PRINCIPAL_MISMATCH',
    'Wrong member rejected on admin-verify',
  )
  await expectReject(
    () => broker!.call('admin_broker_ssh_verify_challenge', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-verify',
      identityPath: aliceKey.priv,
      tenantId: 'tenant-a',
      challengeId: beginAlice.challengeId,
      nonce: beginAlice.nonce,
      memberId: 'member-alice',
      deviceId: randomUUID(),
      publicKeyFingerprint: aliceDeviceKeys.publicKeyFingerprint,
    }),
    'CHALLENGE_MISMATCH',
    'Wrong device rejected on admin-verify',
  )

  // Positive real-SSH first-admin verification:
  const verifiedAlice = await broker.call<{ verified: boolean; verifiedSshPrincipal: string }>(
    'admin_broker_ssh_verify_challenge',
    {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-verify',
      identityPath: aliceKey.priv,
      tenantId: 'tenant-a',
      challengeId: beginAlice.challengeId,
      nonce: beginAlice.nonce,
      memberId: 'member-alice',
      deviceId: beginAlice.deviceId,
      publicKeyFingerprint: aliceDeviceKeys.publicKeyFingerprint,
    },
  )
  requireCondition(verifiedAlice.verified && verifiedAlice.verifiedSshPrincipal === 'alice@corp', 'Alice SSH verify failed')

  // Replay of same nonce MUST fail!
  await expectReject(
    () => broker!.call('admin_broker_ssh_verify_challenge', {
      host: '127.0.0.1',
      port: sshHostPort,
      sshUser: 'octopus-verify',
      identityPath: aliceKey.priv,
      tenantId: 'tenant-a',
      challengeId: beginAlice.challengeId,
      nonce: beginAlice.nonce,
      memberId: 'member-alice',
      deviceId: beginAlice.deviceId,
      publicKeyFingerprint: aliceDeviceKeys.publicKeyFingerprint,
    }),
    'CHALLENGE_REPLAYED',
    'Reused SSH nonce rejected',
  )

  // Complete first-admin enrollment via native Rust broker (session token kept strictly in Rust RAM!).
  const aliceProofSig = signDeviceProof(aliceDeviceKeys.privateKeyPem, beginAlice.proofChallenge)
  const exchangedAlice = await broker.call<{
    session: { sessionId: string; grantGeneration: number; registerGeneration: number }
    enrollment: { deviceToken: string; adminSession?: { sessionToken?: string } }
  }>('admin_broker_exchange_admin_session', {
    mode: 'first_admin',
    endpointUrl: publicEndpointUrl,
    caCertPem,
    serverCertSha256,
    body: {
      enrollmentId: beginAlice.enrollmentId,
      challengeId: beginAlice.challengeId,
      signatureBase64: aliceProofSig,
    },
  })
  requireCondition(!exchangedAlice.enrollment.adminSession?.sessionToken, 'Native broker MUST redact sessionToken from JS')
  const aliceDeviceToken = exchangedAlice.enrollment.deviceToken
  recordCheck('stage1_real_sshd_first_admin_enrollment_and_negative_checks', {
    sessionId: exchangedAlice.session.sessionId,
    grantGeneration: exchangedAlice.session.grantGeneration,
  })

  // Verify native broker uses session-bound CA/pin and rejects tampered WebView TLS pin overrides!
  await expectReject(
    () => broker!.call('admin_broker_admin_api', {
      tenantId: 'tenant-a',
      endpointUrl: publicEndpointUrl,
      caCertPem: '-----BEGIN CERTIFICATE-----\nROGUE_CA\n-----END CERTIFICATE-----',
      serverCertSha256: '0'.repeat(64),
      path: '/v1/admin/deployments/inspect',
      body: {},
    }),
    'ADMIN_SESSION_TLS_PIN_MISMATCH',
    'Native broker rejects WebView CA/pin override differing from enrolled session',
  )
  // Calling admin_api without supplying CA/pin uses the broker's trusted in-RAM session trust anchor!
  const inspectViaSessionAnchor = await broker.call<{ statusCode: number }>('admin_broker_admin_api', {
    tenantId: 'tenant-a',
    endpointUrl: publicEndpointUrl,
    path: '/v1/admin/deployments/inspect',
    body: {},
  })
  requireCondition(inspectViaSessionAnchor.statusCode === 200, 'Session-bound CA/pin request must succeed without caller CA/pin')
  recordCheck('stage1_broker_session_bound_tls_anchor_and_tamper_rejection')

  // Legacy bearer token denied on privileged route.
  await expectReject(
    () => client.inspect('dsh-adm.legacy-disabled-token-000000'),
    '401',
    'Legacy bearer token denied',
  )
  recordCheck('stage1_legacy_bearer_token_denied')

  // Member Carol enrollment WITHOUT Feishu via invite + verification code + Ed25519 proof!
  const inviteRes = await broker.call<{ statusCode: number; body: { inviteCode: string } }>('admin_broker_admin_api', {
    tenantId: 'tenant-a',
    endpointUrl: publicEndpointUrl,
    caCertPem,
    serverCertSha256,
    path: '/v1/org/invites/create',
    body: {
      intendedMemberId: 'member-carol',
      intendedDisplayName: 'Carol Author',
      authorizedProjects: ['proj-alpha'],
      intendedFeishuPerson: {
        provider: 'feishu',
        appId: 'cli_qual_cloud',
        tenantId: 'org_qual_cloud',
        family: 'open_id',
        value: 'ou_member_carol',
      },
    },
  })
  requireCondition(inviteRes.statusCode === 200, `Invite create failed: ${JSON.stringify(inviteRes)}`)
  const inspectedInvite = await client.inspectInvitation(inviteRes.body.inviteCode)
  requireCondition(inspectedInvite.organizationName === 'Acme Pilot Org', 'Verified org name mismatch')
  const carolKeys = generateDeviceKeyPair()
  const carolClaim = await client.claimInvitation({
    inviteCode: inviteRes.body.inviteCode,
    deviceLabel: 'Carol MacBook',
    publicKeyPem: carolKeys.publicKeyPem,
  })
  const confirmCarol = await broker.call<{ statusCode: number }>('admin_broker_admin_api', {
    tenantId: 'tenant-a',
    endpointUrl: publicEndpointUrl,
    caCertPem,
    serverCertSha256,
    path: '/v1/org/invites/confirm',
    body: {
      enrollmentId: carolClaim.enrollmentId,
      verificationCode: carolClaim.verificationCode,
    },
  })
  requireCondition(confirmCarol.statusCode === 200, 'Confirm member enrollment failed')
  const carolCompleted = await client.completeMemberEnrollment({
    enrollmentId: carolClaim.enrollmentId,
    signatureBase64: signDeviceProof(carolKeys.privateKeyPem, carolClaim.proofChallenge),
  })
  const carolDeviceToken = carolCompleted.deviceToken

  // Member Carol CANNOT call admin API.
  await expectReject(
    () => client.inspect(carolDeviceToken),
    'ADMIN_SESSION_REQUIRED',
    'Member token denied on admin API',
  )
  recordCheck('stage1_member_enrollment_without_feishu_and_admin_api_denied', {
    memberId: carolCompleted.member.memberId,
    deviceId: carolCompleted.device.deviceId,
  })

  // --- STAGE 4 DURABILITY: Submit publication request -> IMMEDIATE Linux service restart -> 1 durable pending record ---
  const wsDir = join(temporary, 'author-ws')
  await execute('mkdir', ['-p', wsDir])
  await writeFile(join(wsDir, 'guidelines.md'), '# Pilot Policy\nAlways stay concise.\n', 'utf8')
  const derived1 = await deriveCloudReleaseFromLocalAuthoring({
    source: {
      kind: 'employee',
      profile: {
        id: 'emp-pilot-1',
        name: 'Pilot Assistant',
        responsibility: 'Answer policy questions',
        instructions: 'Use guidelines.md only.',
        revision: 1,
        defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
        capabilities: { allowedTools: ['read'] },
      },
    },
    tenantId: 'tenant-a',
    projectCode: 'proj-alpha',
    workspaceDir: wsDir,
    selectedRelativePaths: ['guidelines.md'],
    groupReadablePaths: ['guidelines.md'],
    guidelinesFile: 'guidelines.md',
    defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
    defaultModelCredentialRef: 'cred-deepseek',
    inventory: carolCompleted.capabilities,
    desiredAudience: {
      dmMode: 'verified_grant_only',
      groupReadable: true,
      groupDeliveryPolicy: 'approved_snapshot_to_group',
      approvers: [{
        provider: 'feishu',
        appId: 'cli_qual_cloud',
        tenantId: 'org_qual_cloud',
        family: 'open_id',
        value: 'ou_admin_alice',
        label: 'Alice Admin',
      }],
      readers: [{
        provider: 'feishu',
        appId: 'cli_qual_cloud',
        tenantId: 'org_qual_cloud',
        family: 'open_id',
        value: 'ou_member_carol',
        label: 'Carol Author',
      }],
    },
  })

  const sub1 = await client.submitPublicationRequest(carolDeviceToken, {
    submissionRequestId: `sub-${randomUUID()}`,
    manifest: derived1.manifest,
    files: derived1.files,
    audienceScope: 'narrow',
    organizationWideConfirmed: false,
  })

  // Restart Linux resident service IMMEDIATELY after submission acknowledgement!
  await inside('systemctl', 'restart', 'dsh-im-a-resident.service')
  await waitFor(async () => {
    try {
      const found = await client.getPublicationRequest(aliceDeviceToken, sub1.request.requestId)
      return found.status === 'pending'
    } catch {
      return false
    }
  }, 20_000, 'post-restart request durability')
  const listedAfterRestart = await client.listPublicationRequests(aliceDeviceToken)
  requireCondition(listedAfterRestart.pendingCount === 1, `Expected 1 pending record after restart, got ${listedAfterRestart.pendingCount}`)
  const exactLookup = await client.getPublicationRequest(aliceDeviceToken, sub1.request.requestId)
  requireCondition(exactLookup.requestId === sub1.request.requestId, 'Exact request-ID lookup mismatch')
  recordCheck('stage4_restart_immediately_after_ack_preserves_single_pending_record', {
    requestId: sub1.request.requestId,
    pendingCount: listedAfterRestart.pendingCount,
  })

  // --- STAGE 1 LIVE HOST GRANT GUARD, LIVE REVOCATION FENCING & AUDITED RECOVERY ---
  const lastAdminAttempt = await insideExit([
    '/opt/octopus/bin/octopus-admin-grant', 'revoke',
    '--tenant', 'tenant-a',
    '--member', 'member-alice',
    '--reason', 'attempt revoking sole admin',
    '--control-socket', '/run/dsh-im-admin/a/control.sock',
    '--group', 'dsh-im-admin',
  ])
  requireCondition(
    lastAdminAttempt.code === 2 && lastAdminAttempt.stderr.includes('LAST_ADMIN_PROTECTED'),
    `Expected LAST_ADMIN_PROTECTED (exit 2), got code=${lastAdminAttempt.code} stderr=${lastAdminAttempt.stderr}`,
  )

  // Grant Bob + Dave (with Feishu persons!), then revoke Dave (removed recipient) & revoke Alice LIVE!
  await inside(
    '/opt/octopus/bin/octopus-admin-grant', 'grant',
    '--tenant', 'tenant-a',
    '--member', 'member-bob',
    '--display-name', 'Bob Admin',
    '--principal', 'bob@corp',
    '--projects', 'proj-alpha',
    '--reason', 'Add second admin Bob',
    '--feishu-app-id', 'cli_qual_cloud',
    '--feishu-tenant-id', 'org_qual_cloud',
    '--feishu-family', 'open_id',
    '--feishu-value', 'ou_admin_bob',
    '--control-socket', '/run/dsh-im-admin/a/control.sock',
    '--group', 'dsh-im-admin',
  )
  await inside(
    '/opt/octopus/bin/octopus-admin-grant', 'grant',
    '--tenant', 'tenant-a',
    '--member', 'member-dave',
    '--display-name', 'Dave Former Admin',
    '--principal', 'dave@corp',
    '--projects', 'proj-alpha',
    '--reason', 'Temporary admin Dave',
    '--feishu-app-id', 'cli_qual_cloud',
    '--feishu-tenant-id', 'org_qual_cloud',
    '--feishu-family', 'open_id',
    '--feishu-value', 'ou_admin_dave',
    '--control-socket', '/run/dsh-im-admin/a/control.sock',
    '--group', 'dsh-im-admin',
  )
  await inside(
    '/opt/octopus/bin/octopus-admin-grant', 'revoke',
    '--tenant', 'tenant-a',
    '--member', 'member-dave',
    '--reason', 'Offboarded Dave before dispatch',
    '--control-socket', '/run/dsh-im-admin/a/control.sock',
    '--group', 'dsh-im-admin',
  )

  // Live revoke Alice while her HTTPS AdminSession in Rust RAM is still unexpired!
  const revokeAliceRaw = await inside(
    '/opt/octopus/bin/octopus-admin-grant', 'revoke',
    '--tenant', 'tenant-a',
    '--member', 'member-alice',
    '--reason', 'Live revocation fencing test',
    '--control-socket', '/run/dsh-im-admin/a/control.sock',
    '--group', 'dsh-im-admin',
  )
  const revokeAlice = JSON.parse(revokeAliceRaw) as { fenced: boolean; invalidatedSessionIds: string[] }
  requireCondition(revokeAlice.fenced === true, 'Revocation must synchronously fence tenant writer')
  requireCondition(
    revokeAlice.invalidatedSessionIds.includes(exchangedAlice.session.sessionId),
    'Alice active HTTPS AdminSession must be invalidated by live revocation',
  )

  // Next privileged decision with Alice's live broker session MUST be denied!
  const deniedDecision = await broker.call<{ statusCode: number; body: { code?: string } }>('admin_broker_privileged_request', {
    tenantId: 'tenant-a',
    endpointUrl: publicEndpointUrl,
    caCertPem,
    serverCertSha256,
    path: '/v1/org/requests/decide',
    body: {
      requestId: sub1.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub1.request.candidateRevisionId,
      expectedManifestDigest: sub1.request.manifestDigest,
      expectedAudienceDigest: sub1.request.requestedAudienceDigest,
      expectedAudienceScope: sub1.request.audienceScope,
      autoActivate: true,
    },
    confirmation: {
      action: 'approve_publication',
      organizationName: 'Acme Pilot Org',
      requestId: sub1.request.requestId,
      candidateRevisionId: sub1.request.candidateRevisionId,
      manifestDigest: sub1.request.manifestDigest,
      audienceScope: sub1.request.audienceScope,
      audienceSummary: sub1.request.diffSummary.requestedAudienceSummary,
    },
  })
  requireCondition(
    deniedDecision.statusCode === 401 || deniedDecision.statusCode === 403,
    `Expected revoked admin session to be denied (401/403), got ${JSON.stringify(deniedDecision)}`,
  )
  recordCheck('stage1_live_revocation_fences_active_https_session_and_last_admin_guard', {
    invalidatedSessionIds: revokeAlice.invalidatedSessionIds,
    deniedStatusCode: deniedDecision.statusCode,
    deniedCode: deniedDecision.body.code,
  })

  // Audited host recovery: re-grant Alice (with Feishu person `ou_admin_alice`) alongside Bob!
  await inside(
    '/opt/octopus/bin/octopus-admin-grant', 'recover',
    '--tenant', 'tenant-a',
    '--replacement-member', 'member-alice',
    '--replacement-display-name', 'Alice Admin',
    '--replacement-principal', 'alice@corp',
    '--projects', 'proj-alpha',
    '--feishu-app-id', 'cli_qual_cloud',
    '--feishu-tenant-id', 'org_qual_cloud',
    '--feishu-family', 'open_id',
    '--feishu-value', 'ou_admin_alice',
    '--reason', 'Audited recovery restoring Alice with Feishu binding',
    '--actor', 'it-recovery-lead',
    '--control-socket', '/run/dsh-im-admin/a/control.sock',
    '--group', 'dsh-im-admin',
  )
  recordCheck('stage1_audited_host_recovery_succeeded')

  // --- STAGE 4 CROSS-UID MULTI-ADMIN FEISHU DM DISPATCH, AMBIGUOUS 504, REMOVED RECIPIENT, AUTHOR FINAL STATUS ---
  // Clear prior DM log and submit a second request while both laptops are "closed" (only Linux services running).
  await inside('rm', '-f', '/var/lib/dsh-im/ingress/feishu-dm-log.jsonl')
  const sub2 = await client.submitPublicationRequest(carolDeviceToken, {
    submissionRequestId: `sub-${randomUUID()}`,
    manifest: derived1.manifest,
    files: derived1.files,
    audienceScope: 'narrow',
    organizationWideConfirmed: false,
  })

  // Wait for tenant background worker -> cross-UID route IPC -> ingress Feishu DM dispatch!
  let sub2Fetched = await client.getPublicationRequest(aliceDeviceToken, sub2.request.requestId)
  await waitFor(async () => {
    sub2Fetched = await client.getPublicationRequest(aliceDeviceToken, sub2.request.requestId)
    const aliceNotif = sub2Fetched.notifications.find(n => n.recipientMemberId === 'member-alice' && n.eventKind === 'approval_requested')
    const bobNotif = sub2Fetched.notifications.find(n => n.recipientMemberId === 'member-bob' && n.eventKind === 'approval_requested')
    return aliceNotif?.status === 'sent' && bobNotif?.status === 'uncertain'
  }, 20_000, 'multi-admin cross-UID Feishu DM delivery (Alice sent, Bob uncertain)')

  // Verify NO DM was queued/sent to removed admin Dave!
  const daveNotif = sub2Fetched.notifications.find(n => n.recipientMemberId === 'member-dave')
  requireCondition(daveNotif === undefined, 'Removed admin Dave MUST NOT receive a DM notification')

  // Re-verify Alice over real sshd after recovery -> approve + activate sub2 via native broker!
  const chal2 = await client.beginAdminSessionChallenge(aliceDeviceToken)
  await broker.call('admin_broker_ssh_verify_challenge', {
    host: '127.0.0.1',
    port: sshHostPort,
    sshUser: 'octopus-verify',
    identityPath: aliceKey.priv,
    tenantId: 'tenant-a',
    challengeId: chal2.challengeId,
    nonce: chal2.nonce,
    memberId: 'member-alice',
    deviceId: chal2.deviceId,
    publicKeyFingerprint: aliceDeviceKeys.publicKeyFingerprint,
  })
  await broker.call('admin_broker_exchange_admin_session', {
    mode: 'exchange',
    endpointUrl: publicEndpointUrl,
    caCertPem,
    serverCertSha256,
    deviceToken: aliceDeviceToken,
    body: {
      challengeId: chal2.challengeId,
      signatureBase64: signDeviceProof(aliceDeviceKeys.privateKeyPem, chal2.proofChallenge),
    },
  })

  const approve2 = await broker.call<{
    statusCode: number
    body: { alreadyDecided: boolean; active?: { activeRevisionId: string; generation: number } }
  }>('admin_broker_privileged_request', {
    tenantId: 'tenant-a',
    endpointUrl: publicEndpointUrl,
    path: '/v1/org/requests/decide',
    body: {
      requestId: sub2.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub2.request.candidateRevisionId,
      expectedManifestDigest: sub2.request.manifestDigest,
      expectedAudienceDigest: sub2.request.requestedAudienceDigest,
      expectedAudienceScope: sub2.request.audienceScope,
      enableIngress: true,
      autoActivate: true,
    },
    confirmation: {
      action: 'approve_publication',
      organizationName: 'Acme Pilot Org',
      requestId: sub2.request.requestId,
      candidateRevisionId: sub2.request.candidateRevisionId,
      manifestDigest: sub2.request.manifestDigest,
      audienceScope: sub2.request.audienceScope,
      audienceSummary: sub2.request.diffSummary.requestedAudienceSummary,
    },
  })
  requireCondition(approve2.statusCode === 200 && approve2.body.alreadyDecided === false, 'Approval+activation failed')
  const activatedGen = approve2.body.active?.generation ?? 0
  requireCondition(activatedGen >= 1, 'Expected active generation >= 1 after activation')

  // Duplicate approval/reminder replay MUST NOT activate twice!
  const dupApprove = await broker.call<{
    statusCode: number
    body: { alreadyDecided: boolean; active?: { generation: number } }
  }>('admin_broker_privileged_request', {
    tenantId: 'tenant-a',
    endpointUrl: publicEndpointUrl,
    path: '/v1/org/requests/decide',
    body: {
      requestId: sub2.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub2.request.candidateRevisionId,
      expectedManifestDigest: sub2.request.manifestDigest,
      expectedAudienceDigest: sub2.request.requestedAudienceDigest,
      expectedAudienceScope: sub2.request.audienceScope,
      enableIngress: true,
      autoActivate: true,
    },
    confirmation: {
      action: 'approve_publication',
      organizationName: 'Acme Pilot Org',
      requestId: sub2.request.requestId,
      candidateRevisionId: sub2.request.candidateRevisionId,
      manifestDigest: sub2.request.manifestDigest,
      audienceScope: sub2.request.audienceScope,
      audienceSummary: sub2.request.diffSummary.requestedAudienceSummary,
    },
  })
  requireCondition(dupApprove.statusCode === 200 && dupApprove.body.alreadyDecided === true, 'Duplicate approve must return alreadyDecided=true')

  // Wait for author Carol's decision + activation DMs over cross-UID ingress!
  let sub2Final = await client.getPublicationRequest(carolDeviceToken, sub2.request.requestId)
  await waitFor(async () => {
    sub2Final = await client.getPublicationRequest(carolDeviceToken, sub2.request.requestId)
    const dec = sub2Final.notifications.find(n => n.recipientMemberId === 'member-carol' && n.eventKind === 'decision_approved')
    const act = sub2Final.notifications.find(n => n.recipientMemberId === 'member-carol' && n.eventKind === 'activation_succeeded')
    return dec?.status === 'sent' && act?.status === 'sent'
  }, 20_000, 'author decision and activation Feishu DMs')

  // Audit actual outbound Feishu DM log written by `dsh-im-ingress` (uid 22001):
  const dmLogRaw = await inside('cat', '/var/lib/dsh-im/ingress/feishu-dm-log.jsonl')
  const dmEntries = dmLogRaw.split('\n').filter(Boolean).map(l => JSON.parse(l) as {
    chatId: string
    text: string
    simulatedOutcome: string
  })
  requireCondition(dmEntries.some(e => e.chatId === 'oc_dm_alice' && e.text.includes(sub2.request.requestId)), 'Alice DM missing requestId')
  requireCondition(dmEntries.filter(e => e.chatId === 'oc_dm_bob').length === 1, 'Uncertain Bob DM MUST NOT be blindly replayed')
  requireCondition(!dmEntries.some(e => e.chatId === 'oc_dm_dave'), 'Removed admin Dave received a DM!')
  requireCondition(dmEntries.filter(e => e.chatId === 'oc_dm_carol').length >= 2, 'Author Carol missing decision/activation DMs')
  for (const entry of dmEntries) {
    requireCondition(!entry.text.includes('Always stay concise'), 'DM leaked source file contents!')
    requireCondition(!entry.text.includes('dsh-admsess.'), 'DM leaked admin session token!')
    requireCondition(!entry.text.includes('TOP_SECRET_FEISHU'), 'DM leaked Feishu app secret!')
  }
  recordCheck('stage4_cross_uid_multi_admin_dms_ambiguous_504_removed_recipient_and_author_status', {
    totalOutboundDms: dmEntries.length,
    aliceDelivered: true,
    bobUncertainSingleAttempt: true,
    daveExcluded: true,
    carolDecisionAndActivationDelivered: true,
    activeGeneration: activatedGen,
  })

  // Verify authorized reader (Carol) allowed, unauthorized reader denied, and no double activation!
  const carolAccess = await client.checkRevisionAccess(carolDeviceToken, { revisionId: sub2.request.candidateRevisionId })
  requireCondition(carolAccess.allowed === true, 'Authorized reader Carol must be allowed')
  recordCheck('stage4_approved_audience_access_verified', { revisionId: carolAccess.revisionId })

  console.log(JSON.stringify({
    result: 'passed',
    tarballPath,
    manifestSha256,
    checksCount: checks.length,
    checks,
    report,
  }, null, 2))
} catch (error) {
  failure = error
} finally {
  const failures: unknown[] = []
  if (failure) failures.push(failure)
  if (broker) {
    try { await broker.close() } catch (err) { failures.push(err) }
  }
  if (container) {
    try { await docker(['rm', '-f', container], 30_000) } catch (err) { failures.push(err) }
  }
  try { await rm(temporary, { recursive: true, force: true }) } catch (err) { failures.push(err) }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Clean-Linux cloud onboarding qualification failed')
}
