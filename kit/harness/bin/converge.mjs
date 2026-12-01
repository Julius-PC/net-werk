// Converge: the pure parts of checking a whole feature against its spec once its tasks are done.
// The workflow runner (workflow.mjs) does the running; these functions decide what to check and
// turn a verdict into new tasks. (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
// Each task is reviewed against its own acceptance lines; nothing checked that the tasks together
// build what the spec asks for. A feature is every task with the same `spec:` file (an #anchor is
// ignored). When all its live tasks are done, a read-only spec-reviewer agent compares the code
// with the whole spec. Each gap becomes a new task with the same spec, so the next round builds it
// and the feature is checked again; a gap that needs a person's decision becomes a blocked task,
// which board_check then asks the orchestrator to put on the board. After max_rounds without
// converging, the feature is reported as stuck.

import { createHash } from 'node:crypto'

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

// Model text goes into task files: one line, no control characters, so it can't end the frontmatter.
const flat = (s) => String(s ?? '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
export const MAX_GAPS = 8

const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '')

// New tasks for a verdict's first MAX_GAPS gaps, with ids that clash with nothing in `taken`
// (task ids and graph file names, lower-cased) or README. A gap that needs a person's decision is
// blocked with the question in its notes; the rest are ready to build.
export function gapTasks(verdict, spec, taken, phase) {
  const used = new Set([...taken].map((x) => String(x).toLowerCase()).concat('readme'))
  const out = []
  for (const raw of verdict.gaps.slice(0, MAX_GAPS)) {
    const g = { spec_line: raw.spec_line && flat(raw.spec_line), missing: raw.missing && flat(raw.missing), needs_jc: raw.needs_jc && flat(raw.needs_jc), task: raw.task }
    const t = g.task ?? {}
    const acceptance = (Array.isArray(t.acceptance) ? t.acceptance : []).map(flat).filter((a) => a.length >= 8).slice(0, 6)
    if (!acceptance.length) acceptance.push(`The spec line is met: ${String(g.spec_line ?? g.missing ?? 'see the brief').slice(0, 200)}`)
    let id = slug(t.id || t.title || g.missing) || 'converge-gap'
    for (let n = 2; used.has(id); n += 1) id = `${slug(t.id || t.title || g.missing).slice(0, 44)}-${n}`
    used.add(id)
    const title = flat(t.title || `Build what the spec asks: ${id}`).slice(0, 80)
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
