#!/usr/bin/env node
// The gates. An agent will tell you it finished; this decides whether it did. The workflow runs
// it once per task (its checks step) and once per merge batch with --full --time-limits.
// (From the net-werk kit.)
//
//   node harness/bin/verify.mjs          every gate, cheapest first; stops at the first failure
//   node harness/bin/verify.mjs <name>   one gate (a builder may run `tests` while it works)
//   ... --full                           the whole test suite, even in a task's worktree
//   ... --time-limits                    also the tests named with [time-limit]
//
// The kit's gates run first: the task graph, no edits to existing tests (in a task's worktree),
// clock tests tagged [time-limit], the task's own verify: command, and the tests. In a task's
// worktree the tests are only those its changes affect (affected-tests.mjs); the full suite runs
// in the main checkout, with --full, and in the batch merge. Tests named [time-limit] assert on
// the real clock, which a busy machine breaks, so only --time-limits runs them.
//
// Set how tests run in harness/workflow.json, settings.tests:
//   {"run": "node --test", "full": "npm test", "dirs": ["src", "test"]}
// `run` gets the selected files appended. With node --test, [time-limit] tests are left out by
// name; another runner can read HARNESS_SKIP_TIME_LIMITS=1 and skip them itself.
//
// Add this project's own gates below: type check, build, lint, and anything that must never ship
// (secrets, private data). A gate for code that does not exist yet should skip and say so: never
// pass silently.

import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectSettings, testsOf } from './settings.mjs'
import { editedTests, untaggedClockTests, taskOfCheckout, taskOnBase, baseOf } from './test-rules.mjs'
import { affectedTests } from './affected-tests.mjs'
import { failingTests } from './checks.mjs'

const GATES = [
  // { name: 'types', cmd: 'npx tsc --noEmit' },
  // { name: 'build', cmd: 'npm run build' },
]

/* ---------- the kit's part: leave below as it is ----------------------------------------- */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const args = process.argv.slice(2)
const only = args.find((a) => !a.startsWith('--'))
const tests = testsOf(projectSettings(ROOT))
const task = taskOfCheckout(ROOT)
const base = baseOf(ROOT)
const results = []
const record = (name, ok, detail) => results.push({ name, ok, detail: String(detail ?? '') })

// A test run started from inside another (a test that runs verify.mjs) would report to that
// runner and exit 0 whatever failed, so every command gets a runner of its own. `files` reach the
// command as arguments ("$@"), never as text in it, so no file name is read by the shell.
function sh(cmd, env = {}, files = []) {
  const e = { ...process.env, ...env }
  delete e.NODE_TEST_CONTEXT
  const r = spawnSync('sh', ['-c', files.length ? `${cmd} "$@"` : cmd, 'sh', ...files], { cwd: ROOT, encoding: 'utf8', maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'pipe'], env: e })
  return { ok: !r.error && r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}` }
}
// The failing tests' names first, then the end of the output.
const tail = (out) => { const names = failingTests(out); return `${names.length ? `failing tests:\n${names.join('\n')}\n…\n` : ''}${out.trim().slice(-4000)}` }
const command = (name, cmd, env, files = []) => {
  const r = sh(cmd, env, files)
  const shown = files.length ? `${cmd} ${files.join(' ')}` : cmd
  record(name, r.ok, r.ok ? shown : `${shown}\n${tail(r.out)}`)
}

const timeLimits = args.includes('--time-limits')
const [major, minor] = process.versions.node.split('.').map(Number)
const testEnv = timeLimits ? { HARNESS_TIME_LIMITS: '1' } : {
  HARNESS_SKIP_TIME_LIMITS: '1',
  // --test-skip-pattern arrived in Node 22.1.
  ...(major > 22 || (major === 22 && minor >= 1) ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --test-skip-pattern=\\[time-limit\\]`.trim() } : {}),
}

const kitGates = {
  graph: () => command('graph', 'node harness/bin/graph.mjs validate'),
  'test-edits': () => {
    if (!task) return record('test-edits', true, 'skipped — not a task worktree')
    if (!base) return record('test-edits', false, 'no base branch found: set HARNESS_BASE')
    const r = editedTests(ROOT, { base, task, tests })
    record('test-edits', r.ok, r.detail)
  },
  'time-limit-tags': () => {
    const r = untaggedClockTests(ROOT, tests)
    record('time-limit-tags', r.ok, r.detail)
  },
  'task-verify': () => {
    if (!task) return record('task-verify', true, 'skipped — not a task worktree')
    const planned = taskOnBase(ROOT, base, task) // not as the branch has it
    if (!planned.id) return record('task-verify', false, `harness/graph/${task}.md is not committed on ${base}, so its verify: command is not known: commit it there`)
    const cmd = planned.verify
    if (!cmd) return record('task-verify', true, `skipped — ${task} has no verify: command`)
    command('task-verify', cmd)
  },
  tests: () => {
    if (!tests.run) return record('tests', true, 'skipped — no settings.tests in harness/workflow.json')
    const pick = !task || args.includes('--full') ? { full: true, reason: task ? '--full' : 'not a task worktree' } : affectedTests(ROOT, base, tests)
    if (pick.full) return command('tests', tests.full, testEnv)
    command('tests', tests.run, testEnv, pick.files)
    const last = results.at(-1)
    if (last.ok) last.detail = `${pick.files.length} affected test file(s); the full suite runs in the batch merge`
  },
}

const gates = { ...kitGates, ...Object.fromEntries(GATES.map((g) => [g.name, () => command(g.name, g.cmd)])) }
if (only && !gates[only]) {
  console.error(`no gate named '${only}'. gates: ${Object.keys(gates).join(', ')}`)
  process.exit(2)
}
for (const name of only ? [only] : Object.keys(gates)) {
  process.stdout.write(`▸ ${name}\n`)
  gates[name]()
  if (!results.at(-1).ok) break
}
console.log('')
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name.padEnd(15)} ${r.ok ? r.detail.split('\n')[0] : ''}`)
const failed = results.find((r) => !r.ok)
if (failed) {
  console.error(`\n✗ gate '${failed.name}' failed\n${failed.detail}`)
  process.exit(1)
}
console.log(`\n✓ ${results.length} gate(s) passed`)
