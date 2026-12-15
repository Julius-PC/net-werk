// A fake `claude` on PATH for runner tests: it reads the prompt the runner gives it, does the
// agent's part (a note, a commit with its tests, a verdict) and prints stream-json like the real
// CLI. It logs each call: which agent, which task, its arguments and what its prompt pointed at.
// This runs the code the simulated demo skips: spawning claude, the arguments, reading the result.

import { after } from 'node:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env as gitEnv } from './kit-repo.mjs'

const FAKE = `#!/usr/bin/env node
const { appendFileSync, writeFileSync, mkdirSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
const prompt = args[args.indexOf('-p') + 1] ?? ''
const role = [['builder', /You are the builder/], ['security-reviewer', /You are the security reviewer/], ['reviewer', /You are the reviewer/],
  ['researcher', /You are the researcher/], ['designer', /You are the designer/], ['spec-reviewer', /You check one feature against its spec/]]
  .find(([, re]) => re.test(prompt))?.[0] ?? 'unknown'
const task = (prompt.match(/Task \\x60([a-z0-9-]+)\\x60/) ?? [])[1]
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
  role, task, args: args.filter((a) => a !== prompt),
  checks: (prompt.match(/The checks step's result, run once on this branch: (\\S+)\\./) ?? [])[1] ?? null,
  notes: [...prompt.matchAll(/The feature's (\\w+) note, written once/g)].map((m) => m[1]),
  unreviewed: [...prompt.matchAll(/\\x60([a-z0-9-]+)\\x60 \\(no reviewer of its own\\)/g)].map((m) => m[1]),
}) + '\\n')
// Like the real CLI, it may write outside its working folder only into a folder given by --add-dir.
const added = args.flatMap((a, i) => (args[i - 1] === '--add-dir' ? [a] : []))
let text = 'done'
if (role === 'researcher' || role === 'designer') {
  const p = (prompt.match(/Write your note to: (\\S+)/) ?? [])[1]
  if (!added.some((d) => p.startsWith(d + '/'))) throw new Error('write denied: ' + p)
  writeFileSync(p, role === 'designer' ? 'design: two columns' : 'research: use the platform API')
}
if (role === 'builder') {
  const dir = (process.env.FAKE_SENSITIVE ?? '').split(',').includes(task) ? 'src/auth' : 'src'
  mkdirSync(dir, { recursive: true })
  mkdirSync('test', { recursive: true })
  writeFileSync(dir + '/' + task + '.mjs', 'export const built = 1\\n')
  writeFileSync('test/' + task + '.test.mjs', "import { test } from 'node:test'\\nimport { built } from '../" + dir + "/" + task + ".mjs'\\ntest('" + task + " is built', () => { if (built !== 1) throw new Error('no') })\\n")
  execFileSync('git', ['add', 'src', 'test'])
  execFileSync('git', ['commit', '-qm', 'build(' + task + '): fake'])
}
if (role === 'reviewer' || role === 'security-reviewer') text = '\\x60\\x60\\x60json\\n{"verdict": "pass", "sensitive": false, "findings": []}\\n\\x60\\x60\\x60'
if (role === 'spec-reviewer') text = '\\x60\\x60\\x60json\\n{"converged": true, "checked": 1, "gaps": []}\\n\\x60\\x60\\x60'
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo working' } }] } }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: text, total_cost_usd: 0.01, num_turns: 2 }))
`

const dirs = []
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** Install the fake: `env` puts it first on PATH; `calls()` reads what it was asked to do. */
export function fakeClaude({ sensitive = [] } = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'net-werk-fake-claude-'))
  dirs.push(bin)
  writeFileSync(join(bin, 'claude'), FAKE)
  chmodSync(join(bin, 'claude'), 0o755)
  const log = join(bin, 'calls.jsonl')
  writeFileSync(log, '')
  return {
    env: { ...gitEnv, PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_LOG: log, FAKE_SENSITIVE: sensitive.join(',') },
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  }
}
