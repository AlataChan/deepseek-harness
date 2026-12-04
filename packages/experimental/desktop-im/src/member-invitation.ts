/** Public connection details carried with an administrator-issued one-time invitation. */
import { z } from 'zod'
import { residentAdminEndpointUrlClientSchema, residentAdminSha256ClientSchema } from './cloud-publish-schema.ts'

const prefix = 'OCTOPUS-JOIN-1:'

/** The organization URL another device can use, with the trusted TLS leaf fingerprint. */
export const memberEndpointSchema = z.object({
  endpointUrl: residentAdminEndpointUrlClientSchema.refine((value) => {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    const loopback = host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.')
      || host === '0.0.0.0' || host === '[::]' || host === '[::1]' || /^\[::(?:ffff:)?(?:7f[0-9a-f]{2}:|0:0\])/.test(host)
    return url.pathname === '/' && !loopback
  }),
  serverCertSha256: residentAdminSha256ClientSchema,
  caCertPem: z.string().trim().max(32768)
    .regex(/^(?:-----BEGIN CERTIFICATE-----\s+[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----\s*)+$/).optional(),
}).strict()

/** Trusted HTTPS addressing for an invitation delivered to a member. */
export type MemberEndpoint = z.infer<typeof memberEndpointSchema>

const portableSchema = memberEndpointSchema.extend({ inviteCode: z.string().trim().min(4).max(256) })

/**
 * Encode a verified member endpoint and its single-use code for trusted delivery.
 * @param data - Verified TLS destination and invitation.
 * @returns One line suitable for a clipboard or message.
 */
export function encodeMemberInvitation(data: z.input<typeof portableSchema>): string {
  return prefix + JSON.stringify(portableSchema.parse(data))
}

/**
 * Recognize a self-contained invitation while preserving manually supplied invitation codes.
 * @param text - Pasted invitation or manual code.
 * @returns Verified syntax, an invalid portable invitation marker, or null for manual entry.
 */
export function decodeMemberInvitation(text: string): z.infer<typeof portableSchema> | 'invalid' | null {
  const value = text.trim()
  if (!value.startsWith(prefix)) return null
  if (value.length > 65536) return 'invalid'
  let data: unknown
  try { data = JSON.parse(value.slice(prefix.length)) } catch (error) {
    if (error instanceof SyntaxError) return 'invalid'
    throw error
  }
  const parsed = portableSchema.safeParse(data)
  return parsed.success ? parsed.data : 'invalid'
}
