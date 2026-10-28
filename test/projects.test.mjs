// One tab per project: worktrees are checkouts of their repo, not projects of their own. And the
// night's figures: how long loops ran and how many tasks they finished, from the loop logs and
// the task(<id>) commits.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'
import { ownerOf, groupProjects, resolveCheckout } from '../lib/checkouts.mjs'
import { parseRuns, runStart, nightWindow, checkoutNight, projectNight, totalNight, unionSeconds, hm } from '../lib/overnight.mjs'
import { parseLastRun } from '../lib/project.mjs'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'net-werk.mjs')
const pad = (n) => String(n).padStart(2, '0')
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const hms = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
const header = (d) => `════ ${day(d)} ${hms(d)} ════`
const task = (id, status = 'done') => `---\nid: ${id}\ntitle: ${id}\nstatus: ${status}\nowner: agent\n---\nbrief\n`

function harness(root, tasks = { a: 'done', b: 'todo' }) {
  mkdirSync(join(root, 'harness', 'graph'), { recursive: true })
  for (const [id, status] of Object.entries(tasks)) writeFileSync(join(root, 'harness', 'graph', `${id}.md`), task(id, status))
  return root
}

/* ---------- worktrees belong to their repo -------------------------------------- */

test('a worktree folder is a checkout of the repo it was made in', () => {
  assert.deepEqual(ownerOf('/x/yLLM/.claude/worktrees/elated-bose-dcbcde'), { parent: '/x/yLLM', name: 'elated-bose-dcbcde' })
  assert.deepEqual(ownerOf('/x/app/harness/.worktrees/login-form'), { parent: '/x/app', name: 'login-form' })
  assert.equal(ownerOf('/x/yLLM'), null)
  assert.equal(ownerOf('/x/app-seed'), null, 'a folder kept elsewhere is a project of its own')
})

test('a registered worktree joins its repo as one project; its slug never becomes a tab', () => {
  const base = mkdtempSync(join(tmpdir(), 'nw-group-'))
  const repo = harness(join(base, 'shop'))
  const wt = harness(join(repo, '.claude', 'worktrees', 'elated-bose-dcbcde'), { a: 'done', b: 'done' })
  const idle = harness(join(repo, '.claude', 'worktrees', 'quiet-session-1')) // no loop ran here
  const ran = harness(join(repo, '.claude', 'worktrees', 'night-run'))
  writeFileSync(join(ran, 'harness', '.loop.log'), '')
  const other = harness(join(base, 'other'))

  const projects = groupProjects([wt, repo, other])
  assert.deepEqual(projects.map((p) => p.slug), ['other', 'shop'])
  const shop = projects.find((p) => p.slug === 'shop')
  assert.equal(shop.root, repo)
  assert.deepEqual(shop.checkouts.map((c) => c.name), [null, 'elated-bose-dcbcde', 'night-run'])
  assert.ok(!shop.checkouts.some((c) => c.root === idle), 'a worktree no loop ran in is left out')

  // A worktree registered alone (its repo not known yet) still makes a project named after the repo.
  const alone = groupProjects([wt])
  assert.deepEqual(alone.map((p) => p.slug), ['shop'])

  // Old links to the worktree's own name find it inside its project.
  const hit = resolveCheckout(projects, 'elated-bose-dcbcde')
  assert.equal(hit.project.slug, 'shop')
  assert.equal(hit.checkout.root, wt)
  assert.equal(resolveCheckout(projects, 'shop').checkout.root, repo)
  assert.equal(resolveCheckout(projects, 'shop', 'night-run').checkout.root, ran)
  assert.equal(resolveCheckout(projects, 'shop', 'nope'), null)
  assert.equal(resolveCheckout(projects, 'nope'), null)
})

/* ---------- reading runs from a loop log ----------------------------------------- */

test('runs last from their header to their last stamped line, across midnight', () => {
  const start = new Date(2026, 9, 27, 23, 50, 0)
  const log = [
    header(start), '── loop: mode=build max=3 ──', '── iteration 1/3 ──',
    '23:50:05  ▸ read specs/a.md', '23:59:59  ▸ $ npm test', '── iteration 2/3 ──', '00:20:00  agent finished: success in 10s, 3 turns',
    '── reached iteration cap ──', '',
    header(new Date(2026, 9, 28, 1, 0, 0)), '── loop: mode=build max=1 ──', '── iteration 1/1 ──',
  ].join('\n')
  const runs = parseRuns(log)
  assert.equal(runs.length, 2)
  assert.equal(+runs[0].started_at, +start)
  assert.equal(+runs[0].ended_at, +new Date(2026, 9, 28, 0, 20, 0), 'the stamp after midnight is the next day')
  assert.equal(runs[0].iterations.length, 2)
  assert.equal(runs[0].stopped, true)
  assert.equal(+runs[1].ended_at, +runs[1].started_at, 'a run with no stamped line ends where it started')
  assert.equal(runs[1].stopped, false)
})

test('a workflow run header written in UTC is read as UTC', () => {
  const local = new Date(2026, 9, 28, 2, 11, 54)
  const utcHead = local.toISOString().slice(0, 19).replace('T', ' ')
  const started = runStart(utcHead.slice(0, 10), utcHead.slice(11), '02:11:55')
  assert.equal(+started, +local)
  assert.equal(+runStart(day(local), hms(local), '02:11:55'), +local, 'a local header stays local')
  const text = `\n════ ${utcHead} ════\n── loop: mode=workflow max=12 ──\n02:11:55  » picked up\n02:54:55  » waiting for you\nnothing left for the agent — stopping.\n`
  const last = parseLastRun(text, new Date().toISOString())
  assert.equal(last.started_at, local.toISOString())
  assert.equal(last.last_at, new Date(2026, 9, 28, 2, 54, 55).toISOString(), 'it ends the same night, not a day later')
})

/* ---------- the night ------------------------------------------------------------ */

test('the window is since 22:00 last night, or the last N hours', () => {
  const morning = new Date(2026, 9, 28, 9, 30)
  const w = nightWindow(morning)
  assert.equal(+w.since, +new Date(2026, 9, 27, 22, 0))
  assert.equal(w.label, 'since 22:00 yesterday')
  const late = nightWindow(new Date(2026, 9, 28, 23, 15))
  assert.equal(+late.since, +new Date(2026, 9, 28, 22, 0))
  assert.equal(late.label, 'since 22:00')
  const six = nightWindow(morning, { hours: '6' })
  assert.equal(+six.since, +morning - 6 * 3600e3)
  assert.equal(six.label, 'last 6 hours')
  assert.equal(nightWindow(morning, { hours: 'abc' }).label, 'since 22:00 yesterday')
})

test("a checkout's night: time inside the window, and tasks its runs finished", () => {
  const win = { since: new Date(2026, 9, 27, 22, 0), until: new Date(2026, 9, 28, 9, 0), label: 'since 22:00 yesterday' }
  const at = (h, m) => new Date(2026, 9, h < 12 ? 28 : 27, h, m)
  const runs = [
    { started_at: at(21, 0), ended_at: at(22, 30), iterations: [at(21, 5), at(22, 10)] }, // half inside
    { started_at: at(2, 0), ended_at: at(4, 0), iterations: [at(2, 1), at(3, 0)] },
  ]
  const commits = [
    { hash: 'c5', at: at(8, 0), task: 'e' }, // after the run, by hand
    { hash: 'c4', at: at(3, 30), task: 'd' }, // the loop's, but d is now blocked
    { hash: 'c3', at: at(3, 0), task: 'c' },
    { hash: 'c2', at: at(2, 30), task: 'b' }, // also counted for another checkout already
    { hash: 'c1', at: at(22, 20), task: 'a' },
    { hash: 'c0', at: at(20, 0), task: 'z' }, // before the window
  ]
  const statuses = new Map([['a', 'done'], ['b', 'done'], ['c', 'done'], ['d', 'blocked'], ['e', 'done'], ['z', 'done']])
  const n = checkoutNight('/nowhere', win, { runs, commits, statuses, skip: new Set(['c2']) })
  assert.equal(n.ran_seconds, 30 * 60 + 2 * 3600)
  assert.equal(n.runs, 2)
  assert.equal(n.iterations, 3)
  assert.deepEqual(n.tasks.sort(), ['a', 'c'])
  assert.deepEqual(n.other_tasks, ['e'])
  assert.equal(n.first_start, win.since.toISOString())
  assert.equal(n.last_end, at(4, 0).toISOString())

  // A loop running now lasts until now.
  const live = checkoutNight('/nowhere', win, { runs: [{ started_at: at(8, 0), ended_at: at(8, 10), iterations: [] }], commits: [], running: true })
  assert.equal(live.ran_seconds, 3600)
  assert.equal(live.running, true)
})

test('a project adds its checkouts; side by side counts once on the clock', () => {
  const win = { since: new Date(0), until: new Date(10 * 3600e3), label: 'x' }
  const night = (a, b, tasks) => ({ ran_seconds: (b - a) * 3600, spans: [[a * 3600e3, b * 3600e3]], runs: 1, iterations: 1, first_start: null, last_end: null, running: false, tasks, other_tasks: [] })
  const p = projectNight([{ name: null, branch: 'main', night: night(1, 3, ['a']) }, { name: 'wt', branch: 'claude/wt', night: night(2, 5, ['a', 'b']) }], win)
  assert.equal(p.ran_seconds, 5 * 3600)
  assert.equal(p.wall_seconds, 4 * 3600)
  assert.equal(p.tasks_done, 2, 'a task done in two checkouts counts once')
  assert.deepEqual(p.checkouts.map((c) => c.name), [null, 'wt'])
  const t = totalNight([{ slug: 'shop', night: p }, { slug: 'idle', night: projectNight([], win) }], win)
  assert.equal(t.ran_seconds, 5 * 3600)
  assert.equal(t.tasks_done, 2)
  assert.deepEqual(t.projects.map((x) => x.slug), ['shop'], 'a project that did nothing is left out of the list')
  assert.equal(unionSeconds([[0, 1000], [500, 2000], [3000, 4000]]), 3)
  assert.equal(hm(5 * 3600 + 12 * 60), '5h 12m')
  assert.equal(hm(48 * 60), '48m')
})

/* ---------- the server ------------------------------------------------------------ */

const git = (cwd, args, env = {}) => execFileSync('git', args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).toString()

test('/api/projects lists one project per repo, with its worktree and the night inside it', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'nw-api-'))
  const code = join(base, 'code')
  const repo = harness(join(code, 'shop'), { a: 'done', b: 'todo' })
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'plan: start'])
  const wt = join(repo, '.claude', 'worktrees', 'elated-bose-dcbcde')
  git(repo, ['worktree', 'add', '-q', '-b', 'claude/elated-bose-dcbcde', wt])
  harness(wt, { a: 'done', b: 'done' })
  // A run in the worktree from 3 hours ago to 1 hour ago, with b's commit in the middle of it.
  const now = Date.now()
  const s = new Date(now - 3 * 3600e3)
  const e = new Date(now - 3600e3)
  const mid = new Date(now - 2 * 3600e3)
  appendFileSync(join(wt, 'harness', '.loop.log'), [header(s), '── loop: mode=build max=2 ──', '── iteration 1/2 ──', `${hms(s)}  ▸ read specs`, `${hms(e)}  agent finished: success in 1s, 1 turns`, '── reached iteration cap ──', ''].join('\n'))
  const when = { GIT_COMMITTER_DATE: mid.toISOString(), GIT_AUTHOR_DATE: mid.toISOString() }
  git(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'task(b): b'], when)
  // The registry has the worktree's path, as `net-werk start` run inside it leaves it.
  const config = join(base, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'projects.json'), JSON.stringify({ projects: [wt] }))

  const port = 4700 + Math.floor(Math.random() * 200)
  const srv = spawn(process.execPath, [BIN, 'serve', '--port', String(port), '--read-only'], { env: { ...process.env, NET_WERK_CONFIG: config, NET_WERK_DISCOVER: code }, stdio: 'ignore' })
  t.after(() => srv.kill())
  const get = async (path) => {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`http://127.0.0.1:${port}${path}`); return { status: r.status, body: await r.json() } } catch { await new Promise((ok) => setTimeout(ok, 100)) }
    }
    throw new Error('server did not answer')
  }

  const list = (await get('/api/projects?hours=6')).body
  assert.deepEqual(list.map((p) => p.slug), ['shop'], 'no tab named after the worktree')
  const [shop] = list
  for (const k of ['slug', 'root', 'counts', 'total', 'running']) assert.ok(k in shop, `${k} is still there for Keng`)
  assert.equal(shop.root, repo)
  assert.equal(shop.counts.done, 1)
  assert.equal(shop.total, 2)
  assert.deepEqual(shop.worktrees.map((w) => [w.name, w.branch, w.counts.done]), [['elated-bose-dcbcde', 'claude/elated-bose-dcbcde', 2]])
  assert.equal(shop.overnight.runs, 1)
  assert.ok(Math.abs(shop.overnight.ran_seconds - 7200) <= 2, `ran ${shop.overnight.ran_seconds}s`)
  assert.deepEqual(shop.overnight.tasks, ['b'])

  const snap = (await get('/api/projects/shop?wt=elated-bose-dcbcde')).body
  assert.equal(snap.name, 'shop')
  assert.equal(snap.checkout.name, 'elated-bose-dcbcde')
  assert.equal(snap.counts.done, 2)
  assert.deepEqual(snap.checkouts.map((c) => c.name), [null, 'elated-bose-dcbcde'])
  const legacy = (await get('/api/projects/elated-bose-dcbcde')).body
  assert.equal(legacy.checkout.root, wt, 'an old link to the worktree still opens it')
  assert.equal((await get('/api/projects/shop')).body.checkout.main, true)
  assert.equal((await get('/api/projects/shop?wt=nope')).status, 404)

  const night = (await get('/api/overnight?hours=6')).body
  assert.equal(night.label, 'last 6 hours')
  assert.equal(night.tasks_done, 1)
  assert.deepEqual(night.projects.map((p) => p.slug), ['shop'])
})

test('the page sends the worktree being shown with every action, so ■ stops the right loop', async () => {
  const { readFileSync } = await import('node:fs')
  const js = readFileSync(join(dirname(BIN), '..', 'public', 'app.js'), 'utf8')
  assert.match(js, /new EventSource\(`\/api\/projects\/\$\{encodeURIComponent\(slug\)\}\/events\$\{wtQuery\(\)\}`\)/)
  assert.match(js, /\/tasks\/\$\{encodeURIComponent\(id\)\}\$\{decide \? `\/\$\{what\}` : ''\}\$\{wtQuery\(\)\}/)
  assert.match(js, /\/loop\/\$\{action\}\$\{wt \? `\?wt=\$\{encodeURIComponent\(wt\)\}` : ''\}/)
})
