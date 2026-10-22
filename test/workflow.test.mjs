// Tests for agent workflows: the runner's choices, the graph's rules for several tasks in
// progress, reading a run's events, and one whole simulated run on a throwaway project.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, cpSync, mkdirSync, writeFileSync, readFileSync, chmodSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { nextEdge, pickTasks, parseVerdict, decideMerge, isUsageLimit, stepApplies, resumePoint } from '../kit/harness/bin/workflow.mjs'
import { instancesFrom, loadWorkflow, parseLastRun } from '../lib/project.mjs'
import { controls } from '../lib/control.mjs'

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..', 'kit')
const WORKFLOW = JSON.parse(readFileSync(join(KIT, 'harness', 'workflow.json'), 'utf8'))

/* ---------- the runner's choices ------------------------------------------------ */

test('a step with one way out takes it; a branch follows its outcome', () => {
  assert.equal(nextEdge(WORKFLOW, 'research', 'done').to, 'design')
  assert.equal(nextEdge(WORKFLOW, 'design', 'done').to, 'tests')
  assert.equal(nextEdge(WORKFLOW, 'review', 'pass').to, 'security')
  const back = nextEdge(WORKFLOW, 'review', 'fail')
  assert.equal(back.to, 'build')
  assert.equal(back.back, true)
  assert.equal(nextEdge(WORKFLOW, 'sensitive', 'yes').to, 'approve')
  assert.equal(nextEdge(WORKFLOW, 'sensitive', 'no').to, 'merge')
  assert.equal(nextEdge(WORKFLOW, 'end', 'done'), null)
})

test('a step with phases runs only for tasks in those phases; the designer runs for UI work', () => {
  const design = WORKFLOW.steps.find((s) => s.agent === 'designer')
  assert.ok(design, 'the kit workflow has a designer step')
  assert.ok(stepApplies(design, 'ui'))
  assert.ok(!stepApplies(design, 'api'))
  assert.ok(!stepApplies(design, null), 'a task with no phase skips a phase-only step')
  assert.ok(stepApplies({ id: 'build' }, 'api'), 'a step without phases runs for every task')
  const designer = readFileSync(join(KIT, 'claude', 'agents', 'designer.md'), 'utf8')
  assert.match(designer, /never changes code/i)
  assert.match(designer, /<task>-design\.md/)
})

test('a task picked up after a stopped run carries on after its finished agent steps, never past a review', () => {
  const end = (step, result) => ({ event: 'step-end', task: 'a', step, result })
  assert.deepEqual(resumePoint(WORKFLOW, [end('research', 'done'), end('design', 'done'), end('tests', 'done'), end('build', 'done'), end('checks', 'pass')]),
    { skipped: ['research', 'design', 'tests', 'build'], from: 'checks' })
  assert.deepEqual(resumePoint(WORKFLOW, [end('research', 'done'), end('design', 'skipped')]), { skipped: ['research', 'design'], from: 'tests' })
  assert.deepEqual(resumePoint(WORKFLOW, [end('research', 'failed')]), { skipped: [], from: null }, 'nothing finished: start over')
  const failedReview = [end('research', 'done'), end('design', 'done'), end('tests', 'done'), end('build', 'done'), end('checks', 'pass'), end('review', 'fail'), end('build', 'done')]
  assert.equal(resumePoint(WORKFLOW, failedReview).from, 'checks', 'a rebuilt task is checked and reviewed again')
})

test('parallel "auto" starts every ready task up to max_parallel', () => {
  const settings = { parallel: 'auto', max_parallel: 3, max_tasks_per_run: 10 }
  assert.deepEqual(pickTasks({ ready: ['a', 'b', 'c', 'd'], active: [], settings, started: 0 }), ['a', 'b', 'c'])
  assert.deepEqual(pickTasks({ ready: ['a', 'b', 'c', 'd'], active: ['a', 'b'], settings, started: 2 }), ['c'])
})

test('no new task starts past the run limit or after a stop', () => {
  const settings = { parallel: 'auto', max_parallel: 4, max_tasks_per_run: 5 }
  assert.deepEqual(pickTasks({ ready: ['a', 'b', 'c'], active: [], settings, started: 4 }), ['a'])
  assert.deepEqual(pickTasks({ ready: ['a', 'b'], active: [], settings, started: 0, stopNew: 'usage' }), [])
  assert.deepEqual(pickTasks({ ready: ['a', 'b'], active: [], settings: { parallel: 1, max_tasks_per_run: 9 }, started: 0 }), ['a'])
})

test('a reviewer verdict is read from its last json block', () => {
  assert.deepEqual(parseVerdict('looks fine\n```json\n{"verdict": "pass", "findings": []}\n```'), { verdict: 'pass', findings: [] })
  const two = 'first ```json\n{"verdict":"pass"}\n``` then on reflection ```json\n{"verdict":"fail","findings":[{"problem":"x"}]}\n```'
  assert.equal(parseVerdict(two).verdict, 'fail')
  assert.equal(parseVerdict('no verdict here'), null)
  assert.equal(parseVerdict('```json\n{"verdict":"maybe"}\n```'), null)
})

test('merge on its own unless sensitive or conflicting', () => {
  assert.equal(decideMerge({ sensitive: null, conflict: false, merge: 'auto-unless-sensitive' }).wait, false)
  assert.equal(decideMerge({ sensitive: 'changes sign-in', conflict: false, merge: 'auto-unless-sensitive' }).wait, true)
  assert.match(decideMerge({ sensitive: 'changes sign-in', conflict: false, merge: 'auto-unless-sensitive' }).reason, /sensitive/)
  assert.equal(decideMerge({ sensitive: null, conflict: true, merge: 'always' }).wait, true, 'a conflict always waits')
  assert.equal(decideMerge({ sensitive: 'x', conflict: false, merge: 'always' }).wait, false)
  assert.equal(decideMerge({ sensitive: null, conflict: false, merge: 'never' }).wait, true)
})

test('usage limits are recognised in what Claude prints', () => {
  assert.ok(isUsageLimit('Claude AI usage limit reached|1792000000'))
  assert.ok(isUsageLimit('5-hour limit reached ∙ resets 3pm'))
  assert.ok(!isUsageLimit('all tests passed'))
})

test('every step and edge in the kit workflow names a real step, and agents have files', () => {
  const ids = new Set(WORKFLOW.steps.map((s) => s.id))
  for (const e of WORKFLOW.edges) { assert.ok(ids.has(e.from), e.from); assert.ok(ids.has(e.to), e.to) }
  for (const s of WORKFLOW.steps.filter((x) => x.kind === 'agent')) {
    assert.ok(readFileSync(join(KIT, 'claude', 'agents', `${s.agent}.md`), 'utf8').includes(`name: ${s.agent}`), s.agent)
    assert.match(s.model, /^claude-/, `${s.id} names a full model id`)
  }
})

/* ---------- reading a run --------------------------------------------------------- */

test('events fold into one instance per task', () => {
  const ev = (event, f) => ({ t: '2026-10-21T10:00:00Z', event, run: 'r1', ...f })
  const out = instancesFrom([
    ev('run-start', {}),
    ev('task-start', { task: 'a', slot: 'w1', branch: 'wf/a' }),
    ev('task-start', { task: 'b', slot: 'w2', branch: 'wf/b' }),
    ev('step-start', { task: 'a', step: 'build', agent: 'builder', attempt: 1 }),
    ev('step-end', { task: 'a', step: 'build', result: 'done' }),
    ev('step-start', { task: 'a', step: 'review', agent: 'reviewer', attempt: 1 }),
    ev('step-end', { task: 'a', step: 'review', result: 'fail', verdict: { verdict: 'fail', findings: [{ problem: 'p' }] } }),
    ev('step-start', { task: 'a', step: 'build', agent: 'builder', attempt: 2 }),
    ev('step-start', { task: 'b', step: 'security', agent: 'security-reviewer', attempt: 1 }),
    ev('step-end', { task: 'b', step: 'security', result: 'pass' }),
    ev('approval-wait', { task: 'b', step: 'approve', reason: 'sensitive' }),
    ev('task-end', { task: 'b', result: 'waiting for you', reason: 'sensitive' }),
  ])
  const a = out.find((i) => i.task === 'a')
  const b = out.find((i) => i.task === 'b')
  assert.equal(a.state, 'running')
  assert.equal(a.step, 'build')
  assert.equal(a.agent, 'builder')
  assert.equal(a.attempt, 2)
  assert.equal(a.steps.review.state, 'failed')
  assert.equal(b.state, 'waiting')
  assert.equal(b.step, 'approve')
})

/* ---------- a throwaway project ------------------------------------------------------ */

function project({ simulate } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'net-werk-wf-'))
  const sh = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  sh('git', ['init', '-q', '-b', 'main'])
  sh('git', ['config', 'user.name', 'test'])
  sh('git', ['config', 'user.email', 'test@net-werk.invalid'])
  cpSync(join(KIT, 'harness'), join(root, 'harness'), { recursive: true })
  mkdirSync(join(root, 'harness', 'graph'), { recursive: true })
  const task = (id, status, deps = [], owner = 'agent', phase = 'core') => writeFileSync(join(root, 'harness', 'graph', `${id}.md`),
    `---\nid: ${id}\ntitle: Do the ${id} part\nphase: ${phase}\nstatus: ${status}\nowner: ${owner}\ndepends_on: [${deps.join(', ')}]\nacceptance:\n  - it works as described\n---\n\nBrief.\n`)
  task('base', 'done')
  task('alpha', 'todo', ['base'])
  task('beta', 'todo', ['base'])
  task('gamma', 'todo', ['base'], 'agent', 'ui')
  task('delta', 'todo', ['alpha', 'beta'])
  task('key', 'todo', [], 'human')
  if (simulate) {
    const w = JSON.parse(readFileSync(join(root, 'harness', 'workflow.json'), 'utf8'))
    w.simulate = { step_ms: 10, ...simulate }
    writeFileSync(join(root, 'harness', 'workflow.json'), JSON.stringify(w))
  }
  writeFileSync(join(root, '.gitignore'), 'harness/.loop.log\nharness/runs/\nharness/.worktrees/\n')
  sh('git', ['add', '-A'])
  sh('git', ['commit', '-qm', 'start'])
  const graph = (...args) => spawnSync('node', ['harness/bin/graph.mjs', ...args], { cwd: root, encoding: 'utf8' })
  const status = (id) => readFileSync(join(root, 'harness', 'graph', `${id}.md`), 'utf8').match(/^status: (\S+)/m)[1]
  return { root, sh, graph, status }
}

test('several tasks may be doing when each is claimed; the single loop still holds one', () => {
  const p = project()
  assert.equal(p.graph('set', 'alpha', 'doing', '--claim', 'w1').status, 0)
  assert.equal(p.graph('set', 'beta', 'doing', '--claim', 'w2').status, 0)
  assert.equal(p.graph('validate').status, 0)
  assert.equal(p.graph('set', 'gamma', 'doing').status, 0, 'one unclaimed doing is allowed beside claimed ones')
  const second = p.graph('set', 'delta', 'doing')
  assert.notEqual(second.status, 0)
  const next = JSON.parse(p.graph('next', '--all').stdout)
  assert.deepEqual(next.claimed.sort(), ['alpha', 'beta'])
  assert.ok(next.human.includes('key'))
})

test('claimed_by goes when a task leaves doing and review', () => {
  const p = project()
  p.graph('set', 'alpha', 'doing', '--claim', 'w1', '--branch', 'wf/alpha', '--attempts', '1')
  p.graph('set', 'alpha', 'review', '--claim', 'w1')
  assert.match(readFileSync(join(p.root, 'harness/graph/alpha.md'), 'utf8'), /claimed_by: w1/)
  p.graph('set', 'alpha', 'approve', '--sensitive', 'it changes sign-in')
  const text = readFileSync(join(p.root, 'harness/graph/alpha.md'), 'utf8')
  assert.doesNotMatch(text, /claimed_by/)
  assert.match(text, /sensitive: it changes sign-in/)
  assert.match(text, /branch: wf\/alpha/)
})

test('a whole simulated run: parallel, a failed review retried, one task waiting for you', () => {
  const p = project({ simulate: { fail_review: ['beta'], sensitive: ['gamma'] } })
  const run = spawnSync('node', ['harness/bin/workflow.mjs', '10'], { cwd: p.root, encoding: 'utf8', timeout: 60000 })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /nothing left for the agent — stopping\./)
  for (const id of ['alpha', 'beta', 'delta']) assert.equal(p.status(id), 'done', id)
  assert.equal(p.status('gamma'), 'approve')
  assert.equal(p.status('key'), 'todo')
  assert.match(readFileSync(join(p.root, 'harness/graph/beta.md'), 'utf8'), /attempts: 2/)
  const log = p.sh('git', ['log', '--format=%s'])
  assert.match(log, /task\(alpha\)/)
  assert.match(log, /workflow\(gamma\): waiting for you/)
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '', 'the working tree is left clean')

  const w = loadWorkflow(p.root, [], { running: false })
  const byTask = Object.fromEntries(w.instances.map((i) => [i.task, i]))
  assert.equal(byTask.alpha.state, 'merged')
  assert.equal(byTask.gamma.state, 'waiting')
  assert.equal(byTask.beta.attempt, 2)
  const starts = w.instances.map((i) => i.started).filter(Boolean).sort()
  assert.equal(starts.length, 4)

  // delta needed alpha and beta merged first, so it started after both of them.
  const runDir = p.sh('ls', ['harness/runs']).trim()
  const events = readFileSync(join(p.root, 'harness/runs', runDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const at = (task, event) => events.findIndex((e) => e.task === task && e.event === event)
  assert.ok(at('delta', 'task-start') > at('alpha', 'task-end'))
  assert.ok(at('delta', 'task-start') > at('beta', 'task-end'))
  assert.ok(at('gamma', 'task-start') < at('alpha', 'task-end'), 'alpha, beta and gamma ran side by side')

  // gamma is UI work, so the designer ran for it and wrote a note; alpha is not, so it skipped.
  const designEnd = (task) => events.find((e) => e.task === task && e.event === 'step-end' && e.step === 'design')
  assert.equal(designEnd('gamma').result, 'done')
  assert.equal(designEnd('alpha').result, 'skipped')
  assert.ok(readFileSync(join(p.root, 'harness/runs', runDir, 'notes', 'gamma-design.md'), 'utf8').includes('design'))
  assert.equal(byTask.alpha.steps.design.state, 'skipped')
  assert.equal(byTask.gamma.steps.design.state, 'done')

  // You approve gamma: merged, done, recorded in the run.
  const ok = spawnSync('node', ['harness/bin/approve.mjs', 'gamma'], { cwd: p.root, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(p.status('gamma'), 'done')
  assert.equal(loadWorkflow(p.root, [], { running: false }).instances.find((i) => i.task === 'gamma').state, 'merged')
})

test('send back returns a waiting task to todo with the note, committed, branch kept', () => {
  const p = project({ simulate: { sensitive: ['alpha'] } })
  spawnSync('node', ['harness/bin/workflow.mjs', '1'], { cwd: p.root, encoding: 'utf8', timeout: 60000 })
  assert.equal(p.status('alpha'), 'approve')
  const back = spawnSync('node', ['harness/bin/approve.mjs', 'alpha', '--send-back', 'keep', 'the', 'token', 'out'], { cwd: p.root, encoding: 'utf8' })
  assert.equal(back.status, 0, back.stderr)
  assert.equal(p.status('alpha'), 'todo')
  assert.match(readFileSync(join(p.root, 'harness/graph/alpha.md'), 'utf8'), /Sent back by a person: keep the token out/)
  assert.match(p.sh('git', ['branch']), /wf\/alpha/)
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '')
  const refused = spawnSync('node', ['harness/bin/approve.mjs', 'beta'], { cwd: p.root, encoding: 'utf8' })
  assert.notEqual(refused.status, 0, 'only a task in approve can be approved')
})

test('the play button offers workflow mode only when the project has one', () => {
  const p = project()
  assert.ok(controls(p.root).modes.includes('workflow'))
  assert.ok(controls(p.root).modes.indexOf('build') < controls(p.root).modes.indexOf('workflow'))
})

/* ---------- the real agent path, with a stand-in for the claude CLI ---------------- */

// A fake `claude` on PATH: it reads the prompt the runner gives it, does the agent's part (a
// note, a commit, a verdict) and prints stream-json like the real CLI. This runs the code the
// simulated demo skips: spawning claude, the log file, the arguments, reading the result.
const FAKE_CLAUDE = `#!/usr/bin/env node
const { appendFileSync, writeFileSync, mkdirSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
const prompt = args[args.indexOf('-p') + 1] ?? ''
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(args.filter((a) => a !== prompt)) + '\\n')
const task = (prompt.match(/Task \\x60([a-z0-9-]+)\\x60/) ?? [])[1]
// Like the real CLI, it may write outside its working folder only into a folder given by --add-dir.
const added = args.flatMap((a, i) => (args[i - 1] === '--add-dir' ? [a] : []))
const notePath = (re) => {
  const p = (prompt.match(re) ?? [])[1]
  if (!added.some((d) => p.startsWith(d + '/'))) throw new Error('write denied: ' + p)
  return p
}
let text = 'done'
if (/You are the researcher/.test(prompt)) writeFileSync(notePath(/Write your note to: (\\S+)/), 'research')
if (/You are the designer/.test(prompt)) writeFileSync(notePath(/Write your design note to: (\\S+)/), 'design: two columns')
if (/You are the builder/.test(prompt)) {
  mkdirSync('src', { recursive: true })
  writeFileSync('src/' + task + '.txt', 'built\\n')
  execFileSync('git', ['add', 'src'])
  execFileSync('git', ['commit', '-qm', 'build(' + task + '): fake'])
}
if (/You are the (security )?reviewer/.test(prompt)) text = '\\x60\\x60\\x60json\\n{"verdict": "pass", "sensitive": false, "findings": []}\\n\\x60\\x60\\x60'
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo working' } }] } }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: text, total_cost_usd: 0.01, num_turns: 2 }))
`

test('a real run through a stand-in claude: logs, budget, design notes, merges', () => {
  const p = project()
  cpSync(join(KIT, 'claude', 'agents'), join(p.root, '.claude', 'agents'), { recursive: true })
  p.sh('git', ['add', '-A'])
  p.sh('git', ['commit', '-qm', 'agents'])
  const bin = mkdtempSync(join(tmpdir(), 'net-werk-fake-claude-'))
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
  chmodSync(join(bin, 'claude'), 0o755)
  const calls = join(bin, 'calls.jsonl')
  writeFileSync(calls, '')
  const run = spawnSync('node', ['harness/bin/workflow.mjs', '10'], {
    cwd: p.root, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_LOG: calls },
  })
  assert.equal(run.status, 0, run.stderr)
  assert.doesNotMatch(run.stdout, /✗/, run.stdout)
  for (const id of ['alpha', 'beta', 'gamma', 'delta']) assert.equal(p.status(id), 'done', `${id}\n${run.stdout}`)

  const argv = readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(argv.every((a) => a.includes('--max-budget-usd') && a.includes('--model')), 'every agent gets a model and a spend limit')
  assert.ok(argv.some((a) => a.includes('--disallowedTools')), 'reviewers run without write tools')
  assert.ok(argv.every((a) => a.includes('--add-dir')), 'every agent can reach the run notes')

  const runDir = join(p.root, 'harness', 'runs', readdirSync(join(p.root, 'harness', 'runs'))[0])
  assert.equal(readFileSync(join(runDir, 'notes', 'gamma-design.md'), 'utf8'), 'design: two columns')
  const logs = readdirSync(join(runDir, 'agents'))
  assert.ok(logs.includes('gamma-build-1.log'))
  assert.match(readFileSync(join(runDir, 'agents', 'gamma-build-1.log'), 'utf8'), /echo working/, 'the agent log shows its tool calls')
  assert.ok(!logs.some((f) => f.startsWith('alpha-design')), 'no designer session for a task outside its phases')
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '')
})

test('after a stopped run, a built task resumes at its gates with its design note, not from the start', () => {
  const p = project({ simulate: {} })
  // An earlier run designed, tested and built alpha on wf/alpha, then stopped during its review.
  p.sh('git', ['branch', 'wf/alpha'])
  p.sh('git', ['worktree', 'add', '-q', join(p.root, 'harness', '.worktrees', 'alpha'), 'wf/alpha'])
  const wt = join(p.root, 'harness', '.worktrees', 'alpha')
  writeFileSync(join(wt, 'built.txt'), 'built\n')
  execFileSync('git', ['add', 'built.txt'], { cwd: wt })
  execFileSync('git', ['commit', '-qm', 'build(alpha): earlier run'], { cwd: wt })
  const old = join(p.root, 'harness', 'runs', '20000101-000000')
  mkdirSync(join(old, 'notes'), { recursive: true })
  writeFileSync(join(old, 'notes', 'alpha-design.md'), 'the earlier design')
  const ev = (step, result) => JSON.stringify({ t: '2000-01-01T00:00:00Z', event: 'step-end', run: '20000101-000000', task: 'alpha', step, result })
  writeFileSync(join(old, 'events.jsonl'), [ev('research', 'done'), ev('design', 'done'), ev('tests', 'done'), ev('build', 'done'), ev('checks', 'pass')].join('\n') + '\n')
  assert.equal(p.graph('set', 'alpha', 'doing', '--claim', 'w1', '--branch', 'wf/alpha').status, 0)
  p.sh('git', ['commit', '-qam', 'alpha was in doing when the run stopped'])

  const run = spawnSync('node', ['harness/bin/workflow.mjs', '1'], { cwd: p.root, encoding: 'utf8', timeout: 60000 })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /alpha: carries on at checks/)
  assert.equal(p.status('alpha'), 'done')
  const runDir = readdirSync(join(p.root, 'harness', 'runs')).filter((d) => d !== '20000101-000000')[0]
  const events = readFileSync(join(p.root, 'harness', 'runs', runDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const started = events.filter((e) => e.task === 'alpha' && e.event === 'step-start').map((e) => e.step)
  assert.deepEqual(started.filter((s) => ['research', 'design', 'tests', 'build'].includes(s)), [], 'no finished agent step ran again')
  assert.ok(started.includes('review') && started.includes('security'), 'it was reviewed again')
  assert.equal(readFileSync(join(p.root, 'harness', 'runs', runDir, 'notes', 'alpha-design.md'), 'utf8'), 'the earlier design')
  assert.match(p.sh('git', ['log', '--format=%s']), /task\(alpha\)/)
})

test('"all" runs until nothing is left for an agent, with no task count', () => {
  const p = project({ simulate: {} })
  const w = JSON.parse(readFileSync(join(p.root, 'harness', 'workflow.json'), 'utf8'))
  w.settings.max_tasks_per_run = 1 // 'all' must ignore this
  writeFileSync(join(p.root, 'harness', 'workflow.json'), JSON.stringify(w))
  p.sh('git', ['commit', '-qam', 'one task per run'])
  const run = spawnSync('node', ['harness/bin/workflow.mjs', 'all'], { cwd: p.root, encoding: 'utf8', timeout: 60000 })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /── loop: mode=workflow max=all ──/)
  assert.match(run.stdout, /nothing left for the agent — stopping\./, 'it stops because nothing is left, not at a count')
  for (const id of ['alpha', 'beta', 'gamma', 'delta']) assert.equal(p.status(id), 'done', id)
  assert.equal(p.status('key'), 'todo', 'your task is what is left')
})

test('net-werk reads a run started with "all"', () => {
  const r = parseLastRun('\n════ 2026-10-21 20:00:00 ════\n── loop: mode=workflow max=all ──\n\n── iteration 3/all: delta (slot w1) ──\n20:01:00  » delta: merged\n', new Date().toISOString())
  assert.equal(r.mode, 'workflow')
  assert.equal(r.max, null)
  assert.equal(r.until_done, true)
  assert.equal(r.iteration, 3)
})
