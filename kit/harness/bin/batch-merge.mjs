// The batch merge. A checked task does not merge on its own with a full test run: it waits in the
// queue (status `queued`). As soon as `batch.size` are queued, or the oldest has waited
// `batch.every_minutes`, or nothing else could use the machine, the runner hands the queue to
// runBatch while the load is low. It merges them together on a batch branch cut from the base,
// runs the full suite once there, with the [time-limit] tests, and lands the batch on the base by
// fast-forward if it passes, so the base gets exactly the tree the suite passed on.
//
// A failing batch is split in half, and each failing half again, until the tasks that break it are
// found. Those go back to todo with the failing tests in their notes; the rest land. A task that
// does not merge cleanly counts as breaking it. Merged tasks' worktrees and branches are removed.
// (From the net-werk kit; first built in a project's harness, where it replaced a full run per task.)

import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { runGates, gatesTimedOut, gateFailure, lockDir } from './checks.mjs'
import { parseFrontmatter } from './graph.mjs'
import { withLock } from './lock.mjs'
import { clip, clipEnd, run } from './proc.mjs'

const HOUR = 3_600_000

/* ---------- pure parts ---------------------------------------------------------- */

/**
 * Whether a batch starts now. Never with nothing queued. While the load gate holds new tasks
 * (`overloaded`) it waits, but not past twice `everyMs` (at least two hours), or a long busy spell
 * would hold the queue for good. Otherwise: `size` or more queued, the oldest queued for `everyMs`,
 * or `idle`: no task is running and none can start, so the queue is what everything waits on.
 */
export function batchDue({ queued, oldestAt, now, size, everyMs, overloaded = false, idle = false }) {
  if (!queued.length) return false
  if (overloaded) return now - oldestAt >= Math.max(2 * everyMs, 2 * HOUR)
  return idle || queued.length >= size || now - oldestAt >= everyMs
}

/** The tasks in `ids` that break `check`, each with what failed: a failing set is split in half,
 *  and each failing half again, down to single tasks. `known` is check(ids) if already run. */
export async function findBreakers(ids, check, known = null) {
  const r = known ?? (await check(ids))
  if (r.ok) return []
  if (ids.length === 1) return [{ id: ids[0], failing: r.failing }]
  const mid = Math.ceil(ids.length / 2)
  return [...(await findBreakers(ids.slice(0, mid), check)), ...(await findBreakers(ids.slice(mid), check))]
}

/** What a failed full run names: its failing tests, or else the gate that failed and its last lines. */
function whatFailed(out) {
  const f = gateFailure(out)
  if (f.tests.length) return f.tests.map((l) => l.replace(/^not ok \d+ - |^✖ /, ''))
  return [`${f.gates.length ? `gate ${f.gates.join(', ')} failed` : 'the full run failed'}: ${clipEnd(f.last.join(' ⏎ '), 300)}`]
}

/* ---------- git steps the runner and approve.mjs share ------------------------------------- */

/** The merge commit of `commit` (from `branch`) in the checkout `cwd`, with task `id` marked done in
 *  it. A failed merge is undone; `files` names the files that clashed. */
export async function mergeCommit(id, title, { branch, commit }, how, cwd) {
  const m = await run('git', ['merge', '--no-ff', '--no-commit', commit], { cwd })
  if (!m.ok) {
    const files = (await run('git', ['diff', '--name-only', '--diff-filter=U'], { cwd })).stdout.split('\n').filter(Boolean)
    await run('git', ['merge', '--abort'], { cwd })
    return { ok: false, files, note: `merge failed: ${clip(m.stdout + m.stderr, 300)}` }
  }
  await run('node', ['harness/bin/graph.mjs', 'set', id, 'done'], { cwd })
  await run('git', ['add', join('harness', 'graph', `${id}.md`)], { cwd })
  const c = await run('git', ['commit', '-qm', `task(${id}): ${title}`, '-m', `${how} on ${branch}.`], { cwd })
  if (!c.ok) { await run('git', ['merge', '--abort'], { cwd }); return { ok: false, note: `commit failed: ${clip(c.stderr, 300)}` } }
  return { ok: true }
}

/** A merged task's worktree and branch go, from the main checkout `root`, which has the merge. A
 *  branch with commits that did not merge (made after its checks), or a worktree with such commits
 *  on no branch, or with uncommitted or untracked work, is kept, and said (ignored files such as
 *  packages do not count). The prune clears the entry of a worktree folder deleted by hand. */
export async function removeTask(root, branch, wt, { say = () => {} } = {}) {
  const tips = [branch, ...(existsSync(wt) ? [(await run('git', ['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim()] : [])].filter(Boolean)
  const late = Number((await run('git', ['rev-list', '--count', ...tips, '^HEAD'], { cwd: root })).stdout.trim()) || 0
  if (late) { say(`» ${basename(wt)}: kept ${branch}, it has ${late} commit(s) made after its checks, which did not merge`); return false }
  if (existsSync(wt)) {
    const r = await run('git', ['worktree', 'remove', wt], { cwd: root })
    if (!r.ok) { say(`» ${basename(wt)}: kept ${wt}, it has unsaved work: ${clip(r.stderr, 200)}`); return false }
  }
  await run('git', ['worktree', 'prune'], { cwd: root })
  await run('git', ['branch', '-D', branch], { cwd: root })
  return true
}

/* ---------- one batch ------------------------------------------------------------- */

/**
 * Merge the queued tasks `ids` (oldest first) onto `base` as one checked batch, from the main
 * checkout `root`, which has `base` checked out. `lock` serialises git work in the main checkout
 * with the runner's. `prepare(wt)` readies a batch worktree for the gates (packages). `suite(wt)`
 * is the full run; by default verify.mjs --full --time-limits under `minutes`, one full run at a
 * time across the repo. What merges is the commit that passed the task's checks (`checked:` in its
 * file), not whatever its branch points at by now; `commits` ({ id: commit }) names another, for an
 * approval; a task with neither is sent back. Returns the ids merged, the ids sent back with what
 * failed, and the ids left queued.
 */
export async function runBatch(ids, { root, base, minutes, commits = {}, groups = new Set(), graceMs, suite = null, prepare = async () => {}, lock = (f) => f(), say = () => {}, emit = () => {} }) {
  const runSuite = suite ?? ((wt) => withLock(lockDir(root), () => runGates(wt, ['--full', '--time-limits'], { minutes, groups, graceMs, env: { HARNESS_BASE: base } }), { task: 'the batch merge', say }))
  const git = (args, cwd = root) => run('git', args, { cwd })
  const taskOf = (id) => parseFrontmatter(readFileSync(join(root, 'harness', 'graph', `${id}.md`), 'utf8'), `${id}.md`).data
  const tag = Date.now().toString(36)
  const opened = []
  let n = 0
  emit('batch-start', { tasks: ids })
  say(`» batch: ${ids.length} queued task(s) merge together and get one full run: ${ids.join(', ')}`)

  // One check: a branch cut from the base, the tasks merged in order, the full suite on the result.
  async function check(subset) {
    n += 1
    const branch = `batch/${tag}-${n}`
    const wt = join(root, 'harness', '.worktrees', `batch-${tag}-${n}`)
    const at = (await git(['rev-parse', base])).stdout.trim()
    await lock(() => git(['worktree', 'add', '-q', '-b', branch, wt, at]))
    opened.push({ wt, branch })
    for (const id of subset) {
      const task = taskOf(id)
      const commit = commits[id] ?? task.checked
      if (!commit) return { ok: false, failing: [`${id} is queued with no commit marked as checked, so nothing says what may merge`] }
      const m = await mergeCommit(id, task.title, { branch: `wf/${id}`, commit }, 'Merged in a batch; the full suite passed on the batch', wt)
      if (!m.ok) {
        const line = `${id} does not merge with ${base} and the tasks before it: ${m.files?.length ? `clash in ${m.files.join(', ')}` : m.note}`
        say(`» batch: ${line}`)
        return { ok: false, failing: [line] }
      }
    }
    await prepare(wt)
    if (subset.length < ids.length) emit('batch-split', { tasks: subset })
    const r = await runSuite(wt)
    const failing = r.timedOut ? [gatesTimedOut(minutes)] : r.ok ? [] : whatFailed(`${r.stdout ?? ''}${r.stderr ?? ''}`)
    say(`» batch: ${subset.join(', ')}: full suite ${r.ok ? 'passed' : `failed (${failing.slice(0, 3).join('; ')})`}`)
    return { ok: r.ok, failing, at, branch, wt }
  }

  // Land a passing check by fast-forward. If the base moved meanwhile and only task files changed
  // there, those are merged in; any other change means checking again.
  async function land(r) {
    return lock(async () => {
      const now = (await git(['rev-parse', base])).stdout.trim()
      if (now !== r.at) {
        if (!(await git(['diff', '--quiet', r.at, now, '--', '.', ':(exclude)harness/graph'])).ok) return false
        if (!(await git(['merge', '--no-edit', '-q', now], r.wt)).ok) { await git(['merge', '--abort'], r.wt); return false }
      }
      return (await git(['merge', '--ff-only', '-q', r.branch])).ok
    })
  }

  let pending = [...ids]
  const back = []
  let merged = []
  for (let moved = 0; pending.length && moved < 3;) {
    const r = await check(pending)
    if (r.ok) {
      if (await land(r)) { merged = pending; pending = []; break }
      moved += 1
      say(`» batch: ${base} changed while the suite ran; checking again`)
      continue
    }
    // Every half passes alone but not together: the newest task goes back, so the rest can land.
    const found = await findBreakers(pending, check, r)
    const breakers = found.length ? found : [{ id: pending.at(-1), failing: r.failing }]
    back.push(...breakers)
    pending = pending.filter((id) => !breakers.some((b) => b.id === id))
  }

  await lock(async () => {
    for (const { id, failing } of back) {
      const note = `Broke the batch merge (the full suite on ${base} with this task merged): ${failing.join('; ').slice(0, 600)}`
      await run('node', ['harness/bin/graph.mjs', 'set', id, 'todo', '--notes', note], { cwd: root })
      await git(['commit', '-qm', `workflow(${id}): sent back by the batch merge`, '-m', note, '--', join('harness', 'graph', `${id}.md`)])
    }
    for (const { wt, branch } of opened) {
      await git(['worktree', 'remove', '--force', wt])
      await git(['branch', '-D', branch])
    }
    for (const id of merged) await removeTask(root, `wf/${id}`, join(root, 'harness', '.worktrees', id), { say })
  })
  const result = { merged, sentBack: back, left: pending }
  emit('batch-end', result)
  say(`» batch: merged ${merged.length ? merged.join(', ') : 'nothing'}${back.length ? `; sent back ${back.map((b) => b.id).join(', ')}` : ''}${pending.length ? `; still queued ${pending.join(', ')}` : ''}`)
  return result
}
