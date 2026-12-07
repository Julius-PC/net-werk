// Converge: the pure parts of checking a whole feature against its spec once its tasks are done.
// The workflow runner (workflow.mjs) does the running; these functions decide what to check and
// turn a verdict into new tasks. (From the net-werk kit: https://github.com/Julius-PC/net-werk)
//
// Each task is reviewed against its own acceptance lines; nothing checked that the tasks together
// build what the spec asks for. A feature is every task with the same `spec:`: a file, or one
// section of it (`specs/current.md#onboarding`, the heading's slug). In a section with a
// "**Settled**" block, as on a current sheet, only its settled lines are checked: specs only grow,
// so the replaced and open lines must not come back as gaps. When all its live tasks are done, a read-only spec-reviewer agent compares the code
// with the whole spec. Each gap becomes a new task with the same spec, so the next round builds it
// and the feature is checked again; a gap that needs a person's decision becomes a blocked task,
// which board_check then asks the orchestrator to put on the board. After max_rounds without
// converging, the feature is reported as stuck.

import { createHash } from 'node:crypto'

/* ---------- pure parts (tested in net-werk's test/converge.test.mjs) ---------- */

// The feature a task belongs to: its `spec:` as written (a file, or file#section); null when none.
export const specOf = (task) => (task.spec ? String(task.spec).trim() || null : null)

// A task's spec: as { file, anchor }: anchor is null when the feature is the whole file.
export const splitSpec = (spec) => {
  const [file, anchor] = String(spec).split('#')
  return { file, anchor: anchor || null }
}

// A heading's anchor, as GitHub makes it: lower case, punctuation dropped, spaces to dashes.
export const slugOf = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-')

// The text a feature is checked against: the whole file, or the section whose heading slugs to
// the anchor (up to the next heading of the same or a higher level). null when it is not there.
export function featureText(fileText, anchor) {
  if (fileText == null) return null
  if (!anchor) return fileText
  const lines = fileText.split('\n')
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && slugOf(l.replace(/^#+ /, '')) === anchor)
  if (start === -1) return null
  const level = lines[start].match(/^#+/)[0].length
  const end = lines.findIndex((l, i) => i > start && /^#{1,6} /.test(l) && l.match(/^#+/)[0].length <= level)
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

// Once a feature converges, mark each bullet of its "**Settled**" block `built: <commit>`, unless
// it already says built or is a manager chat's work (`chat:`). Returns the file text, unchanged
// when the feature is a whole file or has no settled block.
export function markBuilt(fileText, anchor, commit) {
  const section = featureText(fileText, anchor)
  if (!anchor || section == null) return fileText
  let inSettled = false
  const marked = section.split('\n').map((l) => {
    if (l.startsWith('**')) inSettled = l.startsWith('**Settled')
    else if (/^#{1,6} /.test(l)) inSettled = false
    else if (inSettled && l.startsWith('- ') && !/\b(built|chat):/.test(l)) return `${l} built: ${commit}`
    return l
  }).join('\n')
  return fileText.replace(section, () => marked)   // a function: spec text may hold $& or $'
}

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
    const stem = slug(t.id || t.title || g.missing) || 'converge-gap'
    let id = stem
    for (let n = 2; used.has(id); n += 1) id = `${stem.slice(0, 44)}-${n}`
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
