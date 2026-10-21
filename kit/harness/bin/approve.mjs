#!/usr/bin/env node
// Decide on a task the workflow left waiting for you (status `approve`): merge it, or send it
// back to a builder with a note. (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
//   node harness/bin/approve.mjs <task>                      merge wf/<task> into the current branch
//   node harness/bin/approve.mjs <task> --send-back "note"   back to todo; the branch is kept
//
// Nothing is pushed. The decision is also written to the run that left the task waiting, so
// net-werk shows who approved what.

import { readdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { mergeBranch } from './workflow.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
process.chdir(ROOT)
const [id, flag, ...rest] = process.argv.slice(2)
const fail = (msg) => { console.error(`✗ ${msg}`); process.exit(1) }
if (!id) fail('usage: approve.mjs <task> [--send-back "note"]')

const graph = (...args) => execFileSync('node', ['harness/bin/graph.mjs', ...args], { encoding: 'utf8' })
const brief = graph('brief', id)
const field = (name) => brief.match(new RegExp(`^${name}:\\s+(.*)$`, 'm'))?.[1]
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
  const res = await mergeBranch(id, field('title') ?? id, branch, join(ROOT, 'harness', '.worktrees', id), 'Built and reviewed by the workflow, approved by hand,')
  if (!res.ok) fail(res.note)
  record({ decision: 'approved', commit: res.commit })
  console.log(`✓ ${id} merged (${res.commit})`)
}
