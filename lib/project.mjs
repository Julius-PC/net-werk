// Reads one harness project from disk: its task graph, its git history, and its loop log.
// Read-only by design — the visualizer never writes to a project it watches.
//
// The frontmatter parser is the same small YAML subset harness/bin/graph.mjs accepts
// (scalars, inline arrays, dash lists), so any project the harness can load, this can load.

import { readFileSync, readdirSync, statSync, existsSync, realpathSync } from 'node:fs'
import { join, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { runStart, localDay } from './overnight.mjs'

const unquote = (s) => {
  const m = s.match(/^"(.*)"$/)
  if (m) {
    try { return JSON.parse(s) } catch { return m[1] }
  }
  return s.replace(/^'(.*)'$/, '$1')
}

export function parseTask(raw, file) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) throw new Error(`${file}: missing YAML frontmatter`)
  const [, head, body] = m
  const data = {}
  let listKey = null
  for (const line of head.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const item = line.match(/^\s+-\s+(.*)$/)
    if (item && listKey) { data[listKey].push(unquote(item[1].trim())); continue }
    const kv = line.match(/^([a-z_]+):\s*(.*)$/)
    if (!kv) continue
    const [, key, rawValue] = kv
    const value = rawValue.trim()
    listKey = null
    if (value === '') { data[key] = []; listKey = key }
    else if (value.startsWith('[')) {
      const inner = value.slice(1, value.lastIndexOf(']')).trim()
      data[key] = inner ? inner.split(',').map((s) => unquote(s.trim())) : []
    } else if (/^-?\d+$/.test(value)) data[key] = Number(value)
    else data[key] = unquote(value)
  }
  return { ...data, depends_on: data.depends_on ?? [], priority: data.priority ?? 3, body: body.trim() }
}

export function isHarness(root) {
  return existsSync(join(root, 'harness', 'graph'))
}

export function loadGraph(root) {
  const dir = join(root, 'harness', 'graph')
  const tasks = []
  const problems = []
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md').sort()) {
    const path = join(dir, file)
    try {
      const task = parseTask(readFileSync(path, 'utf8'), file)
      task.updated_at = statSync(path).mtime.toISOString()
      tasks.push(task)
    } catch (err) {
      problems.push(err.message)
    }
  }
  const byId = new Map(tasks.map((t) => [t.id, t]))
  for (const t of tasks) {
    t.ready = t.status === 'todo' && t.depends_on.every((d) => byId.get(d)?.status === 'done')
    t.waits_on = t.depends_on.filter((d) => byId.get(d)?.status !== 'done')
    for (const d of t.depends_on) if (!byId.has(d)) problems.push(`${t.id}: unknown dependency '${d}'`)
  }
  return { tasks, problems }
}

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return ''
  }
}

export function loadCommits(root, n = 60) {
  const SEP = '\x1f'
  const out = git(root, ['log', `-n${n}`, `--pretty=%h${SEP}%aI${SEP}%s`])
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, date, subject] = line.split(SEP)
      const task = subject.match(/^task\(([a-z0-9-]+)\)/)?.[1] ?? null
      return { hash, date, subject, task }
    })
}

export function loadLoopLog(root, lines = 250) {
  const path = join(root, 'harness', '.loop.log')
  if (!existsSync(path)) return null
  const text = readFileSync(path, 'utf8')
  const updated_at = statSync(path).mtime.toISOString()
  return { updated_at, tail: text.split('\n').slice(-lines).join('\n'), run: parseLastRun(text, updated_at) }
}

/* ---------- is a loop actually running? ------------------------------------ */
// The question the "Building now" card has to answer honestly. A task file saying `doing` only
// means the last iteration took the lock; if the loop then hit its cap or was killed, nothing
// releases it. So we look for the process itself: loop.sh `cd`s to the repo root before it
// runs anything, so a live loop is a process whose command is loop.sh (or a bare `claude -p`,
// for Ralph-style `while :; do claude -p ...` loops) and whose working directory is the
// project root. Interactive Claude sessions never pass -p, so they don't count.
//
// Why not the log's mtime? It's only written when the agent calls a tool. A long build, a
// test run or a slow think can leave it untouched for many minutes while the loop is fine,
// and a loop killed ten seconds ago still has a fresh log. The mtime is only the fallback
// for when `ps`/`lsof` can't be run.

// Only the program being run counts, not an argument: `vim harness/bin/loop.sh` is not a loop.
// The workflow runner (`node harness/bin/workflow.mjs`) counts too: it is the loop of a workflow run.
const LOOP_CMD = /^(\S*\/)?((ba|z)?sh\s+)?(\S*\/)?loop\.sh(\s|$)|^(\S*\/)?claude\s+(\S+\s+)*?(-p|--print)(\s|$)|^(\S*\/)?node\s+(\S*\/)?harness\/bin\/workflow\.mjs(\s|$)/
let procCache = { at: 0, byCwd: null }
// lsof reports resolved paths (/private/tmp, not /tmp), so compare against the resolved root.
export const real = (p) => { try { return realpathSync(p) } catch { return p } }

export function loopProcesses({ fresh = false } = {}) {
  if (!fresh && Date.now() - procCache.at < 1000) return procCache.byCwd
  let byCwd = null
  try {
    const pids = execFileSync('ps', ['-Ao', 'pid=,lstart=,command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .map((l) => l.match(/^\s*(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/))
      .filter((m) => m && LOOP_CMD.test(m[3]))
      .map((m) => ({ pid: m[1], started_at: new Date(m[2]).toISOString(), command: m[3] }))
    byCwd = new Map()
    if (pids.length) {
      // One lsof for every candidate: -Fpn prints "p<pid>" then "n<cwd>" per process.
      let out = ''
      try {
        out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.map((p) => p.pid).join(',')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      } catch (err) {
        out = String(err.stdout ?? '') // lsof exits 1 if any pid vanished; the rest is still good
      }
      let pid = null
      for (const line of out.split('\n')) {
        if (line[0] === 'p') pid = line.slice(1)
        if (line[0] === 'n' && pid) {
          const proc = pids.find((p) => p.pid === pid)
          const list = byCwd.get(line.slice(1)) ?? []
          list.push(proc)
          byCwd.set(line.slice(1), list)
        }
      }
    }
  } catch {
    byCwd = null // no ps/lsof here: callers fall back to the log
  }
  procCache = { at: Date.now(), byCwd }
  return byCwd
}

// Split the log into runs (each starts "════ <date> ════") and read the last one: its mode,
// how far it got, and — if it has ended — which of loop.sh's exits it took.
const STOPS = [
  { kind: 'user', re: /── stopped from (net-werk|net-work|harness-viz) ──/, title: 'Stopped by you', why: (r) => `You stopped it from net-werk during iteration ${r.iteration}${r.max ? ` of ${r.max}` : ''}.` },
  { kind: 'complete', re: /every task is done — stopping/, title: 'All done', why: () => 'Every task in the graph is done or dropped, so the loop stopped.' },
  { kind: 'cap', re: /── reached iteration cap ──/, title: 'Hit its iteration cap', why: (r) => `It ran all ${r.max} iterations it was allowed. Start it again to keep going.` },
  { kind: 'human', re: /nothing left for the agent — stopping\./, title: 'Waiting on you', why: (r) => (r.mode === 'workflow'
    ? 'Nothing is ready for an agent: what is left is yours to approve or to do, so the workflow stopped.'
    : 'Only human tasks are ready, so it stopped instead of spinning (graph next exited 3).') },
  { kind: 'usage', re: /usage limit reached — stopping/, title: 'Stopped: usage limit', why: () => 'Claude reported a usage limit, so no new task was started. Start it again when the limit resets.' },
  { kind: 'spend', re: /reached the run's spend limit/, title: "Stopped: spend limit", why: () => "The run reached the spend limit in harness/workflow.json." },
  { kind: 'stuck', re: /two iterations without progress — stopping/, title: 'Stopped: no progress', why: () => 'Two iterations in a row ended without a commit, so it stopped rather than burn tokens.' },
  { kind: 'replan', re: /the re-plan left the graph invalid — stopping/, title: 'Stopped: re-plan broke the graph', why: () => 'The planning pass left the graph failing validate. Fix it by hand, then start again.' },
  { kind: 'graph', re: /graph is unhappy \(exit (\d+)\)/, title: 'Stopped: graph is invalid', why: (r, m) => `graph.mjs next exited ${m[1]}. Run validate and fix the graph by hand.` },
]

export function parseLastRun(text, updated_at) {
  const lines = text.split('\n')
  let start = -1
  lines.forEach((l, i) => { if (/^════ .+ ════$/.test(l)) start = i })
  if (start === -1) return null
  const run = lines.slice(start)
  const head = run[0].match(/^════ (.+) ════$/)[1]
  // The header is local time from loop.sh, UTC from older workflow runners: runStart tells which.
  const hms = head.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/)
  const firstStamp = run.find((l) => /^\d\d:\d\d:\d\d  /.test(l))?.slice(0, 8) ?? null
  const startedAt = hms ? runStart(hms[1], hms[2], firstStamp) : new Date(head.replace(' ', 'T'))
  const cfg = run.find((l) => l.startsWith('── loop:'))?.match(/mode=(\S+) max=(\d+|all)/)
  const r = {
    started_at: startedAt.toISOString(),
    mode: cfg?.[1] ?? null,
    max: cfg && cfg[2] !== 'all' ? Number(cfg[2]) : null,
    until_done: cfg?.[2] === 'all',
    iteration: 0,
    stop: null,
  }
  let iterStart = 0
  run.forEach((l, i) => {
    const m = l.match(/── iteration (\d+)\/(?:\d+|all)/)
    if (m) { r.iteration = Number(m[1]); iterStart = i }
  })
  // When it ended: the run's date plus the last HH:MM:SS stamp in it (rolling past midnight if
  // needed). The file's mtime is the fallback — and it is unreliable, since git resets it on
  // checkout and anything appending to the log bumps it.
  const stamp = run.findLast((l) => /^\d\d:\d\d:\d\d  /.test(l))?.slice(0, 8)
  let lastAt = updated_at
  if (stamp) {
    const d = new Date(`${hms ? localDay(startedAt) : head.slice(0, 10)}T${stamp}`)
    if (d < new Date(r.started_at)) d.setDate(d.getDate() + 1)
    lastAt = d.toISOString()
  }
  r.last_at = lastAt
  for (const s of STOPS) {
    const i = run.findIndex((l) => s.re.test(l))
    if (i !== -1) {
      // net-werk writes its stop line at the moment of stopping, so there the mtime is exact.
      r.stop = { kind: s.kind, title: s.title, why: s.why(r, run[i].match(s.re)), line: run[i].trim(), at: s.kind === 'user' ? updated_at : lastAt }
      break
    }
  }
  // Clues from the last iteration, for when the run ends without one of the lines above.
  const last = run.slice(iterStart)
  // Is it re-planning right now? A loop may re-derive the graph from the specs before building
  // (once before iteration 1, or at the top of every iteration). That's the case when the last
  // re-plan line has no task brief ("### NEXT TASK" / "### RESUME") printed after it — until
  // then the task in `doing` is a leftover, not what the agent is working on.
  const replanAt = last.findLastIndex((l) => /re-planning before building/.test(l))
  r.phase = replanAt !== -1 && !last.slice(replanAt).some((l) => /^### (NEXT TASK|RESUME)/.test(l)) ? 'replanning' : 'building'
  r.replan_reason = replanAt !== -1 ? last[replanAt].replace(/^[─\s]+|[─\s]+$/g, '') : null
  const finished = last.findLast((l) => /agent finished:/.test(l))?.match(/agent finished: (\S+)/)?.[1] ?? null
  r.agent = {
    exited_nonzero: last.some((l) => l.includes('agent exited non-zero')),
    result: finished, // stream.mjs's result subtype: success | error_max_turns | error_during_execution
    no_commit: last.find((l) => /^no commit this iteration/.test(l)) ?? null,
  }
  return r
}

export function loopState(root, log = loadLoopLog(root)) {
  const procs = loopProcesses()
  const run = log?.run ?? null
  const mine = procs?.get(real(root)) ?? []
  const running = procs ? mine.length > 0 : !!log && !run?.stop && Date.now() - new Date(log.updated_at).getTime() < 3 * 60 * 1000
  const state = {
    running,
    detected_by: procs ? 'process' : 'log',
    pid: mine[0]?.pid ?? null,
    since: mine.length ? mine.map((p) => p.started_at).sort()[0] : null,
    run,
    stop: null,
  }
  if (running || !log) return state
  if (run?.stop) state.stop = run.stop
  else {
    // No ending line: the process went away mid-run (Ctrl-C, a closed terminal, a crash).
    const a = run?.agent
    const detail = a?.result === 'error_max_turns' ? ' The agent had just run out of turns.'
      : a?.exited_nonzero || (a?.result && a.result !== 'success') ? ' The agent had just exited with an error.' : ''
    state.stop = {
      kind: 'interrupted',
      title: 'Interrupted',
      why: run
        ? `The loop was stopped during iteration ${run.iteration}${run.max ? ` of ${run.max}` : ''} without reaching one of its own exits: killed, Ctrl-C, or a closed terminal.${detail}`
        : 'The log has no run header, so there is no record of how it ended.',
      line: null,
      at: run?.last_at ?? log.updated_at,
    }
  }
  return state
}

// A cheap fingerprint: changes whenever a task file, git HEAD or the loop log changes.
export function signature(root) {
  const parts = []
  const dir = join(root, 'harness', 'graph')
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) parts.push(f + statSync(join(dir, f)).mtimeMs)
  }
  // The specs name the graph's areas, so a renamed heading shows without waiting for a commit.
  const specs = join(root, 'specs')
  if (existsSync(specs)) {
    for (const f of readdirSync(specs)) { try { parts.push(f + statSync(join(specs, f)).mtimeMs) } catch {} }
  }
  parts.push(git(root, ['rev-parse', 'HEAD']).trim())
  const log = join(root, 'harness', '.loop.log')
  if (existsSync(log)) parts.push(String(statSync(log).mtimeMs))
  const events = latestRuns(root, 1)[0]
  if (events) parts.push(String(statSync(events.path).mtimeMs))
  // A loop killed with Ctrl-C leaves every file untouched, so the process has to be in here too.
  parts.push(loopProcesses()?.get(real(root))?.map((p) => p.pid).join(',') ?? '?')
  return parts.join('|')
}

export function snapshot(root) {
  const { tasks, problems } = loadGraph(root)
  const commits = loadCommits(root)
  const lastCommitByTask = {}
  for (const c of commits) if (c.task && !lastCommitByTask[c.task]) lastCommitByTask[c.task] = c
  for (const t of tasks) t.commit = lastCommitByTask[t.id] ?? null
  const counts = { todo: 0, doing: 0, review: 0, approve: 0, queued: 0, done: 0, blocked: 0, dropped: 0 }
  for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1
  const loop = loadLoopLog(root)
  const runner = loopState(root, loop)
  return {
    name: basename(root),
    root,
    tasks,
    problems,
    counts,
    // `dropped` is terminal but not done (superseded by a change of direction), so it counts
    // toward neither side of "x of y done" — the same arithmetic graph.mjs status uses.
    total: tasks.length - counts.dropped,
    commits: commits.slice(0, 25),
    loop,
    runner,
    workflow: loadWorkflow(root, tasks, runner),
    loaded_at: new Date().toISOString(),
  }
}

/* ---------- workflow runs ---------------------------------------------------- */
// A project with harness/workflow.json runs tasks through a workflow of agents, several at once
// (kit/harness/bin/workflow.mjs). What the page needs from it: the workflow itself, the agents'
// descriptions, and one "instance" per task — which step it is on, who is working on it, how
// each step went — read from harness/runs/<run>/events.jsonl.

export function latestRuns(root, n = 10) {
  const dir = join(root, 'harness', 'runs')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((r) => existsSync(join(dir, r, 'events.jsonl'))).sort().reverse().slice(0, n)
    .map((id) => ({ id, path: join(dir, id, 'events.jsonl') }))
}

export function readEvents(path) {
  const out = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { const e = JSON.parse(line); if (e && e.event) out.push(e) } catch { /* a half-written last line */ }
  }
  return out
}

// One run's events, folded into one record per task.
export function instancesFrom(events) {
  const byTask = new Map()
  const get = (task) => {
    if (!byTask.has(task)) byTask.set(task, { task, run: null, slot: null, branch: null, title: null, state: 'running', step: null, agent: null, attempt: 1, started: null, ended: null, reason: null, steps: {}, history: [] })
    return byTask.get(task)
  }
  for (const e of events) {
    // A batch merge lands its tasks, or sends the ones that broke it back to todo.
    if (e.event === 'batch-end') {
      for (const id of e.merged ?? []) {
        const i = get(id)
        Object.assign(i, { state: 'merged', step: 'end', ended: e.t })
        i.steps.merge = { ...(i.steps.merge ?? {}), state: 'done', note: 'merged in a batch', ended: e.t }
      }
      for (const { id, failing } of e.sentBack ?? []) {
        const i = get(id)
        Object.assign(i, { state: 'sent back', step: 'build', reason: (failing ?? []).join('; ') || i.reason, ended: e.t })
        i.history.push({ t: e.t, step: 'merge', agent: null, attempt: i.attempt, result: 'sent back', note: (failing ?? []).join('; '), findings: null })
      }
      continue
    }
    if (!e.task) continue
    const i = get(e.task)
    i.run = e.run ?? i.run
    if (e.event === 'task-start') Object.assign(i, { slot: e.slot, branch: e.branch, title: e.title, started: e.t, state: 'running', ended: null, reason: null })
    if (e.event === 'step-start') {
      Object.assign(i, { step: e.step, agent: e.agent ?? null, attempt: e.attempt ?? i.attempt })
      i.steps[e.step] = { state: 'running', attempt: e.attempt ?? i.attempt, agent: e.agent ?? null, model: e.model ?? null, at: e.t }
    }
    if (e.event === 'step-end') {
      const st = i.steps[e.step] ?? (i.steps[e.step] = {})
      Object.assign(st, { state: e.result === 'failed' || e.result === 'fail' ? 'failed' : e.result === 'skipped' ? 'skipped' : 'done', result: e.result, note: e.note ?? null, verdict: e.verdict ?? null, cost_usd: e.cost_usd ?? null, ended: e.t })
      i.history.push({ t: e.t, step: e.step, agent: e.agent ?? null, attempt: st.attempt ?? i.attempt, result: e.result, note: e.note ?? null, findings: e.verdict?.findings?.length ?? null })
      if (i.step === e.step) i.agent = null
    }
    if (e.event === 'approval-wait') Object.assign(i, { state: 'waiting', step: 'approve', agent: null, reason: e.reason ?? null })
    if (e.event === 'approval') {
      const yes = e.decision === 'approved'
      Object.assign(i, { state: yes ? 'merged' : 'sent back', step: yes ? 'end' : 'approve', reason: e.note ?? i.reason, ended: e.t })
      i.steps.approve = { state: yes ? 'done' : 'failed', result: e.decision, note: e.note ?? null, by: e.by ?? null, ended: e.t }
      if (yes) i.steps.merge = { state: 'done', note: e.commit ?? null, ended: e.t }
      i.history.push({ t: e.t, step: 'approve', agent: null, attempt: i.attempt, result: e.decision, note: e.note ?? null, findings: null })
    }
    if (e.event === 'task-end') {
      const map = { merged: 'merged', done: 'merged', blocked: 'blocked', paused: 'paused', failed: 'failed', 'waiting for you': 'waiting', queued: 'queued' }
      Object.assign(i, { state: map[e.result] ?? e.result, ended: e.result === 'waiting for you' ? null : e.t, reason: e.reason ?? i.reason, attempt: e.attempts ?? i.attempt })
      if (i.state === 'merged') { i.step = 'end'; i.steps.merge = { ...(i.steps.merge ?? {}), state: 'done' } }
    }
  }
  return [...byTask.values()]
}

// One run's per-feature steps (research and design, once per feature) and batch merges. net-werk's own
// page does not draw them yet; they are in the snapshot for pages that read it (Keng's Workflows tab).
export function featuresFrom(events) {
  const byFeature = new Map()
  for (const e of events) {
    if (e.event !== 'feature-step-start' && e.event !== 'feature-step-end') continue
    if (!byFeature.has(e.feature)) byFeature.set(e.feature, { feature: e.feature, slug: e.slug, steps: {} })
    const f = byFeature.get(e.feature)
    if (e.event === 'feature-step-start') f.steps[e.step] = { state: 'running', agent: e.agent ?? null, model: e.model ?? null, at: e.t }
    else Object.assign(f.steps[e.step] ??= {}, { state: e.result === 'done' ? 'done' : 'failed', result: e.result, note: e.note ?? null, cost_usd: e.cost_usd ?? null, ended: e.t })
  }
  return [...byFeature.values()]
}

export function batchesFrom(events) {
  const out = []
  for (const e of events) {
    if (e.event === 'batch-start') out.push({ started: e.t, tasks: e.tasks ?? [], state: 'running', merged: [], sentBack: [], left: [] })
    if (e.event === 'batch-end' && out.length) Object.assign(out.at(-1), { state: e.result === 'failed' ? 'failed' : 'done', ended: e.t, merged: e.merged ?? [], sentBack: (e.sentBack ?? []).map((b) => b.id), left: e.left ?? [] })
  }
  return out
}

const agentInfo = (root) => {
  const dir = join(root, '.claude', 'agents')
  const out = {}
  if (!existsSync(dir)) return out
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    try {
      const a = parseTask(readFileSync(join(dir, f), 'utf8'), f)
      out[a.name ?? f.slice(0, -3)] = { name: a.name ?? f.slice(0, -3), description: a.description ?? '', tools: a.tools ?? '' }
    } catch { /* not an agent file */ }
  }
  return out
}

export function loadWorkflow(root, tasks = [], runner = null) {
  const path = join(root, 'harness', 'workflow.json')
  if (!existsSync(path)) return null
  let definition
  try { definition = JSON.parse(readFileSync(path, 'utf8')) } catch (err) { return { error: `harness/workflow.json: ${err.message}` } }
  const runs = latestRuns(root)
  const latest = runs[0] ? readEvents(runs[0].path) : []
  const instances = instancesFrom(latest)
  // A task still waiting (or still held) from an older run keeps its instance from that run.
  const seen = new Set(instances.map((i) => i.task))
  const open = tasks.filter((t) => ['doing', 'review', 'approve', 'queued'].includes(t.status) && !seen.has(t.id))
  for (const r of runs.slice(1)) {
    if (!open.length) break
    const older = instancesFrom(readEvents(r.path))
    for (let k = open.length - 1; k >= 0; k--) {
      const hit = older.find((i) => i.task === open[k].id)
      if (hit) { instances.push(hit); open.splice(k, 1) }
    }
  }
  // An instance that says it is running when no runner process is alive did not finish: stalled.
  if (runner && !runner.running) for (const i of instances) if (i.state === 'running') i.state = 'stalled'
  const start = latest.find((e) => e.event === 'run-start')
  const end = latest.findLast((e) => e.event === 'run-end')
  return {
    definition,
    agents: agentInfo(root),
    run: start ? { id: start.run, started: start.t, ended: end?.t ?? null, result: end?.result ?? null, cost_usd: end?.cost_usd ?? null, simulate: !!start.simulate, base: start.base } : null,
    runs: runs.map((r) => r.id),
    instances,
    features: featuresFrom(latest),
    batches: batchesFrom(latest),
  }
}
