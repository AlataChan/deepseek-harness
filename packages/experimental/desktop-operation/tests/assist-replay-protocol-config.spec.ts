import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  canonicalizeAndValidateEndpoint,
  computeCanonicalRouteDigest,
  DEFAULT_ASSIST_POLICY_CONFIG,
  deriveVerifiedRoute,
  intersectAssistPolicyWithSealedCeiling,
  loadSealedAssistPolicy,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from '../src/assist-config.ts'
import {
  ASSIST_FRAME_HEADER_SIZE,
  ASSIST_FRAME_TYPE_HEARTBEAT,
  ASSIST_FRAME_TYPE_JSON,
  ASSIST_FRAME_TYPE_SHUTDOWN,
  ASSIST_MAX_FRAME_PAYLOAD_BYTES,
  ASSIST_PROTOCOL_VERSION,
  ASSIST_READY_FRAME_SIZE,
  computeChannelAuthDigest,
  decodeMessageHeader,
  decodeReadyFrame,
  encodeMessageFrame,
  encodeReadyFrame,
  MonotonicChannelSequencer,
  scrubSecretBuffer,
} from '../src/assist-protocol.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-proto-cfg-'))
  dirs.push(dir)
  return dir
}

describe('assist-protocol framing, validation, monotonic sequencing, and secret scrubbing', () => {
  it('validates READY frames and rejects short length, bad magic, incompatible version, bad seq, and nonzero flags', () => {
    const valid = encodeReadyFrame()
    expect(valid.length).toBe(ASSIST_READY_FRAME_SIZE)
    expect(decodeReadyFrame(valid)).toEqual({
      protocolVersion: ASSIST_PROTOCOL_VERSION,
      seq: 1n,
      flags: 0,
    })

    expect(() => decodeReadyFrame(Buffer.alloc(ASSIST_READY_FRAME_SIZE - 1))).toThrow(/invalid READY frame length/)

    const badMagic = Buffer.from(valid)
    badMagic.write('XXXX', 0, 'ascii')
    expect(() => decodeReadyFrame(badMagic)).toThrow(/invalid READY frame magic/)

    expect(() => decodeReadyFrame(encodeReadyFrame(2, 1n, 0))).toThrow(/incompatible READY protocol version/)
    expect(() => decodeReadyFrame(encodeReadyFrame(1, 2n, 0))).toThrow(/unexpected READY sequence/)
    expect(() => decodeReadyFrame(encodeReadyFrame(1, 1n, 1))).toThrow(/unexpected READY flags/)
  })

  it('validates message frame encoding and header decoding including oversized payloads, bad magic, bad seq, and invalid types', () => {
    expect(() => encodeMessageFrame(0n, ASSIST_FRAME_TYPE_JSON, Buffer.alloc(0))).toThrow(/sequence must be >= 1/)
    expect(() => encodeMessageFrame(1n, 99, Buffer.alloc(0))).toThrow(/unsupported frame type/)
    expect(() => encodeMessageFrame(1n, ASSIST_FRAME_TYPE_JSON, Buffer.alloc(ASSIST_MAX_FRAME_PAYLOAD_BYTES + 1)))
      .toThrow(/exceeds limit/)

    const validFrame = encodeMessageFrame(1n, ASSIST_FRAME_TYPE_HEARTBEAT, Buffer.from('ping'))
    const header = validFrame.subarray(0, ASSIST_FRAME_HEADER_SIZE)
    expect(decodeMessageHeader(header, 1n)).toEqual({
      seq: 1n,
      frameType: ASSIST_FRAME_TYPE_HEARTBEAT,
      payloadLength: 4,
    })

    expect(() => decodeMessageHeader(Buffer.alloc(ASSIST_FRAME_HEADER_SIZE - 1), 1n)).toThrow(/short frame header/)

    const badMagic = Buffer.from(header)
    badMagic.write('NOPE', 0, 'ascii')
    expect(() => decodeMessageHeader(badMagic, 1n)).toThrow(/invalid frame magic/)

    expect(() => decodeMessageHeader(header, 2n)).toThrow(/sequence mismatch/)

    const badType = Buffer.from(header)
    badType.writeUInt16BE(77, 12)
    expect(() => decodeMessageHeader(badType, 1n)).toThrow(/unsupported frame type/)

    const oversized = Buffer.from(header)
    oversized.writeUInt32BE(ASSIST_MAX_FRAME_PAYLOAD_BYTES + 1, 14)
    expect(() => decodeMessageHeader(oversized, 1n)).toThrow(/exceeds limit/)
  })

  it('tracks bidirectional monotonic sequences and scrubs secret buffers in place', () => {
    const workerSeq = new MonotonicChannelSequencer(2n, 1n)
    const helperSeq = new MonotonicChannelSequencer(1n, 2n)

    const workerOut = workerSeq.encodeNext(ASSIST_FRAME_TYPE_JSON, Buffer.from('{}'))
    expect(helperSeq.acceptHeader(workerOut.subarray(0, ASSIST_FRAME_HEADER_SIZE))).toMatchObject({
      seq: 2n,
      frameType: ASSIST_FRAME_TYPE_JSON,
    })
    /* Replay of same frame rejected immediately. */
    expect(() => helperSeq.acceptHeader(workerOut.subarray(0, ASSIST_FRAME_HEADER_SIZE))).toThrow(/sequence mismatch/)

    const helperOut = helperSeq.encodeNext(ASSIST_FRAME_TYPE_SHUTDOWN, Buffer.alloc(0))
    expect(workerSeq.acceptHeader(helperOut.subarray(0, ASSIST_FRAME_HEADER_SIZE))).toMatchObject({
      seq: 1n,
      frameType: ASSIST_FRAME_TYPE_SHUTDOWN,
    })

    const secret = Buffer.from('0123456789abcdef0123456789abcdef')
    const digest = computeChannelAuthDigest(secret)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    scrubSecretBuffer(secret)
    expect(secret.every(byte => byte === 0)).toBe(true)
  })
})

describe('assist-config transport rules, policy validation, sealed manifest loading, and ceiling intersection', () => {
  it('enforces endpoint URL canonicalization and transport restrictions', () => {
    expect(() => canonicalizeAndValidateEndpoint('not a url', false)).toThrow(/invalid endpoint URL/)
    expect(() => canonicalizeAndValidateEndpoint('https://user:pass@api.deepseek.com/v1/messages', false))
      .toThrow(/must not embed credentials/)
    expect(() => canonicalizeAndValidateEndpoint('https://api.deepseek.com/v1/messages#frag', false))
      .toThrow(/must not include a fragment/)
    expect(() => canonicalizeAndValidateEndpoint('ftp://api.deepseek.com/v1/messages', false))
      .toThrow(/unsupported endpoint protocol/)
    expect(() => canonicalizeAndValidateEndpoint('http://api.deepseek.com/v1/messages', true))
      .toThrow(/plaintext http:\/\/ is forbidden/)
    expect(() => canonicalizeAndValidateEndpoint('http://127.0.0.1:8080/v1/messages', false))
      .toThrow(/allowLoopbackHttp/)

    expect(canonicalizeAndValidateEndpoint('https://api.deepseek.com/anthropic/v1/messages///', false)).toEqual({
      canonicalUrl: 'https://api.deepseek.com/anthropic/v1/messages',
      isLoopbackHttp: false,
    })
    expect(canonicalizeAndValidateEndpoint('http://localhost:8080/v1/messages/', true)).toEqual({
      canonicalUrl: 'http://localhost:8080/v1/messages',
      isLoopbackHttp: true,
    })

    const d1 = computeCanonicalRouteDigest({
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      canonicalEndpointUrl: 'https://api.deepseek.com/one/v1/messages',
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
    })
    const d2 = computeCanonicalRouteDigest({
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      canonicalEndpointUrl: 'https://api.deepseek.com/two/v1/messages',
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
    })
    expect(d1).not.toBe(d2)
  })

  it('rejects invalid policy types, allowlist fields, route catalogs, and untrusted selector escalations', () => {
    /* Non-boolean flag rejection. */
    const badBoolPartial: Partial<DesktopAssistPolicyConfig> = JSON.parse('{"guideEnabled":"yes"}') as Partial<DesktopAssistPolicyConfig>
    expect(() => resolveAssistPolicyConfig(badBoolPartial)).toThrow(/must be booleans/)

    /* Non-positive integer and timing-budget ceiling rejections. */
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 0 })).toThrow(/positive integer/)
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 3001 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHeartbeatMs: 1001, helperHeartbeatMissLimit: 3 })).toThrow(/revocation ceiling/)
    expect(() => resolveAssistPolicyConfig({ helperHandshakeTimeoutMs: 3000, helperShutdownGraceMs: 1501 }))
      .toThrow(/combined shutdown ceiling/)
    expect(() => resolveAssistPolicyConfig({
      helperHeartbeatMs: 1000,
      helperHeartbeatMissLimit: 3,
      helperShutdownGraceMs: 1501,
    })).toThrow(/combined shutdown ceiling/)

    /* Mode dependency rejections. */
    expect(() => resolveAssistPolicyConfig({ guideEnabled: false, editEnabled: true })).toThrow(/editEnabled requires guideEnabled/)
    expect(() => resolveAssistPolicyConfig({ guideEnabled: true, editEnabled: true, editAllowlist: [] })).toThrow(/non-empty editAllowlist/)
    expect(() => resolveAssistPolicyConfig({ guideEnabled: false, imageAssistEnabled: true }))
      .toThrow(/imageAssistEnabled requires guideEnabled/)

    /* Empty allowlist metadata rejection. */
    expect(() => resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      editAllowlist: [{
        bundleId: '  ',
        signingTeam: 'adhoc',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
      }],
    })).toThrow(/non-empty bundleId/)

    /* Empty approvedRoutes rejection. */
    expect(() => resolveAssistPolicyConfig({ approvedRoutes: [] })).toThrow(/at least one admitted route/)

    /* Unapproved provider/model, adapter, and empty credentialRef rejections. */
    expect(() => resolveAssistPolicyConfig({
      approvedRoutes: [{
        providerId: 'other-provider',
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      }],
    })).toThrow(/admits only/)

    expect(() => resolveAssistPolicyConfig({
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
        adapterId: 'other-adapter',
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      }],
    })).toThrow(/admits only adapter/)

    expect(() => resolveAssistPolicyConfig({
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'https://api.deepseek.com/anthropic/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: '   ',
      }],
    })).toThrow(/non-empty credentialRef/)

    /* Untrusted selector escalations. */
    const basePolicy = resolveAssistPolicyConfig()
    expect(() => deriveVerifiedRoute(basePolicy, { baseURL: 'https://evil.example/v1' })).toThrow(/must not override baseURL/)
    expect(() => deriveVerifiedRoute(basePolicy, { providerId: 'custom-provider' })).toThrow(/rejected unapproved route/)
    expect(() => deriveVerifiedRoute(basePolicy, { editAllowlist: [] })).toThrow(/must not supply or expand editAllowlist/)
    expect(() => deriveVerifiedRoute(basePolicy, { guideEnabled: true })).toThrow(/cannot enable guideEnabled/)
    expect(() => deriveVerifiedRoute(basePolicy, { editEnabled: true })).toThrow(/cannot enable editEnabled/)
    expect(() => deriveVerifiedRoute(basePolicy, { imageAssistEnabled: true })).toThrow(/cannot enable imageAssistEnabled/)

    /* Narrowed-out catalog entry. */
    const emptyCatalogPolicy: DesktopAssistPolicyConfig = { ...basePolicy, approvedRoutes: [] }
    expect(() => deriveVerifiedRoute(emptyCatalogPolicy, {})).toThrow(/narrowed out by sealed catalog/)
  })

  it('loads sealed manifests fail-closed and intersects requested preferences strictly within the sealed ceiling', async () => {
    const dir = await makeTempDir()

    expect(loadSealedAssistPolicy()).toEqual(DEFAULT_ASSIST_POLICY_CONFIG)
    expect(loadSealedAssistPolicy('   ')).toEqual(DEFAULT_ASSIST_POLICY_CONFIG)
    expect(loadSealedAssistPolicy(join(dir, 'missing.json'))).toEqual(DEFAULT_ASSIST_POLICY_CONFIG)

    const arrayManifest = join(dir, 'array.json')
    await writeFile(arrayManifest, '[]')
    expect(loadSealedAssistPolicy(arrayManifest)).toEqual(DEFAULT_ASSIST_POLICY_CONFIG)

    const missingKeyManifest = join(dir, 'no-key.json')
    await writeFile(missingKeyManifest, JSON.stringify({ sealedPolicy: 'bad' }))
    expect(loadSealedAssistPolicy(missingKeyManifest)).toEqual(DEFAULT_ASSIST_POLICY_CONFIG)

    const validManifest = join(dir, 'manifest.json')
    await writeFile(validManifest, JSON.stringify({
      sealedPolicy: {
        guideEnabled: true,
        editEnabled: true,
        imageAssistEnabled: true,
        editAllowlist: [{
          bundleId: 'dev.octopus.fixture',
          signingTeam: 'adhoc',
          minVersion: '1.0',
          maxVersion: '2.0',
          controlRole: 'AXTextField',
          controlIdentifier: 'dept',
        }],
        approvedRoutes: [{
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: 'http://127.0.0.1:9001/anthropic/v1/messages',
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
          allowLoopbackHttp: true,
        }],
      },
    }))
    const sealed = loadSealedAssistPolicy(validManifest)
    expect(sealed.guideEnabled).toBe(true)
    expect(sealed.editEnabled).toBe(true)

    /* Intersect with valid + invalid requested routes, invalid timer values, and larger inputQuietMs. */
    const intersected = intersectAssistPolicyWithSealedCeiling(sealed, {
      guideEnabled: true,
      editEnabled: true,
      imageAssistEnabled: false,
      editAllowlist: sealed.editAllowlist,
      approvedRoutes: [
        {
          providerId: ASSIST_APPROVED_PROVIDER_ID,
          modelId: ASSIST_APPROVED_MODEL_ID,
          endpointUrl: 'not-a-valid-url',
          adapterId: ASSIST_APPROVED_ADAPTER_ID,
          credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        },
        sealed.approvedRoutes[0]!,
      ],
      confirmationTimeoutMs: 0,
      launchTicketTtlMs: 5_000,
      inputQuietMs: 900,
    })
    expect(intersected.imageAssistEnabled).toBe(false)
    expect(intersected.confirmationTimeoutMs).toBe(sealed.confirmationTimeoutMs)
    expect(intersected.launchTicketTtlMs).toBe(5_000)
    expect(intersected.inputQuietMs).toBe(900)
    expect(intersected.approvedRoutes).toHaveLength(1)

    /* Default intersection without overrides preserves sealed allowlist (including entries without controlIdentifier) and routes. */
    const noIdSealed = resolveAssistPolicyConfig({
      guideEnabled: true,
      editEnabled: true,
      editAllowlist: [{
        bundleId: 'dev.octopus.fixture',
        signingTeam: 'adhoc',
        minVersion: '1.0',
        maxVersion: '2.0',
        controlRole: 'AXTextField',
      }],
    })
    const defaultIntersect = intersectAssistPolicyWithSealedCeiling(noIdSealed)
    expect(defaultIntersect.editAllowlist).toEqual(noIdSealed.editAllowlist)
    expect(defaultIntersect.approvedRoutes).toEqual(noIdSealed.approvedRoutes)

    /* Non-matching requested routes fall back to sealed routes; empty allowlist disables edit. */
    const fallbackRoutes = intersectAssistPolicyWithSealedCeiling(sealed, {
      editAllowlist: [],
      approvedRoutes: [{
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: 'https://other.example/v1/messages',
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      }],
    })
    expect(fallbackRoutes.editEnabled).toBe(false)
    expect(fallbackRoutes.approvedRoutes).toEqual(sealed.approvedRoutes)
  })
})
