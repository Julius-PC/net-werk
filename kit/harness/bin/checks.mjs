// Running the gates for the workflow runner and the batch merge: under a time limit that stops
// every process the gates started, one full run at a time across the repo, and read back into a
// short summary of what failed. (From the net-werk kit; first built in a project's harness after
// a checks run hung at 0% CPU for almost three hours.)

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { clip, clipEnd, commonDir, fields, git, tryGit } from './proc.mjs'
import { editedTests, untaggedClockTests } from './test-rules.mjs'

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

/** Files in `wt` that differ from its last commit, or that git was told not to look at. The checks
 *  read the files on disk and the merge takes the commit, so the two must be the same. */
function unsaved(wt) {
  const hidden = fields(git(wt, ['ls-files', '-v', '-z'])).filter((l) => !l.startsWith('H ')).map((l) => l.slice(2))
  return [...fields(tryGit(wt, ['status', '--porcelain', '--no-renames', '-z'])).map((l) => l.replace(/^.{0,2} /, '')), ...hidden]
}

/**
 * The checks step for task `task` in its worktree `wt`. The worktree must be on the task's branch
 * with everything committed, and `commit` in the result is what was checked: only that commit may
 * merge. Then the two test rules, from the runner's own copy of test-rules.mjs with the main
 * checkout's `tests` settings: the branch's own copies of those files are the builder's to change,
 * so they cannot be what checks it. Then every gate once, through the branch's verify.mjs, the
 * tests limited to those the branch affects.
 * Returns { outcome: 'pass' | 'fail', commit, findings, note, output }.
 */
export async function checksStep({ wt, base, task, tests, minutes, groups, graceMs }) {
  const refuse = (what, note) => ({ outcome: 'fail', findings: `- ${what}`, note, output: what })
  if (tryGit(wt, ['symbolic-ref', '--short', 'HEAD']) !== `wf/${task}`) return refuse(`the worktree is not on the branch wf/${task}: commit the work there`, 'not on its branch')
  const left = unsaved(wt)
  if (left.length) return refuse(`not committed: ${clip(left.join(', '), 300)}. Commit what belongs to the task and remove the rest`, 'work left uncommitted')
  if (!existsSync(join(wt, 'harness', 'bin', 'verify.mjs'))) return refuse('the branch has no harness/bin/verify.mjs, so nothing can check it', 'no gates')
  const commit = git(wt, ['rev-parse', 'HEAD'])
  const rules = [['test-edits', editedTests(wt, { base, task, tests })], ['time-limit-tags', untaggedClockTests(wt, tests)]]
  const broken = rules.filter(([, r]) => !r.ok)
  if (broken.length) {
    const output = broken.map(([name, r]) => `✗ ${name} (the runner's own check)\n${r.detail}`).join('\n\n')
    return { outcome: 'fail', findings: broken.map(([name, r]) => `- ${name}: ${clip(r.detail, 400)}`).join('\n'), note: `${broken.map(([n]) => n).join(', ')} failed`, output }
  }
  const r = await runGates(wt, [], { minutes, groups, graceMs, env: { HARNESS_BASE: base } })
  const output = `${r.stdout}${r.stderr}`
  if (r.timedOut) return { outcome: 'fail', findings: `- ${gatesTimedOut(minutes)}`, note: 'gates stopped at the time limit', output }
  if (!r.ok) return { outcome: 'fail', findings: `- the gates failed: ${gateFailureSummary(output)}`, note: 'gates failed', output }
  const summary = r.stdout.split('\n').filter((l) => /^[✓✗] /.test(l)).join(' · ')
  return { outcome: 'pass', commit, findings: null, note: summary ? clip(summary, 200) : null, output }
}

/* ---------- one full run at a time ------------------------------------------------------------- */

/** The full-run lock folder (lock.mjs) for the repo `cwd` belongs to: the same for the main
 *  checkout and every worktree, so only one full suite runs at a time across them. */
export const lockDir = (cwd) => join(commonDir(cwd), 'harness-full-run.lock')
