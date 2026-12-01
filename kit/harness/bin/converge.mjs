#!/usr/bin/env node
// Converge: checks a whole feature against its spec once every task for it is done.
// (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
//   node harness/bin/converge.mjs                  check every feature that is ready
//   node harness/bin/converge.mjs --spec <path>    check one spec now, even if it was checked before
//   node harness/bin/converge.mjs --simulate       no model call: every feature converges, except
//                                                  specs listed in workflow.json simulate.converge_gaps
//
// Each task reviews its own acceptance lines; nothing checks that the tasks together build what
// the spec asks for. This does. A feature is every task with the same `spec:` file (an #anchor is
// ignored). When all its tasks are done (dropped ones left out), a fresh read-only "converger"
// agent reads the spec and the code on the base branch, and says whether it has converged. Each
// gap it finds becomes a new task with the same spec, so the next run builds it, and the feature
// is checked again once those are done. A gap that needs a person's decision becomes a blocked
// task for the board. After max_converge_rounds rounds without converging, the feature stops and
// is reported as stuck.
//
// Writes harness/graph/<new tasks>.md and harness/converge.json, each round in one commit.
// The last line printed is `CONVERGE {json}` for the workflow runner.

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { parseFrontmatter, serialize } from './graph.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/* ---------- pure parts (tested in net-werk's test/converge.test.mjs) ---------- */

// The spec file a task belongs to, without any #anchor; null when it has none.
export const specOf = (task) => (task.spec ? String(task.spec).split('#')[0].trim() || null : null)

// Same spec text and same done tasks = same state; a changed spec or a newly done task changes it.
export function featureKey(specText, doneIds) {
  return createHash('sha256').update(String(specText)).update('\n' + [...doneIds].sort().join(',')).digest('hex').slice(0, 16)
}

// Which features to check now. `specs` maps a spec path to its text (null when the file is gone).
// A feature is ready when it has live tasks and all of them are done. One already checked in this
// exact state is skipped; one that used up its rounds without converging is stuck.
export function featuresToCheck(tasks, specs, state, maxRounds, only = null) {
  const bySpec = new Map()
  for (const t of tasks) {
    const s = specOf(t)
    if (s && t.status !== 'dropped') bySpec.set(s, [...(bySpec.get(s) ?? []), t])
  }
  const check = []
  const stuck = []
  for (const [spec, live] of bySpec) {
    if (only && spec !== only) continue
    if (specs[spec] == null || !live.every((t) => t.status === 'done')) continue
    const key = featureKey(specs[spec], live.map((t) => t.id))
    const rec = state[spec]
    if (!only && rec?.key === key) continue
    if (!only && !rec?.converged && (rec?.rounds ?? 0) >= maxRounds) { stuck.push(spec); continue }
    check.push({ spec, key, tasks: live })
  }
  return { check, stuck }
}

// The converger's verdict: the last ```json block (or else the last {...}) with a boolean `converged`.
export function parseConvergence(text) {
  const s = String(text ?? '')
  const blocks = [...s.matchAll(/```json\s*([\s\S]*?)```/g)].map((m) => m[1])
  for (const c of blocks.length ? blocks.reverse() : [s.slice(s.lastIndexOf('{'))]) {
    try {
      const v = JSON.parse(c.trim())
      if (v && typeof v.converged === 'boolean') return { converged: v.converged, gaps: Array.isArray(v.gaps) ? v.gaps : [] }
    } catch { /* try the next */ }
  }
  return null
}

const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '')

// New tasks for a verdict's gaps, with ids that don't clash with `taken`. A gap that needs a
// person's decision is blocked with the question in its notes; the rest are ready to build.
export function gapTasks(verdict, spec, taken, phase) {
  const used = new Set(taken)
  const out = []
  for (const g of verdict.gaps) {
    const t = g.task ?? {}
    const acceptance = (Array.isArray(t.acceptance) ? t.acceptance : []).map(String).filter((a) => a.length >= 8)
    if (!acceptance.length) acceptance.push(`The spec line is met: ${String(g.spec_line ?? g.missing ?? 'see the brief').slice(0, 200)}`)
    let id = slug(t.id || t.title || g.missing) || 'converge-gap'
    for (let n = 2; used.has(id); n += 1) id = `${slug(t.id || t.title || g.missing).slice(0, 44)}-${n}`
    used.add(id)
    const title = String(t.title || `Build what the spec asks: ${id}`).slice(0, 80)
    const needs = g.needs_jc ? String(g.needs_jc) : null
    out.push({
      task: {
        id, title: title.length >= 4 ? title : `Build ${id}`, phase: phase || 'converge',
        status: needs ? 'blocked' : 'todo', owner: 'agent', priority: 2, spec, acceptance,
        notes: needs ? `Needs a decision before it can be built: ${needs} (found by converge)` : 'Found by converge: the spec asks for this and no done task built it.',
      },
      body: [`## Why this task exists`, '', `Converge checked ${spec} after all its tasks were done and found this missing.`, '',
        g.spec_line ? `**The spec says:** ${g.spec_line}` : null, g.missing ? `**What's missing:** ${g.missing}` : null].filter((l) => l !== null).join('\n'),
    })
  }
  return out
}

/* ---------- running it --------------------------------------------------------------- */

const git = (...args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })

function loadTasks() {
  const dir = join(ROOT, 'harness', 'graph')
  return readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md')
    .map((f) => parseFrontmatter(readFileSync(join(dir, f), 'utf8'), f).data)
}

function askConverger(spec, tasks, settings, workflow, simulate) {
  if (simulate) {
    const gaps = (workflow.simulate?.converge_gaps ?? []).includes(spec)
    return gaps
      ? '```json\n' + JSON.stringify({ converged: false, gaps: [{ spec_line: 'The empty state shows a message', missing: 'no empty state', task: { id: 'empty-state', title: 'Show a message when the list is empty', acceptance: ['An empty list shows a one-line message'] } }] }) + '\n```'
      : '```json\n{"converged": true, "gaps": []}\n```'
  }
  const agent = join(ROOT, '.claude', 'agents', 'converger.md')
  if (!existsSync(agent)) return 'no agent file .claude/agents/converger.md'
  const base = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim()
  const prompt = [readFileSync(agent, 'utf8').replace(/^---\n[\s\S]*?\n---\n?/, '').trim(), '', '---', '## Your assignment', '',
    `- The spec: \`${spec}\`. Check the code on branch \`${base}\` (this checkout) against all of it.`,
    `- The ${tasks.length} done tasks that built it, with their acceptance lines:`,
    ...tasks.map((t) => `  - \`${t.id}\`: ${t.title}${(t.acceptance ?? []).map((a) => `\n    - ${a}`).join('')}`)].join('\n')
  const args = ['-p', prompt, '--output-format', 'json', '--disallowedTools', 'Write,Edit,MultiEdit,NotebookEdit']
  const model = workflow.steps?.find((s) => s.agent === 'reviewer')?.model
  if (model) args.push('--model', model)
  if (settings.max_cost_usd_per_agent) args.push('--max-budget-usd', String(settings.max_cost_usd_per_agent))
  if (settings.claude_args) args.push(...settings.claude_args)
  const r = spawnSync('claude', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  try { return JSON.parse(r.stdout).result ?? r.stderr } catch { return r.stdout || r.stderr }
}

function main() {
  const argv = process.argv.slice(2)
  const simulate = argv.includes('--simulate')
  const only = argv.includes('--spec') ? argv[argv.indexOf('--spec') + 1] : null
  const workflow = JSON.parse(readFileSync(join(ROOT, 'harness', 'workflow.json'), 'utf8'))
  const settings = workflow.settings ?? {}
  const maxRounds = settings.max_converge_rounds ?? 3
  const stateFile = join(ROOT, 'harness', 'converge.json')
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}
  const tasks = loadTasks()
  const specs = {}
  for (const t of tasks) { const s = specOf(t); if (s && !(s in specs)) specs[s] = existsSync(join(ROOT, s)) ? readFileSync(join(ROOT, s), 'utf8') : null }

  const { check, stuck } = featuresToCheck(tasks, specs, state, maxRounds, only)
  const sum = { checked: 0, converged: [], created: 0, stuck, failed: [] }
  for (const s of stuck) console.log(`» ${s}: did not converge after ${maxRounds} rounds — needs a person`)
  for (const f of check) {
    console.log(`» ${f.spec}: all ${f.tasks.length} tasks done, checking it against the spec`)
    const verdict = parseConvergence(askConverger(f.spec, f.tasks, settings, workflow, simulate))
    sum.checked += 1
    if (!verdict) { sum.failed.push(f.spec); console.log(`✗ ${f.spec}: the converger gave no verdict; nothing changed`); continue }
    const rec = state[f.spec] ?? { rounds: 0 }
    const today = new Date().toISOString().slice(0, 10)
    const files = []
    if (verdict.converged || !verdict.gaps.length) {
      state[f.spec] = { key: f.key, rounds: rec.rounds, converged: true, checked: today }
      sum.converged.push(f.spec)
      console.log(`✓ ${f.spec}: converged`)
    } else {
      const made = gapTasks(verdict, f.spec, tasks.map((t) => t.id), f.tasks[0]?.phase)
      for (const { task, body } of made) {
        const file = join('harness', 'graph', `${task.id}.md`)
        writeFileSync(join(ROOT, file), serialize(task, body))
        files.push(file)
        tasks.push(task)
      }
      state[f.spec] = { key: f.key, rounds: rec.rounds + 1, converged: false, checked: today, gaps: made.map((m) => m.task.id) }
      sum.created += made.length
      console.log(`» ${f.spec}: ${made.length} gap(s), new tasks: ${made.map((m) => m.task.id).join(', ')}`)
    }
    writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n')
    git('add', join('harness', 'converge.json'), ...files)
    git('commit', '-qm', `converge(${basename(f.spec, '.md')}): ${verdict.converged || !files.length ? 'converged' : `${files.length} gap task(s)`}`, '--', join('harness', 'converge.json'), ...files)
  }
  if (!check.length && !stuck.length) console.log('» no feature is ready to converge')
  console.log('CONVERGE ' + JSON.stringify(sum))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
