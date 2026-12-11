// Splitting the graph by spec area, and laying out what is left. Pure functions, no DOM: the page
// imports them, and so do the tests.
//
// A task's `spec:` names a spec file, or one section of it: `specs/current.md#4-streaming`. The
// server reads it into `task.area` = { file, section } (lib/areas.mjs). The area dropdown lists
// each spec file, and under a file with several sections, each section.

const FILE = 'f:'
const SECTION = 's:'
const areaKey = (t) => t.area ?? { file: '', section: null }

// Is a task in the area picked in the dropdown ('' is everything)?
export function inArea(task, value) {
  if (value.startsWith(FILE)) return areaKey(task).file === value.slice(FILE.length)
  if (value.startsWith(SECTION)) return areaKey(task).section === value.slice(SECTION.length)
  return true
}

const prettyAnchor = (a) => a.replace(/-/g, ' ').replace(/^(\d+) /, '$1. ').replace(/\p{L}/u, (c) => c.toUpperCase())
const lead = (key) => { const n = key.split('#')[1].match(/^(\d+)/); return n ? Number(n[1]) : Infinity }

function fileLabel(file, info) {
  const title = file ? info?.title ?? file.split('/').pop().replace(/\.md$/, '') : 'No spec'
  const own = info?.owner
  if (!own) return title
  // "Alpha" owning "Alpha: set Mila up for real use" reads "Alpha · set Mila up for real use".
  return `${own} · ${title.toLowerCase().startsWith(`${own.toLowerCase()}:`) ? title.slice(own.length + 1).trim() : title}`
}

// The dropdown's entries for these tasks (already narrowed by the other filters): first
// everything, then the specs an orchestrator owns, in orchestrators.json's order, then the rest
// by how many tasks they hold. A file with two or more sections lists them under it, in the
// sheet's own numbering. `keep` is the value picked now: it stays listed even when it holds none.
export function areaOptions(tasks, areas = {}, keep = '') {
  const files = areas.files ?? {}
  const sections = areas.sections ?? {}
  const byFile = new Map()
  for (const t of tasks) {
    const { file, section } = areaKey(t)
    const g = byFile.get(file) ?? { count: 0, sections: new Map() }
    byFile.set(file, g)
    g.count++
    if (section) g.sections.set(section, (g.sections.get(section) ?? 0) + 1)
  }
  const rank = (f) => files[f]?.rank ?? Infinity
  const order = [...byFile.keys()].sort((a, b) => rank(a) - rank(b) || byFile.get(b).count - byFile.get(a).count || a.localeCompare(b))
  const out = [{ value: '', label: 'Everything', count: tasks.length, depth: 0 }]
  for (const f of order) {
    const g = byFile.get(f)
    out.push({ value: FILE + f, label: fileLabel(f, files[f]), count: g.count, depth: 0 })
    if (g.sections.size < 2) continue
    const secs = [...g.sections.keys()].sort((a, b) => lead(a) - lead(b) || g.sections.get(b) - g.sections.get(a) || a.localeCompare(b))
    for (const sec of secs) out.push({ value: SECTION + sec, label: sections[sec] ?? prettyAnchor(sec.split('#')[1]), count: g.sections.get(sec), depth: 1 })
  }
  // The area picked holds nothing now (another filter emptied it): it stays, with a count of 0,
  // so the dropdown still says what is picked.
  if (keep && !out.some((o) => o.value === keep)) {
    if (keep.startsWith(FILE)) out.push({ value: keep, label: fileLabel(keep.slice(FILE.length), files[keep.slice(FILE.length)]), count: 0, depth: 0 })
    else if (keep.startsWith(SECTION)) {
      const sec = keep.slice(SECTION.length)
      out.push({ value: keep, label: sections[sec] ?? prettyAnchor(sec.split('#')[1] ?? sec), count: 0, depth: 0 })
    }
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
  const linked = [], loose = []
  for (const t of tasks) (t.depends_on.some((d) => byId.has(d)) || children.get(t.id).length ? linked : loose).push(t)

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
