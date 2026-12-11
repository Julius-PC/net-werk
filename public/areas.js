// Splitting the graph by spec area, and laying out what is left. Pure functions, no DOM: the page
// imports them, and so do the server (lib/areas.mjs) and the tests.
//
// A task's `spec:` names a spec file, or one section of it: `specs/current.md#4-streaming`.
// The area dropdown lists each spec file, and under a file with several sections, each section.

export const specFile = (spec) => (typeof spec === 'string' ? spec.match(/^\s*([^#\s]+?)(?=[#\s:]|$)/)?.[1] ?? '' : '')
export const specSection = (spec) => {
  const m = typeof spec === 'string' ? spec.match(/^\s*([^#\s]+?)#(\S+)/) : null
  return m ? `${m[1]}#${m[2]}` : ''
}

const FILE = 'f:'
const SECTION = 's:'

// Is a task in the area picked in the dropdown ('' is everything)?
export function inArea(task, value) {
  if (!value) return true
  if (value.startsWith(FILE)) return specFile(task.spec) === value.slice(FILE.length)
  if (value.startsWith(SECTION)) return specSection(task.spec) === value.slice(SECTION.length)
  return true
}

const prettyAnchor = (a) => a.replace(/-/g, ' ').replace(/^(\d+) /, '$1. ').replace(/^./, (c) => c.toUpperCase())
const lead = (s) => { const n = s.match(/^(\d+)/); return n ? Number(n[1]) : Infinity }

// The dropdown's entries for these tasks (already narrowed by the other filters): first
// everything, then the specs an orchestrator owns, in orchestrators.json's order, then the rest
// by how many tasks they hold. A file with two or more sections lists them under it, in the
// sheet's own numbering. `keep` is the value picked now: it stays listed even when it holds none.
export function areaOptions(tasks, areas = {}, keep = '') {
  const files = areas.files ?? {}
  const sections = areas.sections ?? {}
  const byFile = new Map()
  for (const t of tasks) {
    const f = specFile(t.spec)
    if (!byFile.has(f)) byFile.set(f, { count: 0, sections: new Map() })
    const g = byFile.get(f)
    g.count++
    const s = specSection(t.spec)
    g.sections.set(s, (g.sections.get(s) ?? 0) + 1)
  }
  const keptFile = keep.startsWith(FILE) ? keep.slice(FILE.length) : keep.startsWith(SECTION) ? specFile(keep.slice(SECTION.length)) : null
  if (keptFile !== null && !byFile.has(keptFile)) byFile.set(keptFile, { count: 0, sections: new Map() })
  if (keep.startsWith(SECTION) && !byFile.get(keptFile).sections.has(keep.slice(SECTION.length))) byFile.get(keptFile).sections.set(keep.slice(SECTION.length), 0)

  const rank = (f) => files[f]?.rank ?? Infinity
  const order = [...byFile.keys()].sort((a, b) => rank(a) - rank(b) || byFile.get(b).count - byFile.get(a).count || a.localeCompare(b))
  const out = [{ value: '', label: 'Everything', count: tasks.length, depth: 0 }]
  for (const f of order) {
    const info = files[f]
    const title = f ? info?.title ?? f.split('/').pop().replace(/\.md$/, '') : 'No spec'
    // "Alpha" owning "Alpha: set Mila up for real use" reads "Alpha · set Mila up for real use".
    const own = info?.owner
    const label = own ? `${own} · ${title.toLowerCase().startsWith(`${own.toLowerCase()}:`) ? title.slice(own.length + 1).trim() : title}` : title
    out.push({ value: FILE + f, label, count: byFile.get(f).count, depth: 0 })
    const secs = [...byFile.get(f).sections.keys()].filter(Boolean)
    if (secs.length < 2 && !(keep.startsWith(SECTION) && keptFile === f)) continue
    secs.sort((a, b) => lead(a.split('#')[1]) - lead(b.split('#')[1]) || byFile.get(f).sections.get(b) - byFile.get(f).sections.get(a) || a.localeCompare(b))
    for (const s of secs) out.push({ value: SECTION + s, label: sections[s] ?? prettyAnchor(s.split('#')[1]), count: byFile.get(f).sections.get(s), depth: 1 })
  }
  return out
}

/* ---------- layout ------------------------------------------------------------ */
// Tasks joined by a line (one waits on another, both shown) are laid out in columns by depth,
// as before. Tasks with no line to any shown task go in rows below them, so a long list of loose
// tasks reads as a block instead of one tall column.

const RANK = { approve: 0, review: 1, doing: 2, ready: 3, todo: 4, blocked: 5, done: 6, dropped: 7 }
const rankOf = (t) => RANK[t.status === 'todo' && t.ready ? 'ready' : t.status] ?? 4

export const GROUP_GAP = 84 // room between the chains and the rows, for the rows' label

export function layout(tasks, { W, H, COL_GAP, ROW_GAP, GRID_GAP = 24 }) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const children = new Map(tasks.map((t) => [t.id, []]))
  for (const t of tasks) for (const dep of t.depends_on) children.get(dep)?.push(t.id)
  const linked = tasks.filter((t) => t.depends_on.some((d) => byId.has(d)) || children.get(t.id).length)
  const loose = tasks.filter((t) => !t.depends_on.some((d) => byId.has(d)) && !children.get(t.id).length)

  const chains = columns(linked, byId, children, { W, H, COL_GAP, ROW_GAP })
  const pos = chains.pos
  const labels = []

  // The rows: about as wide as tall on screen, and at least as wide as the chains above.
  const n = loose.length
  const cellW = W + GRID_GAP, cellH = H + ROW_GAP
  const perRow = n ? Math.min(n, Math.max(chains.cols, Math.ceil(Math.sqrt((n * cellH * 1.6) / cellW)), 3)) : 0
  const top = linked.length ? chains.height + GROUP_GAP : 0
  const phaseOrder = [...new Set(tasks.map((t) => t.phase))]
  loose
    .slice()
    .sort((a, b) => rankOf(a) - rankOf(b) || phaseOrder.indexOf(a.phase) - phaseOrder.indexOf(b.phase) || a.priority - b.priority || a.id.localeCompare(b.id))
    .forEach((t, i) => pos.set(t.id, { x: (i % perRow) * cellW, y: top + Math.floor(i / perRow) * cellH }))
  const rowsH = n ? Math.ceil(n / perRow) * cellH - ROW_GAP : 0
  if (linked.length && n) {
    labels.push({ x: 0, y: -18, text: 'Waits on another task' })
    labels.push({ x: 0, y: top - 18, text: 'On their own' })
  }
  const width = Math.max(linked.length ? chains.width : 0, n ? perRow * cellW - GRID_GAP : 0)
  const height = linked.length && n ? top + rowsH : linked.length ? chains.height : rowsH
  return { pos, width, height, children, labels }
}

// Columns by depth, ordered to cross fewer lines (a few barycentre passes).
function columns(tasks, byId, children, { W, H, COL_GAP, ROW_GAP }) {
  const depth = new Map()
  const depthOf = (t, seen = new Set()) => {
    if (depth.has(t.id)) return depth.get(t.id)
    if (seen.has(t.id)) return 0
    seen.add(t.id)
    const deps = t.depends_on.map((id) => byId.get(id)).filter(Boolean)
    const dd = deps.length ? 1 + Math.max(...deps.map((x) => depthOf(x, seen))) : 0
    depth.set(t.id, dd)
    return dd
  }
  tasks.forEach((t) => depthOf(t))

  const cols = []
  for (const t of tasks) (cols[depth.get(t.id)] ??= []).push(t)
  const phaseOrder = [...new Set(tasks.map((t) => t.phase))]
  cols.forEach((c) => c.sort((a, b) => phaseOrder.indexOf(a.phase) - phaseOrder.indexOf(b.phase) || a.priority - b.priority || a.id.localeCompare(b.id)))

  const idx = new Map()
  const reindex = () => cols.forEach((c) => c?.forEach((t, i) => idx.set(t.id, i)))
  reindex()
  const bary = (ids) => (ids.length ? ids.reduce((a, id) => a + (idx.get(id) ?? 0), 0) / ids.length : null)
  for (let pass = 0; pass < 6; pass++) {
    const forward = pass % 2 === 0
    const order = forward ? cols.map((_, i) => i) : cols.map((_, i) => cols.length - 1 - i)
    for (const ci of order) {
      const col = cols[ci]
      if (!col) continue
      const key = new Map(col.map((t) => {
        const ids = forward ? t.depends_on.filter((x) => byId.has(x)) : children.get(t.id)
        return [t.id, bary(ids) ?? idx.get(t.id)]
      }))
      col.sort((a, b) => key.get(a.id) - key.get(b.id))
      reindex()
    }
  }

  const tallest = Math.max(1, ...cols.map((c) => c?.length ?? 0))
  const pos = new Map()
  cols.forEach((col, ci) => {
    if (!col) return
    const offset = ((tallest - col.length) * (H + ROW_GAP)) / 2
    col.forEach((t, ri) => pos.set(t.id, { x: ci * (W + COL_GAP), y: offset + ri * (H + ROW_GAP) }))
  })
  return { pos, cols: cols.length, width: cols.length * (W + COL_GAP) - COL_GAP, height: tasks.length ? tallest * (H + ROW_GAP) - ROW_GAP : 0 }
}
