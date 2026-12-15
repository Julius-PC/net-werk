#!/usr/bin/env node
// Decide on a task the workflow left waiting for you (status `approve`): merge it, or send it
// back to a builder with a note. (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
//   node harness/bin/approve.mjs <task>                      merge wf/<task> into the current branch
//   node harness/bin/approve.mjs <task> --send-back "note"   back to todo; the branch is kept
//
// Approving merges the task as a batch of one (batch-merge.mjs): merged with the current branch
// in a throwaway worktree, the full suite run once there, and landed only if it passes. Nothing is
// pushed. What merges is the commit the person was asked about, and it passed the task's checks. A
// branch that changed since (a person settled a conflict on it, or a commit came late) goes through
// the checks again and the task keeps waiting, with what changed as its reason, for a second
// approval. No late change is judged too small to ask about. The decision is also written to
// the run that left the task waiting, so net-werk shows who approved what.

import { readdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { runBatch } from './batch-merge.mjs'
import { prepareWorktree } from './packages.mjs'
import { projectSettings, testsOf } from './settings.mjs'
import { checksStep } from './checks.mjs'
import { branchChanges, reviewNeeded } from './triage.mjs'
import { parseFrontmatter } from './graph.mjs'
import { clip, fields, git, tryGit } from './proc.mjs'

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
  const base = git(ROOT, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (base === 'HEAD') fail('the main checkout is not on a branch, so there is nothing to merge into')
  const task = parseFrontmatter(file, `${id}.md`).data
  const commit = tryGit(ROOT, ['rev-parse', '--verify', `refs/heads/${branch}`]) ?? fail(`there is no branch ${branch}`)
  if (String(task.checked ?? '') !== commit) await askAgain({ settings, base, task, tip: commit })
  const res = await runBatch([id], {
    root: ROOT, base, commits: { [id]: commit }, minutes: settings.checks_timeout_minutes, say: (l) => console.log(l),
    prepare: (wt) => prepareWorktree(id, wt, { main: ROOT, settings, own: true, say: (l) => console.log(l) }),
  })
  if (!res.merged.length) fail(`${id} was not merged: ${res.sentBack[0]?.failing.join('; ') ?? 'the base kept moving; approve it again'}`)
  const merged = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  record({ decision: 'approved', commit: merged })
  console.log(`✓ ${id} merged (${merged})`)
}

/** The branch is not at the commit the person was asked about: check it, and ask about it as it is
 *  now. Always ends the process: nothing merges on this approval. */
async function askAgain({ settings, base, task, tip }) {
  const names = (...range) => fields(git(ROOT, ['diff', '--no-renames', '--name-only', '-z', ...range]))
  const changes = (to) => names(`${base}...${to}`)
  if (!changes(tip).length) fail(`${branch} has nothing to merge into ${base} any more. Put its work back, or send the task back.`)
  const old = task.checked && tryGit(ROOT, ['cat-file', '-e', `${task.checked}^{commit}`]) !== null ? String(task.checked) : null
  console.log(`» ${branch} has changed since its checks${old ? ` (${old.slice(0, 7)}, now ${tip.slice(0, 7)})` : ''}: checking it again`)
  const wt = join(ROOT, 'harness', '.worktrees', id)
  tryGit(ROOT, ['worktree', 'prune'])
  if (!existsSync(wt) && tryGit(ROOT, ['worktree', 'add', '-q', wt, branch]) === null) fail(`${branch} cannot be checked out in harness/.worktrees/${id}: is it checked out somewhere else?`)
  await prepareWorktree(id, wt, { main: ROOT, settings, say: (l) => console.log(l) })
  const c = await checksStep({ wt, base, task: id, tests: testsOf(settings), minutes: settings.checks_timeout_minutes })
  if (readFileSync(join(ROOT, 'harness', 'graph', `${id}.md`), 'utf8') !== file) fail(`${id} was decided while its checks ran; nothing was merged`)
  if (c.outcome !== 'pass') fail(`${id} was not merged: ${branch} has changed since its checks and does not pass them now:\n${c.findings}`)
  // What the whole branch does to the base now, not only what is new on it: a merge that kept the
  // branch's old copy of a file undoes what the base changed there, and shows only this way.
  const review = reviewNeeded({ task, settings, ...(await branchChanges({ cwd: ROOT, base, commit: c.commit, main: ROOT, settings })) })
  const now = changes(c.commit)
  const before = old ? changes(old) : now
  const gone = before.filter((p) => !now.includes(p))
  const moved = old ? names(old, c.commit) : []
  const late = now.filter((p) => moved.includes(p) || !before.includes(p))
  const list = (paths) => `${paths.slice(0, 6).join(', ')}${paths.length > 6 ? ` and ${paths.length - 6} more` : ''}`
  const what = [review.why, gone.length && `it no longer changes ${list(gone)}`, late.length && `changed since: ${list(late)}`, `${now.length} file(s) in all`].filter(Boolean).join('; ')
  const first = String(task.sensitive ?? '').split(' Before that: ').at(-1)
  const reason = `It changed after its checks, and passed them again: ${clip(what, 600)}. All of it: git diff ${base}...${c.commit.slice(0, 10)}`
  graph('set', id, 'approve', '--sensitive', `${reason}${first ? ` Before that: ${clip(first, 300)}` : ''}`, '--checked', c.commit)
  commitTask('asks again', reason)
  record({ event: 'approval-wait', reason, branch })
  fail(`${id} was not merged yet. ${reason}\nLook at it, then approve it again.`)
}
