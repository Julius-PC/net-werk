// Running the gates for the workflow runner and the batch merge: under a time limit that stops
// every process the gates started, one full run at a time across the repo, and read back into a
// short summary of what failed. (From the net-werk kit; first built in a project's harness after
// a checks run hung at 0% CPU for almost three hours.)

import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const clip = (s, n) => { const o = one(s); return o.length > n ? o.slice(0, n - 1) + '…' : o }
const clipEnd = (s, n) => { const o = one(s); return o.length > n ? '…' + o.slice(-(n - 1)) : o }

/* ---------- reading test output ----------------------------------------------------------- */

/** A test marked TODO or SKIP, in TAP ("# TODO") or spec ("✖ name (1.2ms) # message") output. */
const DIRECTIVE = /(?<!\\)#\s*(TODO|SKIP)\b|^✖ .*\(\d[\d.]*ms\) # /i

/** The lines naming failed tests in node --test output (TAP "not ok 3 - name", or spec "✖ name"). */
export const failingTests = (out) => [...new Set(String(out ?? '').split('\n')
  .map((l) => l.trim())
  .filter((l) => (/^not ok \d+ - /.test(l) || /^✖ (?!failing tests:)/.test(l)) && !DIRECTIVE.test(l))
  .map((l) => l.slice(0, 200)))].slice(0, 60)

/** From verify.mjs's output: the gates it marked ✗, the failing tests in the failed gate's detail,
 *  and the detail's last lines. */
export function gateFailure(out, lines = 8) {
  const s = String(out ?? '')
  const gates = [...new Set([...s.matchAll(/^✗ (?!gate ')(\S+)/gm)].map((m) => m[1]))]
  const at = s.lastIndexOf("✗ gate '")
  const detail = at < 0 ? s : s.slice(at)
  return { gates, tests: failingTests(detail), last: detail.split('\n').filter((l) => l.trim()).slice(-lines) }
}

/** What failed in a verify run, in one line of at most ~600 characters. */
export function gateFailureSummary(out) {
  const f = gateFailure(out)
  const gates = f.gates.length ? `gate ${clip(f.gates.join(', '), 80)} failed` : 'no gate marked ✗'
  const tests = f.tests.length ? `; failing tests: ${clip(f.tests.join(' ⏎ '), 180)}` : ''
  return `${gates}${tests}; last lines: ${clipEnd(f.last.join(' ⏎ '), 300)}`
}

/* ---------- the gates under a time limit ------------------------------------------------------ */

export const gatesTimedOut = (minutes) => `the gates ran over ${minutes} minutes and were stopped`

/**
 * `node harness/bin/verify.mjs ...args` in `cwd`, stopped past `minutes`. The gates run in a
 * process group of their own (listed in `groups`, so stopping the runner stops them too), and at
 * the limit the whole group is stopped: SIGTERM, then SIGKILL after `graceMs`. Killing verify.mjs
 * alone would leave its tests and builds running and holding its pipes. `env` adds variables.
 * Resolves once every holder of the pipes has gone: { ok, timedOut, stdout, stderr }.
 */
export function runGates(cwd, args, { minutes, groups = new Set(), graceMs = 5000, env = {} }) {
  return new Promise((res) => {
    const child = spawn('node', ['harness/bin/verify.mjs', ...args], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
    let stdout = '', stderr = '', timedOut = false, hard = null
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    if (child.pid) groups.add(child.pid)
    const stop = (sig) => { try { process.kill(-child.pid, sig) } catch { /* the group is gone */ } }
    const limit = setTimeout(() => {
      timedOut = true
      stop('SIGTERM')
      hard = setTimeout(() => stop('SIGKILL'), graceMs)
    }, minutes * 60_000)
    // verify.mjs may end on SIGTERM while its gates, in the same group, carry on.
    child.on('exit', () => { if (timedOut) stop('SIGKILL') })
    const done = (r) => { clearTimeout(limit); clearTimeout(hard); groups.delete(child.pid); res(r) }
    child.on('close', (code) => done({ ok: !timedOut && code === 0, timedOut, stdout, stderr }))
    child.on('error', (e) => done({ ok: false, timedOut: false, stdout, stderr: `${stderr}${e}` }))
  })
}

/** The checks step: every gate once in the task's worktree `wt`, the tests limited to those the
 *  branch affects. Returns { outcome: 'pass' | 'fail', findings, note, output }. */
export async function checksStep({ wt, base, minutes, groups, graceMs }) {
  const r = await runGates(wt, [], { minutes, groups, graceMs, env: { HARNESS_BASE: base } })
  const output = `${r.stdout}${r.stderr}`
  if (r.timedOut) return { outcome: 'fail', findings: `- ${gatesTimedOut(minutes)}`, note: 'gates stopped at the time limit', output }
  if (!r.ok) return { outcome: 'fail', findings: `- the gates failed: ${gateFailureSummary(output)}`, note: 'gates failed', output }
  const summary = r.stdout.split('\n').filter((l) => /^[✓✗] /.test(l)).join(' · ')
  return { outcome: 'pass', findings: null, note: summary ? clip(summary, 200) : null, output }
}

/* ---------- one full run at a time ------------------------------------------------------------- */
// The lock is a folder in the repo's shared git dir, made whole in one step (a rename of a folder
// that already holds its owner), so a second full run finds it taken and waits. A lock whose
// owner process has died is taken over.

/** The lock folder for the repo `cwd` belongs to: the same for the main checkout and every worktree. */
export const lockDir = (cwd) =>
  join(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim(), 'harness-full-run.lock')

const owner = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) } catch { return null } }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

function tryTake(dir, task) {
  const tmp = mkdtempSync(`${dir}.new-`)
  writeFileSync(join(tmp, 'owner.json'), JSON.stringify({ pid: process.pid, task, at: new Date().toISOString() }))
  try { renameSync(tmp, dir); return true } catch { rmSync(tmp, { recursive: true, force: true }) }
  const held = owner(dir)
  if (held && !alive(held.pid)) {
    // Move the dead owner's lock aside, then check it was that one: a waiter that got here first
    // may already have put a live one in its place, which goes back.
    const aside = `${dir}.dead-${process.pid}-${Date.now()}`
    try { renameSync(dir, aside) } catch { return false }
    const moved = owner(aside)
    if (moved && alive(moved.pid)) { try { renameSync(aside, dir) } catch { /* taken meanwhile */ } return false }
    rmSync(aside, { recursive: true, force: true })
    return tryTake(dir, task)
  }
  return false
}

/** Runs `fn` while holding the full-run lock, waiting for any other holder to finish. */
export async function withFullRunLock(fn, { dir, task = '', pollMs = 5000, say = () => {} }) {
  let told = false
  while (!tryTake(dir, task)) {
    if (!told) { say(`» ${task}: waiting for ${owner(dir)?.task || 'another full run'} to finish`); told = true }
    await sleep(pollMs)
  }
  try { return await fn() } finally { rmSync(dir, { recursive: true, force: true }) }
}
