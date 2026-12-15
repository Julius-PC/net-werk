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
//   harness/runs/<run>/notes/<task>-checks.md    the checks step's result, which a reviewer reads
//   harness/features/<feature>/research.md, design.md       the feature's notes, committed
//   harness/.loop.log                            run header, one line per step, the stop line
//
// Stops when: nothing is ready for an agent and the queue is merged, every task is done, it
// started max-tasks tasks, the run's spend limit is reached, or Claude reports a usage limit.
// Tasks already running finish first. Nothing is pushed.

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, openSync, closeSync, readdirSync, copyFileSync, unlinkSync, realpathSync } from 'node:fs'
import { join, dirname, basename, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile } from 'node:child_process'
import { loadavg, availableParallelism } from 'node:os'
import { featuresToCheck, parseConvergence, gapTasks, specOf, splitSpec, featureKey, featureText, markBuilt } from './converge.mjs'
import { parseFrontmatter, serialize } from './graph.mjs'
import { settingsOf, SENSITIVE_PATHS, SENSITIVE_WORDS } from './settings.mjs'
import { checksStep } from './checks.mjs'
import { batchDue, runBatch } from './batch-merge.mjs'
import { linkPackages, prunePackages } from './packages.mjs'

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
  const cap = settings.parallel === 'auto' ? settings.max_parallel ?? 3 : Number(settings.parallel) || 1
  const free = Math.max(0, cap - active.length)
  const left = Math.max(0, (settings.max_tasks_per_run ?? Infinity) - started)
  return ready.filter((id) => !active.includes(id)).slice(0, Math.min(free, left))
}

// Whether new tasks wait because the machine is overloaded: the 1-minute load average per core is
// above `max` (settings.max_load_per_core). Says one line when a hold starts and one when it ends.
export function loadGate({ max = 2, load = () => loadavg()[0], cores = () => availableParallelism(), say = () => {} } = {}) {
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
 * Does a checked task get its own reviewer, and the security reviewer? `changed` is the branch's
 * files against the base, `added` its added lines, `lines` its changed line count. Sensitive
 * (sign-in, personal data, money, keys: by path or by an added line) gets both; big (more than
 * big_task.lines changed lines or big_task.files files) gets the reviewer; so does a task the
 * planner marked `review: task`. Everything else is reviewed with its feature at converge.
 * Returns the flags stepApplies reads, and one line saying why.
 */
export function reviewNeeded({ task = {}, changed = [], added = '', lines = 0, settings }) {
  const s = settingsOf({ settings })
  const paths = new RegExp(s.sensitive?.paths ?? SENSITIVE_PATHS, 'i')
  const words = new RegExp(s.sensitive?.words ?? SENSITIVE_WORDS, 'i')
  const files = changed.filter((f) => !/^harness\/(graph|features)\//.test(f) && !/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(f))
  const path = files.find((f) => paths.test(f))
  const word = String(added).match(words)?.[0]
  const sensitive = path ? `it changes ${path}` : word ? `an added line mentions "${word}"` : null
  const big = lines > s.big_task.lines ? `${lines} changed lines (over ${s.big_task.lines})` : files.length > s.big_task.files ? `${files.length} files (over ${s.big_task.files})` : null
  const forced = task.review === 'task' ? 'the planner asked for its own review' : null
  const every = s.review === 'every-task'
  const security = s.security === 'every-task' || (!!sensitive && s.security !== 'off')
  const flags = { sensitive: !!sensitive, big: !!big, forced: !!forced, every, security }
  const why = sensitive ? `sensitive: ${sensitive}` : big ? `big: ${big}` : forced ?? (every ? 'this project reviews every task' : `small and not sensitive (${lines} lines, ${files.length} files): reviewed with its feature at converge`)
  return { ...flags, reviewed: sensitive || big || forced || every ? 'task' : 'feature', why }
}

// The feature a task belongs to: its spec: (a file, or file#section), and a folder-safe name for
// its notes. Null for a task with no spec: it has no feature notes.
export function featureOf(task) {
  const spec = specOf(task)
  if (!spec) return null
  const { file, anchor } = splitSpec(spec)
  const slug = [basename(file).replace(/\.md$/, ''), anchor].filter(Boolean).join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'feature'
  return { spec, slug }
}

// Commands a reviewer may not run: the checks step already ran them once, and its result is in
// the reviewer's assignment.
export const CHECK_COMMANDS = ['node harness/bin/verify.mjs', 'npm test', 'npm run test', 'npm run build', 'npx tsc', 'node --test', 'npx vitest', 'npx jest', 'pnpm test', 'yarn test']

// The claude CLI arguments for one agent step (everything but -p and the prompt).
export function agentArgs(step, settings, { addDirs = [] } = {}) {
  const args = ['--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']
  if (step.model) args.push('--model', step.model)
  // Each agent session stops itself at the per-agent limit; the run's limit only stops new tasks.
  if (settings.max_cost_usd_per_agent) args.push('--max-budget-usd', String(settings.max_cost_usd_per_agent))
  const deny = []
  if (/reviewer$/.test(step.agent)) deny.push('Write', 'Edit', 'MultiEdit', 'NotebookEdit')
  if (step.agent === 'reviewer' || step.agent === 'security-reviewer') deny.push(...[...CHECK_COMMANDS, ...(settings.check_commands ?? [])].map((c) => `Bash(${c}:*)`))
  if (deny.length) args.push('--disallowedTools', ...deny)
  if (settings.allowed_tools?.length) args.push('--allowedTools', ...settings.allowed_tools)
  if (settings.claude_args) args.push(...settings.claude_args)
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
export function decideMerge({ sensitive, conflict, merge }) {
  if (conflict) return { wait: true, reason: 'The branch conflicts with the base branch. Resolve it by hand, or send it back.' }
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

const run = (cmd, args, opts = {}) => new Promise((res) => {
  execFile(cmd, args, { cwd: ROOT, maxBuffer: 32 * 1024 * 1024, ...opts }, (err, stdout, stderr) =>
    res({ ok: !err, code: err ? err.code ?? 1 : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
})
const graph = (...args) => run('node', ['harness/bin/graph.mjs', ...args])

// Every git command and status write in the main checkout goes through this one queue, so two
// tasks finishing at the same moment never race for git's index lock.
let queue = Promise.resolve()
const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const clock = () => new Date().toTimeString().slice(0, 8)
const stripFrontmatter = (s) => s.replace(/^---\n[\s\S]*?\n---\n?/, '')
const clip = (s, n = 400) => { const one = String(s ?? '').replace(/\s+/g, ' ').trim(); return one.length > n ? one.slice(0, n - 1) + '…' : one }
const LOAD_RECHECK_MS = 60_000

// A task's worktree, new or left from an earlier run. Run under the git queue.
async function openWorktree(wt, branch) {
  if (existsSync(wt)) return
  const exists = (await run('git', ['rev-parse', '--verify', '--quiet', branch])).ok
  await run('git', ['worktree', 'add', wt, ...(exists ? [branch] : ['-b', branch])])
}

// A worktree readied for its agents and the gates: node_modules linked to the shared install for its
// lockfile (packages.mjs, which installs it once if it is new), then settings.worktree_setup if any.
// Outside the git queue: a first install takes minutes, and nothing else should wait for it.
export async function prepareWorktree(id, wt, { settings, say = () => {} }) {
  await linkPackages(wt, { main: ROOT, settings, say: (l) => say(l.replace('» packages', `» ${id}: packages`)) })
  if (settings.worktree_setup) {
    const r = await run('sh', ['-c', settings.worktree_setup], { cwd: wt })
    if (!r.ok) say(`» ${id}: worktree setup failed: ${(r.stderr || r.stdout).slice(-400)}`)
  }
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
  // Converge settings: off unless workflow.json says when; the spec reviewer is read-only (its name ends in reviewer).
  if (settings.converge != null && (typeof settings.converge !== 'object' || Array.isArray(settings.converge))) throw new Error('workflow.json settings.converge must be an object like {"when": "on-feature-done"}')
  const conv = { when: 'off', agent: 'spec-reviewer', max_rounds: 3, ...settings.converge }
  const minutes = settings.checks_timeout_minutes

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
  async function runAgent(step, ctx) {
    if (stopping) return { ok: false, stopped: true, text: 'the runner is stopping', cost: 0 }
    const logPath = join(runDir, 'agents', `${ctx.id}-${step.id}-${ctx.attempt}.log`)
    if (simulate) return simulateAgent(step, ctx, logPath)
    const body = agentFile(step.agent)
    if (!body) return { ok: false, text: `no agent file .claude/agents/${step.agent}.md`, cost: 0 }
    const prompt = [
      body, '', '---', '## Your assignment, from the workflow runner', '',
      `- Task \`${ctx.id}\`, attempt ${ctx.attempt} of ${settings.attempts}. Its brief is below.`,
      `- You are in a git worktree on branch \`${ctx.branch}\`. The base branch is \`${base}\`.`,
      ctx.writeNote ? `- Write your note to: ${ctx.writeNote}` : null,
      ...(ctx.featureNotes ?? []).filter((n) => existsSync(n.path)).map((n) => `- The feature's ${n.kind} note, written once for all its tasks${n.kind === 'design' ? ', which the work must follow' : ''}: ${n.path}`),
      ctx.checksPath && /reviewer$/.test(step.agent) && existsSync(ctx.checksPath) ? `- The checks step's result, run once on this branch: ${ctx.checksPath}. Read it; do not run the gates or tests again.` : null,
      ctx.findings ? `- Findings from the last attempt, to fix first:\n${ctx.findings}` : null,
      '', ctx.brief,
    ].filter((l) => l !== null).join('\n')
    // The notes live in the run folder, outside the worktree, where an agent may not write unless
    // the folder is added; the feature notes are read from the main checkout.
    const args = ['-p', prompt, ...agentArgs(step, settings, { addDirs: [join(runDir, 'notes'), join(ROOT, 'harness', 'features')] })]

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

  // The demo's agents: the same steps, events and logs, with no model call. They make real
  // commits on the task branch, so the merge is real too.
  async function simulateAgent(step, ctx, logPath) {
    const sim = workflow.simulate ?? {}
    const line = (t) => appendFileSync(logPath, `${clock()}  ${t}\n`)
    line(`agent started (simulated ${step.agent})`)
    const lines = {
      researcher: ['▸ read the spec and every task of the feature', '▸ WebSearch best way to do this', '» found an official API and a maintained library'],
      designer: ['▸ read DESIGN.md and the tokens', '▸ read the screens this feature touches', '» layout, states and accessibility decided'],
      builder: ['▸ subagent: read the code this task touches', `▸ write test/${ctx.id}.test.txt`, `▸ write src/${ctx.id}.txt`, '▸ $ node harness/bin/verify.mjs tests', '▸ $ git commit'],
      reviewer: [`▸ $ git diff ${base}...HEAD`, '▸ read the checks result', '» checking each acceptance line'],
      'security-reviewer': ['▸ read CLAUDE.md', `▸ $ git diff ${base}...HEAD`, '» checking secrets, private data, access, money'],
      'spec-reviewer': [`▸ read ${ctx.spec}`, '▸ grep for each requirement', '» checking the feature against the whole spec'],
    }[step.agent] ?? []
    for (const l of lines) { await sleep(500 + Math.random() * (sim.step_ms ?? 1500)); line(l) }
    let text = 'done'
    if (ctx.writeNote) writeFileSync(ctx.writeNote, `# ${ctx.id}: ${step.agent} note (simulated)\n\n${step.agent === 'designer' ? '**Layout:** one column on a phone, two from 900px.' : '**Recommendation:** use the documented API.'}\n`)
    if (step.agent === 'builder') {
      // A sensitive task's simulated work sits under src/auth/, so the checks step finds it sensitive.
      const dir = (sim.sensitive ?? []).includes(ctx.id) ? 'src/auth' : 'src'
      for (const [file, body] of [[`test/${ctx.id}.test.txt`, 'its tests'], [`${dir}/${ctx.id}.txt`, 'built']]) {
        mkdirSync(join(ctx.wt, dirname(file)), { recursive: true })
        writeFileSync(join(ctx.wt, file), `${body}\nattempt ${ctx.attempt}\n`)
      }
      await run('git', ['add', '-A', 'src', 'test'], { cwd: ctx.wt })
      await run('git', ['commit', '-qm', `build(${ctx.id}): simulated build with its tests`], { cwd: ctx.wt })
    }
    if (step.agent === 'reviewer') {
      const fail = (sim.fail_review ?? []).includes(ctx.id) && ctx.attempt === 1
      text = '```json\n' + JSON.stringify(fail
        ? { verdict: 'fail', findings: [{ line: 'acceptance 2', where: `src/${ctx.id}.txt:1`, problem: 'the empty case is not handled' }] }
        : { verdict: 'pass', findings: [] }) + '\n```'
    }
    if (step.agent === 'spec-reviewer') {
      text = '```json\n' + JSON.stringify((sim.converge_gaps ?? []).includes(ctx.spec)
        ? { converged: false, gaps: [{ spec_line: 'Lists show an empty state', missing: 'no empty state', task: { id: 'empty-state', title: 'Show a message when the list is empty', acceptance: ['An empty list shows a one-line message'] } }] }
        : { converged: true, gaps: [] }) + '\n```'
    }
    if (step.agent === 'security-reviewer') {
      const sensitive = (sim.sensitive ?? []).includes(ctx.id)
      text = '```json\n' + JSON.stringify({ verdict: 'pass', sensitive, reasons: sensitive ? ['it changes who can sign in'] : [], findings: [] }) + '\n```'
    }
    line(`agent finished: success in 3s, ${4 + lines.length} turns`)
    return { ok: true, text, cost: 0, turns: 4 + lines.length, usage: false }
  }

  /* --- per feature: research and design once, before its first task ------------- */
  // feature_steps in workflow.json (researcher, designer), each run at most once per feature per
  // run, in a throwaway checkout of the base. Notes already in harness/features/<feature>/ (from an
  // earlier run, or written by the planner or a person) are used as they are. Tasks of a feature
  // whose notes are being written wait for them; a failed step leaves its tasks without that note.
  const featureRuns = new Map()
  const featureSteps = workflow.feature_steps ?? []
  const notesOf = (f) => featureSteps.map((s) => ({ kind: s.note ?? s.id, path: join(ROOT, 'harness', 'features', f.slug, `${s.note ?? s.id}.md`) }))

  function featureNotes(task) {
    const f = featureOf(task)
    if (!f || !featureSteps.length) return Promise.resolve([])
    if (!featureRuns.has(f.spec)) featureRuns.set(f.spec, writeFeatureNotes(f))
    return featureRuns.get(f.spec).then(() => notesOf(f))
  }

  async function writeFeatureNotes(f) {
    const tasks = readdirSync(join(ROOT, 'harness', 'graph')).filter((x) => x.endsWith('.md') && x !== 'README.md')
      .map((x) => { try { return parseFrontmatter(readFileSync(join(ROOT, 'harness', 'graph', x), 'utf8'), x).data } catch { return null } })
      .filter((t) => t && specOf(t) === f.spec && t.status !== 'dropped')
    const todo = featureSteps.filter((s) => !existsSync(join(ROOT, 'harness', 'features', f.slug, `${s.note ?? s.id}.md`)))
      .filter((s) => !Array.isArray(s.phases) || tasks.some((t) => s.phases.includes(t.phase)))
    if (!todo.length || stopNew === 'usage' || stopping) return
    const id = `feature-${f.slug}`
    const wt = join(ROOT, 'harness', '.worktrees', id)
    await serial(() => run('git', ['worktree', 'add', '--detach', '--force', wt, base]))
    const brief = [`FEATURE \`${f.spec}\`: plan it once for all its tasks, so no builder has to look it up again.`, '',
      `Its ${tasks.length} task(s), with their acceptance lines:`,
      ...tasks.map((t) => `- \`${t.id}\` (${t.phase}): ${t.title}${(t.acceptance ?? []).map((a) => `\n  - ${a}`).join('')}`)].join('\n')
    const written = []
    try {
      for (const step of todo) {
        const kind = step.note ?? step.id
        const ctx = { id, branch: base, wt, attempt: 1, brief, writeNote: join(runDir, 'notes', `${id}-${kind}.md`), featureNotes: notesOf(f) }
        emit('feature-step-start', { feature: f.spec, slug: f.slug, step: step.id, agent: step.agent, model: step.model })
        say(`» feature ${f.spec}: ${step.agent} started (once for its ${tasks.length} task(s))`)
        const res = await runAgent(step, ctx)
        cost += res.cost
        if (res.usage) stopNew = 'usage'
        const ok = res.ok && existsSync(ctx.writeNote)
        if (ok) {
          const dest = join(ROOT, 'harness', 'features', f.slug, `${kind}.md`)
          mkdirSync(dirname(dest), { recursive: true })
          copyFileSync(ctx.writeNote, dest)
          written.push(dest)
        }
        emit('feature-step-end', { feature: f.spec, slug: f.slug, step: step.id, agent: step.agent, result: ok ? 'done' : 'failed', note: ok ? null : res.ok ? `no note written: ${clip(res.text, 160)}` : clip(res.text, 200), cost_usd: res.cost })
        say(`» feature ${f.spec}: ${step.agent} ${ok ? 'finished' : 'failed; its tasks go ahead without this note'}`)
        if (res.usage || res.stopped) break
      }
    } finally {
      await serial(() => run('git', ['worktree', 'remove', '--force', wt]))
    }
    if (written.length) {
      await serial(async () => {
        await run('git', ['add', '--', ...written])
        await run('git', ['commit', '-qm', `feature(${f.slug}): ${written.map((w) => basename(w, '.md')).join(' and ')} note(s)`, '--', ...written])
      })
    }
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
    await prepareWorktree(id, wt, { settings, say })
    emit('task-start', { task: id, title, slot, branch, worktree: `harness/.worktrees/${id}` })
    const ctx = { id, branch, wt, attempt, findings: null, featureNotes: await featureNotes(task), checksPath: join(runDir, 'notes', `${id}-checks.md`) }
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
        const res = await runAgent(step, ctx)
        cost += res.cost
        if (res.stopped) return stopTask(step, res.cost)
        if (res.usage) {
          stopNew = 'usage'
          emit('step-end', { task: id, step: step.id, result: 'failed', note: 'usage limit', cost_usd: res.cost })
          await serial(() => graph('set', id, 'todo', '--notes', `Paused at ${step.label}: Claude reported a usage limit. Start the workflow again later.`))
          return finish('paused', { reason: 'usage limit' })
        }
        if (/reviewer$/.test(step.agent)) {
          // Reviewers are read-only: anything they changed in the worktree is thrown away.
          const dirty = (await run('git', ['status', '--porcelain'], { cwd: wt })).stdout.trim()
          if (dirty) { await run('git', ['checkout', '--', '.'], { cwd: wt }); await run('git', ['clean', '-fdq'], { cwd: wt }); note = 'it changed files; the changes were discarded' }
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
        await prepareWorktree(id, wt, { settings, say })
        const hasGates = existsSync(join(wt, 'harness', 'bin', 'verify.mjs'))
        const res = simulate || !hasGates
          ? { outcome: 'pass', note: hasGates ? null : 'no harness/bin/verify.mjs on this branch', output: '' }
          : await checksStep({ wt, base, minutes, groups: agentGroups })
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
        writeFileSync(ctx.checksPath, [`# ${id}: checks, attempt ${ctx.attempt}: ${outcome}`, '',
          review ? `Review: ${review.why}` : null, '', '```', clip(res.output, 6000) || res.note || '', '```', ''].filter((l) => l !== null).join('\n'))
        emit('step-end', { task: id, step: step.id, result: outcome, note: res.note, review: review ? { reviewed: review.reviewed, sensitive: review.sensitive, big: review.big, why: review.why } : undefined })
      } else if (step.kind === 'decision') {
        const conflict = !(await run('git', ['merge-tree', '--write-tree', base, branch])).ok
        const d = decideMerge({ sensitive, conflict, merge: settings.merge })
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

    // The branch's diff against the base, read for reviewNeeded.
    async function triage(t) {
      const numstat = (await run('git', ['diff', '--numstat', `${base}...HEAD`], { cwd: wt })).stdout.split('\n').filter(Boolean).map((l) => l.split('\t'))
      const changed = numstat.map((x) => x[2])
      const lines = numstat.filter((x) => !/^harness\/(graph|features)\//.test(x[2])).reduce((n, [a, d]) => n + (Number(a) || 0) + (Number(d) || 0), 0)
      const added = (await run('git', ['diff', '-U0', `${base}...HEAD`], { cwd: wt })).stdout.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n')
      return reviewNeeded({ task: t, changed, added, lines, settings })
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
      if (/reviewer$/.test(at.agent ?? '')) { await run('git', ['checkout', '--', '.'], { cwd: wt }); await run('git', ['clean', '-fdq'], { cwd: wt }) }
      emit('step-end', { task: id, step: at.id, agent: at.agent, result: 'stopped', note: 'the runner was stopped', cost_usd: stepCost })
      await serial(() => graph('set', id, 'todo', '--notes', `Stopped at ${at.label.toLowerCase()} when the workflow runner was stopped; attempt ${ctx.attempt} not counted.`))
      return finish('stopped', { reason: 'the runner was stopped' })
    }
  }

  /* --- converge: check finished features against their whole spec (converge.mjs) ------- */
  // Returns how many gap tasks it made. Each check runs the spec reviewer through runAgent, so its
  // cost counts toward the run and a usage limit stops it like any other agent. It is also the one
  // review of the tasks that had no reviewer of their own.
  // A task's spec: comes from a task file, which converge itself writes from model output: only
  // a markdown file inside the project is read, or later marked built.
  const specPath = (file) => {
    const p = resolve(ROOT, file)
    return p.startsWith(ROOT + sep) && p.endsWith('.md') ? p : null
  }

  async function convergeRound(only = null) {
    const dir = join(ROOT, 'harness', 'graph')
    const files = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md')
    const tasks = files.map((f) => parseFrontmatter(readFileSync(join(dir, f), 'utf8'), f).data)
    const specs = {}
    for (const t of tasks) {
      const s = specOf(t)
      if (!s || s in specs) continue
      const { file, anchor } = splitSpec(s)
      const path = specPath(file)
      const text = path && existsSync(path) ? readFileSync(path, 'utf8') : null
      specs[s] = featureText(text, anchor)
      if (text != null && specs[s] == null) say(`» converge: ${s}: no heading matches #${anchor}, so its tasks are not checked`)
    }
    const stateFile = join(ROOT, 'harness', 'converge.json')
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}
    const { check, stuck } = featuresToCheck(tasks, specs, state, conv.max_rounds, only)
    for (const s of stuck) say(`» converge: ${s} did not converge after ${conv.max_rounds} rounds — needs a person`)
    let made = 0
    for (const f of check) {
      if (stopNew === 'usage' || stopping) break
      const id = `converge-${basename(f.spec).replace('.md', '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 60).replace(/-+$/, '')
      // A throwaway checkout of the base branch: the reviewer reads it and may run the tests, and
      // anything it writes there is thrown away with it.
      const wt = join(ROOT, 'harness', '.worktrees', id)
      await serial(() => run('git', ['worktree', 'add', '--detach', '--force', wt, base]))
      const unreviewed = f.tasks.filter((t) => t.reviewed !== 'task')
      const brief = [f.spec.includes('#')
        ? `TASK ${id}: check the section \`${f.spec}\` (only that heading's section) against the code on \`${base}\`. If it has a **Settled** block, check only the settled lines; its Replaced and Open lines are not requirements.`
        : `TASK ${id}: check \`${f.spec}\` against the code on \`${base}\`, all of it.`, '',
        `The ${f.tasks.length} done tasks that built it, with their acceptance lines:`,
        ...f.tasks.map((t) => `- \`${t.id}\`${t.reviewed === 'task' ? '' : ' (no reviewer of its own)'}: ${t.title}${(t.acceptance ?? []).map((a) => `\n  - ${a}`).join('')}`),
        ...(unreviewed.length ? ['', `This is also the one code review of the ${unreviewed.length} task(s) marked "no reviewer of its own": for each, check its acceptance lines are met, its tests really test them and were not weakened, and its structure is sound (see your Feature review section). A problem there is a gap like any other.`] : [])].join('\n')
      const ctx = { id, branch: base, wt, attempt: 1, spec: f.spec, brief, featureNotes: featureOf(f.tasks[0] ?? {}) ? notesOf(featureOf(f.tasks[0])) : [] }
      say(`» converge: ${f.spec}: all ${f.tasks.length} tasks done, checking it against the spec${unreviewed.length ? ` and reviewing ${unreviewed.length} task(s) with no reviewer of their own` : ''}`)
      let res
      try {
        res = await runAgent({ id: 'converge', agent: conv.agent, model: conv.model, label: 'Check the feature against its spec' }, ctx)
      } finally {
        await serial(() => run('git', ['worktree', 'remove', '--force', wt]))
      }
      cost += res.cost
      if (res.stopped) break
      if (res.usage) { stopNew = 'usage'; emit('converge', { spec: f.spec, result: 'usage limit' }); break }
      const verdict = parseConvergence(res.text)
      if (!verdict) {
        say(`✗ converge: ${f.spec}: the spec reviewer gave no verdict; nothing changed`)
        emit('converge', { spec: f.spec, result: 'no verdict', note: clip(res.text, 200), cost_usd: res.cost })
        continue
      }
      const taken = [...tasks.map((t) => t.id), ...files.map((x) => x.slice(0, -3))]
      const gaps = verdict.converged ? [] : gapTasks(verdict, f.spec, taken, f.tasks[0]?.phase)
      const written = gaps.map(({ task, body }) => {
        const file = join('harness', 'graph', `${task.id}.md`)
        writeFileSync(join(ROOT, file), serialize(task, body))
        tasks.push(task)
        files.push(`${task.id}.md`)
        return file
      })
      // A gap file the schema refuses would stop every later `graph next`: take the round back.
      if (written.length && (await graph('validate')).code !== 0) {
        for (const file of written) unlinkSync(join(ROOT, file))
        say(`✗ converge: ${f.spec}: the gap tasks failed the graph check; none were kept`)
        emit('converge', { spec: f.spec, result: 'invalid gap tasks', cost_usd: res.cost })
        continue
      }
      // A converged sheet area: its settled lines are built, so they get their built: mark.
      // The key is saved for the marked text, or the next round would see a changed area and check it again.
      let key = f.key
      const { file: specFile, anchor } = splitSpec(f.spec)
      const specAt = specPath(specFile)
      if (!gaps.length && anchor && specAt && existsSync(specAt)) {
        const head = (await run('git', ['rev-parse', '--short', 'HEAD'])).stdout.trim()
        const before = readFileSync(specAt, 'utf8')
        const after = markBuilt(before, anchor, head)
        if (after !== before) {
          writeFileSync(specAt, after)
          written.push(specFile)
          key = featureKey(featureText(after, anchor), f.tasks.map((t) => t.id))
        }
      }
      const rounds = (state[f.spec]?.rounds ?? 0) + (gaps.length ? 1 : 0)
      state[f.spec] = { key, rounds, converged: !gaps.length, checked: new Date().toISOString().slice(0, 10), ...(gaps.length ? { gaps: gaps.map((g) => g.task.id) } : {}) }
      writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n')
      const paths = [join('harness', 'converge.json'), ...written]
      await serial(async () => {
        await run('git', ['add', '--', ...paths])
        await run('git', ['commit', '-qm', `converge(${basename(f.spec).replace('.md', '')}): ${gaps.length ? `${gaps.length} gap task(s)` : 'converged'}`, '--', ...paths])
      })
      made += gaps.length
      emit('converge', { spec: f.spec, result: gaps.length ? 'gaps' : 'converged', gaps: gaps.map((g) => g.task.id), reviewed: unreviewed.map((t) => t.id), cost_usd: res.cost })
      say(`» converge: ${f.spec}: ${gaps.length ? `${gaps.length} gap(s), new tasks ${gaps.map((g) => g.task.id).join(', ')}` : 'converged'}`)
    }
    return made
  }

  if (convergeOnly) {
    const made = await convergeRound(onlySpec)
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
    prepare: (wt) => prepareWorktree('batch', wt, { settings, say }),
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
      if (conv.when === 'on-feature-done' && !stopNew && (await convergeRound()) > 0 && !stopNew) continue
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
