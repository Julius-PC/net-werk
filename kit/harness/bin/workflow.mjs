#!/usr/bin/env node
// The workflow runner. Where loop.sh runs one agent on one task at a time, this runs every ready
// task at once (up to a limit, and only while the machine has room), each through the steps in
// harness/workflow.json, each in its own git worktree and branch.
// (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
//   node harness/bin/workflow.mjs [max-tasks]     start a run; stops on its own
//   node harness/bin/workflow.mjs all             no task count: runs until nothing is left for an agent
//   node harness/bin/workflow.mjs converge [--spec specs/x.md]   only check finished features against
//                                                their specs (see converge.mjs); --spec checks one now
//   ... --parallel=N                              at most N tasks at once, for this run only
//
// It is plain code, not an agent: it picks tasks, makes worktrees, starts each agent with
// `claude -p`, moves task statuses, writes events, merges, and decides when to stop.
//
// The work is planned so the expensive parts happen once, not once per task:
//   per feature (a task's spec:)   research, and design when it has screen work, before its first
//                                  task is built (feature_steps); the notes are kept in
//                                  harness/features/<feature>/ for every later task
//   per task                       one builder that writes the code and its own tests; the checks
//                                  once (gates, affected tests, the project's own gates); its own
//                                  reviewer only when it is sensitive (then the security reviewer
//                                  too) or big; then the queue
//   per merge batch                the full suite once, with the [time-limit] tests, at low load
//                                  (batch-merge.mjs)
//   per feature, at converge       one review of the feature against its spec, covering the tasks
//                                  that had no reviewer of their own (converge.mjs)
//
// Writes:
//   harness/runs/<run>/events.jsonl              one JSON object per line (what net-werk reads)
//   harness/runs/<run>/agents/<task>-<step>-<attempt>.log   each agent's tool calls, live
//   harness/runs/<run>/notes/<task>-checks.md    the checks step's result (a copy goes into the task's
//                                                worktree, harness/.notes/, for its reviewer)
//   harness/features/<feature>/research.md, design.md       the feature's notes, committed
//   harness/.loop.log                            run header, one line per step, the stop line
//
// Stops when: nothing is ready for an agent and the queue is merged, every task is done, it
// started max-tasks tasks, the run's spend limit is reached, or Claude reports a usage limit.
// Tasks already running finish first. Nothing is pushed.

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, openSync, closeSync, readdirSync, copyFileSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { loadavg, availableParallelism } from 'node:os'
import { convergeRound } from './converge.mjs'
import { parseFrontmatter } from './graph.mjs'
import { settingsOf, testsOf, HARNESS_OWN, LOCKFILES, MACHINERY } from './settings.mjs'
import { checksStep } from './checks.mjs'
import { batchDue, runBatch } from './batch-merge.mjs'
import { prepareWorktree, prunePackages } from './packages.mjs'
import { featureNotes, featureOf, notesOf } from './features.mjs'
import { simulateAgent } from './simulate.mjs'
import { clip, clock, excludeEverywhere, fields, run as runIn, sleep } from './proc.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/* ---------- pure parts (tested in net-werk's test/) ------------------------- */

// The next step after `stepId`, given what the step returned. A step with one way out takes it;
// otherwise the edge whose `when` matches the outcome.
export function nextEdge(workflow, stepId, outcome) {
  const out = workflow.edges.filter((e) => e.from === stepId)
  if (out.length <= 1) return out[0] ?? null
  return out.find((e) => e.when === outcome) ?? null
}

// Whether a step runs for a task. A step with `phases` runs only for tasks in one of them (the
// designer, for screen work); a step with `only_if` only when one of those flags is set for the
// task (`sensitive`, `big`, `forced`, `every`, `security`: see reviewNeeded). A step with neither always runs.
export function stepApplies(step, phase, flags = {}) {
  if (Array.isArray(step.phases) && !step.phases.includes(phase)) return false
  if (Array.isArray(step.only_if) && !step.only_if.some((f) => flags[f])) return false
  return true
}

// Where a task picked up after a stopped run starts again. `ends` are the task's step-end events
// from the earlier run, in order. Agent steps that finished there are not run again, because their
// commits are kept; the walk stops at the first step that did not finish, at any script or
// decision, and always at a reviewer, so the work is checked again by a fresh session.
export function resumePoint(workflow, ends) {
  const last = new Map()
  for (const e of ends) last.set(e.step, e.result)
  const skipped = []
  let step = workflow.steps.find((s) => s.kind === 'start')
  if (step) step = workflow.steps.find((s) => s.id === nextEdge(workflow, step.id, 'done')?.to)
  while (step && step.kind === 'agent' && !/reviewer$/.test(step.agent) && ['done', 'skipped'].includes(last.get(step.id))) {
    skipped.push(step.id)
    step = workflow.steps.find((s) => s.id === nextEdge(workflow, step.id, 'done')?.to)
  }
  return { skipped, from: skipped.length ? step?.id ?? null : null }
}

// Which ready tasks to start now. `parallel: "auto"` means as many as are ready, capped by
// max_parallel. While the machine is overloaded nothing new starts; running tasks carry on.
export function pickTasks({ ready, active, settings, started, stopNew, overloaded = false }) {
  if (stopNew || overloaded) return []
  const cap = settings.parallel === 'auto' ? settings.max_parallel : Number(settings.parallel)
  const free = Math.max(0, cap - active.length)
  const left = Math.max(0, settings.max_tasks_per_run - started)
  return ready.filter((id) => !active.includes(id)).slice(0, Math.min(free, left))
}

// Whether new tasks wait because the machine is overloaded: the 1-minute load average per core is
// above `max` (settings.max_load_per_core). Says one line when a hold starts and one when it ends.
export function loadGate({ max, load = () => loadavg()[0], cores = () => availableParallelism(), say = () => {} } = {}) {
  let holding = false
  return () => {
    const l = load()
    const c = Math.max(1, cores())
    const hold = l / c > max
    if (hold && !holding) say(`» holding new tasks: load ${l.toFixed(1)} on ${c} cores (${(l / c).toFixed(1)} per core, limit ${max}); checking each minute`)
    if (!hold && holding) say(`» load down to ${l.toFixed(1)} on ${c} cores; starting tasks again`)
    holding = hold
    return hold
  }
}

/**
 * Does a checked task get its own reviewer, and the security reviewer? `files` are the branch's
 * changed files against the base, each with its changed line count, and `added` its added lines.
 * `settings` are filled in (settingsOf).
 *   - It changes the harness itself (MACHINERY, or another task's file): both reviewers, and a
 *     person approves it, because it could loosen the checks for every later task. A task file the
 *     branch adds (`newTask`: work the builder found) is allowed, unless it lists may_edit_tests.
 *   - Sensitive (sign-in, personal data, money, keys: by path or by an added line): both.
 *   - Big (more than big_task.lines changed lines or big_task.files files): the reviewer.
 *   - Marked `review: task` by the planner: the reviewer.
 * Everything else is reviewed with its feature at converge. The task's own file, the harness's
 * own files and lockfiles do not count toward its size. Returns the flags stepApplies reads, and
 * one line saying why.
 */
export function reviewNeeded({ task = {}, files = [], added = '', settings }) {
  const paths = new RegExp(settings.sensitive.paths, 'i')
  const words = new RegExp(settings.sensitive.words, 'i')
  const theirs = files.filter((f) => f.path !== `harness/graph/${task.id}.md`)
  const machinery = theirs.find((f) => MACHINERY.test(f.path) || (f.path.startsWith('harness/graph/') && !f.newTask))?.path
  const counted = theirs.filter((f) => !HARNESS_OWN.test(f.path) && !LOCKFILES.test(f.path))
  const lines = counted.reduce((n, f) => n + f.lines, 0)
  const path = counted.find((f) => paths.test(f.path))?.path
  const word = String(added).match(words)?.[0]
  const sensitive = machinery ? `it changes the harness itself (${machinery})` : path ? `it changes ${path}` : word ? `an added line mentions "${word}"` : null
  const { lines: maxLines, files: maxFiles } = settings.big_task
  const big = lines > maxLines ? `${lines} changed lines (over ${maxLines})` : counted.length > maxFiles ? `${counted.length} files (over ${maxFiles})` : null
  const forced = task.review === 'task' ? 'the planner asked for its own review' : null
  const every = settings.review === 'every-task'
  const security = !!machinery || settings.security === 'every-task' || (!!sensitive && settings.security !== 'off')
  const flags = { sensitive: !!sensitive, harness: !!machinery, big: !!big, forced: !!forced, every, security }
  const why = sensitive ? `sensitive: ${sensitive}` : big ? `big: ${big}` : forced ?? (every ? 'this project reviews every task' : `small and not sensitive (${lines} lines, ${counted.length} files): reviewed with its feature at converge`)
  return { ...flags, reviewed: sensitive || big || forced || every ? 'task' : 'feature', why }
}

// Commands a reviewer may not run: the checks step already ran them once, and its result is in
// the reviewer's assignment.
export const CHECK_COMMANDS = ['node harness/bin/verify.mjs', 'npm test', 'npm run test', 'npm run build', 'npx tsc', 'node --test', 'npx vitest', 'npx jest', 'pnpm test', 'yarn test']

// Commands that change a branch, which a reviewer may not run. This is a first fence only: a
// shell can reach the same ends other ways, so the runner also puts the branch back to the commit
// it had before the reviewer started, whatever the reviewer did.
export const BRANCH_COMMANDS = ['git commit', 'git reset', 'git push', 'git checkout', 'git switch', 'git restore', 'git rebase', 'git merge', 'git cherry-pick', 'git revert', 'git am', 'git apply', 'git stash', 'git add', 'git rm', 'git mv', 'git clean', 'git branch', 'git tag', 'git update-ref', 'git worktree', 'rm']

// The claude CLI arguments for one agent step (everything but -p and the prompt).
export function agentArgs(step, settings, { addDirs = [] } = {}) {
  const args = ['--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']
  if (step.model) args.push('--model', step.model)
  // Each agent session stops itself at the per-agent limit; the run's limit only stops new tasks.
  if (settings.max_cost_usd_per_agent) args.push('--max-budget-usd', String(settings.max_cost_usd_per_agent))
  const deny = []
  if (/reviewer$/.test(step.agent)) deny.push('Write', 'Edit', 'MultiEdit', 'NotebookEdit', ...BRANCH_COMMANDS.map((c) => `Bash(${c}:*)`))
  if (step.agent === 'reviewer' || step.agent === 'security-reviewer') deny.push(...[...CHECK_COMMANDS, ...settings.check_commands].map((c) => `Bash(${c}:*)`))
  if (deny.length) args.push('--disallowedTools', ...deny)
  if (settings.allowed_tools.length) args.push('--allowedTools', ...settings.allowed_tools)
  args.push(...settings.claude_args)
  if (step.claude_args) args.push(...step.claude_args)
  for (const d of addDirs) args.push('--add-dir', d)
  return args
}

// The JSON verdict a reviewer ends with: the last ```json block, or else the last {...}.
export function parseVerdict(text) {
  const s = String(text ?? '')
  const blocks = [...s.matchAll(/```json\s*([\s\S]*?)```/g)].map((m) => m[1])
  const candidates = blocks.length ? blocks.reverse() : [s.slice(s.lastIndexOf('{'))]
  for (const c of candidates) {
    try {
      const v = JSON.parse(c.trim())
      if (v && (v.verdict === 'pass' || v.verdict === 'fail')) return v
    } catch { /* try the next */ }
  }
  return null
}

// Merge on its own, or wait for a person? A conflict always waits; a sensitive task waits
// unless the project chose to merge everything.
export function decideMerge({ sensitive, conflict, merge, harness = null }) {
  if (conflict) return { wait: true, reason: 'The branch conflicts with the base branch. Resolve it by hand, or send it back.' }
  // Whatever the project chose: a change to the checks themselves is a person's to accept.
  if (harness) return { wait: true, reason: `It changes the harness's own checks, settings or agents: ${harness}` }
  if (merge === 'always') return { wait: false }
  if (merge === 'never') return { wait: true, reason: 'This project approves every task by hand.' }
  if (sensitive) return { wait: true, reason: `The security reviewer marked it sensitive: ${sensitive}` }
  return { wait: false }
}

export const isUsageLimit = (text) => /usage limit|limit (has been )?reached|rate.?limit|out of (extra )?usage|credit balance/i.test(String(text ?? ''))

// Each agent runs in a process group of its own: an agent's tool that stops a command by
// signalling its process group must not stop the runner and every other agent with it. `groups`
// holds the live groups, so the runner can still stop them all when it is stopped itself.
export function spawnAgent(cmd, args, opts, groups) {
  const child = spawn(cmd, args, { ...opts, detached: true })
  if (child.pid) {
    groups.add(child.pid)
    child.on('exit', () => groups.delete(child.pid))
  }
  return child
}

/** Send `sig` to every live agent's process group; returns how many were signalled. */
export function stopAgents(groups, sig = 'SIGTERM', kill = process.kill) {
  let n = 0
  for (const g of groups) {
    try { kill(-g, sig); n++ } catch { groups.delete(g) }
  }
  return n
}

/* ---------- plumbing --------------------------------------------------------- */

// Commands run in the main checkout unless told otherwise.
const run = (cmd, args, opts = {}) => runIn(cmd, args, { cwd: ROOT, ...opts })
const graph = (...args) => run('node', ['harness/bin/graph.mjs', ...args])

// Every git command and status write in the main checkout goes through this one queue, so two
// tasks finishing at the same moment never race for git's index lock.
let queue = Promise.resolve()
const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p }

const stripFrontmatter = (s) => s.replace(/^---\n[\s\S]*?\n---\n?/, '')
const LOAD_RECHECK_MS = 60_000

// A task's worktree, new or left from an earlier run. Run under the git queue.
async function openWorktree(wt, branch) {
  if (existsSync(wt)) return
  const exists = (await run('git', ['rev-parse', '--verify', '--quiet', branch])).ok
  await run('git', ['worktree', 'add', wt, ...(exists ? [branch] : ['-b', branch])])
}

// Notes an agent reads (the feature's notes, the checks result) are copied into its own checkout,
// in a folder git ignores, so no agent needs access to a folder outside it.
const NOTES = join('harness', '.notes')
function notesInto(wt, notes) {
  excludeEverywhere(wt, `${NOTES}/`, 'notes the workflow runner copies in for its agents')
  mkdirSync(join(wt, NOTES), { recursive: true })
  return notes.map((n) => { const path = join(wt, NOTES, `feature-${n.kind}.md`); copyFileSync(n.path, path); return { ...n, path } })
}

/* ---------- one run ------------------------------------------------------------ */

async function main() {
  const workflow = JSON.parse(readFileSync(join(ROOT, 'harness', 'workflow.json'), 'utf8'))
  const settings = settingsOf(workflow)
  const maxArg = Number(process.argv[2])
  if (maxArg > 0) settings.max_tasks_per_run = maxArg
  const untilDone = process.argv[2] === 'all'
  if (untilDone) settings.max_tasks_per_run = Infinity
  const parallelArg = Number(process.argv.find((a) => a.startsWith('--parallel='))?.slice(11))
  if (parallelArg > 0) settings.max_parallel = parallelArg
  const shownMax = untilDone ? 'all' : settings.max_tasks_per_run
  const simulate = !!workflow.simulate || process.argv.includes('--simulate')
  const convergeOnly = process.argv[2] === 'converge'
  const onlySpec = process.argv.includes('--spec') ? process.argv[process.argv.indexOf('--spec') + 1] : null
  // Converge: off unless workflow.json says when; the spec reviewer is read-only (its name ends in reviewer).
  const conv = settings.converge
  const minutes = settings.checks_timeout_minutes
  const tests = testsOf(settings)

  const runId = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const runDir = join(ROOT, 'harness', 'runs', runId)
  for (const d of ['agents', 'notes']) mkdirSync(join(runDir, d), { recursive: true })
  const base = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()

  const LOG = join(ROOT, 'harness', '.loop.log')
  const say = (line) => { const l = `${clock()}  ${line}`; appendFileSync(LOG, l + '\n'); process.stdout.write(l + '\n') }
  const raw = (line) => { appendFileSync(LOG, line + '\n'); process.stdout.write(line + '\n') }
  const emit = (event, fields = {}) =>
    appendFileSync(join(runDir, 'events.jsonl'), JSON.stringify({ t: new Date().toISOString(), event, run: runId, ...fields }) + '\n')

  const agentGroups = new Set()
  let started = 0
  let cost = 0
  let stopNew = null // why no new task may start: 'limit', 'spend', 'usage' or 'stopped'
  const active = new Map() // task id (or BATCH) -> promise
  const slots = new Set()

  // Agents run in groups of their own, so a Ctrl-C or stop sent to the runner does not reach them by
  // itself: pass it on, let the stopped tasks go back to todo (up to 5 s), then end with the signal's
  // code. An agent cut off this way has not failed: its task is stopped, not a failed attempt.
  let stopping = false
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(sig, () => {
      if (stopping) return
      stopping = true
      stopNew ??= 'stopped'
      stopAgents(agentGroups, sig === 'SIGINT' ? 'SIGINT' : 'SIGTERM')
      Promise.race([Promise.allSettled([...active.values()]), sleep(5000)])
        .then(() => { stopAgents(agentGroups, 'SIGKILL'); process.exit(code) })
    })
  }

  raw('')
  // Local time, like loop.sh's header and the stamps on every line below it (it was UTC up to 0.4.0).
  const now = new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  raw(`════ ${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())} ════`)
  raw(`── loop: mode=workflow max=${shownMax} ──`)
  if (!simulate && !(await run('sh', ['-c', 'command -v claude'])).ok) { raw('claude CLI not found — stopping.'); process.exit(2) }
  if ((await graph('validate')).code !== 0) { raw('graph is unhappy (exit 1) — stopping so it can be fixed by hand.'); process.exit(1) }
  // Tasks an earlier run was holding when it was stopped go back to the queue. Their branch and
  // worktree are kept, so the next builder continues from what was already committed there.
  const left = JSON.parse((await graph('next', '--all')).stdout || '{}').claimed ?? []
  // The newest earlier run that recorded steps for a task, its step-end events there, and how it ended.
  const earlierRun = (id) => {
    const runsDir = join(ROOT, 'harness', 'runs')
    for (const r of readdirSync(runsDir).filter((d) => d !== runId).sort().reverse()) {
      const f = join(runsDir, r, 'events.jsonl')
      if (!existsSync(f)) continue
      const events = readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return {} } })
        .filter((e) => e.task === id)
      const ends = events.filter((e) => e.event === 'step-end')
      if (ends.length) return { run: r, ends, result: events.findLast((e) => e.event === 'task-end')?.result }
    }
    return null
  }
  for (const id of left) await graph('set', id, 'todo', '--notes', 'An earlier workflow run stopped while working on this task; picked up again.')
  emit('run-start', { workflow: workflow.name, settings: { ...settings, max_tasks_per_run: shownMax }, base, simulate, resumed: left })
  if (left.length) say(`» picked up again after an earlier run stopped: ${left.join(', ')}`)
  say(`» workflow ${workflow.name}: up to ${settings.parallel === 'auto' ? settings.max_parallel : settings.parallel} tasks at once, base branch ${base}${simulate ? ' (simulated agents)' : ''}`)

  const agents = {}
  const agentFile = (role) => {
    if (!(role in agents)) {
      const p = join(ROOT, '.claude', 'agents', `${role}.md`)
      agents[role] = existsSync(p) ? stripFrontmatter(readFileSync(p, 'utf8')).trim() : null
    }
    return agents[role]
  }

  /* --- one agent session ------------------------------------------------------ */
  // Every session's cost counts toward the run, and a usage limit stops new work.
  async function runAgent(step, ctx, opts) {
    const res = await session(step, ctx, opts)
    cost += res.cost
    if (res.usage) stopNew = 'usage'
    return res
  }
  const halted = () => stopNew === 'usage' || stopping

  async function session(step, ctx, { addDirs = [] } = {}) {
    if (stopping) return { ok: false, stopped: true, text: 'the runner is stopping', cost: 0 }
    const logPath = join(runDir, 'agents', `${ctx.id}-${step.id}-${ctx.attempt}.log`)
    if (simulate) return simulateAgent(step, ctx, logPath, { sim: workflow.simulate ?? {}, base })
    const body = agentFile(step.agent)
    if (!body) return { ok: false, text: `no agent file .claude/agents/${step.agent}.md`, cost: 0 }
    const prompt = [
      body, '', '---', '## Your assignment, from the workflow runner', '',
      `- Task \`${ctx.id}\`, attempt ${ctx.attempt} of ${settings.attempts}. Its brief is below.`,
      `- You are in a git worktree on branch \`${ctx.branch}\`. The base branch is \`${base}\`.`,
      ctx.writeNote ? `- Write your note to: ${ctx.writeNote}` : null,
      ...(ctx.featureNotes ?? []).map((n) => `- The feature's ${n.kind} note, written once for all its tasks${n.kind === 'design' ? ', which the work must follow' : ''}: ${n.path}`),
      ctx.checksPath && /reviewer$/.test(step.agent) && existsSync(ctx.checksPath) ? `- The checks step's result, run once on this branch: ${ctx.checksPath}. Read it; do not run the gates or tests again.` : null,
      ctx.findings ? `- Findings from the last attempt, to fix first:\n${ctx.findings}` : null,
      '', ctx.brief,
    ].filter((l) => l !== null).join('\n')
    const args = ['-p', prompt, ...agentArgs(step, settings, { addDirs })]

    // spawn() needs an open file descriptor for the log, not a stream that has not opened yet.
    const out = openSync(logPath, 'a')
    const fmt = spawn('node', [join(ROOT, 'harness', 'bin', 'stream.mjs')], { stdio: ['pipe', out, out] })
    const fmtDone = new Promise((r) => fmt.on('close', r))
    const child = spawnAgent('claude', args, { cwd: ctx.wt, stdio: ['ignore', 'pipe', 'pipe'] }, agentGroups)
    let result = null
    let stderr = ''
    let buf = ''
    child.stdout.on('data', (chunk) => {
      fmt.stdin.write(chunk)
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        try { const ev = JSON.parse(line); if (ev.type === 'result') result = ev } catch { /* not JSON */ }
      }
    })
    child.stderr.on('data', (c) => { stderr += c })
    const code = await new Promise((r) => child.on('close', r))
    fmt.stdin.end()
    await fmtDone
    closeSync(out)
    const text = result?.result ?? stderr
    const ok = code === 0 && result?.subtype === 'success'
    // Only a failed session can have hit the usage limit: an agent that writes about an API's
    // "rate limit" must not stop the run. A session that ended well keeps its result even if the
    // runner is now stopping.
    return { ok, stopped: stopping && !ok, text, cost: result?.total_cost_usd ?? 0, turns: result?.num_turns ?? null, usage: !ok && (isUsageLimit(text) || isUsageLimit(stderr)) }
  }

  const featureSteps = workflow.feature_steps ?? []
  const notesFor = featureNotes({ root: ROOT, base, runDir, steps: featureSteps, runAgent, serial, emit, say, halted })
  // The converge round reads a feature's notes in its own checkout of the base, where they are committed.
  const converging = {
    root: ROOT, base, conv, runAgent, serial, emit, say, halted,
    notesIn: (t, wt) => { const f = featureOf(t); return f ? notesOf(wt, f.slug, featureSteps).filter((n) => existsSync(n.path)) : [] },
  }

  /* --- one task through the workflow ----------------------------------------- */
  async function runTask(id, slot) {
    const branch = `wf/${id}`
    const wt = join(ROOT, 'harness', '.worktrees', id)
    const head = (await graph('brief', id)).stdout
    const title = head.match(/^title:\s+(.*)$/m)?.[1] ?? id
    const file = join(ROOT, 'harness', 'graph', `${id}.md`)
    const task = parseFrontmatter(readFileSync(file, 'utf8'), `${id}.md`).data
    const phase = task.phase ?? null
    let attempt = 1
    await serial(async () => {
      await openWorktree(wt, branch)
      await graph('set', id, 'doing', '--claim', slot, '--branch', branch, '--attempts', String(attempt))
    })
    await prepareWorktree(id, wt, { main: ROOT, settings, say })
    emit('task-start', { task: id, title, slot, branch, worktree: `harness/.worktrees/${id}` })
    const ctx = { id, branch, wt, attempt, findings: null, featureNotes: notesInto(wt, await notesFor(task)), checksPath: join(wt, NOTES, `${id}-checks.md`) }
    let flags = {}
    let reviewed = 'feature'
    const finish = async (result, extra = {}) => {
      // A task that stops anywhere but merged keeps its new status in a commit of its own, so the
      // project's working tree is clean and the history shows why it stopped.
      if (result !== 'merged' && result !== 'done') {
        await serial(async () => {
          await run('git', ['add', join('harness', 'graph', `${id}.md`)])
          await run('git', ['commit', '-qm', `workflow(${id}): ${result}`, '-m', extra.reason ?? '', '--', join('harness', 'graph', `${id}.md`)])
        })
      }
      emit('task-end', { task: id, result, attempts: ctx.attempt, ...extra })
      say(`» ${id}: ${result}${extra.reason ? ` — ${extra.reason}` : ''}`)
      return result
    }

    let step = workflow.steps.find((s) => s.kind === 'start')
    let sensitive = null
    // Picked up after a stopped run: carry on from where that run got to. A task put back in todo
    // when the runner was stopped is no longer claimed, so its 'stopped' end says the same.
    const before = earlierRun(id)
    if (before && (left.includes(id) || before.result === 'stopped')) {
      const { skipped, from } = resumePoint(workflow, before.ends)
      const built = Number((await run('git', ['rev-list', '--count', `${base}..HEAD`], { cwd: wt })).stdout.trim()) || 0
      if (from && (built || !skipped.includes('build'))) {
        for (const sid of skipped) emit('step-end', { task: id, step: sid, result: before.ends.findLast((e) => e.step === sid).result, note: `done in run ${before.run}` })
        say(`» ${id}: carries on at ${from}; ${skipped.join(', ')} finished in run ${before.run}`)
        step = workflow.steps.find((s) => s.id === from)
      }
    }
    while (step) {
      let outcome = 'done'
      let note = null
      if (step.kind === 'end') return finish('done')
      if (step.kind === 'start') {
        // nothing to do
      } else if (step.kind === 'agent') {
        if (!stepApplies(step, phase, flags)) {
          const why = Array.isArray(step.phases) && !step.phases.includes(phase) ? `only for ${step.phases.join(', ')} tasks` : flags.why
          emit('step-end', { task: id, step: step.id, agent: step.agent, result: 'skipped', note: why })
          step = workflow.steps.find((s) => s.id === nextEdge(workflow, step.id, 'pass')?.to)
          continue
        }
        ctx.brief = (await graph('brief', id)).stdout
        emit('step-start', { task: id, step: step.id, agent: step.agent, model: step.model, attempt: ctx.attempt, slot })
        say(`» ${id}: ${step.agent} started (attempt ${ctx.attempt})`)
        // A reviewer may not change the branch: it is put back to this commit afterwards.
        const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim()
        const res = await runAgent(step, ctx)
        if (/reviewer$/.test(step.agent)) note = await putBack(head)
        if (res.stopped) return stopTask(step, res.cost)
        if (res.usage) {
          emit('step-end', { task: id, step: step.id, result: 'failed', note: 'usage limit', cost_usd: res.cost })
          await serial(() => graph('set', id, 'todo', '--notes', `Paused at ${step.label}: Claude reported a usage limit. Start the workflow again later.`))
          return finish('paused', { reason: 'usage limit' })
        }
        if (/reviewer$/.test(step.agent)) {
          const v = parseVerdict(res.text)
          if (!v) { outcome = 'fail'; ctx.findings = `- the ${step.agent} gave no verdict: ${clip(res.text, 200)}` }
          else {
            outcome = v.verdict
            if (v.verdict === 'fail') ctx.findings = (v.findings ?? []).map((f) => `- ${f.problem ?? JSON.stringify(f)}${f.where ? ` (${f.where})` : ''}`).join('\n') || '- failed with no findings'
            if (step.agent === 'security-reviewer' && v.sensitive) sensitive = (v.reasons ?? []).join('; ') || 'marked sensitive'
          }
          emit('step-end', { task: id, step: step.id, agent: step.agent, result: outcome, verdict: v, cost_usd: res.cost, turns: res.turns, note })
        } else if (step.agent === 'builder') {
          const blocked = String(res.text).match(/BLOCKED:\s*(.*)/)
          if (blocked) {
            emit('step-end', { task: id, step: step.id, agent: step.agent, result: 'blocked', note: blocked[1], cost_usd: res.cost })
            await serial(() => graph('set', id, 'blocked', '--notes', blocked[1]))
            return finish('blocked', { reason: blocked[1] })
          }
          const ahead = Number((await run('git', ['rev-list', '--count', `${base}..HEAD`], { cwd: wt })).stdout.trim()) || 0
          emit('step-end', { task: id, step: step.id, agent: step.agent, result: ahead ? 'done' : 'failed', note: ahead ? null : 'no commit on the branch', cost_usd: res.cost, turns: res.turns })
          if (!ahead) {
            ctx.findings = '- the builder made no commit'
            if (!(await retry(step))) return finish('blocked', { reason: `no commit after ${ctx.attempt} attempts` })
            continue
          }
        } else {
          emit('step-end', { task: id, step: step.id, agent: step.agent, result: res.ok ? 'done' : 'failed', note: res.ok ? null : clip(res.text, 200), cost_usd: res.cost, turns: res.turns })
        }
        say(`» ${id}: ${step.agent} ${outcome === 'done' ? 'finished' : outcome}`)
      } else if (step.id === 'checks') {
        emit('step-start', { task: id, step: step.id, attempt: ctx.attempt, slot })
        // The lockfile may have changed (the builder added a package): relink before the gates.
        await prepareWorktree(id, wt, { main: ROOT, settings, say })
        const hasGates = existsSync(join(wt, 'harness', 'bin', 'verify.mjs'))
        const res = simulate || !hasGates
          ? { outcome: 'pass', note: hasGates ? null : 'no harness/bin/verify.mjs on this branch', output: '' }
          : await checksStep({ wt, base, task: id, tests, minutes, groups: agentGroups })
        if (stopping) return stopTask(step)
        outcome = res.outcome
        if (outcome === 'fail') ctx.findings = res.findings
        // Whether it gets its own reviewer: decided from the branch's diff once the gates pass.
        let review = null
        if (outcome === 'pass') {
          review = await triage(task)
          flags = review
          reviewed = review.reviewed
          await serial(() => graph('set', id, 'review', '--claim', slot))
        }
        // Kept in the run folder for the record; the reviewer reads the copy in its checkout.
        const checksNote = join(runDir, 'notes', `${id}-checks.md`)
        writeFileSync(checksNote, [`# ${id}: checks, attempt ${ctx.attempt}: ${outcome}`, '',
          review ? `Review: ${review.why}` : null, '', '```', clip(res.output, 6000) || res.note || '', '```', ''].filter((l) => l !== null).join('\n'))
        copyFileSync(checksNote, ctx.checksPath)
        emit('step-end', { task: id, step: step.id, result: outcome, note: res.note, review: review ? { reviewed: review.reviewed, sensitive: review.sensitive, big: review.big, why: review.why } : undefined })
      } else if (step.kind === 'decision') {
        const conflict = !(await run('git', ['merge-tree', '--write-tree', base, branch])).ok
        const d = decideMerge({ sensitive, conflict, merge: settings.merge, harness: flags.harness ? flags.why.replace(/^sensitive: /, '') : null })
        outcome = d.wait ? 'yes' : 'no'
        emit('step-end', { task: id, step: step.id, result: outcome, note: d.reason ?? null })
        if (d.wait) {
          await serial(() => graph('set', id, 'approve', '--sensitive', d.reason, '--reviewed', reviewed))
          emit('approval-wait', { task: id, step: 'approve', ask: `Merge ${branch} into ${base}?`, reason: d.reason, branch })
          return finish('waiting for you', { reason: d.reason })
        }
      } else if (step.id === 'merge') {
        // No merge and no full run per task: it waits in the queue, and the next batch merges it
        // with others after one full run (batch-merge.mjs).
        await serial(() => graph('set', id, 'queued', '--reviewed', reviewed))
        emit('step-end', { task: id, step: step.id, result: 'queued', note: reviewed === 'task' ? 'waits for the next batch merge' : 'waits for the next batch merge; reviewed with its feature at converge' })
        return finish('queued', { reason: 'waits for the next batch merge' })
      }

      const edge = nextEdge(workflow, step.id, outcome)
      if (!edge) return finish('failed', { reason: `no way out of step ${step.id} for '${outcome}'` })
      if (edge.back && !(await retry(step))) return finish('blocked', { reason: `failed ${ctx.attempt} times` })
      step = workflow.steps.find((s) => s.id === edge.to)
    }
    return finish('done')

    // The branch's diff against the base, read for reviewNeeded. (A binary file counts no lines.)
    async function triage(t) {
      const diff = async (...args) => fields((await run('git', ['diff', '--no-renames', '-z', ...args, `${base}...HEAD`], { cwd: wt })).stdout)
      const fresh = new Set(await diff('--name-only', '--diff-filter=A'))
      const grants = (path) => { try { return /^may_edit_tests:/m.test(readFileSync(join(wt, path), 'utf8')) } catch { return true } }
      const files = (await diff('--numstat')).map((l) => {
        const [a, d, ...name] = l.split('\t')
        const path = name.join('\t')
        return { path, lines: (Number(a) || 0) + (Number(d) || 0), newTask: fresh.has(path) && /^harness\/graph\/[^/]+\.md$/.test(path) && !grants(path) }
      })
      const added = (await run('git', ['diff', '-U0', `${base}...HEAD`], { cwd: wt })).stdout.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n')
      return reviewNeeded({ task: t, files, added, settings })
    }

    // After a reviewer: the branch back at `head`, and any file it wrote gone. Says what it undid.
    async function putBack(head) {
      const moved = (await run('git', ['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim() !== head
      const dirty = (await run('git', ['status', '--porcelain'], { cwd: wt })).stdout.trim()
      if (!moved && !dirty) return null
      await run('git', ['reset', '-q', '--hard', head], { cwd: wt })
      await run('git', ['clean', '-fdq'], { cwd: wt })
      return `it ${moved ? 'committed to the branch' : 'changed files'}; the changes were discarded`
    }

    // Another attempt, with the findings in the task's notes, or blocked once attempts run out.
    async function retry(failed) {
      if (ctx.attempt >= settings.attempts) {
        await serial(() => graph('set', id, 'blocked', '--notes', `Failed at ${failed.label.toLowerCase()} ${ctx.attempt} times. Last findings: ${clip(ctx.findings, 300)}`))
        return false
      }
      ctx.attempt += 1
      await serial(() => graph('set', id, 'doing', '--claim', slot, '--attempts', String(ctx.attempt), '--notes', `Attempt ${ctx.attempt - 1} failed at ${failed.label.toLowerCase()}: ${clip(ctx.findings, 400)}`))
      say(`» ${id}: back to the builder (attempt ${ctx.attempt})`)
      return true
    }

    // The runner itself is being stopped: the step was cut off, not failed. The task goes back to
    // todo with its attempts and branch as they are, so the next run takes it up again.
    async function stopTask(at, stepCost = 0) {
      emit('step-end', { task: id, step: at.id, agent: at.agent, result: 'stopped', note: 'the runner was stopped', cost_usd: stepCost })
      await serial(() => graph('set', id, 'todo', '--notes', `Stopped at ${at.label.toLowerCase()} when the workflow runner was stopped; attempt ${ctx.attempt} not counted.`))
      return finish('stopped', { reason: 'the runner was stopped' })
    }
  }

  if (convergeOnly) {
    const made = await convergeRound(onlySpec, converging)
    raw('')
    raw(`converge: ${made} new task(s)`)
    emit('run-end', { result: `converge: ${made} new task(s)`, tasks: 0, cost_usd: Math.round(cost * 100) / 100 })
    return
  }

  /* --- the loop: start what is ready, merge the queue in batches, repeat ------- */
  const overloaded = loadGate({ max: settings.max_load_per_core, say })
  const BATCH = Symbol('batch') // the running batch merge's key in `active`, beside the tasks'
  // When each queued task joined the queue: the time of the commit that queued it.
  const queuedAt = async (id) => 1000 * Number((await run('git', ['log', '-1', '--format=%ct', '--', join('harness', 'graph', `${id}.md`)])).stdout.trim())
  const startBatch = (ids) => runBatch(ids, {
    root: ROOT, base, minutes, groups: agentGroups, lock: serial, say, emit,
    // The full run gets packages of its own: a builder could have written inside a shared install.
    prepare: (wt) => prepareWorktree('batch', wt, { main: ROOT, settings, own: true, say }),
    // The demo's batch merges for real but runs no suite.
    suite: simulate ? async () => ({ ok: true, stdout: '', stderr: '' }) : null,
  })
    .then(async (r) => {
      const worktrees = readdirSync(join(ROOT, 'harness', '.worktrees')).map((d) => join(ROOT, 'harness', '.worktrees', d))
      const gone = prunePackages(ROOT, worktrees)
      if (gone.length) say(`» packages: removed ${gone.length} shared install(s) no worktree uses`)
      return r
    })
    .catch((err) => { say(`✗ batch: ${err.message}`); emit('batch-end', { result: 'failed', reason: clip(err.message, 200) }) })
    .finally(() => active.delete(BATCH))

  let reason = null
  for (;;) {
    if (!stopNew && started >= settings.max_tasks_per_run) stopNew = 'limit'
    if (!stopNew && cost >= (settings.max_cost_usd_per_run ?? Infinity)) stopNew = 'spend'
    const next = JSON.parse((await graph('next', '--all')).stdout || '{}')
    const tasks = [...active.keys()].filter((k) => k !== BATCH)
    const waiting = (next.ready ?? []).filter((id) => !active.has(id))
    // Read the load only when a task could start, so a run with nothing to start never holds.
    const held = !stopNew && waiting.length > 0 && overloaded()
    for (const id of pickTasks({ ready: next.ready ?? [], active: tasks, settings, started, stopNew, overloaded: held })) {
      started += 1
      let slot = 1
      while (slots.has(`w${slot}`)) slot += 1
      slots.add(`w${slot}`)
      raw('')
      raw(`── iteration ${started}/${shownMax}: ${id} (slot w${slot}) ──`)
      active.set(id, runTask(id, `w${slot}`)
        .catch(async (err) => {
          // A crash in the runner itself: the task goes back to the queue with the error in its
          // notes, so it is not left in doing with nobody working on it.
          say(`✗ ${id}: ${err.message}`)
          emit('task-end', { task: id, result: 'failed', reason: clip(err.message, 200) })
          await serial(async () => {
            await graph('set', id, 'todo', '--notes', `The workflow runner failed on this task: ${clip(err.message, 200)}`)
            await run('git', ['commit', '-qm', `workflow(${id}): runner error`, '--', join('harness', 'graph', `${id}.md`)])
          }).catch(() => {})
          return 'failed'
        })
        .finally(() => { active.delete(id); slots.delete(`w${slot}`) }))
    }
    const queued = next.queued ?? []
    if (!stopping && !active.has(BATCH) && queued.length) {
      const since = new Map(await Promise.all(queued.map(async (id) => [id, await queuedAt(id)])))
      const order = [...queued].sort((a, b) => since.get(a) - since.get(b))
      // Idle: no task running and none started, so the queue is what everything waits on.
      const idle = ![...active.keys()].some((k) => k !== BATCH)
      if (batchDue({ queued: order, oldestAt: since.get(order[0]), now: Date.now(), size: settings.batch.size, everyMs: settings.batch.every_minutes * 60_000, overloaded: overloaded(), idle })) {
        active.set(BATCH, startBatch(order.slice(0, settings.batch.size)))
      }
    }
    // Wake each minute while new tasks are held by the load, or the queue waits for its batch.
    const hold = held || (!active.has(BATCH) && queued.length > 0 && !stopping)
    if (!active.size && hold) { await sleep(LOAD_RECHECK_MS); continue }
    if (!active.size) {
      // Nothing running and nothing stopped the run (a usage, spend or task cap ends it as before):
      // check finished features against their specs, and start their gap tasks.
      if (conv.when === 'on-feature-done' && !stopNew && (await convergeRound(null, converging)) > 0 && !stopNew) continue
      if (stopNew === 'stopped') reason = '── the runner was stopped ──'
      else if (stopNew === 'usage') reason = '── usage limit reached — stopping ──'
      else if (stopNew === 'spend') reason = `── reached the run's spend limit ($${settings.max_cost_usd_per_run}) ──`
      else if (stopNew === 'limit') reason = '── reached iteration cap ──'
      else if (next.done) reason = 'every task is done — stopping.'
      else reason = 'nothing left for the agent — stopping.'
      break
    }
    await Promise.race([...active.values(), ...(hold ? [sleep(LOAD_RECHECK_MS)] : [])])
  }
  raw('')
  raw(reason)
  emit('run-end', { result: reason.replace(/[─\s]+$|^[─\s]+/g, ''), tasks: started, cost_usd: Math.round(cost * 100) / 100 })
}

// Real paths on both sides: macOS reaches the temp folder through /var, a link to /private/var.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Exit once the run has ended: a minute's wake-up timer from the last wait must not hold it open.
  main().then(() => process.exit(0), (err) => { console.error(`✗ ${err.stack ?? err.message}`); process.exit(1) })
}
