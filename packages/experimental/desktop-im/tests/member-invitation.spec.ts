import { describe, expect, it } from 'vitest'
import { decodeMemberInvitation, encodeMemberInvitation, memberEndpointSchema } from '../src/member-invitation.ts'

describe('portable organization invitations', () => {
  const details = { endpointUrl: 'https://octopus.internal.example', serverCertSha256: 'ab'.repeat(32), inviteCode: 'test-invitation' }

  it('round-trips an organization network address and distinguishes older manual codes', () => {
    expect(decodeMemberInvitation(encodeMemberInvitation(details))).toEqual(details)
    expect(decodeMemberInvitation('old-invitation')).toBeNull()
    expect(decodeMemberInvitation('OCTOPUS-JOIN-1:{')).toBe('invalid')
  })

  it('requires a clean HTTPS member address and excludes local or unspecified destinations', () => {
    for (const address of ['https://127.0.0.1', 'https://0x7f000001', 'https://localhost.', 'https://member.localhost',
      'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://0.0.0.0', 'https://[::]', 'http://example.org',
      'https://name:pass@example.org', 'https://example.org/?key=value', 'https://example.org/path', 'broken']) {
      const result = memberEndpointSchema.safeParse({ endpointUrl: address, serverCertSha256: details.serverCertSha256 })
      expect(result.success, address).toBe(false)
    }
    expect(() => encodeMemberInvitation({ ...details,
      caCertPem: '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----' })).toThrow()
  })
})
