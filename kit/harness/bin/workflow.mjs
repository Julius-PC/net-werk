#!/usr/bin/env node
// The workflow runner. Where loop.sh runs one agent on one task at a time, this runs every
// ready task at once (up to a limit), each through the steps in harness/workflow.json, each in
// its own git worktree and branch, with separate agents for research, design (UI tasks only),
// tests, building, review and security review.
// (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
//   node harness/bin/workflow.mjs [max-tasks]     start a run; stops on its own
//   node harness/bin/workflow.mjs all             no task count: runs until nothing is left for an agent
//   node harness/bin/workflow.mjs converge [--spec specs/x.md]   only check finished features against
//                                                their specs (see converge.mjs); --spec checks one now
//
// It is plain code, not an agent: it picks tasks, makes worktrees, starts each agent with
// `claude -p`, moves task statuses, writes events, merges, and decides when to stop. Agents
// never talk to each other; they read files and the runner hands their output on.
//
// Writes:
//   harness/runs/<run>/events.jsonl              one JSON object per line (what net-werk reads)
//   harness/runs/<run>/agents/<task>-<step>-<attempt>.log   each agent's tool calls, live
//   harness/runs/<run>/notes/<task>-research.md  the researcher's note
//   harness/runs/<run>/notes/<task>-design.md    the designer's note (UI tasks)
//   harness/.loop.log                            run header, one line per step, the stop line
//
// Stops when: nothing is ready for an agent, every task is done, it started max-tasks tasks,
// the run's spend limit is reached, or Claude reports a usage limit. Tasks already running
// finish first. Nothing is pushed.

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, openSync, closeSync, readdirSync, copyFileSync, unlinkSync, realpathSync } from 'node:fs'
import { join, dirname, basename, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile } from 'node:child_process'
import { featuresToCheck, parseConvergence, gapTasks, specOf, splitSpec, featureKey, featureText, markBuilt } from './converge.mjs'
import { parseFrontmatter, serialize } from './graph.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/* ---------- pure parts (tested in net-werk's test/) ------------------------- */

// The next step after `stepId`, given what the step returned. A step with one way out takes it;
// otherwise the edge whose `when` matches the outcome.
export function nextEdge(workflow, stepId, outcome) {
  const out = workflow.edges.filter((e) => e.from === stepId)
  if (out.length <= 1) return out[0] ?? null
  return out.find((e) => e.when === outcome) ?? null
}

// Whether a step runs for a task. A step with a `phases` list runs only for tasks in one of
// those phases (the designer runs for UI work); a step without one runs for every task.
export function stepApplies(step, phase) {
  if (!Array.isArray(step.phases)) return true
  return step.phases.includes(phase)
}

// Where a task picked up after a stopped run starts again. `ends` are the task's step-end events
// from the earlier run, in order. Agent steps that finished there (the researcher, designer, test
// writer and builder) are not run again, because their notes and commits are kept; the walk
// stops at the first step that did not finish, at any script or decision, and always at a
// reviewer, so the work is checked again by a fresh session. Returns the step ids skipped and the
// step to start at.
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
// max_parallel, so independent tasks run side by side without overrunning the machine.
export function pickTasks({ ready, active, settings, started, stopNew }) {
  if (stopNew) return []
  const cap = settings.parallel === 'auto' ? settings.max_parallel ?? 4 : Number(settings.parallel) || 1
  const free = Math.max(0, cap - active.length)
  const left = Math.max(0, (settings.max_tasks_per_run ?? Infinity) - started)
  return ready.filter((id) => !active.includes(id)).slice(0, Math.min(free, left))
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

/* ---------- one run ------------------------------------------------------------ */

async function main() {
  const workflow = JSON.parse(readFileSync(join(ROOT, 'harness', 'workflow.json'), 'utf8'))
  const settings = { ...workflow.settings }
  const maxArg = Number(process.argv[2])
  if (maxArg > 0) settings.max_tasks_per_run = maxArg
  const untilDone = process.argv[2] === 'all'
  if (untilDone) settings.max_tasks_per_run = Infinity
  const shownMax = untilDone ? 'all' : settings.max_tasks_per_run
  const simulate = !!workflow.simulate || process.argv.includes('--simulate')
  const convergeOnly = process.argv[2] === 'converge'
  const onlySpec = process.argv.includes('--spec') ? process.argv[process.argv.indexOf('--spec') + 1] : null
  // Converge settings: off unless workflow.json says when; the spec reviewer is read-only (its name ends in reviewer).
  if (settings.converge != null && (typeof settings.converge !== 'object' || Array.isArray(settings.converge))) throw new Error('workflow.json settings.converge must be an object like {"when": "on-feature-done"}')
  const conv = { when: 'off', agent: 'spec-reviewer', max_rounds: 3, ...settings.converge }

  const runId = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const runDir = join(ROOT, 'harness', 'runs', runId)
  for (const d of ['agents', 'notes']) mkdirSync(join(runDir, d), { recursive: true })
  const base = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()

  const LOG = join(ROOT, 'harness', '.loop.log')
  const say = (line) => { const l = `${clock()}  ${line}`; appendFileSync(LOG, l + '\n'); process.stdout.write(l + '\n') }
  const raw = (line) => { appendFileSync(LOG, line + '\n'); process.stdout.write(line + '\n') }
  const emit = (event, fields = {}) =>
    appendFileSync(join(runDir, 'events.jsonl'), JSON.stringify({ t: new Date().toISOString(), event, run: runId, ...fields }) + '\n')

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
  // The newest earlier run that recorded steps for a task, and that task's step-end events in it.
  const earlierRun = (id) => {
    const runsDir = join(ROOT, 'harness', 'runs')
    for (const r of readdirSync(runsDir).filter((d) => d !== runId).sort().reverse()) {
      const f = join(runsDir, r, 'events.jsonl')
      if (!existsSync(f)) continue
      const ends = readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return {} } })
        .filter((e) => e.task === id && e.event === 'step-end')
      if (ends.length) return { run: r, ends }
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

  let started = 0
  let cost = 0
  let stopNew = null // why no new task may start: 'limit', 'spend' or 'usage'
  const active = new Map() // task id -> promise
  const slots = new Set()

  /* --- one agent session ------------------------------------------------------ */
  async function runAgent(step, ctx) {
    const logPath = join(runDir, 'agents', `${ctx.id}-${step.id}-${ctx.attempt}.log`)
    if (simulate) return simulateAgent(step, ctx, logPath)
    const body = agentFile(step.agent)
    if (!body) return { ok: false, text: `no agent file .claude/agents/${step.agent}.md`, cost: 0 }
    const prompt = [
      body, '', '---', '## Your assignment, from the workflow runner', '',
      `- Task \`${ctx.id}\`, attempt ${ctx.attempt} of ${settings.attempts}. Its brief is below.`,
      `- You are in a git worktree on branch \`${ctx.branch}\`. The base branch is \`${base}\`.`,
      step.agent === 'researcher' ? `- Write your note to: ${ctx.notePath}` : existsSync(ctx.notePath) ? `- The researcher's note: ${ctx.notePath}` : null,
      step.agent === 'designer' ? `- Write your design note to: ${ctx.designPath}` : existsSync(ctx.designPath) ? `- The designer's note, which the work must follow: ${ctx.designPath}` : null,
      ctx.findings ? `- Findings from the last attempt, to fix first:\n${ctx.findings}` : null,
      '', ctx.brief,
    ].filter((l) => l !== null).join('\n')
    const readOnly = /reviewer$/.test(step.agent)
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']
    if (step.model) args.push('--model', step.model)
    // Each agent session stops itself at the per-agent limit; the run's limit only stops new tasks.
    if (settings.max_cost_usd_per_agent) args.push('--max-budget-usd', String(settings.max_cost_usd_per_agent))
    if (readOnly) args.push('--disallowedTools', 'Write,Edit,MultiEdit,NotebookEdit')
    // The notes live in the run folder, outside the task's worktree, where an agent may not write
    // unless the folder is added. The researcher and designer write there; the rest read.
    args.push('--add-dir', dirname(ctx.notePath))

    // spawn() needs an open file descriptor for the log, not a stream that has not opened yet.
    const out = openSync(logPath, 'a')
    const fmt = spawn('node', [join(ROOT, 'harness', 'bin', 'stream.mjs')], { stdio: ['pipe', out, out] })
    const fmtDone = new Promise((r) => fmt.on('close', r))
    const child = spawn('claude', args, { cwd: ctx.wt, stdio: ['ignore', 'pipe', 'pipe'] })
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
    return { ok: code === 0 && result?.subtype === 'success', text, cost: result?.total_cost_usd ?? 0, turns: result?.num_turns ?? null, usage: isUsageLimit(text) || isUsageLimit(stderr) }
  }

  // The demo's agents: the same steps, events and logs, with no model call. They make real
  // commits on the task branch, so the merge is real too.
  async function simulateAgent(step, ctx, logPath) {
    const sim = workflow.simulate ?? {}
    const line = (t) => appendFileSync(logPath, `${clock()}  ${t}\n`)
    line(`agent started (simulated ${step.agent})`)
    const lines = {
      researcher: ['▸ read specs', '▸ WebSearch best way to do this', '» found an official API and a maintained library'],
      designer: ['▸ read DESIGN.md and the tokens', '▸ read the screens this task touches', '» layout, states and accessibility decided'],
      'test-writer': ['▸ read the acceptance lines', `▸ write tests/${ctx.id}.test.txt`, '▸ $ npm test (fails, as it should)'],
      builder: ['▸ subagent: read the code this task touches', `▸ write src/${ctx.id}.txt`, '▸ $ npm test', '▸ $ git commit'],
      reviewer: [`▸ $ git diff ${base}...HEAD`, '▸ $ npm test', '» checking each acceptance line'],
      'security-reviewer': ['▸ read CLAUDE.md', `▸ $ git diff ${base}...HEAD`, '» checking secrets, private data, access, money'],
      'spec-reviewer': [`▸ read ${ctx.spec}`, '▸ grep for each requirement', '» checking the feature against the whole spec'],
    }[step.agent] ?? []
    for (const l of lines) { await sleep(500 + Math.random() * (sim.step_ms ?? 1500)); line(l) }
    const commit = async (file, msg) => {
      mkdirSync(join(ctx.wt, dirname(file)), { recursive: true })
      writeFileSync(join(ctx.wt, file), `${msg}\nattempt ${ctx.attempt}\n`)
      await run('git', ['add', file], { cwd: ctx.wt })
      await run('git', ['commit', '-qm', msg], { cwd: ctx.wt })
    }
    let text = 'done'
    if (step.agent === 'researcher') writeFileSync(ctx.notePath, `# ${ctx.id}: research (simulated)\n\n**Recommendation:** use the documented API.\n`)
    if (step.agent === 'designer') writeFileSync(ctx.designPath, `# ${ctx.id}: design (simulated)\n\n**Layout:** one column on a phone, two from 900px.\n`)
    if (step.agent === 'test-writer') await commit(`tests/${ctx.id}.test.txt`, `test(${ctx.id}): tests from the acceptance lines`)
    if (step.agent === 'builder') await commit(`src/${ctx.id}.txt`, `build(${ctx.id}): simulated build`)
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

  /* --- one task through the workflow ----------------------------------------- */
  async function runTask(id, slot) {
    const branch = `wf/${id}`
    const wt = join(ROOT, 'harness', '.worktrees', id)
    const head = (await graph('brief', id)).stdout
    const title = head.match(/^title:\s+(.*)$/m)?.[1] ?? id
    const phase = head.match(/^phase:\s+(.*)$/m)?.[1]?.trim() ?? null
    let attempt = 1
    await serial(async () => {
      if (!existsSync(wt)) {
        const exists = (await run('git', ['rev-parse', '--verify', '--quiet', branch])).ok
        await run('git', ['worktree', 'add', wt, ...(exists ? [branch] : ['-b', branch])])
      }
      await graph('set', id, 'doing', '--claim', slot, '--branch', branch, '--attempts', String(attempt))
    })
    emit('task-start', { task: id, title, slot, branch, worktree: `harness/.worktrees/${id}` })
    const notes = join(runDir, 'notes')
    const ctx = { id, branch, wt, attempt, findings: null, notePath: join(notes, `${id}-research.md`), designPath: join(notes, `${id}-design.md`) }
    const finish = async (result, extra = {}) => {
      // A task that stops anywhere but merged keeps its new status in a commit of its own, so the
      // project's working tree is clean and the history shows why it stopped.
      if (result !== 'merged' && result !== 'done') {
        await serial(async () => {
          const file = join('harness', 'graph', `${id}.md`)
          await run('git', ['add', file])
          await run('git', ['commit', '-qm', `workflow(${id}): ${result}`, '-m', extra.reason ?? '', '--', file])
        })
      }
      emit('task-end', { task: id, result, attempts: ctx.attempt, ...extra })
      say(`» ${id}: ${result}${extra.reason ? ` — ${extra.reason}` : ''}`)
      return result
    }

    let step = workflow.steps.find((s) => s.kind === 'start')
    let sensitive = null
    // Picked up after a stopped run: carry on from where that run got to, with its notes.
    const before = left.includes(id) ? earlierRun(id) : null
    if (before) {
      const { skipped, from } = resumePoint(workflow, before.ends)
      const built = Number((await run('git', ['rev-list', '--count', `${base}..HEAD`], { cwd: wt })).stdout.trim()) || 0
      if (from && (built || !skipped.includes('build'))) {
        for (const name of [`${id}-research.md`, `${id}-design.md`]) {
          const src = join(ROOT, 'harness', 'runs', before.run, 'notes', name)
          if (existsSync(src)) copyFileSync(src, join(notes, name))
        }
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
        if (step.agent === 'security-reviewer' && settings.security === 'off') { step = workflow.steps.find((s) => s.id === nextEdge(workflow, step.id, 'pass')?.to); continue }
        if (!stepApplies(step, phase)) {
          emit('step-end', { task: id, step: step.id, agent: step.agent, result: 'skipped', note: `only for ${step.phases.join(', ')} tasks` })
          step = workflow.steps.find((s) => s.id === nextEdge(workflow, step.id, 'done')?.to)
          continue
        }
        ctx.brief = (await graph('brief', id)).stdout
        emit('step-start', { task: id, step: step.id, agent: step.agent, model: step.model, attempt: ctx.attempt, slot })
        say(`» ${id}: ${step.agent} started (attempt ${ctx.attempt})`)
        const res = await runAgent(step, ctx)
        cost += res.cost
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
          // researcher, designer and test writer: a failure is noted, and the next step goes ahead.
          // A researcher or designer that ends without writing its note has failed, whatever it says.
          const notePath = step.agent === 'researcher' ? ctx.notePath : step.agent === 'designer' ? ctx.designPath : null
          const noNote = res.ok && notePath && !existsSync(notePath)
          const ok = res.ok && !noNote
          emit('step-end', { task: id, step: step.id, agent: step.agent, result: ok ? 'done' : 'failed', note: ok ? null : noNote ? `no note written: ${clip(res.text, 160)}` : clip(res.text, 200), cost_usd: res.cost, turns: res.turns })
        }
        say(`» ${id}: ${step.agent} ${outcome === 'done' ? 'finished' : outcome}`)
      } else if (step.id === 'checks') {
        emit('step-start', { task: id, step: step.id, attempt: ctx.attempt, slot })
        const hasGates = existsSync(join(wt, 'harness', 'bin', 'verify.mjs'))
        const res = simulate || !hasGates ? { ok: true, stdout: hasGates ? '' : 'no harness/bin/verify.mjs on this branch' } : await run('node', ['harness/bin/verify.mjs'], { cwd: wt })
        outcome = res.ok ? 'pass' : 'fail'
        if (!res.ok) ctx.findings = `- the gates failed:\n${clip(res.stdout + res.stderr, 600)}`
        else await serial(() => graph('set', id, 'review', '--claim', slot))
        emit('step-end', { task: id, step: step.id, result: outcome, note: res.ok ? (res.stdout.trim() ? clip(res.stdout, 120) : null) : 'gates failed' })
      } else if (step.kind === 'decision') {
        const conflict = !(await run('git', ['merge-tree', '--write-tree', base, branch])).ok
        const d = decideMerge({ sensitive, conflict, merge: settings.merge })
        outcome = d.wait ? 'yes' : 'no'
        emit('step-end', { task: id, step: step.id, result: outcome, note: d.reason ?? null })
        if (d.wait) {
          await serial(() => graph('set', id, 'approve', '--sensitive', d.reason))
          const ask = `Merge ${branch} into ${base}?`
          emit('approval-wait', { task: id, step: 'approve', ask, reason: d.reason, branch })
          return finish('waiting for you', { reason: d.reason })
        }
      } else if (step.id === 'merge') {
        emit('step-start', { task: id, step: step.id, slot })
        const merged = await mergeTask(id, title, branch, wt)
        emit('step-end', { task: id, step: step.id, result: merged.ok ? 'done' : 'failed', note: merged.note })
        if (!merged.ok) {
          await serial(() => graph('set', id, 'approve', '--sensitive', merged.note))
          emit('approval-wait', { task: id, step: 'approve', ask: `Merge ${branch} into ${base}?`, reason: merged.note, branch })
          return finish('waiting for you', { reason: merged.note })
        }
        return finish('merged', { commit: merged.commit })
      }

      const edge = nextEdge(workflow, step.id, outcome)
      if (!edge) return finish('failed', { reason: `no way out of step ${step.id} for '${outcome}'` })
      if (edge.back && !(await retry(step))) return finish('blocked', { reason: `failed ${ctx.attempt} times` })
      step = workflow.steps.find((s) => s.id === edge.to)
    }
    return finish('done')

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
  }

  const mergeTask = (id, title, branch, wt) => serial(() => mergeBranch(id, title, branch, wt, 'Built and reviewed by the workflow'))

  /* --- converge: check finished features against their whole spec (converge.mjs) ------- */
  // Returns how many gap tasks it made. Each check runs the spec reviewer through runAgent, so its
  // cost counts toward the run and a usage limit stops it like any other agent.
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
      if (stopNew === 'usage') break
      const id = `converge-${basename(f.spec).replace('.md', '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 60).replace(/-+$/, '')
      // A throwaway checkout of the base branch: the reviewer reads it and may run the tests, and
      // anything it writes there is thrown away with it.
      const wt = join(ROOT, 'harness', '.worktrees', id)
      await serial(() => run('git', ['worktree', 'add', '--detach', '--force', wt, base]))
      const brief = [f.spec.includes('#')
        ? `TASK ${id}: check the section \`${f.spec}\` (only that heading's section) against the code on \`${base}\`. If it has a **Settled** block, check only the settled lines; its Replaced and Open lines are not requirements.`
        : `TASK ${id}: check \`${f.spec}\` against the code on \`${base}\`, all of it.`, '',
        `The ${f.tasks.length} done tasks that built it, with their acceptance lines:`,
        ...f.tasks.map((t) => `- \`${t.id}\`: ${t.title}${(t.acceptance ?? []).map((a) => `\n  - ${a}`).join('')}`)].join('\n')
      const ctx = { id, branch: base, wt, attempt: 1, spec: f.spec, brief, notePath: join(runDir, 'notes', `${id}.md`), designPath: join(runDir, 'notes', `${id}-design.md`) }
      say(`» converge: ${f.spec}: all ${f.tasks.length} tasks done, checking it against the spec`)
      let res
      try {
        res = await runAgent({ id: 'converge', agent: conv.agent, model: conv.model, label: 'Check the feature against its spec' }, ctx)
      } finally {
        await serial(() => run('git', ['worktree', 'remove', '--force', wt]))
      }
      cost += res.cost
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
      emit('converge', { spec: f.spec, result: gaps.length ? 'gaps' : 'converged', gaps: gaps.map((g) => g.task.id), cost_usd: res.cost })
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

  /* --- the loop: start what is ready, wait for something to finish, repeat ------- */
  let reason = null
  for (;;) {
    if (!stopNew && started >= settings.max_tasks_per_run) stopNew = 'limit'
    if (!stopNew && cost >= (settings.max_cost_usd_per_run ?? Infinity)) stopNew = 'spend'
    const next = JSON.parse((await graph('next', '--all')).stdout || '{}')
    for (const id of pickTasks({ ready: next.ready ?? [], active: [...active.keys()], settings, started, stopNew })) {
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
    if (!active.size) {
      // Nothing running and nothing stopped the run (a usage, spend or task cap ends it as before):
      // check finished features against their specs, and start their gap tasks.
      if (conv.when === 'on-feature-done' && !stopNew && (await convergeRound()) > 0 && !stopNew) continue
      if (stopNew === 'usage') reason = '── usage limit reached — stopping ──'
      else if (stopNew === 'spend') reason = `── reached the run's spend limit ($${settings.max_cost_usd_per_run}) ──`
      else if (stopNew === 'limit') reason = '── reached iteration cap ──'
      else if (next.done) reason = 'every task is done — stopping.'
      else reason = 'nothing left for the agent — stopping.'
      break
    }
    await Promise.race(active.values())
  }
  raw('')
  raw(reason)
  emit('run-end', { result: reason.replace(/[─\s]+$|^[─\s]+/g, ''), tasks: started, cost_usd: Math.round(cost * 100) / 100 })
}

// Merge a task's branch into the checked-out base branch and mark the task done in the same
// commit. Used by the runner and by approve.mjs.
export async function mergeBranch(id, title, branch, wt, how) {
  const m = await run('git', ['merge', '--no-ff', '--no-commit', branch])
  if (!m.ok) { await run('git', ['merge', '--abort']); return { ok: false, note: `merge failed: ${clip(m.stdout + m.stderr, 300)}` } }
  await graph('set', id, 'done')
  await run('git', ['add', join('harness', 'graph', `${id}.md`)])
  const c = await run('git', ['commit', '-qm', `task(${id}): ${title}`, '-m', `${how} on ${branch}.`])
  if (!c.ok) { await run('git', ['merge', '--abort']); return { ok: false, note: `commit failed: ${clip(c.stderr, 300)}` } }
  if (existsSync(wt)) await run('git', ['worktree', 'remove', '--force', wt])
  await run('git', ['branch', '-D', branch])
  return { ok: true, commit: (await run('git', ['rev-parse', '--short', 'HEAD'])).stdout.trim() }
}

// Real paths on both sides: macOS reaches the temp folder through /var, a link to /private/var.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(`✗ ${err.stack ?? err.message}`); process.exit(1) })
}
