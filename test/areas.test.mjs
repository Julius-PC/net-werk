// Splitting a big graph by spec area, and laying out the tasks left so they read: loose tasks in
// rows, not one tall column (Mila's 464 tasks drew as a thin tower, JC 2026-12-10).
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { inArea, areaOptions, layout, GROUP_GAP } from '../public/areas.js'
import { specAreas, areaOf, shortTitle, sectionTitle, orchestratorName } from '../lib/areas.mjs'

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')
const SIZES = { W: 244, H: 62, COL_GAP: 92, ROW_GAP: 16 }
// A task as the page gets it: with the area the server read from its spec line.
const t = (id, spec, extra = {}) => { const task = { id, title: id, spec, status: 'todo', phase: 'p', priority: 3, depends_on: [], ...extra }; return { ...task, area: areaOf(task) } }

/* ---------- reading a task's spec line --------------------------------------------- */

test('a spec line names a file, and maybe one section of it, read as converge reads it', () => {
  assert.deepEqual(areaOf({ spec: 'specs/alpha.md' }), { file: 'specs/alpha.md', section: null })
  assert.deepEqual(areaOf({ spec: ' specs/current.md#12-account ' }), { file: 'specs/current.md', section: 'specs/current.md#12-account' })
  assert.deepEqual(areaOf({}), { file: '', section: null })
})

test('picking an area keeps only its tasks; a file holds all of its sections', () => {
  const a = t('a', 'specs/current.md#1-onboarding'), b = t('b', 'specs/current.md#12-account'), c = t('c', 'specs/alpha.md')
  assert.deepEqual([a, b, c].filter((x) => inArea(x, 'f:specs/current.md')).map((x) => x.id), ['a', 'b'])
  assert.deepEqual([a, b, c].filter((x) => inArea(x, 's:specs/current.md#12-account')).map((x) => x.id), ['b'])
  assert.equal([a, b, c].filter((x) => inArea(x, '')).length, 3)
})

/* ---------- names --------------------------------------------------------------------- */

test('names read short: project prefix, dashes and brackets go', () => {
  assert.equal(shortTitle('yLLM — markets, news and litigation', 'yLLM'), 'Markets, news and litigation')
  assert.equal(shortTitle('Artist data — sources, limits, and the one row they all become', 'mila'), 'Artist data')
  assert.equal(shortTitle('Alpha: set Mila up for real use (1 – 31 December 2026)', 'mila'), 'Alpha')
  assert.equal(shortTitle('Desktop and mobile: the Streamlit UI rebuilt as one Svelte app, shipped by Tauri', 'auracare-seed'), 'Desktop and mobile', 'cut at the colon (JC, 2026-12-10)')
  assert.equal(shortTitle('Mila: what is true now (the current sheet)', 'mila'), 'What is true now', 'the project name is not the title')
  assert.equal(shortTitle('The corpus — `mila-knowledge/`', 'mila'), 'The corpus')
  assert.equal(sectionTitle('12. Account (manager: About me and account)'), '12. Account')
  assert.equal(sectionTitle('0. Foundation: what Mila is and what finished means (orchestrator, with JC)'), '0. Foundation')
  assert.equal(orchestratorName('MVP3: Mila orchestrator (after MVP2)', 'mila'), 'MVP3')
  assert.equal(orchestratorName('Mila Alpha orchestration', 'mila'), 'Alpha')
})

test('spec titles come from the spec files, orchestrator names from orchestrators.json', () => {
  const home = mkdtempSync(join(tmpdir(), 'nw-areas-'))
  const repo = join(home, 'mila')
  mkdirSync(join(repo, 'specs'), { recursive: true })
  writeFileSync(join(repo, 'specs', 'current.md'), '# Mila: what is true now (the current sheet)\n\n## 4. Streaming (manager: Analytics pages)\n\n### 12. Account (manager: About me and account)\n')
  writeFileSync(join(repo, 'specs', 'alpha.md'), '# Alpha: set Mila up for real use (1 – 31 December 2026)\n')
  writeFileSync(join(repo, 'specs', 'data.md'), '# Artist data — sources and limits\n')
  const orch = join(home, 'orchestrators.json')
  writeFileSync(orch, JSON.stringify({ orchestrators: [
    { project: join(home, 'other'), title: 'Other: x', specs: ['specs/data.md'] },
    { project: repo, title: 'MVP3: Mila orchestrator (after MVP2)', specs: ['specs/current.md'] },
    { project: repo, title: 'Mila Alpha orchestration', specs: ['specs/alpha.md'] },
    { project: repo, title: 'No specs line' },
  ] }))
  const tasks = [t('a', 'specs/current.md#12-account-manager-about-me-and-account'), t('b', 'specs/current.md#4-streaming-manager-analytics-pages'), t('c', 'specs/alpha.md'), t('d', 'specs/data.md'), t('e', 'specs/gone.md')]
  const areas = specAreas(repo, tasks, { orchestrators: orch })
  assert.deepEqual(areas.files['specs/current.md'], { title: 'What is true now', owner: 'MVP3', rank: 0 })
  assert.deepEqual(areas.files['specs/alpha.md'], { title: 'Alpha', owner: 'Alpha', rank: 1 })
  assert.deepEqual(areas.files['specs/data.md'], { title: 'Artist data', owner: null, rank: null }, "another project's orchestrator does not name it")
  assert.equal(areas.files['specs/gone.md'].title, 'gone', 'a missing spec is named after its file')
  writeFileSync(join(home, 'secret.md'), '# not for the page\n')
  assert.equal(specAreas(repo, [t('x', '../secret.md')], { orchestrators: orch }).files['../secret.md'].title, 'secret', 'a spec outside the project is never read')
  symlinkSync(join(home, 'secret.md'), join(repo, 'specs', 'link.md'))
  assert.equal(specAreas(repo, [t('x', 'specs/link.md')], { orchestrators: orch }).files['specs/link.md'].title, 'link', 'nor through a link')
  assert.equal(areas.sections['specs/current.md#12-account-manager-about-me-and-account'], '12. Account', 'an anchor on any heading level')

  const wt = join(repo, '.claude', 'worktrees', 'some-branch')
  mkdirSync(join(wt, 'specs'), { recursive: true })
  writeFileSync(join(wt, 'specs', 'current.md'), '# Mila: what is true now\n')
  assert.equal(specAreas(wt, tasks, { orchestrators: orch }).files['specs/current.md'].owner, 'MVP3', "a worktree is its repo's")
  assert.equal(specAreas(repo, tasks, { orchestrators: join(home, 'missing.json') }).files['specs/current.md'].owner, null, 'no file, no names')
})

/* ---------- the dropdown ---------------------------------------------------------------- */

test('the dropdown lists everything, then owned specs in order, then the rest by size; sections under their file', () => {
  const areas = {
    files: { 'specs/current.md': { title: 'What is true now', owner: 'MVP3', rank: 0 }, 'specs/alpha.md': { title: 'Alpha', owner: 'Alpha', rank: 1 }, 'specs/data.md': { title: 'Artist data', owner: null, rank: null } },
    sections: { 'specs/current.md#12-account': '12. Account', 'specs/current.md#4-streaming': '4. Streaming' },
  }
  const tasks = [
    t('a', 'specs/current.md#12-account'), t('b', 'specs/current.md#4-streaming'), t('c', 'specs/current.md#4-streaming'),
    t('d', 'specs/alpha.md'), t('e', 'specs/data.md'), t('f', 'specs/data.md'), t('g', 'specs/data.md'), t('h', 'specs/app.md'), t('i', 'specs/app.md'), t('j', undefined),
  ]
  const opts = areaOptions(tasks, areas)
  assert.deepEqual(opts.map((o) => [o.label, o.count, o.depth]), [
    ['Everything', 10, 0],
    ['MVP3 · What is true now', 3, 0],
    ['4. Streaming', 2, 1],
    ['12. Account', 1, 1],
    ['Alpha', 1, 0],
    ['Artist data', 3, 0],
    ['app', 2, 0],
    ['No spec', 1, 0],
  ])
  assert.equal(opts.find((o) => o.label === '4. Streaming').value, 's:specs/current.md#4-streaming')
  assert.equal(opts.find((o) => o.label === 'Artist data').value, 'f:specs/data.md')
})

test('a file with one section lists no sections; the area picked stays listed when it empties', () => {
  const tasks = [t('a', 'specs/current.md#12-account'), t('b', 'specs/current.md#12-account')]
  assert.deepEqual(areaOptions(tasks).map((o) => o.label), ['Everything', 'current'])
  const kept = areaOptions([t('a', 'specs/data.md')], {}, 's:specs/current.md#4-streaming')
  assert.deepEqual(kept.map((o) => [o.value, o.label, o.count]), [['', 'Everything', 1], ['f:specs/data.md', 'data', 1], ['s:specs/current.md#4-streaming', '4. Streaming', 0]])
  assert.deepEqual(areaOptions([], {}, 'f:specs/data.md').map((o) => [o.value, o.count]), [['', 0], ['f:specs/data.md', 0]])
})

/* ---------- the layout ------------------------------------------------------------------ */

const overlaps = (pos, { W, H }) => {
  const ps = [...pos.values()]
  return ps.some((a, i) => ps.slice(i + 1).some((b) => Math.abs(a.x - b.x) < W && Math.abs(a.y - b.y) < H))
}

test('tasks with no line between them sit in rows, not one tall column', () => {
  const tasks = Array.from({ length: 40 }, (_, i) => t(`t${String(i).padStart(2, '0')}`, 'specs/a.md'))
  const { pos, width, height, labels } = layout(tasks, SIZES)
  const cols = new Set([...pos.values()].map((p) => p.x)).size
  assert.ok(cols >= 4, `40 loose tasks spread over ${cols} columns`)
  assert.ok(height < width * 1.2, `the block is about as wide as tall (${width} × ${height})`)
  assert.equal(overlaps(pos, SIZES), false)
  assert.deepEqual(labels, [], 'no labels when there is only one kind')
})

test('chains keep their columns, and loose tasks go below them under a label', () => {
  const tasks = [
    t('a', 's'), t('b', 's', { depends_on: ['a'] }), t('c', 's', { depends_on: ['b'] }),
    t('x', 's', { status: 'approve' }), t('y', 's', { status: 'blocked' }), t('z', 's', { ready: true }),
    t('w', 's', { depends_on: ['gone'] }), // its dependency is hidden: it has no line, so it is loose
  ]
  const { pos, labels } = layout(tasks, SIZES)
  assert.ok(pos.get('a').x < pos.get('b').x && pos.get('b').x < pos.get('c').x, 'a chain runs left to right')
  const chainBottom = Math.max(...['a', 'b', 'c'].map((id) => pos.get(id).y + SIZES.H))
  for (const id of ['x', 'y', 'z', 'w']) assert.ok(pos.get(id).y >= chainBottom + GROUP_GAP - SIZES.ROW_GAP, `${id} is below the chains`)
  const reading = ['x', 'y', 'z', 'w'].sort((a, b) => pos.get(a).y - pos.get(b).y || pos.get(a).x - pos.get(b).x)
  assert.deepEqual(reading, ['x', 'z', 'w', 'y'], 'needs-you first, then ready, todo, blocked')
  assert.deepEqual(labels.map((l) => l.text), ['Waits on another task', 'On their own'])
  assert.equal(overlaps(pos, SIZES), false)
})

/* ---------- the page -------------------------------------------------------------------- */

test('the page opens on open tasks, with an area dropdown', () => {
  const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
  assert.match(html, /<input type="checkbox" id="hideDone" checked>/, 'Hide finished starts ticked')
  assert.match(html, /<select id="area"/)
  assert.match(readFileSync(join(PUBLIC, 'app.js'), 'utf8'), /saved\.hideDone \?\? true/, 'a project never seen opens on open tasks')
})

// In Keng's narrow frame the toolbar squeezed its controls until the labels broke and overlapped
// (JC 2026-12-11). It wraps instead, and the loop / iter / head box steps below it.
test('the toolbar wraps in a narrow canvas instead of squeezing its controls', () => {
  const css = readFileSync(join(PUBLIC, 'style.css'), 'utf8')
  const bar = css.match(/^\.toolbar \{([^}]*)\}/m)?.[1] ?? ''
  assert.match(bar, /flex-wrap: wrap/, 'it wraps at every width, not only on phones')
  assert.match(bar, /right: 12px/, 'it stops at the canvas edge')
  assert.match(bar, /pointer-events: none/, 'its empty part lets clicks reach the graph')
  assert.match(css, /\.toolbar > \* \{[^}]*pointer-events: auto/, 'its controls still take clicks')
  assert.match(css, /\.toggle span \{ white-space: nowrap; \}/, 'labels stay on one line')
  const app = readFileSync(join(PUBLIC, 'app.js'), 'utf8')
  assert.match(app, /new ResizeObserver\(placeStats\)\.observe\(document\.querySelector\('\.toolbar'\)\)/, 'the box moves when the toolbar wraps')
})

test('every task status has its own colour: a readable pill, and a frame and badge for a queued task', () => {
  const css = readFileSync(join(PUBLIC, 'style.css'), 'utf8')
  const { properties } = JSON.parse(readFileSync(join(PUBLIC, '..', 'kit', 'harness', 'schema', 'task.schema.json'), 'utf8'))
  // A pill's text is dark: with no background of its own it cannot be read on the dark theme.
  for (const s of properties.status.enum) assert.match(css, new RegExp(`\\.pill\\.${s}\\b[^{]*\\{[^}]*background`), `.pill.${s} has a background`)
  // Queued is teal, as in the progress bar. Without these it looked like a builder at work.
  assert.match(css, /\.node\.queued \.frame[^{]*\{[^}]*var\(--review\)/)
  assert.match(css, /\.role-queued[^{]*\{[^}]*var\(--review-fill\)/)
})
