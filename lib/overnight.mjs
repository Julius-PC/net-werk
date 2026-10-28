// How long the loops ran overnight, and how many tasks they finished.
//
// The record is each checkout's harness/.loop.log: every run (loop.sh or the workflow runner)
// starts with "════ <date> <time> ════" and stamps its lines "HH:MM:SS  …". A run lasts from its
// header to its last stamped line; a run that is still going lasts until now. Wall-clock time is
// the sum of those spans inside the window. Tasks finished are the `task(<id>): …` commits made
// in the window (the harness's own record of a finished task: the loop and the workflow both
// commit a finished task that way), counted once per task and only when that task is now `done`.

import { readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const HEAD = /^════ (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ════$/
const STAMP = /^(\d\d:\d\d:\d\d)  /
const SLACK = 10 * 60 * 1000 // stamps this far behind the previous one are disorder, not a new day

const pad = (n) => String(n).padStart(2, '0')
export const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const nextDay = (day) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + 1); return localDay(d) }
const secs = (hms) => { const [h, m, s] = hms.split(':').map(Number); return h * 3600 + m * 60 + s }
const tod = (d) => d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()

// When a run started. loop.sh writes its header in local time; the workflow runner (up to
// net-werk 0.4.0) wrote it in UTC while stamping its lines in local time. Whichever reading puts
// the run's first stamped line soonest after the header is the right one.
export function runStart(date, time, firstStamp = null) {
  const local = new Date(`${date}T${time}`)
  const utc = new Date(`${date}T${time}Z`)
  if (!firstStamp || +local === +utc) return local
  const s = secs(firstStamp)
  const ahead = (d) => (((s - tod(d)) % 86400) + 86400) % 86400
  return ahead(utc) < ahead(local) ? utc : local
}

// Every run in a loop log: { started_at, ended_at, mode, max, iterations: [Date…], stopped }.
// ended_at is the last stamped line (the header itself when there is none).
export function parseRuns(text) {
  const lines = text.split('\n')
  const starts = []
  lines.forEach((l, i) => { if (HEAD.test(l)) starts.push(i) })
  return starts.map((from, k) => {
    const run = lines.slice(from, starts[k + 1] ?? lines.length)
    const [, date, time] = run[0].match(HEAD)
    const first = run.find((l) => STAMP.test(l))?.match(STAMP)[1] ?? null
    const started = runStart(date, time, first)
    const cfg = run.find((l) => l.startsWith('── loop:'))?.match(/mode=(\S+) max=(\d+|all)/)
    let day = localDay(started)
    let at = started
    let last = started
    const iterations = []
    for (const l of run) {
      const m = l.match(STAMP)
      if (m) {
        let t = new Date(`${day}T${m[1]}`)
        if (t < at - SLACK) { day = nextDay(day); t = new Date(`${day}T${m[1]}`) }
        if (t >= at - SLACK) {
          if (t > at) at = t
          last = at
        }
      } else if (/^── iteration \d+/.test(l)) {
        iterations.push(at)
      }
    }
    return {
      started_at: started,
      ended_at: last,
      mode: cfg?.[1] ?? null,
      max: cfg ? cfg[2] : null,
      iterations,
      stopped: run.some((l) => /stopping|── reached iteration cap ──|── stopped from /.test(l)),
    }
  })
}

// Parsed logs, kept until the file changes (a loop log can be megabytes).
const runCache = new Map()
export function runsOf(root) {
  const path = join(root, 'harness', '.loop.log')
  let st
  try { st = statSync(path) } catch { return [] }
  const key = `${st.size}:${st.mtimeMs}`
  const hit = runCache.get(path)
  if (hit?.key === key) return hit.runs
  const runs = parseRuns(readFileSync(path, 'utf8'))
  runCache.set(path, { key, runs })
  return runs
}

// `task(<id>): …` commits on a checkout's branch since a time. Cached briefly: git is the
// slowest thing here and /api/projects must not get slower.
const commitCache = new Map()
const COMMIT_TTL = 20 * 1000
export function taskCommits(root, since) {
  if (!existsSync(join(root, '.git'))) return []
  const key = `${root}|${Math.floor(+since / 60000)}`
  const hit = commitCache.get(key)
  if (hit && Date.now() - hit.at < COMMIT_TTL) return hit.commits
  let out = ''
  try {
    out = execFileSync('git', ['-C', root, 'log', `--since=${since.toISOString()}`, '--format=%h%x1f%cI%x1f%s'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
  } catch { out = '' }
  const commits = out.split('\n').filter(Boolean).flatMap((line) => {
    const [hash, date, subject] = line.split('\x1f')
    const task = subject?.match(/^task\(([a-z0-9-]+)\)/)?.[1]
    return task ? [{ hash, at: new Date(date), task }] : []
  })
  commitCache.set(key, { at: Date.now(), commits })
  if (commitCache.size > 200) commitCache.delete(commitCache.keys().next().value)
  return commits
}

// The window: since 22:00 last night (or 22:00 today, once it is past 22:00), or the last N
// hours, or since a given time; until now.
export function nightWindow(now = new Date(), { hours = null, since = null } = {}) {
  if (since) {
    const s = new Date(since)
    if (!Number.isNaN(+s) && s < now) return { since: s, until: now, label: `since ${s.toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` }
  }
  const h = Number(hours)
  if (h > 0 && h <= 24 * 14) return { since: new Date(+now - h * 3600 * 1000), until: now, label: `last ${h} hour${h === 1 ? '' : 's'}` }
  const s = new Date(now)
  s.setHours(22, 0, 0, 0)
  if (s > now) s.setDate(s.getDate() - 1)
  return { since: s, until: now, label: localDay(s) === localDay(now) ? 'since 22:00' : 'since 22:00 yesterday' }
}

const clip = ([a, b], win) => [Math.max(+a, +win.since), Math.min(+b, +win.until)]
const seconds = (spans) => Math.round(spans.reduce((n, [a, b]) => n + Math.max(0, b - a), 0) / 1000)
// The time covered by at least one span: two checkouts running at once count once.
export function unionSeconds(spans) {
  const s = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  let total = 0
  let cur = null
  for (const [a, b] of s) {
    if (!cur || a > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [a, b] } else cur[1] = Math.max(cur[1], b)
  }
  if (cur) total += cur[1] - cur[0]
  return Math.round(total / 1000)
}

// One checkout's night. `running`: a loop is running there now, so its last run lasts until now.
// `statuses`: Map task id → status in that checkout, to count only tasks that are done.
// `skip`: commit hashes already counted for another checkout of the same project (a worktree's
// branch carries the commits it was made from).
// A task counts as done by a loop when its commit falls inside one of this checkout's runs;
// task commits in the window outside any run (by hand, or an interactive session) are `other_tasks`.
export function checkoutNight(root, win, { running = false, statuses = null, runs = runsOf(root), commits = null, skip = null } = {}) {
  const all = runs.map((r) => ({ ...r }))
  if (running && all.length) {
    const last = all.at(-1)
    last.ended_at = new Date(Math.max(+last.ended_at, +win.until))
    last.open = true
  }
  const inWin = all.filter((r) => { const [a, b] = clip([r.started_at, r.ended_at], win); return b > a })
  const spans = inWin.map((r) => clip([r.started_at, r.ended_at], win))
  const mine = (commits ?? taskCommits(root, win.since)).filter((c) => c.at >= win.since && c.at <= win.until && !skip?.has(c.hash))
  // A loop commits after its header and before its last line (a workflow merge can land just
  // after it). Each task is judged by its latest commit: a task the loop left blocked and a
  // person finished later is theirs.
  const during = (c) => inWin.some((r) => +c.at >= +r.started_at && +c.at <= +r.ended_at + 120e3)
  const latest = new Map()
  for (const c of mine) if (!latest.has(c.task) || c.at > latest.get(c.task).at) latest.set(c.task, c)
  const finished = [...latest.values()].filter((c) => !statuses || statuses.get(c.task) === 'done')
  const byLoop = finished.filter(during).map((c) => c.task)
  const other = finished.filter((c) => !during(c)).map((c) => c.task)
  return {
    ran_seconds: seconds(spans),
    spans,
    runs: inWin.length,
    iterations: inWin.reduce((n, r) => n + r.iterations.filter((t) => t >= win.since && t <= win.until).length, 0),
    first_start: inWin[0] ? new Date(Math.max(+inWin[0].started_at, +win.since)).toISOString() : null,
    last_end: inWin.length ? new Date(Math.min(+inWin.at(-1).ended_at, +win.until)).toISOString() : null,
    running: !!running,
    tasks: byLoop,
    other_tasks: other,
    hashes: mine.map((c) => c.hash),
  }
}

// A project's night, over all its checkouts. `parts`: [{ name, branch, night }].
export function projectNight(parts, win) {
  const tasks = [...new Set(parts.flatMap((p) => p.night.tasks))]
  const other = [...new Set(parts.flatMap((p) => p.night.other_tasks ?? []))].filter((t) => !tasks.includes(t))
  const spans = parts.flatMap((p) => p.night.spans)
  const starts = parts.map((p) => p.night.first_start).filter(Boolean).sort()
  const ends = parts.map((p) => p.night.last_end).filter(Boolean).sort()
  return {
    since: win.since.toISOString(),
    until: win.until.toISOString(),
    label: win.label,
    ran_seconds: parts.reduce((n, p) => n + p.night.ran_seconds, 0),
    wall_seconds: unionSeconds(spans),
    runs: parts.reduce((n, p) => n + p.night.runs, 0),
    iterations: parts.reduce((n, p) => n + p.night.iterations, 0),
    tasks_done: tasks.length,
    tasks,
    other_tasks_done: other.length,
    first_start: starts[0] ?? null,
    last_end: ends.at(-1) ?? null,
    running: parts.some((p) => p.night.running),
    checkouts: parts.map((p) => ({
      name: p.name, branch: p.branch, ran_seconds: p.night.ran_seconds, runs: p.night.runs,
      iterations: p.night.iterations, tasks_done: p.night.tasks.length, tasks: p.night.tasks,
      first_start: p.night.first_start, last_end: p.night.last_end, running: p.night.running,
    })),
    _spans: spans,
  }
}

// Every project together. `items`: [{ slug, night }] where night is a projectNight.
export function totalNight(items, win) {
  return {
    since: win.since.toISOString(),
    until: win.until.toISOString(),
    label: win.label,
    ran_seconds: items.reduce((n, i) => n + i.night.ran_seconds, 0),
    wall_seconds: unionSeconds(items.flatMap((i) => i.night._spans ?? [])),
    runs: items.reduce((n, i) => n + i.night.runs, 0),
    iterations: items.reduce((n, i) => n + i.night.iterations, 0),
    tasks_done: items.reduce((n, i) => n + i.night.tasks_done, 0),
    other_tasks_done: items.reduce((n, i) => n + (i.night.other_tasks_done ?? 0), 0),
    projects: items.filter((i) => i.night.runs || i.night.tasks_done).map((i) => ({
      slug: i.slug, ran_seconds: i.night.ran_seconds, wall_seconds: i.night.wall_seconds, runs: i.night.runs,
      tasks_done: i.night.tasks_done, running: i.night.running,
    })),
  }
}

// "5h 12m", "48m", "0m".
export function hm(sec) {
  const m = Math.round((sec ?? 0) / 60)
  return m >= 60 ? `${Math.floor(m / 60)}h ${pad(m % 60)}m` : `${m}m`
}

// Drop internal fields before a night goes out as JSON.
export const publicNight = (n) => { if (!n) return n; const { _spans, ...rest } = n; return rest }
