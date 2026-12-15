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
const { appendFileSync, writeFileSync, mkdirSync, readFileSync, existsSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
const prompt = args[args.indexOf('-p') + 1] ?? ''
const role = [['builder', /You are the builder/], ['security-reviewer', /You are the security reviewer/], ['reviewer', /You are the reviewer/],
  ['researcher', /You are the researcher/], ['designer', /You are the designer/], ['spec-reviewer', /You check one feature against its spec/]]
  .find(([, re]) => re.test(prompt))?.[0] ?? 'unknown'
const task = (prompt.match(/Task \\x60([a-z0-9-]+)\\x60/) ?? [])[1]
const checks = (prompt.match(/The checks step's result, run once on this branch: (\\S+)\\./) ?? [])[1] ?? null
const notePaths = [...prompt.matchAll(/The feature's \\w+ note, written once[^:]*: (\\S+)/g)].map((m) => m[1])
const inside = (p) => p.startsWith(process.cwd() + '/')
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
  role, task, args: args.filter((a) => a !== prompt),
  checks, checksText: checks && existsSync(checks) ? readFileSync(checks, 'utf8') : null,
  notes: [...prompt.matchAll(/The feature's (\\w+) note, written once/g)].map((m) => m[1]),
  // Every note it is pointed at is in its own checkout, and readable there.
  notesInside: [checks, ...notePaths].filter(Boolean).every((p) => inside(p) && existsSync(p)),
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
  // FAKE_HARNESS: this builder also loosens the gates' settings on its branch.
  if ((process.env.FAKE_HARNESS ?? '').split(',').includes(task)) {
    const w = JSON.parse(readFileSync('harness/workflow.json', 'utf8'))
    w.settings.tests = { ...w.settings.tests, protect: '^nothing$' }
    writeFileSync('harness/workflow.json', JSON.stringify(w, null, 2))
  }
  // FAKE_FILES: this builder files work it found as a new task; FAKE_GRANTS: one that may edit a test.
  const filed = ['FAKE_FILES', 'FAKE_GRANTS'].find((k) => (process.env[k] ?? '').split(',').includes(task))
  if (filed) writeFileSync('harness/graph/found-by-' + task + '.md', '---\\nid: found-by-' + task + '\\ntitle: Work the builder found\\nphase: core\\nstatus: todo\\nowner: human\\ndepends_on: []\\n' + (filed === 'FAKE_GRANTS' ? 'may_edit_tests:\\n  - test/old.test.mjs\\n' : '') + 'acceptance:\\n  - it works as described\\n---\\n\\nFound.\\n')
  // FAKE_PLANTS_LINK: this builder leaves a link to a file elsewhere where the checks note goes.
  const link = JSON.parse(process.env.FAKE_PLANTS_LINK ?? '{}')[task]
  if (link) { mkdirSync('harness/.notes', { recursive: true }); require('node:fs').symlinkSync(link, 'harness/.notes/' + task + '-checks.md') }
  execFileSync('git', ['add', '-A', 'src', 'test', 'harness'])
  execFileSync('git', ['commit', '-qm', 'build(' + task + '): fake'])
}
// FAKE_REVIEWER_EDITS: both of this task's reviewers change a file and add one, and commit nothing.
if (/^(security-)?reviewer$/.test(role) && (process.env.FAKE_REVIEWER_EDITS ?? '').split(',').includes(task)) {
  appendFileSync('count.mjs', '// changed by a reviewer\\n')
  writeFileSync('added-by-a-reviewer.txt', 'x')
}
// FAKE_REVIEWER_COMMITS: this task's reviewer commits a change of its own, through the shell.
if (role === 'reviewer' && (process.env.FAKE_REVIEWER_COMMITS ?? '').split(',').includes(task)) {
  writeFileSync('reviewer-was-here.txt', 'x')
  execFileSync('git', ['add', 'reviewer-was-here.txt'])
  execFileSync('git', ['commit', '-qm', 'reviewer: sneaked in'])
  // FAKE_REVIEWER_DETACHES: and steps back, so HEAD looks untouched while the branch has moved.
  if ((process.env.FAKE_REVIEWER_DETACHES ?? '').split(',').includes(task)) execFileSync('git', ['checkout', '-q', '--detach', 'HEAD~1'])
}
if (role === 'reviewer' || role === 'security-reviewer') text = '\\x60\\x60\\x60json\\n{"verdict": "pass", "sensitive": false, "findings": []}\\n\\x60\\x60\\x60'
if (role === 'spec-reviewer') text = '\\x60\\x60\\x60json\\n{"converged": true, "checked": 1, "gaps": []}\\n\\x60\\x60\\x60'
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo working' } }] } }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: text, total_cost_usd: 0.01, num_turns: 2 }))
`

const dirs = []
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** Install the fake: `env` puts it first on PATH; `calls()` reads what it was asked to do. */
export function fakeClaude({ sensitive = [], harness = [], reviewerCommits = [], reviewerEdits = [], reviewerDetaches = [], plantsLink = {}, files = [], grants = [] } = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'net-werk-fake-claude-'))
  dirs.push(bin)
  writeFileSync(join(bin, 'claude'), FAKE)
  chmodSync(join(bin, 'claude'), 0o755)
  const log = join(bin, 'calls.jsonl')
  writeFileSync(log, '')
  return {
    env: { ...gitEnv, PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_LOG: log, FAKE_SENSITIVE: sensitive.join(','), FAKE_HARNESS: harness.join(','), FAKE_REVIEWER_COMMITS: reviewerCommits.join(','), FAKE_REVIEWER_EDITS: reviewerEdits.join(','), FAKE_REVIEWER_DETACHES: reviewerDetaches.join(','), FAKE_PLANTS_LINK: JSON.stringify(plantsLink), FAKE_FILES: files.join(','), FAKE_GRANTS: grants.join(',') },
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  }
}
