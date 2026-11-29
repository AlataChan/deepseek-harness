/** Summarize one captured model request. The report contains no prompt text and no env values. */
import { readFileSync } from 'node:fs'

function values(path) {
  const found = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq > 0) found.push(trimmed.slice(eq + 1))
  }
  return found
}

const request = JSON.parse(readFileSync('/srv/a/state/model-request.json', 'utf8'))
const raw = JSON.stringify(request)
const names = Array.isArray(request.tools) ? request.tools.map(tool => tool.name).sort() : []
const expected = ['ask_user_question', 'edit', 'read', 'write']
const parameters = new Map((request.tools ?? []).map(tool => [tool.name, JSON.stringify(tool.parameters ?? {})]))
const params = parameters.get('read')?.includes('file_path') === true
  && parameters.get('write')?.includes('file_path') === true
  && parameters.get('edit')?.includes('file_path') === true
  && parameters.get('ask_user_question')?.includes('questions') === true
const system = typeof request.system === 'string' ? request.system : ''
const user = typeof request.user === 'string' ? request.user : ''
const secrets = [...values('/etc/dsh-im/tenant-a-model.env'), ...values('/etc/dsh-im/ingress.env')].some(value => value !== '' && raw.includes(value))
const report = [
  `names=${names.join(',')}`,
  `names-ok=${names.join(',') === expected.join(',') ? 'yes' : 'no'}`,
  `params=${params ? 'yes' : 'no'}`,
  `assistant=${system.includes('Assistant A') ? 'yes' : 'no'}`,
  `phrase=${system.includes('one free-text question') ? 'yes' : 'no'}`,
  `root=${user.includes('Snapshot root:') ? 'yes' : 'no'}`,
  `draft=${user.includes('Private draft:') ? 'yes' : 'no'}`,
  `route=${request.provider === 'deepseek-official' && request.model === 'deepseek-flash' ? 'yes' : 'no'}`,
  `secrets=${secrets ? 'hit' : 'no'}`,
]
process.stdout.write(`${report.join(' ')}\n`)
