// The fast harness loop: the expensive work happens once, not once per task.
//
//   Rule 1  research and design once per feature, before its first task, not per task
//   Rule 3  the checks once per task; the reviewer reads that result and runs no gates
//   Rule 4  a reviewer of its own only for a sensitive (plus the security reviewer) or big task;
//           the rest are reviewed with their feature at converge
//
// (Rule 2 is in test-rules.test.mjs; the batch's one full run and the other harness fixes are in
// harness-merge.test.mjs, packages.test.mjs and affected-tests.test.mjs.)
//
//   node --test test/fast-loop.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { kitRepo, task, KIT } from './kit-repo.mjs'
import { fakeClaude } from './fake-claude.mjs'
import { reviewNeeded, agentArgs, CHECK_COMMANDS, BRANCH_COMMANDS, stepApplies, decideMerge } from '../kit/harness/bin/workflow.mjs'
import { featureOf, featureNotes } from '../kit/harness/bin/features.mjs'
import { settingsOf } from '../kit/harness/bin/settings.mjs'
import { loadWorkflow } from '../lib/project.mjs'

const WORKFLOW = JSON.parse(readFileSync(join(KIT, 'harness', 'workflow.json'), 'utf8'))
const settings = settingsOf(WORKFLOW)
/** reviewNeeded for these changed files, `lines` changed lines spread over them. */
const need = (changed, { lines = 10, ...rest } = {}) => reviewNeeded({ files: changed.map((path) => ({ path, lines: lines / changed.length })), settings, ...rest })
const events = (root) => {
  const dirs = readdirSync(join(root, 'harness', 'runs')).sort()
  return dirs.flatMap((d) => readFileSync(join(root, 'harness', 'runs', d, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)))
}

/* ---------- the step lists ---------------------------------------------------------------- */

test('per task: one builder, the checks once, a reviewer and a security reviewer only when needed, then the queue', () => {
  assert.deepEqual(WORKFLOW.steps.map((s) => s.id), ['start', 'build', 'checks', 'review', 'security', 'sensitive', 'approve', 'merge', 'end'])
  const agents = WORKFLOW.steps.filter((s) => s.kind === 'agent')
  assert.deepEqual(agents.map((s) => s.agent), ['builder', 'reviewer', 'security-reviewer'])
  assert.deepEqual(agents.filter((s) => !s.only_if).map((s) => s.agent), ['builder'], 'only the builder runs for every task')
  assert.equal(WORKFLOW.steps.filter((s) => s.kind === 'script' && /verify\.mjs/.test(s.run ?? '')).length, 1, 'one step runs the gates')
  for (const s of [...WORKFLOW.steps, ...WORKFLOW.feature_steps].filter((x) => x.kind === 'agent')) {
    assert.ok(readFileSync(join(KIT, 'claude', 'agents', `${s.agent}.md`), 'utf8').includes(`name: ${s.agent}`), s.agent)
  }
})

test('rule 1: research and design are feature steps, never task steps', () => {
  assert.deepEqual(WORKFLOW.feature_steps.map((s) => s.agent), ['researcher', 'designer'])
  assert.ok(!WORKFLOW.steps.some((s) => ['researcher', 'designer', 'test-writer'].includes(s.agent)))
  assert.deepEqual(featureOf({ spec: 'specs/app.md#Sign in' }), { spec: 'specs/app.md#Sign in', slug: 'app-sign-in' })
  assert.equal(featureOf({}), null, 'a task with no spec: has no feature notes')
})

/* ---------- rule 4: who gets a reviewer ------------------------------------------------------ */

test('rule 4: a small task that touches nothing sensitive gets no reviewer of its own', () => {
  const r = need(['src/list.ts', 'src/list.test.ts'], { added: '+export const list = []', lines: 40 })
  assert.equal(r.reviewed, 'feature')
  assert.ok(!stepApplies(WORKFLOW.steps.find((s) => s.id === 'review'), 'core', r))
  assert.ok(!stepApplies(WORKFLOW.steps.find((s) => s.id === 'security'), 'core', r))
  assert.match(r.why, /reviewed with its feature at converge/)
})

test('rule 4: sign-in, personal data, money and keys get the reviewer and the security reviewer, by path or by an added line', () => {
  const sensitive = [
    { changed: ['src/auth/session.ts'] },
    { changed: ['app/api/login/route.ts'] },
    { changed: ['src/billing.ts'] },
    { changed: ['src/profile.ts'], added: '+  const dateOfBirth = form.get("date_of_birth")' },
    { changed: ['src/client.ts'], added: '+const key = process.env.SOUNDCHARTS_API_KEY' },
    { changed: ['src/pay.ts'], added: '+await stripe.refunds.create({ charge })' },
    { changed: ['.env.example'] },
  ]
  for (const c of sensitive) {
    const r = need(c.changed, { added: c.added ?? '' })
    assert.ok(r.sensitive, JSON.stringify(c))
    assert.ok(stepApplies(WORKFLOW.steps.find((s) => s.id === 'review'), 'core', r), `reviewer for ${JSON.stringify(c)}`)
    assert.ok(stepApplies(WORKFLOW.steps.find((s) => s.id === 'security'), 'core', r), `security reviewer for ${JSON.stringify(c)}`)
  }
  assert.ok(!need(['src/keyboard.ts', 'src/monkey.ts']).sensitive, 'a word inside another is not a match')
})

test('rule 4: a big task gets a reviewer but not the security reviewer; so does one the planner marked', () => {
  const big = need(['src/a.ts'], { lines: 401 })
  assert.equal(big.reviewed, 'task')
  assert.ok(stepApplies(WORKFLOW.steps.find((s) => s.id === 'review'), 'core', big))
  assert.ok(!stepApplies(WORKFLOW.steps.find((s) => s.id === 'security'), 'core', big))
  assert.equal(need(Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`), { lines: 30 }).reviewed, 'task', 'many files')
  assert.equal(need(['harness/graph/a.md', 'package-lock.json'], { lines: 900, task: { id: 'a' } }).reviewed, 'feature', 'its own task file and lockfiles do not count')
  assert.equal(need(['src/a.ts'], { task: { review: 'task' } }).reviewed, 'task')
  assert.equal(reviewNeeded({ files: [{ path: 'src/a.ts', lines: 3 }], settings: settingsOf({ settings: { review: 'every-task' } }) }).reviewed, 'task', 'a project may keep a reviewer for every task')
})

test('a branch that changes the harness itself gets both reviewers and always waits for a person', () => {
  const machinery = ['harness/bin/verify.mjs', 'harness/bin/test-rules.mjs', 'harness/workflow.json', 'harness/schema/task.schema.json',
    'harness/prompts/build.md', 'harness/features/list/design.md', 'harness/converge.json', '.claude/agents/reviewer.md', '.claude/settings.json', 'harness/graph/other-task.md']
  for (const path of machinery) {
    const r = need([path], { lines: 1, task: { id: 'mine' } })
    assert.ok(r.harness && r.sensitive && r.security, path)
    assert.equal(r.reviewed, 'task', path)
    assert.match(r.why, /changes the harness itself/, path)
  }
  assert.ok(!need(['harness/graph/mine.md'], { task: { id: 'mine' } }).harness, 'its own task file is not machinery')
  assert.ok(!reviewNeeded({ files: [{ path: 'harness/graph/found.md', lines: 9, newTask: true }], settings, task: { id: 'mine' } }).harness, 'a task the builder found and filed is fine')
  assert.equal(decideMerge({ sensitive: null, conflict: false, merge: 'always', harness: 'harness/workflow.json' }).wait, true, 'not even merge: always lets it through')
  assert.equal(decideMerge({ sensitive: null, conflict: false, merge: 'always' }).wait, false)
})

/* ---------- rule 3: the reviewer reads the checks and runs none --------------------------------- */

test('rule 3: a reviewer may not run the gates, the tests or the build; a builder may', () => {
  const args = (agent) => agentArgs({ agent, model: 'claude-opus-5-5' }, settings)
  for (const agent of ['reviewer', 'security-reviewer']) {
    const a = args(agent)
    for (const c of CHECK_COMMANDS) assert.ok(a.includes(`Bash(${c}:*)`), `${agent} may not run ${c}`)
    assert.ok(a.includes('Write') && a.includes('Edit'), `${agent} cannot write`)
    for (const c of ['git commit', 'git reset', 'git push', 'git checkout']) assert.ok(a.includes(`Bash(${c}:*)`), `${agent} may not run ${c}`)
    assert.deepEqual(BRANCH_COMMANDS.filter((c) => !a.includes(`Bash(${c}:*)`)), [])
  }
  assert.ok(!args('builder').includes('--disallowedTools'))
  assert.doesNotMatch(readFileSync(join(KIT, 'claude', 'agents', 'reviewer.md'), 'utf8'), /Run the task's `verify:` command and `node harness\/bin\/verify\.mjs` yourself/)
})

/* ---------- the whole loop through a stand-in claude ---------------------------------------------- */

// Two features: specs/list.md (two tasks, one of them screen work) and specs/account.md (one task
// that turns out sensitive). The tests run through a counting stand-in, so every gate run is seen.
function loopRepo() {
  const r = kitRepo({
    'specs/list.md': '# List\n\nThe list shows every item.\n',
    'specs/account.md': '# Account\n\nPeople sign in with a link.\n',
    'harness/graph/list-data.md': task('list-data', { spec: 'specs/list.md' }),
    'harness/graph/list-screen.md': task('list-screen', { spec: 'specs/list.md', phase: 'ui', deps: [] }),
    'harness/graph/sign-in.md': task('sign-in', { spec: 'specs/account.md' }),
    'count.mjs': "import { appendFileSync } from 'node:fs'\nimport { spawnSync } from 'node:child_process'\n" +
      "appendFileSync(process.env.RUNS_LOG, JSON.stringify({ cwd: process.cwd().split('/').slice(-2).join('/'), args: process.argv.slice(2), timeLimits: process.env.HARNESS_TIME_LIMITS === '1' }) + '\\n')\n" +
      "const files = process.argv.slice(2).filter((a) => a !== 'full')\n" +
      "process.exit(files.length ? spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' }).status : 0)\n",
  }, {
    workflow: (w) => { w.settings.tests = { run: 'node count.mjs', full: 'node count.mjs full' }; return w },
  })
  return r
}

test('the loop end to end: notes once per feature, checks once per task, reviewers only where needed, one batch run, one feature review', () => {
  const r = loopRepo()
  const fake = fakeClaude({ sensitive: ['sign-in'] })
  const runsLog = join(r.root, 'runs.log')
  writeFileSync(runsLog, '')
  const run = r.node(['harness/bin/workflow.mjs', '10'], { env: { ...fake.env, RUNS_LOG: runsLog }, timeout: 180000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(r.status('list-data'), 'done', run.stdout)
  assert.equal(r.status('list-screen'), 'done', run.stdout)
  assert.equal(r.status('sign-in'), 'done', run.stdout)
  const calls = fake.calls()
  const by = (role) => calls.filter((c) => c.role === role)

  // Rule 1: the researcher ran once per feature (twice in all), the designer once (only list has screen work).
  assert.equal(by('researcher').length, 2, JSON.stringify(by('researcher').map((c) => c.task)))
  assert.deepEqual(by('designer').map((c) => c.task), ['feature-list'])
  assert.equal(readFileSync(join(r.root, 'harness', 'features', 'list', 'research.md'), 'utf8'), 'research: use the platform API')
  assert.equal(readFileSync(join(r.root, 'harness', 'features', 'list', 'design.md'), 'utf8'), 'design: two columns')
  assert.ok(!existsSync(join(r.root, 'harness', 'features', 'account', 'design.md')), 'no design note for a feature without screen work')
  assert.match(r.sh('git', ['log', '--format=%s']), /feature\(list\): research and design note\(s\)/, 'the notes are committed on main')
  const builders = by('builder')
  assert.deepEqual(builders.map((c) => c.task).sort(), ['list-data', 'list-screen', 'sign-in'], 'one builder per task, and no other per-task agent unless needed')
  assert.deepEqual(builders.find((c) => c.task === 'list-screen').notes, ['research', 'design'], 'each builder is pointed at its feature\'s notes')
  const ev = events(r.root)
  assert.deepEqual(ev.filter((e) => e.event === 'feature-step-end').map((e) => `${e.slug}/${e.step}:${e.result}`).sort(), ['account/research:done', 'list/design:done', 'list/research:done'])
  assert.ok(!ev.some((e) => e.event === 'step-start' && ['research', 'design', 'tests'].includes(e.step)), 'no per-task research, design or test-writing step')

  // Rule 3: the tests ran once per task (affected only, no [time-limit] tests), and once for the
  // batch (the whole suite with them); no reviewer ran any, and each read the checks result.
  const runs = readFileSync(runsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const perTask = runs.filter((x) => x.cwd.startsWith('.worktrees/') && !x.cwd.includes('batch-'))
  assert.deepEqual(perTask.map((x) => x.cwd.split('/')[1]).sort(), ['list-data', 'list-screen', 'sign-in'], `one checks run per task: ${JSON.stringify(runs)}`)
  assert.ok(perTask.every((x) => !x.timeLimits && x.args[0] !== 'full'), 'a task runs its affected tests, without [time-limit] tests')
  const batches = runs.filter((x) => x.cwd.includes('batch-'))
  assert.ok(batches.length >= 1 && batches.every((x) => x.timeLimits && x.args[0] === 'full'), 'each batch runs the whole suite once, with the [time-limit] tests')
  assert.equal(batches.length, ev.filter((e) => e.event === 'batch-start').length, 'one full run per batch')
  for (const c of [...by('reviewer'), ...by('security-reviewer')]) {
    assert.ok(c.args.includes('Bash(node harness/bin/verify.mjs:*)'), 'the reviewer may not run the gates')
    assert.ok(c.checksText?.includes('checks, attempt 1: pass'), 'the reviewer is pointed at the checks result')
  }
  // No agent needs a folder outside its own checkout, except a feature step writing its note.
  for (const c of calls) {
    assert.ok(c.notesInside, `${c.role} ${c.task}: every note it reads is in its own checkout`)
    const dirs = c.args.flatMap((a, i) => (c.args[i - 1] === '--add-dir' ? [a] : []))
    if (['researcher', 'designer'].includes(c.role)) assert.equal(dirs.length, 1, `${c.role}: only the run's notes folder`)
    else assert.deepEqual(dirs, [], `${c.role} ${c.task} gets no folder outside its checkout`)
  }

  // The snapshot other pages read: the feature steps, the batches, and "skipped" for a step that did not run.
  const snap = loadWorkflow(r.root, [], { running: false })
  assert.deepEqual(snap.features.map((f) => [f.feature, ...Object.entries(f.steps).map(([k, v]) => `${k}:${v.state}`)]).sort(),
    [['specs/account.md', 'research:done'], ['specs/list.md', 'research:done', 'design:done']])
  assert.deepEqual(snap.batches.flatMap((b) => b.merged).sort(), ['list-data', 'list-screen', 'sign-in'])
  assert.ok(snap.batches.every((b) => b.state === 'done'))
  assert.equal(snap.instances.find((i) => i.task === 'list-data').steps.review.state, 'skipped')
  assert.equal(snap.instances.find((i) => i.task === 'sign-in').steps.review.state, 'done')

  // Rule 4: only the sensitive task had a reviewer and a security reviewer; the list tasks were
  // reviewed once, with their feature, at converge.
  assert.deepEqual(by('reviewer').map((c) => c.task), ['sign-in'])
  assert.deepEqual(by('security-reviewer').map((c) => c.task), ['sign-in'])
  const listReview = by('spec-reviewer').find((c) => c.task === 'converge-list')
  assert.ok(listReview, 'the list feature was checked at converge')
  assert.deepEqual(listReview.unreviewed.sort(), ['list-data', 'list-screen'], 'and its two small tasks were reviewed there')
  assert.deepEqual(by('spec-reviewer').find((c) => c.task === 'converge-account').unreviewed, [], 'a task with its own reviewer is not reviewed again')
  assert.match(readFileSync(join(r.root, 'harness', 'graph', 'list-data.md'), 'utf8'), /reviewed: feature/)
  assert.match(readFileSync(join(r.root, 'harness', 'graph', 'sign-in.md'), 'utf8'), /reviewed: task/)
})

test('rule 1: a feature\'s notes are written once, not again for its next task in a later run', () => {
  const r = kitRepo({
    'specs/list.md': '# List\n',
    'harness/graph/one.md': task('one', { spec: 'specs/list.md' }),
    'harness/graph/two.md': task('two', { spec: 'specs/list.md', deps: ['one'] }),
  }, { workflow: (w) => ({ ...w, simulate: { step_ms: 5 } }) })
  const first = r.node(['harness/bin/workflow.mjs', '1'])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(r.status('one'), 'done')
  const second = r.node(['harness/bin/workflow.mjs', '1'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(r.status('two'), 'done')
  const ev = events(r.root)
  assert.equal(ev.filter((e) => e.event === 'feature-step-start' && e.step === 'research').length, 1, 'researched once for both tasks, across two runs')
})

test('a builder that loosens the gates on its branch is caught: both reviewers, then it waits for a person', () => {
  const r = loopRepo()
  const fake = fakeClaude({ harness: ['list-data'] })
  const runsLog = join(r.root, 'runs.log')
  writeFileSync(runsLog, '')
  const run = r.node(['harness/bin/workflow.mjs', '10'], { env: { ...fake.env, RUNS_LOG: runsLog }, timeout: 180000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(r.status('list-data'), 'approve', run.stdout)
  assert.match(readFileSync(join(r.root, 'harness', 'graph', 'list-data.md'), 'utf8'), /sensitive: .*harness\/workflow\.json/)
  const by = (role) => fake.calls().filter((c) => c.role === role).map((c) => c.task)
  assert.ok(by('reviewer').includes('list-data') && by('security-reviewer').includes('list-data'))
  assert.equal(JSON.parse(readFileSync(join(r.root, 'harness', 'workflow.json'), 'utf8')).settings.tests.protect, undefined, 'main keeps its settings')
})

test('a builder may file a new task, but not one that may edit existing tests', () => {
  const r = loopRepo()
  const fake = fakeClaude({ files: ['list-data'], grants: ['list-screen'] })
  const runsLog = join(r.root, 'runs.log')
  writeFileSync(runsLog, '')
  const run = r.node(['harness/bin/workflow.mjs', '10'], { env: { ...fake.env, RUNS_LOG: runsLog }, timeout: 180000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(r.status('list-data'), 'done', run.stdout)
  assert.equal(r.status('found-by-list-data'), 'todo', 'the task it found is on main')
  assert.equal(r.status('list-screen'), 'approve', 'a file that grants itself may_edit_tests waits for a person')
})

test('a reviewer may not change code: a file it changed and one it added are discarded, and the event says so', () => {
  const r = loopRepo()
  // list-data also changes the harness, so it waits in approve afterwards and its worktree stays to be looked at.
  const fake = fakeClaude({ harness: ['list-data'], reviewerEdits: ['list-data'] })
  const runsLog = join(r.root, 'runs.log')
  writeFileSync(runsLog, '')
  const run = r.node(['harness/bin/workflow.mjs', '10'], { env: { ...fake.env, RUNS_LOG: runsLog }, timeout: 180000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(r.status('list-data'), 'approve', run.stdout)
  const wt = join(r.root, 'harness', '.worktrees', 'list-data')
  assert.equal(r.sh('git', ['status', '--porcelain'], wt).trim(), '', 'the worktree is clean')
  assert.ok(!existsSync(join(wt, 'added-by-a-reviewer.txt')))
  assert.doesNotMatch(readFileSync(join(wt, 'count.mjs'), 'utf8'), /changed by a reviewer/)
  for (const step of ['review', 'security']) {
    const end = events(r.root).find((e) => e.event === 'step-end' && e.task === 'list-data' && e.step === step)
    assert.equal(end.note, 'it changed files; the changes were discarded', step)
  }
})

test('a reviewer\'s own commit is undone before the task goes on', () => {
  const r = loopRepo()
  const fake = fakeClaude({ sensitive: ['sign-in'], reviewerCommits: ['sign-in'] })
  const runsLog = join(r.root, 'runs.log')
  writeFileSync(runsLog, '')
  const run = r.node(['harness/bin/workflow.mjs', '10'], { env: { ...fake.env, RUNS_LOG: runsLog }, timeout: 180000 })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(r.status('sign-in'), 'done', run.stdout)
  assert.ok(!existsSync(join(r.root, 'reviewer-was-here.txt')), 'the reviewer\'s file never reached main')
  assert.doesNotMatch(r.sh('git', ['log', '--format=%s']), /reviewer: sneaked in/)
  const end = events(r.root).find((e) => e.event === 'step-end' && e.task === 'sign-in' && e.step === 'review')
  assert.match(end.note, /committed to the branch; the changes were discarded/)
})

test('a feature note that is a link to another file is refused, not copied and committed', async () => {
  const r = kitRepo({ 'specs/list.md': '# List\n', 'harness/graph/one.md': task('one', { spec: 'specs/list.md' }), 'secret.txt': 'a private file\n' })
  const runDir = join(r.root, 'harness', 'runs', 'r1')
  mkdirSync(join(runDir, 'notes'), { recursive: true })
  const events = []
  const notesFor = featureNotes({
    root: r.root, base: 'main', runDir, steps: [{ id: 'research', agent: 'researcher' }], serial: (f) => f(), halted: () => false,
    runAgent: async (step, ctx) => { symlinkSync(join(r.root, 'secret.txt'), ctx.writeNote); return { ok: true, text: 'done', cost: 0 } },
    emit: (event, f) => events.push({ event, ...f }), say: () => {},
  })
  assert.deepEqual(await notesFor({ id: 'one', spec: 'specs/list.md' }), [])
  assert.equal(events.find((e) => e.event === 'feature-step-end').result, 'failed')
  assert.ok(!existsSync(join(r.root, 'harness', 'features', 'list', 'research.md')))
})
