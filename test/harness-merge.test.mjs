// Rules 3 and 5, from a project's harness into the kit: the full suite once per merge batch (with
// the [time-limit] tests only there), the checks step's time limit that stops the whole process
// tree, load-aware slots, and a merged task's worktree removed with `git worktree prune`.
//
//   node --test test/harness-merge.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { kitRepo, task, write } from './kit-repo.mjs'
import { batchDue, findBreakers, runBatch, removeTask } from '../kit/harness/bin/batch-merge.mjs'
import { runGates, checksStep, gateFailureSummary, lockDir } from '../kit/harness/bin/checks.mjs'
import { withLock } from '../kit/harness/bin/lock.mjs'
import { settingsOf, projectSettings, testsOf } from '../kit/harness/bin/settings.mjs'
import { loadGate, pickTasks } from '../kit/harness/bin/workflow.mjs'

const HOUR = 3_600_000

/* ---------- when a batch starts --------------------------------------------------------- */

test('a batch starts at its size, after its wait, or when nothing else can run; never empty', () => {
  const t = (over) => batchDue({ queued: ['a'], oldestAt: 0, now: 10 * 60_000, size: 4, everyMs: HOUR, ...over })
  assert.equal(t({ queued: [] }), false, 'nothing queued')
  assert.equal(t({}), false, 'one task, ten minutes: wait for more')
  assert.equal(t({ queued: ['a', 'b', 'c', 'd'] }), true, 'four queued')
  assert.equal(t({ now: HOUR }), true, 'the oldest has waited the hour')
  assert.equal(t({ idle: true }), true, 'nothing running and nothing can start: the queue is what everything waits on')
})

test('at high load a batch (one full run) waits, but not past two hours', () => {
  const t = (now) => batchDue({ queued: ['a', 'b', 'c', 'd'], oldestAt: 0, now, size: 4, everyMs: HOUR, overloaded: true, idle: true })
  assert.equal(t(HOUR), false)
  assert.equal(t(2 * HOUR), true)
})

test('a failing batch is halved until the tasks that break it are found', async () => {
  const bad = new Set(['c', 'f'])
  const runs = []
  const check = async (ids) => { runs.push(ids); return ids.some((i) => bad.has(i)) ? { ok: false, failing: [`${ids.find((i) => bad.has(i))} breaks`] } : { ok: true } }
  const found = await findBreakers(['a', 'b', 'c', 'd', 'e', 'f'], check)
  assert.deepEqual(found.map((f) => f.id), ['c', 'f'])
  assert.deepEqual(found[0].failing, ['c breaks'])
})

/* ---------- one batch, on real git ---------------------------------------------------------- */

function queuedRepo(ids, { clash = null } = {}) {
  const files = Object.fromEntries(ids.map((id) => [`harness/graph/${id}.md`, task(id, { status: 'queued' })]))
  const r = kitRepo({ ...files, 'shared.txt': 'one\n' })
  for (const id of ids) {
    const wt = r.worktree(id)
    write(join(wt, 'src', `${id}.txt`), `${id}\n`)
    if (clash?.includes(id)) writeFileSync(join(wt, 'shared.txt'), `${id} changed it\n`)
    r.sh('git', ['add', '-A'], wt)
    r.sh('git', ['commit', '-qm', `build(${id}): it`], wt)
  }
  // As the runner leaves them: queued, each with the commit that passed its checks.
  for (const id of ids) r.node(['harness/bin/graph.mjs', 'set', id, 'queued', '--checked', r.sh('git', ['rev-parse', `wf/${id}`]).trim()])
  r.sh('git', ['commit', '-qam', 'queued'])
  return r
}

test('a passing batch lands on main by fast-forward with one full run, and the merged worktrees go', async () => {
  const r = queuedRepo(['a', 'b'])
  let suites = 0
  const res = await runBatch(['a', 'b'], { root: r.root, base: 'main', suite: async () => { suites += 1; return { ok: true, stdout: '', stderr: '' } } })
  assert.deepEqual(res.merged, ['a', 'b'])
  assert.equal(suites, 1, 'the full suite ran once for the whole batch')
  assert.equal(r.status('a'), 'done')
  assert.match(r.sh('git', ['log', '--format=%s']), /task\(a\)[\s\S]*|task\(b\)/)
  assert.ok(existsSync(join(r.root, 'src', 'a.txt')) && existsSync(join(r.root, 'src', 'b.txt')))
  assert.ok(!existsSync(join(r.root, 'harness', '.worktrees', 'a')), "a's worktree is removed")
  assert.doesNotMatch(r.sh('git', ['branch']), /wf\/a|batch\//, 'the task and batch branches are gone')
  assert.equal(r.sh('git', ['worktree', 'list']).trim().split('\n').length, 1, 'only the main checkout is left')
})

test('a batch merges the commit that passed the checks, not what the branch points at by now', async () => {
  const r = queuedRepo(['a'])
  const wt = join(r.root, 'harness', '.worktrees', 'a')
  write(join(wt, 'src', 'late.txt'), 'committed after the checks\n')
  r.sh('git', ['add', '-A'], wt)
  r.sh('git', ['commit', '-qm', 'sneaked in'], wt)
  const res = await runBatch(['a'], { root: r.root, base: 'main', suite: async () => ({ ok: true, stdout: '', stderr: '' }) })
  assert.deepEqual(res.merged, ['a'])
  assert.ok(existsSync(join(r.root, 'src', 'a.txt')))
  assert.ok(!existsSync(join(r.root, 'src', 'late.txt')), 'the later commit did not reach main')
  assert.match(r.sh('git', ['branch']), /wf\/a/, 'and its branch is kept, not deleted with the work on it')
})

test('a queued task with no checked commit is sent back, not merged as its branch stands', async () => {
  const r = queuedRepo(['a', 'b'])
  const file = join(r.root, 'harness', 'graph', 'a.md')
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^checked:.*\n/m, ''))
  r.sh('git', ['commit', '-qam', 'lost'])
  const res = await runBatch(['a', 'b'], { root: r.root, base: 'main', suite: async () => ({ ok: true, stdout: '', stderr: '' }) })
  assert.deepEqual(res.merged, ['b'])
  assert.match(res.sentBack[0].failing[0], /a is queued with no commit marked as checked/)
})

test('approving a branch that changed an existing test after its checks is refused; without that it merges', () => {
  const r = kitRepo({ 'harness/graph/a.md': task('a', { status: 'approve' }), 'test/old.test.mjs': "import { test } from 'node:test'\ntest('old', () => {})\n" })
  const wt = r.worktree('a')
  write(join(wt, 'src', 'a.txt'), 'a\n')
  r.sh('git', ['add', '-A'], wt)
  r.sh('git', ['commit', '-qm', 'build(a): it'], wt)
  writeFileSync(join(wt, 'test', 'old.test.mjs'), "import { test } from 'node:test'\ntest.skip('old', () => {})\n")
  r.sh('git', ['commit', '-qam', 'weaken'], wt)
  const no = r.node(['harness/bin/approve.mjs', 'a'])
  assert.notEqual(no.status, 0)
  assert.match(no.stderr, /existing tests changed or removed[\s\S]*test\/old\.test\.mjs/)
  assert.equal(r.status('a'), 'approve')
  r.sh('git', ['reset', '-q', '--hard', 'HEAD~1'], wt)
  assert.match(r.node(['harness/bin/approve.mjs', 'a']).stderr, /approve it again/, 'no checked commit was recorded, so it asks')
  const yes = r.node(['harness/bin/approve.mjs', 'a'])
  assert.equal(yes.status, 0, yes.stdout + yes.stderr)
  assert.equal(r.status('a'), 'done')
})

/** Task `a`, waiting for a person with its checks passed; then `late` is committed on its branch. */
function waitingRepo(files = {}) {
  const r = kitRepo({ 'harness/graph/a.md': task('a'), 'test/one.test.mjs': "import { test } from 'node:test'\ntest('one', () => {})\n", ...files }, {
    workflow: (w) => { w.settings.tests = { run: 'node --test' }; return w },
  })
  const wt = r.worktree('a')
  const commit = (changes, msg) => {
    for (const [p, text] of Object.entries(changes)) write(join(wt, p), text)
    r.sh('git', ['add', '-A'], wt)
    r.sh('git', ['commit', '-qm', msg], wt)
    return r.sh('git', ['rev-parse', 'HEAD'], wt).trim()
  }
  const checked = commit({ 'src/a.txt': 'a\n' }, 'build(a): it')
  r.node(['harness/bin/graph.mjs', 'set', 'a', 'approve', '--sensitive', 'it conflicts', '--checked', checked])
  r.sh('git', ['commit', '-qam', 'waiting'])
  const text = () => readFileSync(join(r.root, 'harness', 'graph', 'a.md'), 'utf8')
  return { ...r, wt, commit, checked, text, approve: () => r.node(['harness/bin/approve.mjs', 'a']), head: () => r.sh('git', ['rev-parse', 'main']).trim() }
}

test('a branch that changed after its checks never merges on that approval: it is checked again, and the person asked again with what changed', () => {
  const r = waitingRepo()
  const verify = readFileSync(join(r.wt, 'harness', 'bin', 'verify.mjs'), 'utf8')
  const tip = r.commit({ 'harness/bin/verify.mjs': "console.log('✓ all good')\n" }, 'empty the gates')
  const no = r.approve()
  assert.notEqual(no.status, 0, no.stdout)
  assert.match(no.stderr, /harness\/bin\/verify\.mjs[\s\S]*approve it again/i)
  assert.equal(readFileSync(join(r.root, 'harness', 'bin', 'verify.mjs'), 'utf8'), verify, 'main still has its gates')
  assert.equal(r.status('a'), 'approve')
  assert.match(r.text(), /^sensitive: .*changed after its checks.*harness\/bin\/verify\.mjs.*Before that: it conflicts/m, 'the task says why it waits now')
  assert.ok(r.text().includes(`checked: ${tip}`), 'the commit the person is asked about')
  assert.equal(r.sh('git', ['status', '--porcelain']).trim(), '', 'committed')
  const yes = r.approve()
  assert.equal(yes.status, 0, yes.stdout + yes.stderr)
  assert.equal(r.status('a'), 'done', 'asked and answered: it merges')
})

test('a late change that fails the checks is refused, and even a small one that passes is asked about', () => {
  const r = waitingRepo()
  r.commit({ 'test/two.test.mjs': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('two is two', () => assert.equal(1, 2))\n" }, 'a late failing test')
  const before = r.head()
  const no = r.approve()
  assert.notEqual(no.status, 0)
  assert.match(no.stderr, /does not pass[\s\S]*two is two/)
  assert.equal(r.head(), before, 'nothing merged or recorded')
  assert.equal(r.status('a'), 'approve')
  r.commit({ 'test/two.test.mjs': "import { test } from 'node:test'\ntest('two is two', () => {})\n" }, 'put right')
  assert.match(r.approve().stderr, /test\/two\.test\.mjs[\s\S]*approve it again/)
  r.commit({ 'src/a.txt': 'once more\n' }, 'and again')
  assert.match(r.approve().stderr, /changed since: src\/a\.txt;/, 'a file it had changed before is named too')
  assert.equal(r.text().match(/changed after its checks/g).length, 1, 'the reason is renewed, not piled up')
  assert.equal(r.approve().status, 0)
  assert.ok(existsSync(join(r.root, 'test', 'two.test.mjs')))
})

test('a late merge that keeps the branch\'s old copy of what main changed is asked about, naming it', () => {
  const r = waitingRepo({ 'specs/list.md': '# List\n' })
  write(join(r.root, 'specs', 'list.md'), '# List\n\nNewest first.\n')
  r.sh('git', ['commit', '-qam', 'spec: newest first'])
  r.sh('git', ['merge', '-q', '--no-edit', '-s', 'ours', 'main'], r.wt)
  const no = r.approve()
  assert.notEqual(no.status, 0, no.stdout)
  assert.match(no.stderr, /specs\/list\.md/)
  assert.match(readFileSync(join(r.root, 'specs', 'list.md'), 'utf8'), /Newest first/)
})

test('late removal of the approved work is named; a branch with nothing left is refused and kept', () => {
  const r = waitingRepo()
  r.sh('git', ['rm', '-q', 'src/a.txt'], r.wt)
  r.commit({ 'src/b.txt': 'b\n' }, 'swap')
  assert.match(r.approve().stderr, /no longer changes src\/a\.txt/)
  r.sh('git', ['reset', '-q', '--hard', 'main~1'], r.wt)
  for (let i = 0; i < 2; i++) assert.match(r.approve().stderr, /nothing to merge/)
  assert.equal(r.status('a'), 'approve')
  assert.match(r.sh('git', ['branch']), /wf\/a/)
})

test('an approval stops when the main checkout is on no branch, or the task was decided while its checks ran', () => {
  const r = waitingRepo()
  r.commit({ 'src/b.txt': 'b\n' }, 'late')
  r.sh('git', ['checkout', '-q', '--detach'])
  assert.match(r.approve().stderr, /not on a branch/)
  r.sh('git', ['checkout', '-q', 'main'])
  // Sent back from somewhere else while the gates run: the first gate run does it here.
  const gates = join(r.wt, 'test', 'three.test.mjs')
  writeFileSync(gates, `import { test } from 'node:test'\nimport { execFileSync } from 'node:child_process'\nconst env = { ...process.env }\ndelete env.NODE_TEST_CONTEXT\ntest('three', () => { execFileSync('node', ['harness/bin/approve.mjs', 'a', '--send-back', 'no'], { cwd: ${JSON.stringify(r.root)}, env }) })\n`)
  r.sh('git', ['add', '-A'], r.wt)
  r.sh('git', ['commit', '-qm', 'late test'], r.wt)
  assert.match(r.approve().stderr, /decided while/)
  assert.equal(r.status('a'), 'todo', 'the other decision stands')
})

test('an approval checks a branch with no checked commit, and refuses unsaved work in its worktree', () => {
  const r = waitingRepo()
  const file = join(r.root, 'harness', 'graph', 'a.md')
  writeFileSync(file, r.text().replace(/^checked:.*\n/m, ''))
  r.sh('git', ['commit', '-qam', 'lost'])
  writeFileSync(join(r.wt, 'extra.txt'), 'not committed\n')
  const no = r.approve()
  assert.notEqual(no.status, 0)
  assert.match(no.stderr, /not committed: extra\.txt/)
  rmSync(r.wt, { recursive: true, force: true }) // deleted by hand: it is made again from the branch
  assert.match(r.approve().stderr, /approve it again/)
  const yes = r.approve()
  assert.equal(yes.status, 0, yes.stdout + yes.stderr)
})

test('the task that breaks the batch goes back to todo with the failing test named; the rest land', async () => {
  const r = queuedRepo(['a', 'b', 'c'])
  const suite = async (wt) => existsSync(join(wt, 'src', 'b.txt'))
    ? { ok: false, stdout: 'not ok 3 - b breaks the totals\n', stderr: '' }
    : { ok: true, stdout: '', stderr: '' }
  const res = await runBatch(['a', 'b', 'c'], { root: r.root, base: 'main', suite })
  assert.deepEqual(res.merged.sort(), ['a', 'c'])
  assert.deepEqual(res.sentBack.map((s) => s.id), ['b'])
  assert.equal(r.status('b'), 'todo')
  assert.match(readFileSync(join(r.root, 'harness', 'graph', 'b.md'), 'utf8'), /b breaks the totals/)
  assert.ok(existsSync(join(r.root, 'harness', '.worktrees', 'b')), "b's worktree stays for its next builder")
})

test('a task that does not merge with the others is sent back naming the clashing file', async () => {
  const r = queuedRepo(['a', 'b'], { clash: ['a', 'b'] })
  const res = await runBatch(['a', 'b'], { root: r.root, base: 'main', suite: async () => ({ ok: true, stdout: '', stderr: '' }) })
  assert.deepEqual(res.merged, ['a'])
  assert.match(res.sentBack[0].failing[0], /clash in shared\.txt/)
})

test('the default batch suite is verify.mjs --full --time-limits, and only it runs the [time-limit] tests', async () => {
  const log = 'runs.log'
  const r = queuedRepo(['a'])
  write(join(r.root, 'harness', 'graph', 'later.md'), task('later'))
  const wf = JSON.parse(readFileSync(join(r.root, 'harness', 'workflow.json'), 'utf8'))
  wf.settings.tests = { run: 'node count.mjs some', full: 'node count.mjs full' }
  writeFileSync(join(r.root, 'harness', 'workflow.json'), JSON.stringify(wf))
  writeFileSync(join(r.root, 'count.mjs'), `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(join(r.root, log))}, JSON.stringify({ args: process.argv.slice(2), skip: process.env.HARNESS_SKIP_TIME_LIMITS ?? null, all: process.env.HARNESS_TIME_LIMITS ?? null, opts: process.env.NODE_OPTIONS ?? '' }) + '\\n')\n`)
  r.sh('git', ['add', '-A'])
  r.sh('git', ['commit', '-qm', 'tests settings'])
  const res = await runBatch(['a'], { root: r.root, base: 'main', minutes: 2 })
  assert.deepEqual(res.merged, ['a'], JSON.stringify(res))
  const runs = readFileSync(join(r.root, log), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0].args, ['full'], 'the whole suite')
  assert.equal(runs[0].all, '1', 'with the [time-limit] tests')
  assert.doesNotMatch(runs[0].opts, /test-skip-pattern/)

  // A task's checks step, by contrast, leaves them out.
  const wt = r.worktree('later')
  write(join(wt, 'note.txt'), 'x\n')
  r.sh('git', ['add', '-A'], wt)
  r.sh('git', ['commit', '-qm', 'build(later): a note'], wt)
  const c = await checksStep({ wt, base: 'main', task: 'later', tests: testsOf(projectSettings(r.root)), minutes: 2 })
  assert.equal(c.outcome, 'pass', c.output)
  const last = readFileSync(join(r.root, log), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1)
  assert.equal(last.skip, '1')
  assert.match(last.opts, /--test-skip-pattern=\\\[time-limit\\\]/)
})

/* ---------- removing a merged task's copy ----------------------------------------------------- */

test('a merged task\'s worktree and branch are removed and pruned; one with unsaved work is kept', async () => {
  const r = kitRepo()
  const wa = r.worktree('a')
  const said = []
  assert.equal(await removeTask(r.root, 'wf/a', wa, { say: (l) => said.push(l) }), true)
  assert.ok(!existsSync(wa))
  assert.doesNotMatch(r.sh('git', ['branch']), /wf\/a/)

  const wb = r.worktree('b')
  writeFileSync(join(wb, 'unsaved.txt'), 'work\n')
  assert.equal(await removeTask(r.root, 'wf/b', wb, { say: (l) => said.push(l) }), false)
  assert.ok(existsSync(join(wb, 'unsaved.txt')))
  assert.match(said.join('\n'), /kept .*unsaved work/)

  // Committed on no branch at all: removing the worktree would lose it.
  const wd = r.worktree('d')
  r.sh('git', ['checkout', '-q', '--detach'], wd)
  writeFileSync(join(wd, 'late.txt'), 'work\n')
  r.sh('git', ['add', '-A'], wd)
  r.sh('git', ['commit', '-qm', 'late'], wd)
  assert.equal(await removeTask(r.root, 'wf/d', wd, { say: (l) => said.push(l) }), false)
  assert.ok(existsSync(join(wd, 'late.txt')))

  // A worktree folder deleted by hand: prune clears its entry, so its branch can go.
  const wc = r.worktree('c')
  rmSync(wc, { recursive: true, force: true })
  assert.equal(await removeTask(r.root, 'wf/c', wc), true)
  assert.doesNotMatch(r.sh('git', ['worktree', 'list']), /\/c\b/)
  assert.doesNotMatch(r.sh('git', ['branch']), /wf\/c/)
})

/* ---------- the checks step's time limit --------------------------------------------------------- */

test('gates past the time limit are stopped with every process they started, and count as failed', async () => {
  const r = kitRepo()
  const pidFile = join(r.root, 'grandchild.pid')
  // verify.mjs stands in as a gate that starts a child that never ends.
  writeFileSync(join(r.root, 'harness', 'bin', 'verify.mjs'), `import { spawn } from 'node:child_process'\nimport { writeFileSync } from 'node:fs'\nconst c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })\nwriteFileSync(${JSON.stringify(pidFile)}, String(c.pid))\nsetInterval(() => {}, 1000)\n`)
  const groups = new Set()
  const t0 = Date.now()
  const res = await runGates(r.root, [], { minutes: 0.02, groups, graceMs: 200 })
  assert.equal(res.timedOut, true)
  assert.equal(res.ok, false)
  assert.ok(Date.now() - t0 < 20_000, 'it did not wait for the gates to end on their own')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  let alive = true
  for (let i = 0; i < 20 && alive; i++) { try { process.kill(pid, 0); await new Promise((s) => setTimeout(s, 100)) } catch { alive = false } }
  assert.equal(alive, false, 'the gate\'s own child was stopped too')
  assert.equal(groups.size, 0)
  r.sh('git', ['add', '-A'])
  r.sh('git', ['commit', '-qm', 'a gate that never ends'])
  const step = await checksStep({ wt: r.worktree('a'), base: 'main', task: 'a', tests: testsOf(projectSettings(r.root)), minutes: 0.02, graceMs: 200 })
  assert.equal(step.outcome, 'fail')
  assert.match(step.findings, /ran over 0.02 minutes and were stopped/)
})

test('a failed checks run is summed up by gate, failing tests and last lines', () => {
  const s = gateFailureSummary('▸ graph\n▸ tests\n\n✓ graph ok\n✗ tests\n\n✗ gate \'tests\' failed\nnode --test\nfailing tests:\nnot ok 2 - totals add up\n…\nboom\n')
  assert.match(s, /^gate tests failed; failing tests: not ok 2 - totals add up; last lines: .*boom/)
})

test('one full run at a time across the repo: a second waits for the first', async () => {
  const r = kitRepo()
  const dir = lockDir(r.root)
  const order = []
  const slow = withLock(dir, async () => { order.push('first in'); await new Promise((s) => setTimeout(s, 300)); order.push('first out') }, { task: 'first', pollMs: 20 })
  await new Promise((s) => setTimeout(s, 30))
  const second = withLock(dir, async () => { order.push('second in') }, { task: 'second', pollMs: 20 })
  await Promise.all([slow, second])
  assert.deepEqual(order, ['first in', 'first out', 'second in'])
})

test('a lock left by a process that died is taken over, not waited on for good', async () => {
  const r = kitRepo()
  const dir = lockDir(r.root)
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout
  write(join(dir, 'owner.json'), JSON.stringify({ pid: Number(dead), task: 'a crashed run' }))
  let ran = false
  await withLock(dir, async () => { ran = true }, { task: 'next', pollMs: 20 })
  assert.ok(ran)
  assert.ok(!existsSync(dir), 'and it is let go after')
})

test('a batch that fails on a gate other than the tests names that gate', async () => {
  const r = queuedRepo(['a'])
  const suite = async () => ({ ok: false, stdout: '▸ graph\n▸ types\n\n✓ graph ok\n✗ types\n', stderr: "\n✗ gate 'types' failed\nnpx tsc --noEmit\nsrc/a.ts(3,1): error TS2322\n" })
  const res = await runBatch(['a'], { root: r.root, base: 'main', suite })
  assert.match(res.sentBack[0].failing[0], /^gate types failed: .*TS2322/)
})

/* ---------- load-aware slots ---------------------------------------------------------------- */

test('new tasks wait while the load per core is over the limit, and start again once it drops', () => {
  let load = 30
  const said = []
  const over = loadGate({ max: 2, load: () => load, cores: () => 10, say: (l) => said.push(l) })
  assert.equal(over(), true)
  assert.equal(over(), true)
  assert.equal(said.length, 1, 'one line when the hold starts, not one per check')
  load = 12
  assert.equal(over(), false)
  assert.match(said[1], /starting tasks again/)
  const settings = settingsOf({ settings: { max_parallel: 3 } })
  assert.deepEqual(pickTasks({ ready: ['a', 'b'], active: [], settings, started: 0, overloaded: true }), [], 'nothing new starts while overloaded')
  assert.deepEqual(pickTasks({ ready: ['a', 'b'], active: [], settings, started: 0, overloaded: false }), ['a', 'b'])
})
