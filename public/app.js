// net-werk client: one project at a time, live over server-sent events.
//
// Two render paths, on purpose:
//  - the GRAPH re-renders only when a task's status (or a filter) changes, so running
//    animations are not restarted by every log line;
//  - the FLOW (iteration stepper, activity lane, floating actions) updates on every event.

import { layout as layoutTasks, areaOptions, inArea } from './areas.js'

const $ = (id) => document.getElementById(id)
const svgNS = 'http://www.w3.org/2000/svg'
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches

const NODE_W = 244
const NODE_H = 62
const COL_GAP = 92
const ROW_GAP = 16
const STAGES = ['orient', 'implement', 'verify', 'commit']

const state = {
  slug: null,
  wt: null, // the worktree being shown (its folder name), or null for the repo's own checkout
  data: null,
  selected: null,
  view: null,
  fitted: false,
  source: null,
  pos: new Map(),
  graphKey: '',
  prevStatus: null, // Map id -> status from the previous snapshot (null on first load)
  seen: new Set(), // loop-log lines already turned into chips/floaters
  followed: null, // id of the task the Focus camera last moved to
  taskAct: null, // { id, act: 'done' | 'unblock' | 'approve' | 'send-back', note, busy } while a task action is being confirmed
  canvas: 'graph', // 'graph' | 'workflow': which view the canvas shows
  wfStep: null, // the step picked in the workflow view
  area: '', // the spec area picked in the area dropdown ('' is everything)
}

/* ---------- projects & routing ---------------------------------------------- */

// One tab per project. A project's worktrees (<repo>/.claude/worktrees/<name>) are checkouts
// inside its tab, at /p/<project>/<worktree>; an old /p/<worktree> link finds its project.
async function loadProjects() {
  const list = await renderNav()
  const [, a = '', b = ''] = location.pathname.match(/^\/p\/([^/]+)(?:\/([^/]+))?/) ?? []
  const slug = decodeURIComponent(a)
  const wt = decodeURIComponent(b) || null
  const owner = list.find((p) => p.slug === slug) ? null : list.find((p) => (p.worktrees ?? []).some((w) => w.name === slug))
  if (owner) {
    history.replaceState({}, '', pageHref(owner.slug, slug))
    return open(owner.slug, slug)
  }
  const pick = list.find((p) => p.slug === slug)
  if (pick) open(pick.slug, (pick.worktrees ?? []).some((w) => w.name === wt) ? wt : null)
  else if (list[0]) open(list[0].slug)
}

const pageHref = (slug, wt = null) => `/p/${encodeURIComponent(slug)}${wt ? `/${encodeURIComponent(wt)}` : ''}`
// ?wt=<name> on every API call about the checkout being shown.
const wtQuery = () => (state.wt ? `?wt=${encodeURIComponent(state.wt)}` : '')

function open(slug, wt = null) {
  restoreView(slug)
  Object.assign(state, { slug, wt, taskAct: null, selected: null, fitted: false, graphKey: '', prevStatus: null, seen: new Set(), followed: null, data: null, wfStep: null })
  $('lane').innerHTML = ''
  $('fx').innerHTML = ''
  closePops()
  pending = null
  document.querySelectorAll('#projects a').forEach((a) => a.setAttribute('aria-current', a.dataset.slug === slug ? 'page' : 'false'))
  state.source?.close()
  const live = $('live')
  const src = new EventSource(`/api/projects/${encodeURIComponent(slug)}/events${wtQuery()}`)
  state.source = src
  src.onopen = () => { live.classList.add('on'); live.querySelector('span').textContent = 'live' }
  src.onerror = () => { live.classList.remove('on'); live.querySelector('span').textContent = 'reconnecting' }
  // The project's folder went away (deleted, moved, renamed): stop retrying and say so.
  src.addEventListener('gone', () => {
    src.close()
    live.classList.remove('on')
    live.querySelector('span').textContent = 'project gone'
    toast(`${slug} isn't there any more — it was moved or deleted`, 'error')
    renderNav().catch(() => {})
  })
  src.onmessage = (e) => {
    const next = JSON.parse(e.data)
    const first = !state.data
    state.data = next
    render(first)
  }
}

window.addEventListener('popstate', () => loadProjects())

// Project tabs, with a yellow dot on any project with a loop running in any of its checkouts,
// and last night's total at the end.
async function renderNav() {
  const [list, night] = await Promise.all([
    fetch('/api/projects').then((r) => r.json()),
    fetch('/api/overnight').then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ])
  const nav = $('projects')
  const worktrees = (p) => (p.worktrees?.length ? ` · ${p.worktrees.length} worktree${p.worktrees.length === 1 ? '' : 's'}: ${p.worktrees.map((w) => w.name).join(', ')}` : '')
  nav.innerHTML = list
    .map((p) => `<a href="${pageHref(p.slug)}" data-slug="${esc(p.slug)}" title="${esc(p.root + worktrees(p))}" aria-current="${p.slug === state.slug ? 'page' : 'false'}">${p.running ? '<i class="running" title="loop running"></i>' : ''}${esc(p.slug)} <small>${p.counts.done ?? 0}/${p.total}</small></a>`)
    .join('') + nightChip(night)
  nav.querySelectorAll('a').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault()
      history.pushState({}, '', a.getAttribute('href'))
      open(a.dataset.slug)
    }),
  )
  return list
}
// The tabs' dots and the night's total move while loops run; the page itself streams.
setInterval(() => { if (!document.hidden) renderNav().catch(() => {}) }, 60000)

/* ---------- overnight ------------------------------------------------------------ */
// How long loops ran since 22:00 last night, and how many tasks they finished: from each
// checkout's loop log (run header to last stamped line) and its task(<id>) commits.

const hm = (sec) => { const m = Math.round((sec ?? 0) / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m` }
const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function nightChip(n) {
  if (!n) return ''
  const per = n.projects.map((p) => `${p.slug}: ran ${hm(p.ran_seconds)}, ${plural(p.tasks_done, 'task')} done`).join('\n')
  const text = n.runs ? `ran ${hm(n.ran_seconds)} · ${plural(n.tasks_done, 'task')} done` : 'nothing ran'
  const title = `Overnight (${n.label}): loops ran ${hm(n.ran_seconds)} in all${n.wall_seconds < n.ran_seconds ? ` (${hm(n.wall_seconds)} of clock time; some ran side by side)` : ''}, ${plural(n.runs, 'run')}, ${plural(n.tasks_done, 'task')} done by them.${n.other_tasks_done ? ` ${plural(n.other_tasks_done, 'other task')} finished outside the loops.` : ''}${per ? `\n\n${per}` : ''}`
  return `<span class="nightchip" title="${esc(title)}"><span class="eyebrow">Overnight</span>${esc(text)}</span>`
}

function renderNight(d) {
  const n = d.overnight
  const el = $('night')
  if (!n) { el.hidden = true; return }
  el.hidden = false
  const ran = n.runs > 0
  const side = n.wall_seconds < n.ran_seconds ? `<div class="muted small">${hm(n.wall_seconds)} of clock time: checkouts ran side by side.</div>` : ''
  const span = n.first_start ? `${hhmm(n.first_start)}–${n.running ? 'now' : hhmm(n.last_end)}` : ''
  const rows = n.checkouts.length > 1 && ran
    ? `<ul class="nightlist">${n.checkouts.map((c) => `<li><span>${c.running ? '<i class="running"></i>' : ''}${esc(c.name ?? c.branch ?? 'repo')}</span><em>${c.runs ? `${hm(c.ran_seconds)} · ${plural(c.tasks_done, 'task')}` : 'did not run'}</em></li>`).join('')}</ul>`
    : ''
  paint(el, `<div class="card-head"><span class="eyebrow">Overnight</span><span class="count">${esc(n.label)}</span></div>
    ${ran
      ? `<div class="big"><b>${hm(n.ran_seconds)}</b><span>ran · ${plural(n.tasks_done, 'task')} done</span></div>
        <div class="muted small">${[plural(n.runs, 'run'), plural(n.iterations, 'iteration'), span].filter(Boolean).join(' · ')}${n.running ? ' · still running' : ''}</div>
        ${side}${rows}`
      : `<div class="muted small">No loop ran ${esc(n.label)}.</div>`}
    ${n.other_tasks_done ? `<div class="muted small night-other">${plural(n.other_tasks_done, 'other task')} finished outside the loops.</div>` : ''}`)
}

// The project's checkouts: the repo's own folder and each worktree a loop ran in. Picking one
// shows its graph, loop and log; the tab stays the project's.
function renderCheckouts(d) {
  const list = d.checkouts ?? []
  const el = $('checkouts')
  if (list.length < 2) { el.hidden = true; return }
  el.hidden = false
  const painted = paint(el, `<div class="card-head"><span class="eyebrow">Checkouts</span><span class="count">${list.length}</span></div>
    <ul class="checkoutlist">${list.map((c) => {
      const current = (c.name ?? null) === (state.wt ?? null)
      const label = c.main ? (c.branch ?? 'repo') : c.name
      const sub = [c.main ? 'the repo' : `worktree${c.branch ? ` · ${c.branch}` : ''}`, `${c.counts.done ?? 0}/${c.total}`, c.running ? 'running' : c.stop].filter(Boolean).join(' · ')
      return `<li><button type="button" data-wt="${esc(c.name ?? '')}" aria-current="${current ? 'true' : 'false'}" title="${esc(c.root)}">${c.running ? '<i class="running" title="loop running"></i>' : ''}<b>${esc(label)}</b><span>${esc(sub)}</span></button></li>`
    }).join('')}</ul>`)
  if (painted) el.querySelectorAll('button[data-wt]').forEach((b) => (b.onclick = () => {
    const wt = b.dataset.wt || null
    if (wt === state.wt) return
    history.pushState({}, '', pageHref(state.slug, wt))
    open(state.slug, wt)
  }))
}

/* ---------- render ----------------------------------------------------------- */

const statusOf = (t) => (t.status === 'todo' && t.ready ? 'ready' : t.status)

// Workflow runs (harness/workflow.json + kit/harness/bin/workflow.mjs): several tasks at once, each
// with its own "instance" of the workflow — which step it is on and which agent is working on it.
const wf = (d) => (d?.workflow && !d.workflow.error ? d.workflow : null)
const instanceOf = (d, id) => wf(d)?.instances.find((i) => i.task === id) ?? null
const liveInstances = (d) => (wf(d)?.instances ?? []).filter((i) => i.state === 'running')
const stepOf = (d, id) => wf(d)?.definition.steps.find((s) => s.id === id) ?? null
const workflowRunning = (d) => running(d) && d.runner?.run?.mode === 'workflow'
const words = (s) => String(s ?? '').replace(/-/g, ' ')
const shortModel = (m) => String(m ?? '').replace(/^claude-/, '')
// What an instance is doing right now, in two or three words: the badge on its node.
function badgeText(i) {
  if (i.state === 'waiting') return 'waits for you'
  if (i.state === 'queued') return 'queued'
  if (i.state === 'stalled') return 'stalled'
  if (i.state !== 'running') return null
  if (i.agent) return words(i.agent)
  return { checks: 'running the gates', sensitive: 'deciding', merge: 'merging' }[i.step] ?? words(i.step)
}
const badgeRole = (i) => (i.state === 'running' ? i.agent ?? 'runner' : i.state)

function render(first = false) {
  const d = state.data
  if (!d) return
  document.title = `${d.name} — net-werk`
  // The tab counts the repo's own checkout, whichever checkout is being shown.
  const main = (d.checkouts ?? []).find((c) => c.main)
  const navCount = document.querySelector(`#projects a[data-slug="${CSS.escape(d.name)}"] small`)
  if (navCount && main) navCount.textContent = `${main.counts.done ?? 0}/${main.total}`
  else if (navCount && !state.wt) navCount.textContent = `${d.counts.done ?? 0}/${d.total}`
  renderCheckouts(d)
  renderNight(d)
  renderSummary(d)
  renderPhases(d)
  renderAreas(d)

  const insts = (wf(d)?.instances ?? []).map((i) => [i.task, i.state, i.step, i.agent, i.attempt])
  const key = JSON.stringify([d.tasks.map((t) => [t.id, statusOf(t), t.notes ?? '']), insts, running(d), replanning(d), $('hideDone').checked, $('onlyHuman').checked, $('phase').value, state.area, state.selected])
  if (key !== state.graphKey) {
    renderGraph(d, first)
    state.graphKey = key
  }
  renderCanvas(d)
  renderFlow(d, first)
  renderCommits(d)
  renderLoop(d)
  renderStats(d)
  renderControls(d)
  if (state.selected) renderDetail(d.tasks.find((t) => t.id === state.selected))
  state.prevStatus = new Map(d.tasks.map((t) => [t.id, statusOf(t)]))
}

const running = (d) => !!d.runner?.running
// The loop is up but re-deriving the graph from the specs, not building a task. The task in
// `doing` is on hold until the planner finishes and the iteration picks its task.
const replanning = (d) => running(d) && d.runner?.run?.phase === 'replanning'
const building = (d) => running(d) && !replanning(d)
const nextAgentTask = (d) => d.tasks.filter((t) => t.ready && t.owner === 'agent').sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))[0]

function renderSummary(d) {
  $('pname').textContent = d.name
  const where = d.checkout && !d.checkout.main ? `worktree ${d.checkout.name}${d.checkout.branch ? ` (${d.checkout.branch})` : ''}` : 'task graph'
  $('psub').textContent = `${where} · ${d.tasks.length} tasks${d.counts.dropped ? ` · ${d.counts.dropped} dropped` : ''}`
  $('pdone').textContent = d.counts.done ?? 0
  $('ptotal').textContent = `/ ${d.total} done`
  $('pcount').textContent = `${Math.round((100 * (d.counts.done ?? 0)) / Math.max(1, d.total))}%`
  // Dropped tasks are outside the bar entirely: they're neither done nor outstanding.
  const ready = d.tasks.filter((t) => statusOf(t) === 'ready').length
  const seg = [
    ['done', d.counts.done, 'var(--done)'],
    [running(d) ? 'doing' : 'stalled', d.counts.doing, running(d) ? 'var(--doing)' : 'var(--stalled)'],
    ['in review', d.counts.review, 'var(--review)'],
    ['to approve', d.counts.approve, 'var(--human)'],
    ['queued', d.counts.queued, 'var(--review)'],
    ['ready', ready, 'var(--ready)'],
    ['blocked', d.counts.blocked, 'var(--blocked)'],
  ]
  const waiting = d.total - seg.reduce((a, [, n]) => a + (n || 0), 0)
  seg.push(['waiting', waiting, 'var(--surface-3)'])
  $('bar').innerHTML = seg.filter(([, n]) => n).map(([, n, c]) => `<span style="flex:${n} 1 0;background:${c}"></span>`).join('')
  $('legend').innerHTML =
    seg.filter(([name, n]) => n || name === 'done' || name === 'ready').map(([name, n, c]) => `<span><b style="background:${c}"></b>${name}<em>${n || 0}</em></span>`).join('') +
    (d.counts.dropped ? `<span title="Superseded by a change of direction: terminal, not done, not counted"><b style="background:transparent;border:1px dashed var(--ink-3)"></b>dropped<em>${d.counts.dropped}</em></span>` : '')

  renderRun(d)

  const humans = d.tasks.filter((t) => t.owner === 'human' && t.status !== 'done' && t.status !== 'dropped')
  const readyHumans = humans.filter((t) => t.ready)
  const blocked = d.tasks.filter((t) => t.status === 'blocked')
  const approvals = d.tasks.filter((t) => t.status === 'approve')
  const mine = [...approvals, ...blocked, ...readyHumans]
  const painted = paint($('gates'), `<div class="card-head"><span class="eyebrow">Waiting on you</span><span class="count">${mine.length || ''}</span></div>
    ${mine.length
      ? `<ul>${mine.map((t) => `<li data-id="${esc(t.id)}" class="${t.status === 'blocked' || t.status === 'approve' ? t.status : ''}">
          <span class="t">${t.status === 'approve' ? 'Approve: ' : ''}${esc(t.title)}</span>
          ${t.status === 'blocked' ? `<span class="n">${esc(t.notes ?? 'blocked — no note says why')}</span>` : ''}
          ${t.status === 'approve' ? `<span class="n">${esc(t.sensitive ?? 'The workflow passed it and is waiting for you.')}</span>` : ''}
          ${taskActions(t)}</li>`).join('')}</ul>`
      : `<div class="muted small">Nothing right now. ${humans.length} of your tasks come later.</div>`}`)
  if (painted) $('gates').querySelectorAll('li').forEach((li) => (li.onclick = (e) => { if (!e.target.closest('.acts')) select(li.dataset.id) }))
}

/* ---------- your tasks: mark done, unblock ---------------------------------- */
// Human-owned tasks can be marked done from the page, and blocked tasks unblocked (with an
// optional note saying what you provided). Each asks first, inline. The page redraws on every
// log line, so which task is mid-confirm — and any note being typed — lives in state.taskAct,
// and paint() only touches the DOM when the markup actually changed.

const canMark = (t) => t.owner === 'human' && t.status !== 'done' && t.status !== 'dropped'
const canUnblock = (t) => t.status === 'blocked'
const canDecide = (t) => t.status === 'approve'

function taskActions(t) {
  if (state.data?.controls?.read_only || (!canMark(t) && !canUnblock(t) && !canDecide(t))) return ''
  const a = state.taskAct?.id === t.id ? state.taskAct : null
  if (a?.act === 'approve') {
    return `<div class="acts confirm"><span>Merge <code>${esc(t.branch ?? `wf/${t.id}`)}</code> into the base branch? It's committed as <code>task(${esc(t.id)})</code>. Nothing is pushed.</span>
      <span class="row"><button class="mini" data-task-act="cancel">Cancel</button><button class="mini go" data-task-act="confirm" data-id="${esc(t.id)}" ${a.busy ? 'disabled' : ''}>${a.busy ? 'Merging…' : 'Approve and merge'}</button></span></div>`
  }
  if (a?.act === 'send-back') {
    return `<div class="acts confirm"><label>What should change? <i>goes into the task's notes for the next builder</i>
        <textarea data-task-note rows="2" placeholder="e.g. keep the token out of the logs"></textarea></label>
      <span class="row"><button class="mini" data-task-act="cancel">Cancel</button><button class="mini go" data-task-act="confirm" data-id="${esc(t.id)}" ${a.busy ? 'disabled' : ''}>${a.busy ? 'Sending…' : 'Send back'}</button></span></div>`
  }
  if (canDecide(t)) {
    return `<div class="acts"><button class="mini" data-task-act="send-back" data-id="${esc(t.id)}">Send back</button><button class="mini go" data-task-act="approve" data-id="${esc(t.id)}">Approve</button></div>`
  }
  if (a?.act === 'done') {
    return `<div class="acts confirm"><span>Mark this done? It's committed to the repo as <code>task(${esc(t.id)})</code>.</span>
      <span class="row"><button class="mini" data-task-act="cancel">Cancel</button><button class="mini go" data-task-act="confirm" data-id="${esc(t.id)}" ${a.busy ? 'disabled' : ''}>${a.busy ? 'Marking…' : 'Mark done'}</button></span></div>`
  }
  if (a?.act === 'unblock') {
    return `<div class="acts confirm"><label>What did you provide? <i>optional — goes into the task's notes for the next agent</i>
        <textarea data-task-note rows="2" placeholder="e.g. the export is .xlsx — added to specs/accounts.md"></textarea></label>
      <span class="row"><button class="mini" data-task-act="cancel">Cancel</button><button class="mini go" data-task-act="confirm" data-id="${esc(t.id)}" ${a.busy ? 'disabled' : ''}>${a.busy ? 'Unblocking…' : 'Unblock'}</button></span></div>`
  }
  return `<div class="acts">${canUnblock(t)
    ? `<button class="mini" data-task-act="unblock" data-id="${esc(t.id)}">Unblock</button>`
    : `<button class="mini" data-task-act="done" data-id="${esc(t.id)}">✓ Mark done</button>`}</div>`
}

// Write markup only when it changed; keep a note that's being typed, and its focus.
function paint(el, html) {
  if (el.dataset.html === html) return false
  const typing = el.querySelector('textarea[data-task-note]')
  const hadFocus = typing && document.activeElement === typing
  el.innerHTML = html
  el.dataset.html = html
  const note = el.querySelector('textarea[data-task-note]')
  if (note) {
    note.value = state.taskAct?.note ?? ''
    if (hadFocus) { note.focus(); note.selectionStart = note.selectionEnd = note.value.length }
  }
  return true
}

const repaintTasks = () => { if (state.data) { renderSummary(state.data); if (state.selected) renderDetail(state.data.tasks.find((t) => t.id === state.selected)) } }

document.addEventListener('input', (e) => {
  if (e.target.matches('textarea[data-task-note]') && state.taskAct) state.taskAct.note = e.target.value
})
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-task-act]')
  if (!b) return
  e.stopPropagation()
  const act = b.dataset.taskAct
  if (act === 'cancel') { state.taskAct = null; return repaintTasks() }
  if (act === 'done' || act === 'unblock' || act === 'approve' || act === 'send-back') {
    state.taskAct = { id: b.dataset.id, act, note: '' }
    repaintTasks()
    document.querySelector('textarea[data-task-note]')?.focus()
    return
  }
  if (act !== 'confirm' || !state.taskAct || state.taskAct.busy) return
  const { id, act: what, note } = state.taskAct
  const task = state.data.tasks.find((t) => t.id === id)
  state.taskAct.busy = true
  repaintTasks()
  const decide = what === 'approve' || what === 'send-back'
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(state.slug)}/tasks/${encodeURIComponent(id)}${decide ? `/${what}` : ''}${wtQuery()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-net-werk': '1' },
      body: JSON.stringify(decide ? { note } : { to: what === 'done' ? 'done' : 'todo', note }),
    })
    const out = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`)
    const done = { done: `✓ ${task?.title ?? id} — done and committed`, unblock: `↺ ${task?.title ?? id} — unblocked; the loop can pick it up`, approve: `✓ ${task?.title ?? id} — approved and merged`, 'send-back': `↺ ${task?.title ?? id} — sent back to a builder` }[what]
    toast(out.warning ? `${task?.title ?? id}: ${out.warning}` : done, out.warning ? 'error' : '')
    state.taskAct = null
  } catch (err) {
    state.taskAct.busy = false
    toast(`Couldn't ${{ done: 'mark that done', unblock: 'unblock that', approve: 'approve that', 'send-back': 'send that back' }[what]}: ${err.message}`, 'error')
  }
  repaintTasks()
})

// The loop card. `doing` in a task file only means an iteration took the lock; whether anything
// is actually building comes from the server's process check (d.runner), and when nothing is,
// the card says why the loop stopped instead of pretending.
function renderRun(d) {
  const r = d.runner ?? {}
  const doing = d.tasks.find((t) => t.status === 'doing')
  const next = nextAgentTask(d)
  const now = $('now')
  const iter = r.run?.iteration ? `iteration ${r.run.iteration}${r.run.max ? ` of ${r.run.max}` : ''}` : ''
  const stopBox = r.stop
    ? `<div class="why"><b>${esc(r.stop.title)}</b>${esc(r.stop.why)}<time>stopped ${ago(r.stop.at)} ago · ${clock(r.stop.at)}</time></div>`
    : ''
  const note = (t) => (t?.notes ? `<div class="note"><span class="eyebrow">Notes on the task</span>${esc(t.notes)}</div>` : '')
  let kind, html, target
  const live = liveInstances(d)
  if (workflowRunning(d)) {
    kind = 'building'
    target = live[0]?.task ?? next?.id
    html = `<span class="state"><i></i>Workflow running</span>
      <div class="task-line">${live.length ? `${live.length} task${live.length === 1 ? '' : 's'} in progress` : 'Choosing the next tasks'}</div>
      <div class="meta">${[r.run?.iteration ? `${r.run.iteration}${r.run.max ? ` of ${r.run.max}` : ''} started` : '', `up ${ago(r.since)}`].filter(Boolean).join(' · ')}</div>
      ${live.length ? `<ul class="instances">${live.map((i) => `<li data-id="${esc(i.task)}"><b>${esc(clip(d.tasks.find((t) => t.id === i.task)?.title ?? i.task, 30))}</b><span>${esc(badgeText(i))}${i.attempt > 1 ? ` · try ${i.attempt}` : ''}</span></li>`).join('')}</ul>` : ''}`
  } else if (replanning(d)) {
    kind = 'replanning'
    target = doing?.id ?? next?.id
    html = `<span class="state"><i></i>Re-planning</span>
      <div class="task-line">Re-deriving the graph from the specs</div>
      <div class="meta">${esc(r.run.replan_reason ?? 'the loop is re-planning before it builds')} · ${[iter, `loop up ${ago(r.since)}`].filter(Boolean).join(' · ')}</div>
      ${doing ? `<div class="why"><b>On hold: ${esc(doing.title)}</b><code>${esc(doing.id)}</code> is still in <b>doing</b> from before. Once the plan is done, the iteration resumes it — unless the re-plan dropped or changed it.</div>` : ''}`
  } else if (r.running && doing) {
    kind = 'building'
    target = doing.id
    html = `<span class="state"><i></i>Building</span>
      <div class="task-line">${esc(doing.title)}</div>
      <div class="meta"><code>${esc(doing.id)}</code> · ${[iter, `loop up ${ago(r.since)}`].filter(Boolean).join(' · ')}</div>`
  } else if (r.running) {
    kind = 'between'
    target = next?.id
    html = `<span class="state"><i></i>Running · between tasks</span>
      <div class="task-line">${next ? `Next: ${esc(next.title)}` : 'Choosing the next task'}</div>
      <div class="meta">${[iter, `loop up ${ago(r.since)}`].filter(Boolean).join(' · ')}</div>`
  } else if (doing) {
    kind = 'stalled'
    target = doing.id
    html = `<span class="state"><i></i>Stalled · nothing is running</span>
      <div class="task-line">${esc(doing.title)}</div>
      <div class="meta"><code>${esc(doing.id)}</code> is still marked <b>doing</b>, but no loop is working on it.</div>
      ${stopBox || '<div class="why"><b>No loop log</b>Nothing records how the last run ended.</div>'}
      ${note(doing)}
      <div class="hint">Starting the loop again resumes it: <code>graph.mjs next</code> hands back the task in <code>doing</code> first.</div>`
  } else {
    kind = 'idle'
    target = next?.id
    html = `<span class="state"><i></i>Idle</span>
      <div class="task-line">${next ? `Next up: ${esc(next.title)}` : 'No agent work ready'}</div>
      <div class="meta">${d.loop ? '' : 'No loop has run here yet.'}</div>
      ${stopBox}`
  }
  now.className = `card run ${kind}`
  now.innerHTML = html
  now.toggleAttribute('data-click', !!target)
  now.onclick = target ? (e) => select(e.target.closest('li[data-id]')?.dataset.id ?? target) : null
}

// "Stopped: no progress" → "no progress", for places that already say it stopped.
const stopShort = (stop) => stop.title.replace(/^Stopped: /, '').replace(/^\w/, (c) => c.toLowerCase())
const clock = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })

function renderPhases(d) {
  const sel = $('phase')
  const phases = [...new Set(d.tasks.map((t) => t.phase))]
  if (sel.options.length - 1 === phases.length) return
  const current = sel.value
  sel.innerHTML = '<option value="">All phases</option>' + phases.map((p) => `<option ${p === current ? 'selected' : ''}>${esc(p)}</option>`).join('')
}

// The area dropdown: every spec the shown tasks serve, with how many each holds. It is hidden
// when there is nothing to split (one spec or none).
function renderAreas(d) {
  const sel = $('area')
  const opts = areaOptions(filteredTasks(d), d.areas, state.area)
  const all = $('hideDone').checked ? 'Everything open' : 'Everything'
  const html = opts.map((o) => `<option value="${esc(o.value)}"${o.value === state.area ? ' selected' : ''}>${o.depth ? '\u2003' : ''}${esc(o.value ? o.label : all)} · ${o.count}</option>`).join('')
  sel.hidden = opts.length <= 2 && !state.area
  if (sel.dataset.html === html) return
  sel.dataset.html = html
  sel.innerHTML = html
  sel.value = state.area
}

// What the graph shows is remembered per project: finished tasks hidden or not, and the area.
const viewKey = (slug) => `net-werk:view:${slug}`
function restoreView(slug) {
  let saved = {}
  try { saved = JSON.parse(localStorage.getItem(viewKey(slug)) ?? '{}') ?? {} } catch {}
  $('hideDone').checked = saved.hideDone ?? true
  state.area = typeof saved.area === 'string' ? saved.area : ''
}
function saveView() {
  try { localStorage.setItem(viewKey(state.slug), JSON.stringify({ hideDone: $('hideDone').checked, area: state.area })) } catch {}
}

/* ---------- graph layout ----------------------------------------------------- */

const layout = (tasks) => layoutTasks(tasks, { W: NODE_W, H: NODE_H, COL_GAP, ROW_GAP })

// The other filters, then the area: the area dropdown counts what the other filters leave.
function filteredTasks(d) {
  const hideDone = $('hideDone').checked
  const onlyHuman = $('onlyHuman').checked
  const phase = $('phase').value
  return d.tasks.filter((t) => (!hideDone || (t.status !== 'done' && t.status !== 'dropped')) && (!onlyHuman || t.owner === 'human') && (!phase || t.phase === phase))
}

const visibleTasks = (d) => filteredTasks(d).filter((t) => inArea(t, state.area))

// Nothing shown is still an answer: why, for the middle of the empty canvas (null when not empty).
function emptyNote(d, shown) {
  if (shown.length || !d.tasks.length) return null
  const onlyHideDone = !$('onlyHuman').checked && !$('phase').value && !state.area
  return onlyHideDone ? 'Nothing open: every task is done or dropped. Untick Hide finished to see them.' : 'No task matches these filters.'
}

function related(id, tasks, children) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const set = new Set([id])
  const up = (x) => byId.get(x)?.depends_on.forEach((dep) => { if (!set.has(dep)) { set.add(dep); up(dep) } })
  const down = (x) => children.get(x)?.forEach((c) => { if (!set.has(c)) { set.add(c); down(c) } })
  up(id)
  down(id)
  return set
}

function renderGraph(d, first) {
  const svg = $('graph')
  const tasks = visibleTasks(d)
  const { pos, width, height, children, labels } = layout(tasks)
  state.pos = pos
  const focus = state.selected && pos.has(state.selected) ? related(state.selected, tasks, children) : null
  const byId = new Map(d.tasks.map((t) => [t.id, t]))

  // What changed since the last snapshot — drives the one-shot animations.
  const prev = first ? null : state.prevStatus
  const justDone = new Set()
  const justReady = new Set()
  if (prev) {
    for (const t of d.tasks) {
      const was = prev.get(t.id)
      const is = statusOf(t)
      if (was && was !== is && is === 'done') justDone.add(t.id)
      if (was && was !== is && is === 'ready') justReady.add(t.id)
    }
  }
  const doing = d.tasks.find((t) => t.status === 'doing')
  const live = !!doing && building(d) // `doing` with no loop behind it is stalled; during a re-plan it's on hold
  const insts = new Map((wf(d)?.instances ?? []).map((i) => [i.task, i]))

  const edges = document.createElementNS(svgNS, 'g')
  const nodes = document.createElementNS(svgNS, 'g')

  for (const t of tasks) {
    const to = pos.get(t.id)
    for (const dep of t.depends_on) {
      const from = pos.get(dep)
      if (!from) continue
      const x1 = from.x + NODE_W, y1 = from.y + NODE_H / 2, x2 = to.x, y2 = to.y + NODE_H / 2
      const mx = (x1 + x2) / 2
      const p = document.createElementNS(svgNS, 'path')
      p.setAttribute('d', `M${x1 + 4},${y1} C${mx},${y1} ${mx},${y2} ${x2 - 4},${y2}`)
      const cls = ['edge']
      if (byId.get(dep)?.status === 'done') cls.push('done')
      if (byId.get(dep)?.status === 'dropped' || t.status === 'dropped') cls.push('dropped')
      if ((live && t.id === doing.id) || insts.get(t.id)?.state === 'running') cls.push('flow') // current flowing into a task being built
      if (justDone.has(dep) && (justReady.has(t.id) || t.status === 'doing')) cls.push('unlock')
      if (focus) cls.push(focus.has(dep) && focus.has(t.id) ? 'hot' : 'dim')
      p.setAttribute('class', cls.join(' '))
      edges.append(p)
    }
  }

  for (const t of tasks) {
    const { x, y } = pos.get(t.id)
    const g = document.createElementNS(svgNS, 'g')
    const s = statusOf(t)
    const inst = insts.get(t.id)
    const working = inst?.state === 'running' && running(d)
    const stalled = (t.status === 'doing' || t.status === 'review') && !running(d)
    const held = t.status === 'doing' && replanning(d)
    const cls = ['node', s]
    if (working) cls.push('working')
    if (stalled) cls.push('stalled')
    if (held) cls.push('held')
    if (t.owner === 'human') cls.push('human')
    if (t.id === state.selected) cls.push('selected')
    if (focus && !focus.has(t.id)) cls.push('dim')
    if (justDone.has(t.id)) cls.push('just-done')
    if (justReady.has(t.id)) cls.push('just-ready')
    g.setAttribute('class', cls.join(' '))
    g.setAttribute('transform', `translate(${x},${y})`)
    g.setAttribute('tabindex', '0')
    g.setAttribute('role', 'button')
    const btxt = inst && t.status !== 'done' && t.status !== 'dropped' ? badgeText(stalled && inst.state === 'running' ? { ...inst, state: 'stalled' } : inst) : null
    const bw = btxt ? Math.round(16 + 6 * (btxt.length + (inst.attempt > 1 ? 4 : 0))) : 0
    const label = `${stalled ? `${s}, stalled` : held ? 'doing, on hold while re-planning' : s}${btxt ? `, ${btxt}` : ''}`
    const needsYou = t.owner === 'human' && t.status !== 'done' && t.status !== 'dropped'
    g.setAttribute('aria-label', `${t.title} — ${label}${needsYou ? ', needs you' : ''}`)
    const hasIn = t.depends_on.some((dep) => pos.has(dep))
    const hasOut = children.get(t.id)?.length
    // A frame with a header row (status dot + id) around an inset card holding the title, and
    // port dots where edges attach — the node anatomy of the reference.
    g.innerHTML = `<title>${esc(t.title)}\n${esc(t.id)} · ${esc(label)}${needsYou ? ' · needs you' : ''}</title>
      <rect class="frame" width="${NODE_W}" height="${NODE_H}" rx="14"></rect>
      <rect class="underline" x="18" y="${NODE_H - 1.5}" width="${NODE_W - 36}" height="3" rx="1.5" fill="none"></rect>
      <circle class="dot" cx="14" cy="13" r="3"></circle>
      <text class="id" x="23" y="16.5">${esc(clip(t.id, 30))}</text>
      ${t.status === 'done' ? `<text class="mark-done" x="${NODE_W - 12}" y="17" text-anchor="end">✓</text>` : ''}
      ${stalled ? `<text class="id" x="${NODE_W - 12}" y="16.5" text-anchor="end" style="fill:var(--stalled)">stalled</text>` : ''}
      ${held ? `<text class="id" x="${NODE_W - 12}" y="16.5" text-anchor="end" style="fill:var(--ready)">on hold</text>` : ''}
      ${t.status === 'dropped' ? `<text class="id" x="${NODE_W - 12}" y="16.5" text-anchor="end">dropped</text>` : ''}
      <rect class="inner" x="6" y="24" width="${NODE_W - 12}" height="${NODE_H - 30}" rx="9"></rect>
      <text class="title" x="16" y="${24 + (NODE_H - 30) / 2 + 4.5}">${esc(clip(t.title, 34))}</text>
      ${hasIn ? `<circle class="port" cx="0" cy="${NODE_H / 2}" r="4"></circle>` : ''}
      ${hasOut ? `<circle class="port" cx="${NODE_W}" cy="${NODE_H / 2}" r="4"></circle>` : ''}
      ${t.owner === 'human' && t.status !== 'done' && t.status !== 'dropped' ? `<g class="tag" transform="translate(${NODE_W - 44},${NODE_H - 8})"><rect width="38" height="17" rx="6"></rect><text x="19" y="12" text-anchor="middle">you</text></g>` : ''}
      ${btxt ? `<g class="agent-badge role-${esc(stalled ? 'stalled' : badgeRole(inst))}" data-tip="task:${esc(t.id)}" transform="translate(${NODE_W - bw - 10},${NODE_H - 9})"><rect width="${bw}" height="18" rx="9"></rect><text x="${bw / 2}" y="12.5" text-anchor="middle">${esc(btxt)}${inst.attempt > 1 ? ` · ${inst.attempt}` : ''}</text></g>` : ''}`
    g.addEventListener('click', (e) => { e.stopPropagation(); select(t.id) })
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(t.id) } })
    nodes.append(g)
  }

  svg.innerHTML = `<defs>
      <pattern id="dots" width="22" height="22" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="var(--dot)"></circle></pattern>
      <filter id="glow" x="-30%" y="-60%" width="160%" height="220%"><feDropShadow dx="0" dy="6" stdDeviation="9" flood-color="var(--doing)" flood-opacity=".35"></feDropShadow></filter>
    </defs><rect x="-20000" y="-20000" width="40000" height="40000" fill="url(#dots)"></rect>`
  const heads = document.createElementNS(svgNS, 'g')
  const note = emptyNote(d, tasks)
  if (note) labels.push({ x: 215, y: 100, text: note, cls: 'emptynote', anchor: 'middle' })
  for (const l of labels) {
    const text = document.createElementNS(svgNS, 'text')
    text.setAttribute('class', l.cls ?? 'grouplabel')
    text.setAttribute('x', l.x)
    text.setAttribute('y', l.y)
    if (l.anchor) text.setAttribute('text-anchor', l.anchor)
    text.textContent = l.text
    heads.append(text)
  }
  svg.append(heads, edges, nodes)
  // Extra room below for the dock that floats over the bottom of the canvas.
  state.bounds = { x: -60, y: -80, w: Math.max(width, 400) + 150, h: Math.max(height, 200) + 280 }
  if (first) state.openFocus = true
  if (!state.fitted || !state.view) {
    fit()
    openFocus()
  } else applyView()

  // One-shot effects on the overlay layer, which survives graph re-renders.
  for (const id of justDone) {
    const p = pos.get(id)
    if (!p) continue
    burst(p.x + NODE_W / 2, p.y + NODE_H / 2)
    toast(`✓ ${byId.get(id).title}`)
  }

  // Follow the build: glide to a newly started task.
  if (live && $('focus').checked && state.followed !== doing.id && pos.has(doing.id)) {
    state.followed = doing.id
    centerOn(pos.get(doing.id))
  }
}

// Open zoomed in on the work, not on a map too small to read: the task in doing, else the next
// task the agent would pick. Fit (⤢) still shows the whole graph. If the canvas has no size yet
// (a hidden tab or pane), this waits until the ResizeObserver below sees one.
function openFocus() {
  const d = state.data
  if (!state.openFocus || !state.view || !d) return
  state.openFocus = false
  const target = d.tasks.find((t) => t.status === 'doing') ?? nextAgentTask(d) ?? d.tasks.find((t) => statusOf(t) === 'ready')
  if (!target || !state.pos.has(target.id)) return
  if (building(d) && target.status === 'doing') state.followed = target.id
  centerOn(state.pos.get(target.id), true)
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

/* ---------- the flow: iteration stepper, activity lane, floaters -------------- */

const LINE = /^(\d\d:\d\d:\d\d)\s{2}(.*)$/

// Commands that count as the Verify stage: test runners, type checks, linters, builds, gates.
const VERIFY = /(^|[\s/])(\.\/\S+ (test|check)|(py|vi|je)test|cargo (test|check|clippy)|go (test|vet)|(npm|pnpm|yarn|bun)( --prefix \S+)?( run)? (build|typecheck|test|lint|check)|make (test|check)|ruff|eslint|tsc|mypy|verify\.\w+)\b/

function classify(text) {
  if (text.startsWith('✗')) return { stage: null, kind: 'error', icon: '✗', label: text.slice(1).trim() }
  if (text.startsWith('»')) return { stage: null, kind: 'say', icon: '»', label: text.slice(1).trim() }
  if (text.startsWith('agent started')) return { stage: 'start', kind: 'orient', icon: '◆', label: 'agent started' }
  if (text.startsWith('agent finished')) {
    // stream.mjs prints the result subtype: success, or error_max_turns / error_during_execution.
    const ok = /^agent finished: success/.test(text)
    return { stage: 'end', kind: ok ? 'commit' : 'error', icon: ok ? '◆' : '✗', label: text.replace(/^agent finished: /, ok ? 'finished: ' : 'agent: ') }
  }
  if (!text.startsWith('▸')) return null
  const body = text.slice(1).trim()
  const base = (p) => p.split('/').filter(Boolean).pop() ?? p
  if (/^(write|edit) /.test(body)) return { stage: 'implement', kind: 'implement', icon: '✎', label: base(body.replace(/^(write|edit) /, '')) }
  if (/^(read|grep|glob) /.test(body)) return { stage: 'orient', kind: 'orient', icon: '👁', label: body.startsWith('read ') ? base(body.slice(5)) : body }
  if (/^subagent/.test(body)) return { stage: 'orient', kind: 'orient', icon: '⑂', label: body }
  if (body.startsWith('$ ')) {
    const cmd = body.slice(2)
    if (/graph\.mjs set \S+ done|git commit|git add/.test(cmd)) {
      const done = cmd.match(/set (\S+) done/)?.[1]
      return { stage: 'commit', kind: 'commit', icon: '●', label: done ? `${done} → done` : clip(cmd, 48) }
    }
    if (VERIFY.test(cmd)) return { stage: 'verify', kind: 'verify', icon: '✓', label: clip(cmd, 48) }
    if (/graph\.mjs set \S+ doing/.test(cmd)) return { stage: 'orient', kind: 'implement', icon: '▶', label: `start ${cmd.match(/set (\S+) doing/)?.[1] ?? ''}` }
    if (/(pip|npm|npx) (install|ci)|\.\/y bootstrap/.test(cmd)) return { stage: 'implement', kind: 'implement', icon: '⬇', label: clip(cmd, 48) }
    return { stage: 'orient', kind: 'orient', icon: '$', label: clip(cmd, 48) }
  }
  return { stage: 'orient', kind: 'orient', icon: '·', label: clip(body, 48) }
}

function renderFlow(d, first) {
  const lines = (d.loop?.tail ?? '').split('\n')
  let start = 0
  lines.forEach((l, i) => { if (/── iteration \d+/.test(l)) start = i })
  const current = lines.slice(start)

  const counts = { orient: 0, implement: 0, verify: 0, commit: 0 }
  let stage = null
  let finished = false
  for (const l of current) {
    const m = l.match(LINE)
    const ev = m && classify(m[2])
    if (!ev) continue
    if (ev.stage === 'end') { finished = true; continue }
    if (STAGES.includes(ev.stage)) {
      counts[ev.stage]++
      // Stages only move forward within an iteration: a read during verify is still "verify".
      if (STAGES.indexOf(ev.stage) >= STAGES.indexOf(stage ?? 'orient')) stage = ev.stage
    }
  }
  const active = running(d) && !finished
  const steps = $('steps')
  const wfMode = (d.runner?.run?.mode ?? null) === 'workflow'
  steps.hidden = wfMode
  steps.classList.toggle('idle', !active)
  const r = d.runner ?? {}
  $('flow').classList.toggle('stopped', !r.running && !!r.stop)
  $('flowLabel').textContent = wfMode ? (r.running ? 'Workflow run in progress' : 'Last workflow run')
    : replanning(d) ? 'Re-planning the graph' : r.running ? (finished ? 'Iteration finished' : 'Iteration in progress') : d.loop ? 'Last iteration' : 'Iteration'
  $('flowMeta').textContent = wfMode
    ? `${liveInstances(d).length} working · ${r.run?.iteration ?? 0}${r.run?.max ? `/${r.run.max}` : ''} started${r.running ? '' : r.stop ? ` · ${stopShort(r.stop)}` : ''}`
    : r.run?.iteration
    ? `${r.run.iteration}${r.run.max ? `/${r.run.max}` : ''}${r.running ? '' : r.stop ? ` · ${stopShort(r.stop)}` : ''}`
    : d.loop ? '' : 'no loop log yet'
  steps.querySelectorAll('li').forEach((li) => {
    const i = STAGES.indexOf(li.dataset.stage)
    const cur = STAGES.indexOf(stage ?? '')
    li.classList.toggle('past', cur > i || (!active && finished && cur >= i))
    li.classList.toggle('now', cur === i && !(finished && !active))
    li.querySelector('em').textContent = counts[li.dataset.stage] || ''
  })

  // New lines → chips in the lane and floaters above the task being built.
  const fresh = []
  for (const l of lines) {
    if (!l.match(LINE) || state.seen.has(l)) continue
    state.seen.add(l)
    const ev = classify(l.match(LINE)[2])
    if (ev) fresh.push(ev)
  }
  const lane = $('lane')
  const toShow = first ? fresh.slice(-14) : fresh
  for (const ev of toShow) {
    const chip = document.createElement('span')
    chip.className = `chip ${ev.kind}`
    chip.title = ev.label
    chip.innerHTML = `<i>${esc(ev.icon)}</i>${esc(clip(ev.label, 40))}`
    if (first) chip.style.animation = 'none'
    lane.append(chip)
  }
  while (lane.children.length > 16) lane.firstChild.remove()

  if (!first && building(d)) {
    const doing = d.tasks.find((t) => t.status === 'doing')
    const p = doing && state.pos.get(doing.id)
    fresh.filter((ev) => ev.kind !== 'say').slice(-6).forEach((ev, i) => {
      setTimeout(() => floater(p, ev), i * 380)
    })
  }
}

function floater(p, ev) {
  if (!p || reducedMotion) return
  const t = document.createElementNS(svgNS, 'text')
  t.setAttribute('class', `floater ${ev.kind}`)
  t.setAttribute('x', p.x + NODE_W / 2 + (Math.random() * 60 - 30))
  t.setAttribute('y', p.y - 6)
  t.setAttribute('text-anchor', 'middle')
  t.textContent = `${ev.icon} ${clip(ev.label, 28)}`
  $('fx').append(t)
  setTimeout(() => t.remove(), 2700)
}

function burst(cx, cy) {
  if (reducedMotion) return
  for (const delay of [0, 180]) {
    const c = document.createElementNS(svgNS, 'rect')
    c.setAttribute('class', 'burst')
    c.setAttribute('x', cx - NODE_W / 2)
    c.setAttribute('y', cy - NODE_H / 2)
    c.setAttribute('width', NODE_W)
    c.setAttribute('height', NODE_H)
    c.setAttribute('rx', 14)
    c.style.animationDelay = `${delay}ms`
    $('fx').append(c)
    setTimeout(() => c.remove(), 1400 + delay)
  }
}

let toastTimer
function toast(text, kind = '') {
  const el = $('toast')
  el.textContent = text
  el.classList.toggle('error', kind === 'error')
  el.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove('show'), kind === 'error' ? 6000 : 3200)
}

/* ---------- pan / zoom / camera --------------------------------------------- */

function fit() {
  const r = $('graph').getBoundingClientRect()
  const b = state.bounds
  // The canvas can be 0×0 for a moment (before layout, or while hidden); dividing by that gives
  // Infinity/NaN, which the SVG rejects as a viewBox. Wait for a real size instead.
  if (!b || !r.width || !r.height || !b.w || !b.h) return
  const scale = Math.max(b.w / r.width, b.h / r.height)
  if (!Number.isFinite(scale) || scale <= 0) return
  const w = r.width * scale, h = r.height * scale
  state.view = { x: b.x - (w - b.w) / 2, y: b.y - (h - b.h) / 2, w, h }
  state.fitted = true
  applyView()
}

const applyView = () => {
  const v = state.view
  if (!v || ![v.x, v.y, v.w, v.h].every(Number.isFinite) || v.w <= 0 || v.h <= 0) return
  const vb = `${v.x} ${v.y} ${v.w} ${v.h}`
  $('graph').setAttribute('viewBox', vb)
  $('fx').setAttribute('viewBox', vb)
}

function centerOn(p, instant = false) {
  const v = state.view
  const r = $('graph').getBoundingClientRect()
  if (!v || !r.width || !r.height) return
  // Zoom in until a node is about 210px wide — readable — but never zoom out from where the
  // user is. The task sits a little above centre, clear of the dock.
  const w = Math.min(v.w, (r.width / 210) * NODE_W)
  const h = v.h * (w / v.w)
  const to = { x: p.x + NODE_W / 2 - w / 2, y: p.y + NODE_H / 2 - h * 0.38, w, h }
  if (instant) { state.view = to; return applyView() }
  tweenView(to)
}

function tweenView(to, ms = 900) {
  // No glide when motion is reduced, or when the page is hidden (no animation frames run there,
  // so a tween would leave the camera where it was until you come back).
  if (reducedMotion || document.hidden) { state.view = to; return applyView() }
  const from = { ...state.view }
  const t0 = performance.now()
  const ease = (t) => 1 - Math.pow(1 - t, 3)
  const step = (now) => {
    const k = ease(Math.min(1, (now - t0) / ms))
    state.view = Object.fromEntries(Object.keys(to).map((key) => [key, from[key] + (to[key] - from[key]) * k]))
    applyView()
    if (k < 1) requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
}

;(function panZoom() {
  const svg = $('graph')
  let drag = null
  svg.addEventListener('wheel', (e) => {
    e.preventDefault()
    setFocus(false)
    const r = svg.getBoundingClientRect()
    const v = state.view
    // Two-finger scroll pans; pinch (which arrives as ctrlKey) or ⌘/ctrl + wheel zooms.
    if (!e.ctrlKey && !e.metaKey) {
      state.view = { ...v, x: v.x + (e.deltaX / r.width) * v.w, y: v.y + (e.deltaY / r.height) * v.h }
      return applyView()
    }
    const k = Math.exp(e.deltaY * 0.01)
    const px = v.x + ((e.clientX - r.left) / r.width) * v.w
    const py = v.y + ((e.clientY - r.top) / r.height) * v.h
    state.view = { x: px - (px - v.x) * k, y: py - (py - v.y) * k, w: v.w * k, h: v.h * k }
    applyView()
  }, { passive: false })
  // A drag can start anywhere, nodes included — on a dense graph that's most of the canvas. It
  // only becomes a pan once the pointer has moved 3px; until then a press on a node is a click.
  // Capture starts with the pan, so a plain click still reaches the node's own handler.
  svg.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !state.view) return
    drag = { x: e.clientX, y: e.clientY, v: { ...state.view }, moved: false, onNode: !!e.target.closest('.node'), id: e.pointerId }
  })
  svg.addEventListener('pointermove', (e) => {
    if (!drag) return
    const r = svg.getBoundingClientRect()
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) <= 3) return
      drag.moved = true
      svg.classList.add('dragging')
      svg.setPointerCapture(drag.id)
      setFocus(false)
    }
    state.view = { ...drag.v, x: drag.v.x - ((e.clientX - drag.x) / r.width) * drag.v.w, y: drag.v.y - ((e.clientY - drag.y) / r.height) * drag.v.h }
    applyView()
  })
  const endDrag = () => { drag = null; svg.classList.remove('dragging') }
  svg.addEventListener('pointercancel', endDrag)
  svg.addEventListener('pointerup', () => {
    // A click on empty canvas clears the selection; a click on a node is the node's to handle.
    if (drag && !drag.moved && !drag.onNode && state.selected) {
      state.selected = null
      $('detail').className = 'detail empty'
      $('detail').textContent = 'Click a task in the graph to see its brief, acceptance and history.'
      delete $('detail').dataset.html
      render()
    }
    drag = null
    svg.classList.remove('dragging')
  })
})()

/* ---------- detail / commits / loop ----------------------------------------- */

function select(id) {
  state.selected = id
  showTab('task')
  if (embedded && detailsOverlay.matches) openDetails(true)
  render()
  const p = state.pos.get(id)
  if (p && state.view) {
    const v = state.view
    const inView = p.x > v.x && p.x + NODE_W < v.x + v.w && p.y > v.y && p.y + NODE_H < v.y + v.h
    if (!inView) centerOn(p)
  }
}

const NOTES_HEADING = { blocked: 'Why it is blocked', dropped: 'What replaced it', doing: 'Notes from the last attempt' }

function renderDetail(t) {
  const el = $('detail')
  if (!t) { el.className = 'detail empty'; return }
  const s = statusOf(t)
  const stalled = t.status === 'doing' && !running(state.data)
  el.className = `detail ${s}`
  paint(el, `
    <div class="idline">${esc(t.id)} · ${esc(t.phase)} · p${t.priority}</div>
    <h2>${esc(t.title)}</h2>
    <span class="pill ${stalled ? 'stalled' : s}">${stalled ? 'doing · stalled' : esc(s)}</span>${t.owner === 'human' && t.status !== 'dropped' ? '<span class="pill human">needs you</span>' : ''}
    ${t.commit ? `<div class="muted small" style="margin-top:8px"><code>${esc(t.commit.hash)}</code> ${ago(t.commit.date)} ago</div>` : ''}
    ${taskActions(t)}
    ${workflowBlock(state.data, t)}
    ${t.notes ? `<h4>${NOTES_HEADING[t.status] ?? 'Notes'}</h4><div class="notes ${esc(t.status)}">${esc(t.notes)}</div>` : ''}
    ${t.depends_on.length ? `<h4>Depends on</h4><div class="deps">${t.depends_on.map((x) => `<a data-id="${esc(x)}">${esc(x)}</a>`).join('')}</div>` : ''}
    ${t.waits_on?.length && t.status === 'todo' ? `<div class="muted small" style="margin-top:6px">waiting on ${t.waits_on.map(esc).join(', ')}</div>` : ''}
    <h4>Acceptance</h4><ul>${(t.acceptance ?? []).map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
    ${t.verify ? `<h4>Verify</h4><div class="verify">${esc(t.verify)}</div>` : ''}
    ${t.spec ? `<h4>Spec</h4><code>${esc(t.spec)}</code>` : ''}
    ${t.body ? `<h4>Brief</h4><div class="brief">${esc(t.body)}</div>` : ''}`)
  el.querySelectorAll('.deps a').forEach((a) => (a.onclick = () => select(a.dataset.id)))
  el.querySelectorAll('[data-wf-open]').forEach((a) => (a.onclick = () => setCanvas('workflow')))
}

// The task's own copy of the workflow: every step, which are done, which it is on, how each went.
function workflowBlock(d, t) {
  const w = wf(d)
  if (!w) return ''
  const i = instanceOf(d, t.id)
  if (!i) {
    return t.owner === 'agent' && t.status !== 'done' && t.status !== 'dropped'
      ? `<h4>Workflow</h4><div class="muted small">Not started. Once it is ready, ▶ in <b>workflow</b> mode runs it through “${esc(w.definition.title ?? w.definition.name)}”.</div><a class="wflink" data-wf-open>See the workflow →</a>`
      : ''
  }
  const live = running(d)
  const rows = w.definition.steps.filter((s) => s.kind !== 'start').map((s) => {
    const st = i.steps[s.id]
    let cls = st?.state ?? 'pending'
    if (s.id === i.step && i.state === 'running') cls = live ? 'now' : 'stalled'
    if (s.id === i.step && i.state === 'waiting') cls = 'waiting'
    if (s.kind === 'end') cls = i.state === 'merged' ? 'done' : 'pending'
    if (!st && i.state === 'merged' && s.kind === 'approval') cls = 'skipped'
    const agent = s.agent ? w.agents[s.agent] : null
    const who = s.agent ? `${words(s.agent)}${s.model ? ` · ${shortModel(s.model)}` : ''}` : s.kind === 'approval' ? 'you' : s.kind === 'script' ? 'plain code' : ''
    const v = st?.verdict
    const res = cls === 'now' ? 'working on it now' : cls === 'stalled' ? 'cut off: nothing is running' : cls === 'waiting' ? esc(i.reason ?? 'waiting for you')
      : cls === 'skipped' ? (st?.note ? `not needed · ${esc(st.note)}` : 'not needed') : st?.result ? `${esc(st.result)}${v?.findings?.length ? ` · ${v.findings.length} finding${v.findings.length === 1 ? '' : 's'}` : ''}${v?.sensitive ? ' · sensitive' : ''}${st.note ? ` · ${esc(st.note)}` : ''}` : ''
    return `<li class="${cls}" ${agent ? `data-tip="step:${esc(s.id)}"` : ''}><b>${esc(s.label)}</b>${who ? `<span class="who">${esc(who)}</span>` : ''}${res ? `<span class="res">${res}</span>` : ''}</li>`
  })
  const tries = i.history.filter((h) => h.result === 'fail' || h.result === 'failed')
  return `<h4>Workflow <span style="text-transform:none;letter-spacing:0">· attempt ${i.attempt}${i.branch ? ` · <code>${esc(i.branch)}</code>` : ''}</span></h4>
    <ol class="wfsteps">${rows.join('')}</ol>
    ${tries.length ? `<div class="muted small">Sent back ${tries.length} time${tries.length === 1 ? '' : 's'}: ${tries.map((h) => `${esc(words(h.agent ?? h.step))} (try ${h.attempt})`).join(', ')}</div>` : ''}
    <a class="wflink" data-wf-open>See it in the whole workflow →</a>`
}

function showTab(name) {
  document.querySelectorAll('.tabs button[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)))
  document.querySelectorAll('.pane').forEach((p) => (p.hidden = p.dataset.pane !== name))
}
document.querySelectorAll('.tabs button[data-tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)))

// Faint corner readout, like the reference's T/I/N/S stats.
function renderStats(d) {
  const r = d.runner ?? {}
  const rows = [
    ['loop', r.running ? `${replanning(d) ? 're-planning' : 'running'} · pid ${r.pid}` : r.stop ? stopShort(r.stop) : d.loop ? 'stopped' : 'never run'],
    ['iter', r.run?.iteration ? `${r.run.iteration}${r.run.max ? `/${r.run.max}` : ''} · ${r.run.mode ?? ''}` : '—'],
    ['head', d.commits[0]?.hash ?? '—'],
  ]
  if (d.problems.length) rows.push(['graph', `${d.problems.length} problem(s)`])
  $('stats').innerHTML = rows.map(([k, v]) => `<div>${k}: <b>${esc(v)}</b></div>`).join('')
  placeStats()
}

// The loop / iter / head box sits top right. When the toolbar reaches it (a narrow canvas, or
// Keng's frame, where the toolbar wraps), it moves down below the toolbar instead.
function placeStats() {
  const stats = $('stats')
  const bar = document.querySelector('.toolbar')
  stats.style.top = ''
  const box = stats.getBoundingClientRect()
  if (!box.width) return
  const hit = [...bar.querySelectorAll('button, select, .toggle span')].some((c) => {
    const r = c.getBoundingClientRect()
    return r.width > 0 && r.right > box.left && r.top < box.bottom
  })
  if (hit) stats.style.top = `${bar.offsetTop + bar.offsetHeight + 8}px`
}
new ResizeObserver(placeStats).observe(document.querySelector('.toolbar'))

function renderCommits(d) {
  $('commits').innerHTML = d.commits
    .map((c) => `<li><code>${esc(c.hash)}</code><div><span class="${c.task ? 't' : ''}" data-id="${esc(c.task ?? '')}">${esc(c.subject)}</span><time>${ago(c.date)} ago</time></div></li>`)
    .join('')
  $('commits').querySelectorAll('.t').forEach((s) => (s.onclick = () => select(s.dataset.id)))
}

function renderLoop(d) {
  if (!d.loop) { $('loop').textContent = ''; $('loopAge').textContent = 'No harness/.loop.log in this project yet.'; return }
  const pre = $('loop')
  const box = pre.parentElement // the pane scrolls, not the <pre>
  const atBottom = box.hidden || box.scrollTop + box.clientHeight >= box.scrollHeight - 8
  pre.textContent = d.loop.tail.split('\n').slice(-80).join('\n')
  $('loopAge').textContent = `updated ${ago(d.loop.updated_at)} ago`
  if (atBottom) box.scrollTop = box.scrollHeight
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return `${Math.round(s)}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/* ---------- the workflow view ------------------------------------------------- */
// The workflow drawn as a flowchart inside the loop that runs it. Each step shows how many tasks
// are at it now. With a task selected, its own path is lit: done, now, failed, waiting.

function setCanvas(which) {
  state.canvas = which
  render()
}
$('viewSwitch').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-canvas]')
  if (b) setCanvas(b.dataset.canvas)
})

function renderCanvas(d) {
  const w = wf(d)
  if (!w && state.canvas === 'workflow') state.canvas = 'graph'
  const onWf = state.canvas === 'workflow'
  $('viewSwitch').hidden = !w
  $('viewSwitch').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.canvas === state.canvas)))
  $('graphTools').hidden = onWf
  for (const id of ['graph', 'fx', 'stats']) $(id).style.visibility = onWf ? 'hidden' : ''
  $('wfview').hidden = !onWf
  if (onWf) renderWorkflowView(d, w)
}

const WF = { w: 236, h: 56, gapY: 40, gapX: 34 }

function wfLayout(def) {
  const forward = def.edges.filter((e) => !e.back)
  const row = new Map()
  const start = def.steps.find((s) => s.kind === 'start') ?? def.steps[0]
  const visit = (id, r) => {
    if ((row.get(id) ?? -1) >= r) return
    row.set(id, r)
    for (const e of forward.filter((x) => x.from === id)) visit(e.to, r + 1)
  }
  visit(start.id, 0)
  def.steps.forEach((s) => { if (!row.has(s.id)) row.set(s.id, 0) })
  const rows = []
  for (const s of def.steps) (rows[row.get(s.id)] ??= []).push(s)
  const width = Math.max(...rows.map((r) => r.length)) * (WF.w + WF.gapX) - WF.gapX
  const pos = new Map()
  rows.forEach((r, ri) => {
    const rw = r.length * (WF.w + WF.gapX) - WF.gapX
    r.forEach((s, ci) => pos.set(s.id, { x: (width - rw) / 2 + ci * (WF.w + WF.gapX), y: 96 + ri * (WF.h + WF.gapY) }))
  })
  return { pos, width, height: 96 + rows.length * (WF.h + WF.gapY) }
}

function renderWorkflowView(d, w) {
  const def = w.definition
  const { pos, width, height } = wfLayout(def)
  const sel = state.selected ? instanceOf(d, state.selected) : null
  const live = running(d)
  const at = new Map()
  for (const i of w.instances) {
    const here = i.state === 'running' || i.state === 'stalled' ? i.step : i.state === 'waiting' ? 'approve' : i.state === 'queued' ? 'merge' : null
    if (here) (at.get(here) ?? at.set(here, []).get(here)).push(i)
  }
  const stateOf = (s) => {
    if (!sel) return ''
    const st = sel.steps[s.id]
    if (s.id === sel.step && sel.state === 'running') return live ? 'st-now' : 'st-failed'
    if (s.id === sel.step && sel.state === 'waiting') return 'st-waiting'
    if (s.kind === 'start' || (s.kind === 'end' && sel.state === 'merged')) return 'st-done'
    return st ? (st.state === 'failed' ? 'st-failed' : st.state === 'skipped' ? 'st-pending' : 'st-done') : 'st-pending'
  }
  const W = width + 200
  // The loop around the workflow: a box above it and a dotted line from the end back up to it.
  const nLive = liveInstances(d).length
  const cap = def.settings?.parallel === 'auto' ? def.settings?.max_parallel : def.settings?.parallel
  let svg = `<defs><marker id="wfar" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5"/></marker>
    <filter id="wfglow" x="-30%" y="-60%" width="160%" height="220%"><feDropShadow dx="0" dy="4" stdDeviation="7" flood-color="var(--doing-fill)" flood-opacity=".45"/></filter></defs>`
  svg += `<g class="wfloop" data-tip="loop"><rect class="box" x="${(width - 420) / 2}" y="0" width="420" height="56" rx="28"></rect>
    <text class="lbl" x="${width / 2}" y="23" text-anchor="middle">The loop · harness/bin/workflow.mjs</text>
    <text x="${width / 2}" y="41" text-anchor="middle">${live ? `${nLive} task${nLive === 1 ? '' : 's'} going through it now` : 'not running'} · up to ${esc(cap ?? '?')} at once · ↻ takes every ready task</text></g>`
  const startPos = pos.get(def.steps.find((s) => s.kind === 'start')?.id)
  if (startPos) svg += `<path class="wfedge" d="M${width / 2},56 L${startPos.x + WF.w / 2},${startPos.y - 4}" marker-end="url(#wfar)"></path>`
  // The way back round sits outside the retry lanes on the right; task names sit on the left.
  const lanes = def.edges.filter((e) => e.back).length
  const endStep = def.steps.find((s) => s.kind === 'end')
  if (endStep) {
    const e = pos.get(endStep.id)
    const lx = width + 40 + lanes * 16
    svg += `<path class="wfedge loop" d="M${e.x + WF.w},${e.y + WF.h / 2} L${lx},${e.y + WF.h / 2} L${lx},28 L${(width + 420) / 2 + 4},28" marker-end="url(#wfar)"></path>
      <text class="wflabel" x="${lx + 6}" y="${(e.y + 28) / 2}">next task</text>`
  }
  let lane = 0
  for (const e of def.edges) {
    const a = pos.get(e.from), b = pos.get(e.to)
    if (!a || !b) continue
    const lit = sel && sel.steps[e.from] && (sel.steps[e.to] || e.to === sel.step)
    if (e.back) {
      const x = width + 22 + lane++ * 16
      svg += `<path class="wfedge back" d="M${a.x + WF.w},${a.y + WF.h / 2} L${x},${a.y + WF.h / 2} L${x},${b.y + WF.h / 2 + 8} L${b.x + WF.w + 4},${b.y + WF.h / 2 + 8}" marker-end="url(#wfar)"></path>`
      if (e.when) svg += `<text class="wflabel" x="${x + 4}" y="${a.y + WF.h / 2 - 4}">${esc(e.when)}</text>`
      continue
    }
    const x1 = a.x + WF.w / 2, y1 = a.y + WF.h, x2 = b.x + WF.w / 2, y2 = b.y
    const my = (y1 + y2) / 2
    svg += `<path class="wfedge${lit ? ' lit' : ''}" d="M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2 - 4}" marker-end="url(#wfar)"></path>`
    if (e.when) svg += `<text class="wflabel" x="${(x1 + x2) / 2 + 6}" y="${my + 4}">${esc(e.when)}</text>`
  }
  for (const s of def.steps) {
    const { x, y } = pos.get(s.id)
    const here = at.get(s.id) ?? []
    const who = s.agent ? `${words(s.agent)}${s.model ? ` · ${shortModel(s.model)}` : ''}` : { start: 'a task is picked', end: '', script: 'plain code', decision: 'the runner decides', approval: 'you' }[s.kind] ?? ''
    svg += `<g class="wfstep kind-${esc(s.kind)} ${s.agent ? `role-${esc(s.agent)}` : ''} ${stateOf(s)} ${state.wfStep === s.id ? 'picked' : ''}" data-step="${esc(s.id)}" data-tip="step:${esc(s.id)}" transform="translate(${x},${y})">
      <rect class="box" width="${WF.w}" height="${WF.h}" rx="${s.kind === 'start' || s.kind === 'end' ? 28 : 12}"></rect>
      ${s.agent ? `<rect class="bar" x="0" y="10" width="4" height="${WF.h - 20}" rx="2"></rect>` : ''}
      <text class="lbl" x="16" y="24">${esc(clip(s.label, 30))}</text>
      <text class="sub" x="16" y="42">${esc(who)}</text>
      ${here.length ? `<g class="count" transform="translate(${WF.w - 30},${(WF.h - 22) / 2})"><rect width="22" height="22" rx="11"></rect><text x="11" y="15" text-anchor="middle">${here.length}</text></g>
        <text class="chipt" x="-10" y="${WF.h / 2 + 4}" text-anchor="end">${esc(here.slice(0, 3).map((i) => i.task).join(', '))}${here.length > 3 ? ` +${here.length - 3}` : ''}</text>` : ''}
    </g>`
  }
  const head = `<div class="head"><h3>${esc(def.title ?? def.name)}</h3>
    <span>${w.run ? `last run ${esc(w.run.id)}${w.run.simulate ? ' (simulated agents)' : ''}${w.run.ended ? ` · ${esc(w.run.result ?? 'ended')}` : ' · running'}` : 'never run here yet'}</span>
    ${sel ? `<span>Lit: <b>${esc(sel.task)}</b>, attempt ${sel.attempt}, ${esc(sel.state)}</span><a data-clear>show no task</a>` : '<span>Pick a task in the graph, or a step below, to see more.</span>'}</div>`
  const picked = state.wfStep ? def.steps.find((s) => s.id === state.wfStep) : null
  const info = picked ? stepInfo(d, w, picked, at.get(picked.id) ?? []) : ''
  const html = `${head}<svg viewBox="-230 -10 ${W + 230} ${height + 20}" width="${W + 230}" height="${height + 20}">${svg}</svg>${info}`
  const box = $('wfview')
  if (box.dataset.html === html) return
  box.innerHTML = html
  box.dataset.html = html
  box.querySelectorAll('[data-step]').forEach((g) => (g.onclick = () => { state.wfStep = state.wfStep === g.dataset.step ? null : g.dataset.step; render() }))
  box.querySelectorAll('[data-task]').forEach((a) => (a.onclick = () => select(a.dataset.task)))
  box.querySelector('[data-clear]')?.addEventListener('click', () => { state.selected = null; render() })
}

function stepInfo(d, w, s, here) {
  const agent = s.agent ? w.agents[s.agent] : null
  return `<div class="wfinfo"><h4>${esc(s.label)}</h4>
    ${agent ? `<p><b>${esc(words(agent.name))}</b>${s.model ? ` · ${esc(s.model)}` : ''}: ${esc(agent.description)}</p>` : s.agent ? `<p>Agent <b>${esc(s.agent)}</b> (no .claude/agents/${esc(s.agent)}.md in this project)</p>` : ''}
    ${s.note ? `<p>${esc(s.note)}</p>` : ''}
    ${s.phases?.length ? `<p>Only for tasks in phase ${s.phases.map((p) => `<code>${esc(p)}</code>`).join(' or ')}.</p>` : ''}
    ${s.run ? `<p>Runs: <code>${esc(s.run)}</code></p>` : ''}
    ${s.output ? `<p>Produces: ${esc(s.output)}</p>` : ''}
    ${s.on_fail ? `<p>If it fails: ${esc(s.on_fail)}</p>` : ''}
    ${here.length ? `<p>At this step now:</p><div class="tasks">${here.map((i) => `<a data-task="${esc(i.task)}">${esc(i.task)}${i.attempt > 1 ? ` · try ${i.attempt}` : ''}</a>`).join('')}</div>` : '<p class="muted">No task is at this step right now.</p>'}</div>`
}

/* ---------- hover card: what an agent, a step or the loop is ------------------------ */

function tipFor(key) {
  const d = state.data
  const w = wf(d)
  if (!w) return null
  if (key === 'loop') {
    return `<b>The loop</b><span class="who">harness/bin/workflow.mjs — plain code, not an agent</span>
      <p>Takes every ready task (up to ${esc(w.definition.settings?.max_parallel ?? '?')} at once), runs each through the workflow in its own branch, and goes round again when one finishes. It stops when nothing is ready for an agent.</p>`
  }
  if (key.startsWith('step:')) {
    const s = stepOf(d, key.slice(5))
    if (!s) return null
    const a = s.agent ? w.agents[s.agent] : null
    return `<b>${esc(s.label)}</b><span class="who">${s.agent ? `${esc(words(s.agent))}${s.model ? ` · ${esc(shortModel(s.model))}` : ''}` : esc(s.kind)}</span>
      ${a ? `<p>${esc(a.description)}</p>` : ''}${s.output ? `<p>Produces: ${esc(s.output)}</p>` : ''}${s.phases?.length ? `<p>Only for ${esc(s.phases.join(' and '))} tasks.</p>` : ''}`
  }
  if (key.startsWith('task:')) {
    const i = instanceOf(d, key.slice(5))
    if (!i) return null
    const s = stepOf(d, i.step)
    const a = i.agent ? w.agents[i.agent] : null
    const t = d.tasks.find((x) => x.id === i.task)
    return `<b>${esc(t?.title ?? i.task)}</b><span class="who">${i.state === 'waiting' ? 'waiting for you to approve' : `${esc(i.agent ? words(i.agent) : 'the runner')} · ${esc(s?.label ?? i.step)}`} · attempt ${i.attempt}${i.slot ? ` · slot ${esc(i.slot)}` : ''}</span>
      ${i.state === 'waiting' ? `<p>${esc(i.reason ?? '')}</p>` : a ? `<p>${esc(a.description)}</p>` : ''}${i.branch ? `<p><code>${esc(i.branch)}</code></p>` : ''}`
  }
  return null
}

;(function hoverCard() {
  const card = $('hovercard')
  const wrap = card.parentElement
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest?.('[data-tip]')
    const html = el && tipFor(el.dataset.tip)
    if (!html) { card.hidden = true; return }
    card.innerHTML = html
    card.hidden = false
    const r = wrap.getBoundingClientRect()
    const b = el.getBoundingClientRect()
    const left = Math.min(r.width - card.offsetWidth - 12, Math.max(12, b.left - r.left))
    const below = b.bottom - r.top + 8
    card.style.left = `${left}px`
    card.style.top = `${below + card.offsetHeight > r.height ? b.top - r.top - card.offsetHeight - 8 : below}px`
  })
  wrap.addEventListener('mouseleave', () => { card.hidden = true })
})()

/* ---------- controls --------------------------------------------------------- */

const refilter = () => { state.fitted = false; state.graphKey = ''; render() }
for (const id of ['onlyHuman', 'phase']) $(id).addEventListener('change', refilter)
// These two are remembered per project.
$('hideDone').addEventListener('change', () => { saveView(); refilter() })
$('area').addEventListener('change', () => { state.area = $('area').value; saveView(); refilter() })
$('fit').addEventListener('click', () => { setFocus(false); fit() })
const zoomBy = (k) => {
  setFocus(false)
  const v = state.view
  const cx = v.x + v.w / 2, cy = v.y + v.h / 2
  tweenView({ x: cx - (v.w * k) / 2, y: cy - (v.h * k) / 2, w: v.w * k, h: v.h * k }, 250)
}
$('zoomIn').addEventListener('click', () => zoomBy(0.75))
$('zoomOut').addEventListener('click', () => zoomBy(1.33))

// Focus is a toggle: switching it on glides to the task that matters — the one in doing (running
// or stalled), else the next the agent would pick — and keeps following the build as it moves to
// new tasks. Moving the camera yourself (drag, scroll, pinch, zoom, fit) switches it off.
function setFocus(on) {
  const box = $('focus')
  if (box.checked === on) return
  box.checked = on
  if (on) focusNow()
}
function focusNow() {
  const d = state.data
  if (!d) return
  const target = d.tasks.find((t) => t.status === 'doing') ?? nextAgentTask(d) ?? d.tasks.find((t) => statusOf(t) === 'ready')
  if (!target || !state.pos.has(target.id)) return
  state.followed = target.id
  centerOn(state.pos.get(target.id))
}
$('focus').addEventListener('change', () => { if ($('focus').checked) focusNow() })
// Watch the canvas itself rather than the window: it can go from 0×0 to a real size without the
// window resizing (a hidden pane or tab being shown), and the first real size is when to frame it.
new ResizeObserver(() => {
  if (!state.data) return
  if (!state.view) { fit(); openFocus() }
  else if ($('focus').checked) focusNow()
  else fit()
}).observe($('graph'))
setInterval(() => state.data && (renderSummary(state.data), renderFlow(state.data, false)), 15000)
setInterval(() => renderNav().catch(() => {}), 15000)

/* ---------- loop controls: ▶ start (with a popover), ■ stop (with a confirm) -------- */

const ICON = {
  play: '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 1.6v10.8a.6.6 0 0 0 .9.5l8.6-5.4a.6.6 0 0 0 0-1L3.9 1.1a.6.6 0 0 0-.9.5z"/></svg>',
  stop: '<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="2" y="2" width="10" height="10" rx="2"/></svg>',
}
let pending = null // 'start' | 'stop' while a request is in flight or the loop hasn't caught up yet
let pendingTimer
const store = { get: (k) => { try { return localStorage.getItem(k) } catch { return null } }, set: (k, v) => { try { localStorage.setItem(k, v) } catch {} } }
let mode = store.get('loop.mode') ?? 'build'

function renderControls(d) {
  const r = d.runner ?? {}
  const c = d.controls ?? {}
  const btn = $('runBtn')
  // Once the server sees the change we asked for, stop showing "starting…/stopping…".
  if ((pending === 'start' && r.running) || (pending === 'stop' && !r.running)) { pending = null; clearTimeout(pendingTimer) }
  const on = r.running
  btn.innerHTML = on ? ICON.stop : ICON.play
  btn.classList.toggle('running', on)
  btn.classList.toggle('busy', !!pending)
  btn.disabled = !!pending || (!on && (!c.script || !c.modes?.length))
  btn.setAttribute('aria-label', on ? 'Stop the loop' : 'Start the loop')
  btn.title = on ? 'Stop the loop'
    : c.read_only ? 'This server was started with --read-only'
    : !c.script ? 'This project has no harness/bin/loop.sh'
    : !c.modes?.length ? 'No harness/prompts/*.md to run' : 'Start the loop'

  const iter = r.run?.iteration ?? 0
  const max = r.run?.max ?? 0
  const label = $('runState').querySelector('.l')
  const bar = $('runState').querySelector('.track span')
  if (pending === 'start') label.innerHTML = '<b>Starting…</b>'
  else if (pending === 'stop') label.innerHTML = '<b>Stopping…</b> signalling the loop and its agent'
  else if (on && replanning(d)) label.innerHTML = `<i></i><b>Re-planning</b> · before iteration ${iter}${max ? ` of ${max}` : ''} · ${ago(r.since)}`
  else if (on && r.run?.mode === 'workflow') label.innerHTML = `<i></i><b>In progress</b> · workflow · ${liveInstances(d).length} working · ${iter}${max ? ` of ${max}` : ''} tasks started${r.run?.until_done ? ' · until nothing is left' : ''} · ${ago(r.since)}`
  else if (on) label.innerHTML = `<i></i><b>In progress</b> · ${r.run?.mode ?? 'loop'} · iteration ${iter}${max ? ` of ${max}` : ''} · ${ago(r.since)}`
  else if (r.stop) label.innerHTML = `<b>Stopped</b> · ${esc(stopShort(r.stop))} · ${ago(r.stop.at)} ago`
  else label.innerHTML = c.script ? '<b>Not running</b> · press play to start the loop' : '<b>Not running</b>'
  // The track fills with iterations used; while one is in flight it counts as half done.
  bar.style.width = on && max ? `${Math.min(100, (100 * Math.max(0, iter - 0.5)) / max)}%` : '0%'

  if (!$('stopPop').hidden && !on) closePops()
  if (!$('startPop').hidden && on) closePops()
}

function closePops() {
  for (const id of ['startPop', 'stopPop']) $(id).hidden = true
  $('runBtn').setAttribute('aria-expanded', 'false')
}
function openPop(id, focus) {
  closePops()
  $(id).hidden = false
  $('runBtn').setAttribute('aria-expanded', 'true')
  focus?.focus()
}

$('runBtn').addEventListener('click', () => {
  const d = state.data
  if (!d) return
  if (!$('startPop').hidden || !$('stopPop').hidden) return closePops()
  if (d.runner?.running && d.runner.run?.mode === 'workflow') {
    const live = liveInstances(d)
    $('stopWhat').innerHTML = `Every agent is cut off${live.length ? `, on ${live.map((i) => `<code>${esc(i.task)}</code>`).join(', ')}` : ''}. Their branches are kept, and the next run picks those tasks up again.`
    openPop('stopPop', $('stopGo'))
  } else if (d.runner?.running) {
    const doing = d.tasks.find((t) => t.status === 'doing')
    $('stopWhat').innerHTML = doing
      ? `The agent is cut off mid-iteration. <code>${esc(doing.id)}</code> stays in <b>doing</b>, and the next run picks it back up.`
      : 'The agent is cut off mid-iteration; anything it hasn\'t committed stays in the working tree.'
    openPop('stopPop', $('stopGo'))
  } else {
    const modes = d.controls?.modes ?? []
    if (!modes.includes(mode)) mode = modes[0]
    $('modes').innerHTML = modes.map((m) => `<button type="button" data-mode="${esc(m)}" aria-pressed="${m === mode}">${esc(m)}</button>`).join('')
    $('iters').value = store.get('loop.iterations') ?? 10
    $('untilDone').checked = store.get('loop.untilDone') === '1'
    updateCmd()
    openPop('startPop', $('startGo'))
  }
})

function iterations() {
  const n = Math.round(Number($('iters').value))
  return Math.min(200, Math.max(1, Number.isFinite(n) ? n : 10))
}
// The workflow runner takes a number of tasks, not iterations, and the words say so.
const untilDone = () => $('untilDone').checked
const updateCmd = () => {
  const w = mode === 'workflow'
  const all = untilDone()
  $('iters').closest('.stepper').classList.toggle('off', all)
  $('cmd').textContent = w ? `node harness/bin/workflow.mjs ${all ? 'all' : iterations()}` : `./harness/bin/loop.sh ${mode} ${all ? 200 : iterations()}`
  $('itersLabel').textContent = w ? 'Tasks to start' : 'Iterations'
  $('startText').innerHTML = w
    ? 'Every ready task goes through the workflow at once (up to the limit), each in its own branch: research, tests, build, gates, review, security review. Passing tasks merge themselves unless one needs you.'
    : 'Each iteration is one fresh <code>claude -p</code> that does one task, verifies it and commits.'
  $('startFine').textContent = all
    ? w ? 'No task count: it keeps taking ready tasks until nothing is left for an agent. It also stops at the spend estimate in harness/workflow.json or when Claude reports a usage limit. What is left after that is yours: tasks to approve, your own tasks, blocked tasks.'
      : 'Up to 200 iterations, the most the loop takes. It stops sooner when only your tasks are left, or after two iterations without a commit.'
    : w ? 'It stops by itself when nothing is ready for an agent, at the spend limit, or on a usage limit.'
    : 'It can stop sooner by itself: when only your tasks are left, or after two iterations without a commit.'
}
$('modes').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]')
  if (!b) return
  mode = b.dataset.mode
  $('modes').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
  updateCmd()
})
$('iters').addEventListener('input', updateCmd)
$('untilDone').addEventListener('change', updateCmd)
$('itersDown').addEventListener('click', () => { $('iters').value = Math.max(1, iterations() - 1); updateCmd() })
$('itersUp').addEventListener('click', () => { $('iters').value = Math.min(200, iterations() + 1); updateCmd() })
document.querySelectorAll('.stepper .quick button').forEach((b) => b.addEventListener('click', () => { $('iters').value = b.dataset.n; updateCmd() }))
document.querySelectorAll('.pop [data-close]').forEach((b) => b.addEventListener('click', closePops))
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePops() })
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.pop, #runBtn')) closePops() })
$('iters').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('startGo').click() })

async function loopAction(action, payload) {
  const slug = state.slug
  const wt = state.wt
  pending = action
  closePops()
  renderControls(state.data)
  clearTimeout(pendingTimer)
  // If the snapshot never reflects the change, give the button back rather than hang.
  pendingTimer = setTimeout(() => { pending = null; state.data && renderControls(state.data) }, 12000)
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(slug)}/loop/${action}${wt ? `?wt=${encodeURIComponent(wt)}` : ''}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-net-werk': '1' },
      body: JSON.stringify(payload ?? {}),
    })
    const out = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`)
    toast(action === 'start' ? `▶ Loop started · ${payload.mode} × ${payload.iterations === 'all' ? 'until nothing is left' : payload.iterations}` : '■ Loop stopped')
  } catch (err) {
    pending = null
    clearTimeout(pendingTimer)
    toast(`Couldn't ${action} the loop: ${err.message}`, 'error')
  }
  if (state.data && state.slug === slug && state.wt === wt) renderControls(state.data)
}

$('startGo').addEventListener('click', () => {
  const n = iterations()
  store.set('loop.mode', mode)
  store.set('loop.iterations', String(n))
  store.set('loop.untilDone', untilDone() ? '1' : '0')
  loopAction('start', { mode, iterations: untilDone() ? 'all' : n })
})
$('stopGo').addEventListener('click', () => loopAction('stop'))

/* ---------- theme ------------------------------------------------------------- */
// Follows the system until you press the toggle; then your choice sticks (per browser).

function theme() {
  const set = document.documentElement.dataset.theme
  return set ?? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
}
function paintThemeButton() {
  const next = theme() === 'dark' ? 'light' : 'dark'
  $('theme').textContent = next === 'light' ? '☀' : '☾'
  $('theme').setAttribute('aria-label', `Switch to ${next} theme`)
  $('theme').title = `Switch to ${next} theme`
}
$('theme').addEventListener('click', () => {
  const next = theme() === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.theme = next
  store.set('theme', next)
  paintThemeButton()
})
matchMedia('(prefers-color-scheme: light)').addEventListener('change', paintThemeButton)
paintThemeButton()

/* ---------- inside Keng ------------------------------------------------------- */
// Keng frames this page with ?in=keng (index.html marks it before the first paint). Keng's
// sidebar carries the theme: it comes in the URL and, when JC flips it, as a message. Only the
// parent may send it, and only a page frame-ancestors allows can be the parent; the message sets
// the theme and nothing else.

const embedded = document.documentElement.dataset.embed === 'keng'
if (embedded) {
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || e.data?.type !== 'keng-theme') return
    if (e.data.theme !== 'dark' && e.data.theme !== 'light') return
    document.documentElement.dataset.theme = e.data.theme
    paintThemeButton()
  })
}

// In a frame narrower than 1180px the details panel slides over the graph's right side instead
// of stacking under it (style.css), so the graph stays the main view. Details opens it, and so
// does clicking a task.
const detailsOverlay = matchMedia('(max-width: 1180px) and (min-width: 641px)')
function openDetails(open) {
  $('inspector').classList.toggle('open', open)
  $('detailsBtn').setAttribute('aria-expanded', String(open))
}
$('detailsBtn').addEventListener('click', () => openDetails(!$('inspector').classList.contains('open')))
$('inspectorClose').addEventListener('click', () => openDetails(false))
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && embedded) openDetails(false) })

loadProjects()
