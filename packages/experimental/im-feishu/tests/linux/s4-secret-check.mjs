/** Compare process environments with root-owned env files. The report names no values. */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const tenantPid = process.argv[2]
const ingressPid = process.argv[3]
if (!/^\d+$/.test(tenantPid ?? '') || !/^\d+$/.test(ingressPid ?? '')) throw new Error('secret check requires two pids')

function systemdValue(raw) {
  let value = ''
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] !== '\\' || index + 1 === raw.length) {
      value += raw[index]
      continue
    }
    index += 1
    const escaped = raw[index]
    if (escaped === 'n') value += '\n'
    else if (escaped === 't') value += '\t'
    else value += escaped
  }
  return value
}

function entries(path) {
  const found = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    // systemd removes one backslash layer before the process sees the value.
    found.push(`${trimmed.slice(0, eq)}=${systemdValue(trimmed.slice(eq + 1))}`)
  }
  if (found.length === 0) throw new Error(`env file has no assignments: ${path}`)
  return found
}

function environ(pid) {
  return readFileSync(`/proc/${pid}/environ`).toString().split('\0')
}

function owns(pid, expected) {
  const values = environ(pid)
  return expected.every(entry => values.includes(entry))
}

function sees(pid, foreign) {
  const values = environ(pid)
  return foreign.some(entry => values.includes(entry))
}

const model = entries('/etc/dsh-im/tenant-a-model.env')
const ingress = entries('/etc/dsh-im/ingress.env')
const journalRun = spawnSync('journalctl', ['--no-pager', '-u', 'dsh-im-a-stage1.service', '-u', 'dsh-im-ingress.service'], { encoding: 'utf8' })
if (journalRun.error) throw journalRun.error
const journal = `${journalRun.stdout ?? ''}${journalRun.stderr ?? ''}`
const leaked = [...model, ...ingress].some(entry => journal.includes(entry.slice(entry.indexOf('=') + 1)))
const report = [
  `tenant-own=${owns(tenantPid, model) ? 'yes' : 'no'}`,
  `tenant-other=${sees(tenantPid, ingress) ? 'yes' : 'no'}`,
  `ingress-own=${owns(ingressPid, ingress) ? 'yes' : 'no'}`,
  `ingress-other=${sees(ingressPid, model) ? 'yes' : 'no'}`,
  `journal=${leaked ? 'hit' : 'clean'}`,
]
process.stdout.write(`${report.join(' ')}\n`)
