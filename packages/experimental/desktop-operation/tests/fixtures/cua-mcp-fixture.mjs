/**
 * Mock standalone `cua-driver` MCP stdio server for unit, lifecycle, and Loader composition tests.
 * Behavior is controlled via `CUA_MOCK_MODE` env var and optional `CUA_MOCK_LOG` NDJSON file.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'

const mode = process.env.CUA_MOCK_MODE ?? 'ready'
const logFile = process.env.CUA_MOCK_LOG ?? ''

function record(event, detail = {}) {
  if (!logFile) return
  mkdirSync(dirname(logFile), { recursive: true })
  appendFileSync(logFile, `${JSON.stringify({ event, pid: process.pid, argv: process.argv.slice(2), ...detail })}\n`)
}

record('spawn', {
  hasAgentDesktopEnv: Object.keys(process.env).some(key => key.startsWith('AGENT_DESKTOP_')),
  cuaHome: process.env.CUA_DRIVER_RS_HOME ?? '',
  telemetryEnabled: process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED ?? '',
})

if (mode === 'hang') {
  setInterval(() => {}, 10_000)
} else if (mode === 'exit-immediately') {
  process.exit(1)
} else {
  const rl = createInterface({ input: process.stdin })
  rl.once('close', () => {
    record('stdin-close')
    if (mode !== 'ignore-eof') process.exit(0)
  })
  if (mode === 'ignore-eof') {
    setInterval(() => {}, 10_000)
  }

  rl.on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id === undefined) {
      if (msg.method === 'notifications/cancelled') {
        record('cancelled', { params: msg.params })
      }
      return
    }

    if (msg.method === 'server/discover') {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Method not found' },
      })}\n`)
      return
    }

    if (msg.method === 'initialize') {
      if (mode === 'corrupt') {
        process.stdout.write('not-json\n[]\n{"jsonrpc":"2.0","method":"notifications/ready"}\n')
      }
      if (mode === 'init-error') {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'init failed' },
        })}\n`)
        return
      }
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'cua-driver', version: '0.28.0' },
        },
      })}\n`)
      return
    }

    if (msg.method === 'tools/list') {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'check_permissions',
              description: 'Check OS desktop permissions without prompting when prompt is false.',
              inputSchema: {
                type: 'object',
                properties: { prompt: { type: 'boolean' } },
                additionalProperties: false,
              },
            },
            {
              name: 'get_window_state',
              description: 'Inspect structured accessibility tree and element tokens of a window.',
              inputSchema: {
                type: 'object',
                properties: { window_id: { type: 'integer' } },
                required: ['window_id'],
                additionalProperties: false,
              },
            },
            {
              name: 'click_element',
              description: 'Click an accessibility element token in the target window.',
              inputSchema: {
                type: 'object',
                properties: { element_token: { type: 'string' } },
                required: ['element_token'],
                additionalProperties: false,
              },
            },
            {
              name: 'verify_state',
              description: 'Verify post-action accessibility state.',
              inputSchema: {
                type: 'object',
                properties: { window_id: { type: 'integer' }, expected_text: { type: 'string' } },
                required: ['window_id'],
                additionalProperties: false,
              },
            },
            {
              name: 'slow_op',
              description: 'Wait until cancelled.',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            },
            {
              name: 'crash_now',
              description: 'Simulate abrupt native driver crash.',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            },
          ],
        },
      })}\n`)
      return
    }

    if (msg.method === 'tools/call') {
      const toolName = msg.params?.name
      const toolArgs = msg.params?.arguments ?? {}
      record('call', { name: toolName, arguments: toolArgs })

      if (toolName === 'check_permissions') {
        if (mode === 'perm-rpc-error') {
          process.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: 'probe error' },
          })}\n`)
          return
        }
        const payload = mode === 'denied'
          ? { accessibility: true, screen_recording: false, input_simulation: true }
          : { accessibility: true, screen_recording: true, input_simulation: true }
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        })}\n`)
        return
      }

      if (toolName === 'get_window_state') {
        const state = {
          window_id: toolArgs.window_id,
          title: 'Octopus Benignant Window',
          focused: false,
          elements: [{ element_token: 'tok_apply', role: 'button', label: 'Apply' }],
        }
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(state) }],
            structuredContent: state,
          },
        })}\n`)
        return
      }

      if (toolName === 'click_element') {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, element_token: toolArgs.element_token }) }],
          },
        })}\n`)
        return
      }

      if (toolName === 'verify_state') {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ verified: true, window_id: toolArgs.window_id }) }],
          },
        })}\n`)
        return
      }

      if (toolName === 'slow_op') {
        return
      }

      if (toolName === 'crash_now') {
        process.exit(137)
      }
    }
  })
}
