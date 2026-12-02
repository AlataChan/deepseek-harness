/** Deterministic stdio fixture modeling standalone `cua-driver mcp` without touching the host desktop. */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const root = process.argv[2]
mkdirSync(root, { recursive: true })
const record = (event, data = {}) => appendFileSync(join(root, 'driver.ndjson'), `${JSON.stringify({ event, ...data })}\n`)
record('start')
process.once('exit', () => record('exit'))

const tools = [
  {
    name: 'check_permissions',
    description: 'Check OS desktop permissions without prompting when prompt is false.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'boolean', description: 'Pass false to avoid triggering OS permission prompts.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_windows',
    description: 'List visible desktop windows with window_id, app, title, and bounds.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_window_state',
    description: 'Inspect structured accessibility tree and element_token handles for a window without activating it.',
    inputSchema: {
      type: 'object',
      properties: {
        window_id: { type: 'integer', minimum: 1 },
      },
      required: ['window_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'click_element',
    description: 'Click an accessibility element_token inside its owning window without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        element_token: { type: 'string', minLength: 1 },
      },
      required: ['element_token'],
      additionalProperties: false,
    },
  },
  {
    name: 'verify_state',
    description: 'Verify post-action accessibility state on a window.',
    inputSchema: {
      type: 'object',
      properties: {
        window_id: { type: 'integer', minimum: 1 },
        expected_text: { type: 'string' },
      },
      required: ['window_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'window_screenshot',
    description: 'Capture a single window image when the model supports image input.',
    inputSchema: {
      type: 'object',
      properties: {
        window_id: { type: 'integer', minimum: 1 },
      },
      required: ['window_id'],
      additionalProperties: false,
    },
  },
]

const lines = createInterface({ input: process.stdin })
lines.once('close', () => process.exit(0))
lines.on('line', (line) => {
  const request = JSON.parse(line)
  if (request.id === undefined) return
  let result
  switch (request.method) {
    case 'server/discover':
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } })}\n`)
      return
    case 'initialize':
      result = {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'cua-driver', version: '0.28.0' },
      }
      break
    case 'tools/list':
      result = { tools }
      break
    case 'tools/call': {
      const { name, arguments: args = {} } = request.params
      record('call', { name, arguments: args })
      if (name === 'check_permissions') {
        const perms = { accessibility: true, screen_recording: true, input_simulation: true }
        result = { content: [{ type: 'text', text: JSON.stringify(perms) }], structuredContent: perms }
      } else if (name === 'get_window_state') {
        const win = {
          window_id: args.window_id,
          title: 'Octopus Settings Fixture',
          focused: false,
          elements: [
            { element_token: 'tok_apply_101', role: 'button', label: 'Apply' },
            { element_token: 'tok_status_101', role: 'static_text', label: 'Pending' },
          ],
        }
        result = { content: [{ type: 'text', text: JSON.stringify(win) }], structuredContent: win }
      } else if (name === 'click_element') {
        const ack = { ok: true, element_token: args.element_token, focused_changed: false }
        result = { content: [{ type: 'text', text: JSON.stringify(ack) }], structuredContent: ack }
      } else if (name === 'verify_state') {
        const verified = { verified: true, window_id: args.window_id, matched_text: args.expected_text ?? 'Saved' }
        result = { content: [{ type: 'text', text: JSON.stringify(verified) }], structuredContent: verified }
      } else {
        result = { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
      }
      break
    }
    default:
      throw new Error(`Unexpected fixture method ${request.method}`)
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
})
