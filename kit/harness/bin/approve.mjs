#!/usr/bin/env node
// Decide on a task the workflow left waiting for you (status `approve`): merge it, or send it
// back to a builder with a note. (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
//   node harness/bin/approve.mjs <task>                      merge wf/<task> into the current branch
//   node harness/bin/approve.mjs <task> --send-back "note"   back to todo; the branch is kept
//
// Approving merges the task as a batch of one (batch-merge.mjs): merged with the current branch
// in a throwaway worktree, the full suite run once there, and landed only if it passes. Nothing is pushed. The decision is also written to the run that left the task waiting, so
// net-werk shows who approved what.

import { readdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { runBatch } from './batch-merge.mjs'
import { prepareWorktree } from './packages.mjs'
import { projectSettings, testsOf } from './settings.mjs'
import { editedTests } from './test-rules.mjs'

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

if (flag === '--send-back') {
  const note = rest.join(' ').trim() || 'Sent back without a note.'
  graph('set', id, 'todo', '--notes', `Sent back by a person: ${note}`)
  const file = join('harness', 'graph', `${id}.md`)
  execFileSync('git', ['add', file])
  execFileSync('git', ['commit', '-qm', `workflow(${id}): sent back`, '-m', note, '--', file])
  record({ decision: 'sent back', note })
  console.log(`↺ ${id} → todo (the branch ${branch} is kept; the next builder continues from it)`)
} else {
  if (branch !== `wf/${id}`) fail(`${id} is on ${branch}; approve merges wf/${id} only`)
  const settings = projectSettings(ROOT)
  const base = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()
  // A person decides on the branch as it is now (they may have settled a conflict on it by hand), so
  // that commit is what merges; commits made since its checks are named.
  const tip = execFileSync('git', ['rev-parse', branch], { encoding: 'utf8' }).trim()
  const checked = file.match(/^checked:\s*(\S+)/m)?.[1]
  if (checked && checked !== tip) console.log(`» ${branch} has changed since its checks passed (${checked.slice(0, 7)}, now ${tip.slice(0, 7)})`)
  // The full run below does not know what the tests were before: that rule is checked here.
  const edits = editedTests(ROOT, { base, task: id, tests: testsOf(settings), commit: tip })
  if (!edits.ok) fail(`${id} was not merged: ${edits.detail}`)
  const res = await runBatch([id], {
    root: ROOT, base, commits: { [id]: tip }, minutes: settings.checks_timeout_minutes, say: (l) => console.log(l),
    prepare: (wt) => prepareWorktree(id, wt, { main: ROOT, settings, own: true, say: (l) => console.log(l) }),
  })
  if (!res.merged.length) fail(`${id} was not merged: ${res.sentBack[0]?.failing.join('; ') ?? 'the base kept moving; approve it again'}`)
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  record({ decision: 'approved', commit })
  console.log(`✓ ${id} merged (${commit})`)
}
