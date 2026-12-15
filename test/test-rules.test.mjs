// Rule 2: one builder writes a task's code and its own tests, so a gate refuses any edit to the
// tests that were already there (it replaces the separate test writer). And, from a project's
// harness: a gate catches tests that assert on the clock without the [time-limit] tag.
//
//   node --test test/test-rules.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { kitRepo, task, write, KIT } from './kit-repo.mjs'
import { untaggedInText } from '../kit/harness/bin/test-rules.mjs'
import { checksStep } from '../kit/harness/bin/checks.mjs'
import { projectSettings, testsOf } from '../kit/harness/bin/settings.mjs'

const WORKFLOW = JSON.parse(readFileSync(join(KIT, 'harness', 'workflow.json'), 'utf8'))

const repo = () => kitRepo({
  'harness/graph/alpha.md': task('alpha'),
  'harness/graph/beta.md': task('beta', { extra: 'may_edit_tests:\n  - test/old.test.mjs\n' }),
  'src/a.mjs': 'export const a = 1\n',
  'test/old.test.mjs': "import { test } from 'node:test'\ntest('a is 1', () => {})\n",
  'test/fixtures/data.json': '{"a": 1}\n',
})
const gate = (r, cwd) => r.node(['harness/bin/verify.mjs', 'test-edits'], { cwd })

test('no test writer: the builder writes its own tests, and the kit ships no test-writer agent', () => {
  assert.ok(!WORKFLOW.steps.some((s) => s.agent === 'test-writer'), 'no step runs a test writer')
  assert.ok(!existsSync(join(KIT, 'claude', 'agents', 'test-writer.md')))
  const builder = readFileSync(join(KIT, 'claude', 'agents', 'builder.md'), 'utf8')
  assert.match(builder, /Write the tests yourself/)
  assert.match(builder, /Never change or delete an existing test/)
})

test('the test-edits gate passes a branch that only adds tests and code', () => {
  const r = repo()
  const wt = r.worktree('alpha')
  write(join(wt, 'src', 'b.mjs'), 'export const b = 2\n')
  write(join(wt, 'test', 'b.test.mjs'), "import { test } from 'node:test'\ntest('b is 2', () => {})\n")
  const g = gate(r, wt)
  assert.equal(g.status, 0, g.stdout + g.stderr)
  assert.match(g.stdout, /no existing test changed/)
})

test('the test-edits gate refuses a changed, a deleted or a weakened existing test, committed or not', () => {
  const r = repo()
  const wt = r.worktree('alpha')
  writeFileSync(join(wt, 'test', 'old.test.mjs'), "import { test } from 'node:test'\ntest.skip('a is 1', () => {})\n")
  let g = gate(r, wt)
  assert.equal(g.status, 1, 'an uncommitted edit is refused')
  assert.match(g.stderr, /test\/old\.test\.mjs/)
  r.sh('git', ['commit', '-qam', 'build(alpha): weaken'], wt)
  assert.equal(gate(r, wt).status, 1, 'a committed edit is refused')
  r.sh('git', ['checkout', '-q', 'main', '--', 'test/old.test.mjs'], wt)
  rmSync(join(wt, 'test', 'fixtures', 'data.json'))
  g = gate(r, wt)
  assert.equal(g.status, 1, 'removing a fixture under a test folder is refused too')
  assert.match(g.stderr, /test\/fixtures\/data\.json/)
})

test('a test listed in the task\'s may_edit_tests on the base may change; the builder cannot add itself to the list', () => {
  const r = repo()
  const wt = r.worktree('beta')
  writeFileSync(join(wt, 'test', 'old.test.mjs'), "import { test } from 'node:test'\ntest('a is now 2', () => {})\n")
  assert.equal(gate(r, wt).status, 0, 'beta may change test/old.test.mjs')

  const wa = r.worktree('alpha')
  writeFileSync(join(wa, 'test', 'old.test.mjs'), 'changed\n')
  const file = join(wa, 'harness', 'graph', 'alpha.md')
  writeFileSync(file, readFileSync(file, 'utf8').replace('acceptance:', 'may_edit_tests:\n  - test/old.test.mjs\nacceptance:'))
  r.sh('git', ['commit', '-qam', 'build(alpha): grant myself'], wa)
  assert.equal(gate(r, wa).status, 1, 'the list is read from main, not from the branch')
})

test('the checks step runs the test rules from the runner, so a branch that loosens its own gates still fails', async () => {
  const r = repo()
  const wt = r.worktree('alpha')
  // The builder weakens a test, then makes its own gates look away: a settings change, and a
  // verify.mjs that always passes.
  writeFileSync(join(wt, 'test', 'old.test.mjs'), "import { test } from 'node:test'\ntest.skip('a is 1', () => {})\n")
  const w = JSON.parse(readFileSync(join(wt, 'harness', 'workflow.json'), 'utf8'))
  w.settings.tests = { ...w.settings.tests, pattern: '^never$', protect: '^never$' }
  writeFileSync(join(wt, 'harness', 'workflow.json'), JSON.stringify(w))
  writeFileSync(join(wt, 'harness', 'bin', 'verify.mjs'), "console.log('✓ 1 gate(s) passed')\n")
  r.sh('git', ['commit', '-qam', 'build(alpha): look away'], wt)
  assert.equal(r.node(['harness/bin/verify.mjs'], { cwd: wt }).status, 0, 'its own gates pass')
  const c = await checksStep({ wt, base: 'main', task: 'alpha', tests: testsOf(projectSettings(r.root)), minutes: 1 })
  assert.equal(c.outcome, 'fail')
  assert.match(c.findings, /test-edits: .*test\/old\.test\.mjs/)
})

/** Commit everything in the task's worktree, then the checks step as the runner calls it. */
const commitAll = (r, wt, msg = 'build: work') => { r.sh('git', ['add', '-A'], wt); r.sh('git', ['commit', '-qm', msg], wt) }
const check = (r, wt, id) => checksStep({ wt, base: 'main', task: id, tests: testsOf(projectSettings(r.root)), minutes: 1 })

test('the checks refuse a branch whose files on disk are not what it committed, since the commit is what merges', async () => {
  const r = repo()
  const wt = r.worktree('alpha')
  // A weakened test is committed, then the original is put back on disk only.
  const old = join(wt, 'test', 'old.test.mjs')
  const original = readFileSync(old, 'utf8')
  writeFileSync(old, "import { test } from 'node:test'\ntest.skip('a is 1', () => {})\n")
  commitAll(r, wt)
  writeFileSync(old, original)
  let c = await check(r, wt, 'alpha')
  assert.equal(c.outcome, 'fail')
  assert.match(c.findings, /not committed: test\/old\.test\.mjs/)
  assert.equal(gate(r, wt).status, 1, 'and the test-edits gate reads the commit too')
  // The same with git told not to look at the file.
  r.sh('git', ['update-index', '--assume-unchanged', 'test/old.test.mjs'], wt)
  assert.equal(r.sh('git', ['status', '--porcelain'], wt), '')
  c = await check(r, wt, 'alpha')
  assert.match(c.findings, /not committed: test\/old\.test\.mjs/)
})

test('the checks fail, not pass, without verify.mjs or off the task\'s branch; a pass names the commit it checked', async () => {
  const r = repo()
  const wt = r.worktree('alpha')
  write(join(wt, 'src', 'b.mjs'), 'export const b = 2\n')
  commitAll(r, wt)
  const good = await check(r, wt, 'alpha')
  assert.equal(good.outcome, 'pass', good.output)
  assert.equal(good.commit, r.sh('git', ['rev-parse', 'wf/alpha']).trim())
  r.sh('git', ['checkout', '-q', '--detach'], wt)
  assert.match((await check(r, wt, 'alpha')).findings, /not on the branch wf\/alpha/)
  r.sh('git', ['checkout', '-q', 'wf/alpha'], wt)
  rmSync(join(wt, 'harness', 'bin', 'verify.mjs'))
  commitAll(r, wt)
  assert.match((await check(r, wt, 'alpha')).findings, /no harness\/bin\/verify\.mjs/)
})

test('a task\'s verify: command is the planned one, whatever its branch says', () => {
  const r = kitRepo({ 'harness/graph/alpha.md': task('alpha', { extra: 'verify: exit 1\n' }) })
  const wt = r.worktree('alpha')
  const file = join(wt, 'harness', 'graph', 'alpha.md')
  writeFileSync(file, readFileSync(file, 'utf8').replace('verify: exit 1', 'verify: "true"'))
  commitAll(r, wt)
  const g = r.node(['harness/bin/verify.mjs'], { cwd: wt })
  assert.equal(g.status, 1, g.stdout)
})

test('an expected result beside the source is guarded like a test: updating a snapshot is refused, adding one is not', () => {
  const r = kitRepo({ 'harness/graph/alpha.md': task('alpha'), 'src/__snapshots__/v.test.ts.snap': 'exports[`v`] = `1`\n', 'src/list.snap': 'one\n' })
  const wt = r.worktree('alpha')
  write(join(wt, 'src', '__snapshots__', 'new.test.ts.snap'), 'exports[`n`] = `1`\n')
  assert.equal(gate(r, wt).status, 0)
  for (const p of ['src/__snapshots__/v.test.ts.snap', 'src/list.snap']) {
    const was = readFileSync(join(wt, p), 'utf8')
    writeFileSync(join(wt, p), 'whatever the broken code gives\n')
    const g = gate(r, wt)
    assert.equal(g.status, 1, p)
    assert.ok(g.stderr.includes(p))
    writeFileSync(join(wt, p), was)
  }
})

test('existing tests and expected results are guarded wherever common tools keep them', () => {
  const { pattern, protect } = testsOf(projectSettings(kitRepo().root))
  const guarded = (p) => pattern.test(p) || protect.test(p)
  for (const p of [
    'src/view.test.mjs.snapshot', 'src/v.snap', 'src/__fixtures__/total.json', 'src/view.spec.ts-snapshots/total.png',
    'src/__image_snapshots__/total-snap.png', 'src/__screenshots__/a.png', 'testdata/a.golden', 'src/test_app.py', 'src/app_test.py',
    'conftest.py', 'pkg/total_test.go', 'src/card.cy.tsx', 'src/foo-test.js', 'src/test.js', 'src/test-a.js',
    'Tests/AppTests/__Snapshots__/a.1.png', 'AppUITests/Login.swift', 'MilaTests/Score.swift', 'Sources/ScoreTests.swift', 'spec/models/user_spec.rb',
    'polls/tests.py', 'src/tests.rs', 'src/foo_test.cc', 'app/FooTest.php', 'src/a.test.vue', 'src/app.e2e-spec.ts', 'unit-tests/a.js', 'golden/a.txt', 'test/cassettes/a.yaml', 'src/out.approved.txt',
    'Sources/Fixtures/a.json', 'src/TestData/a.xml', 'src/testData/a.xml', 'pkg/test_data/a.csv', 'pkg/test-data/a.csv', 'E2E/login.yaml', 'MyApp.Tests/Helper.cs', 'web-tests/helper.js',
  ]) assert.ok(guarded(p), p)
  for (const p of [
    'src/latest.js', 'src/contest.ts', 'contests/list.js', 'src/Latest.swift', 'src/__generated__/types.ts', 'src/snapshots.ts', 'specs/product.md', 'src/attest.go', 'src/protest.py', 'src/testimonials.tsx',
    'Sources/AppAttest.swift', 'Sources/Fastest.swift', 'src/Protest.java', 'app/ab-tests/page.tsx', 'backtests/run.py', 'src/speed-test.tsx', 'src/db-snapshots/index.ts',
  ]) assert.ok(!guarded(p), `${p} is ordinary code`)
})

test('a snapshot node itself wrote is guarded: rewriting it to match broken code is refused', () => {
  const r = kitRepo({ 'harness/graph/alpha.md': task('alpha'), 'src/view.test.mjs.snapshot': 'exports[`v 1`] = `1`;\n' })
  const wt = r.worktree('alpha')
  writeFileSync(join(wt, 'src', 'view.test.mjs.snapshot'), 'exports[`v 1`] = `broken`;\n')
  const g = gate(r, wt)
  assert.equal(g.status, 1)
  assert.match(g.stderr, /view\.test\.mjs\.snapshot/)
})

test('a task whose file is not on the base fails its verify gate instead of skipping it', () => {
  const r = kitRepo()
  const g = r.node(['harness/bin/verify.mjs', 'task-verify'], { cwd: r.worktree('ghost') })
  assert.equal(g.status, 1)
  assert.match(g.stderr, /ghost\.md is not committed on main/)
})

test('an existing test whose name git would quote is guarded like any other', () => {
  const r = repo()
  write(join(r.root, 'test', 'café "menu".test.mjs'), "import { test } from 'node:test'\ntest('menu', () => {})\n")
  r.sh('git', ['add', '-A'])
  r.sh('git', ['commit', '-qm', 'accented test'])
  const wt = r.worktree('alpha')
  writeFileSync(join(wt, 'test', 'café "menu".test.mjs'), 'weakened\n')
  const g = gate(r, wt)
  assert.equal(g.status, 1)
  assert.match(g.stderr, /café "menu"\.test\.mjs/)
})

test('outside a task worktree the test-edits gate skips and says so', () => {
  const r = repo()
  const g = gate(r, r.root)
  assert.equal(g.status, 0)
  assert.match(g.stdout, /skipped — not a task worktree/)
})

test('the full gate run in a task worktree includes test-edits and stops there on an edited test', () => {
  const r = repo()
  const wt = r.worktree('alpha')
  writeFileSync(join(wt, 'test', 'old.test.mjs'), 'gone\n')
  const g = r.node(['harness/bin/verify.mjs'], { cwd: wt })
  assert.equal(g.status, 1)
  assert.match(g.stderr, /✗ gate 'test-edits' failed/)
})

/* ---------- clock tests without [time-limit] ------------------------------------------------- */

test('a test comparing an elapsed real time needs the [time-limit] tag', () => {
  const flagged = (src) => untaggedInText(src).map((h) => h.name)
  assert.deepEqual(flagged("test('fast', () => { const t0 = Date.now(); work(); assert.ok(Date.now() - t0 < 50) })"), ['fast'])
  assert.deepEqual(flagged("test('fast', () => { const s = performance.now(); work(); const took = performance.now() - s; assert.ok(took <= 100) })"), ['fast'])
  assert.deepEqual(flagged("it('under a second', async () => {\n  const start = performance.now()\n  await go()\n  expect(performance.now() - start).toBeLessThan(1000) || (performance.now() - start) < 1000\n})"), ['under a second'])
  assert.deepEqual(flagged("test('fast [time-limit]', () => { const t0 = Date.now(); assert.ok(Date.now() - t0 < 50) })"), [], 'tagged')
  assert.deepEqual(flagged("test('a timestamp', () => { const old = Date.now() - 2 * DAY; assert.ok(isOld(old)) })"), [], 'a timestamp is not an elapsed time')
  assert.deepEqual(flagged("test('order', () => { const t = Date.now(); assert.ok(t >= start) })"), [], 'an ordering check is not an elapsed time')
  assert.deepEqual(flagged("test('fake clock', () => { mock.timers.enable({ apis: ['Date'] }); const t0 = Date.now(); assert.ok(Date.now() - t0 < 50) })"), [], 'Date.now on a faked clock')
  assert.deepEqual(flagged("test('map', () => { const t0 = Date.now(); const took = Date.now() - t0; xs.map(() => took) })"), [], 'an arrow function is not a comparison')
  assert.deepEqual(flagged("test('one', () => {})\ntest('two', () => { const a = performance.now(); assert.ok(performance.now() - a > 5) })"), ['two'], 'only the test that compares')
})

test('the time-limit-tags gate fails on an untagged clock test and passes once it is tagged', () => {
  const r = kitRepo({ 'test/slow.test.mjs': "import { test } from 'node:test'\ntest('quick enough', () => { const t0 = Date.now(); if (!(Date.now() - t0 < 50)) throw new Error('slow') })\n" })
  let g = r.node(['harness/bin/verify.mjs', 'time-limit-tags'])
  assert.equal(g.status, 1)
  assert.match(g.stderr, /test\/slow\.test\.mjs:2  quick enough/)
  writeFileSync(join(r.root, 'test', 'slow.test.mjs'), readFileSync(join(r.root, 'test', 'slow.test.mjs'), 'utf8').replace('quick enough', 'quick enough [time-limit]'))
  g = r.node(['harness/bin/verify.mjs', 'time-limit-tags'])
  assert.equal(g.status, 0, g.stderr)
})
