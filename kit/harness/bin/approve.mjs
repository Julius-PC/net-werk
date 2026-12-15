#!/usr/bin/env node
// Decide on a task the workflow left waiting for you (status `approve`): merge it, or send it
// back to a builder with a note. (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
//   node harness/bin/approve.mjs <task>                      merge wf/<task> into the current branch
//   node harness/bin/approve.mjs <task> --send-back "note"   back to todo; the branch is kept
//
// Approving merges the task as a batch of one (batch-merge.mjs): merged with the current branch
// in a throwaway worktree, the full suite run once there, and landed only if it passes. Nothing is
// pushed. What merges is a commit that passed the task's checks. A branch that changed since (a person
// settled a conflict on it, or a commit came late) goes through the checks again first; if what
// changed would have had a reviewer (it changes what checks the work, or is sensitive or big), the
// task keeps waiting with that as its reason, for a second approval. The decision is also written to
// the run that left the task waiting, so net-werk shows who approved what.

import { readdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { runBatch } from './batch-merge.mjs'
import { prepareWorktree } from './packages.mjs'
import { projectSettings, testsOf } from './settings.mjs'
import { checksStep } from './checks.mjs'
import { lateChanges, reviewNeeded } from './triage.mjs'
import { parseFrontmatter } from './graph.mjs'
import { clip } from './proc.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
process.chdir(ROOT)
const [id, flag, ...rest] = process.argv.slice(2)
const fail = (msg) => { console.error(`✗ ${msg}`); process.exit(1) }
if (!id) fail('usage: approve.mjs <task> [--send-back "note"]')

const graph = (...args) => execFileSync('node', ['harness/bin/graph.mjs', ...args], { encoding: 'utf8' })
if (!existsSync(join(ROOT, 'harness', 'graph', `${id}.md`))) fail(`no such task: ${id}`)
const file = readFileSync(join(ROOT, 'harness', 'graph', `${id}.md`), 'utf8')
const status = file.match(/^status:\s*(\S+)/m)?.[1]
if (status !== 'approve') fail(`${id} is '${status}', not waiting for approval`)
const branch = file.match(/^branch:\s*(\S+)/m)?.[1] ?? `wf/${id}`

// The newest run that left this task waiting.
function runFor(task) {
  const dir = join(ROOT, 'harness', 'runs')
  if (!existsSync(dir)) return null
  for (const r of readdirSync(dir).sort().reverse()) {
    const p = join(dir, r, 'events.jsonl')
    if (existsSync(p) && readFileSync(p, 'utf8').includes(`"approval-wait"`) && readFileSync(p, 'utf8').includes(`"task":"${task}"`)) return { id: r, path: p }
  }
  return null
}
const record = (fields) => {
  const r = runFor(id)
  if (r) appendFileSync(r.path, JSON.stringify({ t: new Date().toISOString(), event: 'approval', run: r.id, task: id, step: 'approve', by: process.env.USER ?? 'you', ...fields }) + '\n')
}

/** Keep the task file as it is now in a commit of its own. */
const commitTask = (what, note) => {
  const path = join('harness', 'graph', `${id}.md`)
  execFileSync('git', ['add', path])
  execFileSync('git', ['commit', '-qm', `workflow(${id}): ${what}`, '-m', note, '--', path])
}

if (flag === '--send-back') {
  const note = rest.join(' ').trim() || 'Sent back without a note.'
  graph('set', id, 'todo', '--notes', `Sent back by a person: ${note}`)
  commitTask('sent back', note)
  record({ decision: 'sent back', note })
  console.log(`↺ ${id} → todo (the branch ${branch} is kept; the next builder continues from it)`)
} else {
  if (branch !== `wf/${id}`) fail(`${id} is on ${branch}; approve merges wf/${id} only`)
  const settings = projectSettings(ROOT)
  const base = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()
  const { checked: was, sensitive } = parseFrontmatter(file, `${id}.md`).data
  const checked = was ? String(was) : null
  const tip = execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim()
  let commit = tip
  if (checked !== tip) {
    const since = checked ? `since its checks (${checked.slice(0, 7)}, now ${tip.slice(0, 7)})` : 'since its checks (none are recorded)'
    console.log(`» ${branch} has changed ${since}: checking it again`)
    const wt = join(ROOT, 'harness', '.worktrees', id)
    if (!existsSync(wt)) execFileSync('git', ['worktree', 'add', '-q', wt, branch])
    await prepareWorktree(id, wt, { main: ROOT, settings, say: (l) => console.log(l) })
    const c = await checksStep({ wt, base, task: id, tests: testsOf(settings), minutes: settings.checks_timeout_minutes })
    if (c.outcome !== 'pass') fail(`${id} was not merged: ${branch} has changed ${since} and does not pass them now:\n${c.findings}`)
    commit = c.commit
    const review = reviewNeeded({ settings, ...(await lateChanges({ cwd: ROOT, base, checked, commit, main: ROOT, settings })) })
    if (review.sensitive || review.big) {
      const reason = `It changed after its checks, and passed them again: ${review.why}`
      graph('set', id, 'approve', '--sensitive', clip([reason, sensitive].filter(Boolean).join(' Also: '), 600), '--checked', commit)
      commitTask('asks again', reason)
      record({ event: 'approval-wait', reason, branch })
      fail(`${id} was not merged: ${branch} has changed ${since}. It passes them again, but ${review.why}. Look at what changed${checked ? ` (git diff ${checked.slice(0, 7)} ${commit.slice(0, 7)})` : ''}, then approve it again.`)
    }
    console.log(`» ${branch} passed its checks again`)
  }
  const res = await runBatch([id], {
    root: ROOT, base, commits: { [id]: commit }, minutes: settings.checks_timeout_minutes, say: (l) => console.log(l),
    prepare: (wt) => prepareWorktree(id, wt, { main: ROOT, settings, own: true, say: (l) => console.log(l) }),
  })
  if (!res.merged.length) fail(`${id} was not merged: ${res.sentBack[0]?.failing.join('; ') ?? 'the base kept moving; approve it again'}`)
  const merged = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  record({ decision: 'approved', commit: merged })
  console.log(`✓ ${id} merged (${merged})`)
}
