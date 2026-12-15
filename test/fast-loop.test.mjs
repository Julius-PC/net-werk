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
import { agentArgs, CHECK_COMMANDS, BRANCH_COMMANDS, stepApplies, decideMerge } from '../kit/harness/bin/workflow.mjs'
import { branchChanges, reviewNeeded } from '../kit/harness/bin/triage.mjs'
import { featureOf, featureNotes } from '../kit/harness/bin/features.mjs'
import { settingsOf } from '../kit/harness/bin/settings.mjs'
import { loadWorkflow } from '../lib/project.mjs'
import { decideTask } from '../lib/control.mjs'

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
  assert.equal(need(['package-lock.json'], { lines: 900 }).reviewed, 'feature', 'lockfiles do not count')
  assert.equal(need(['src/a.ts'], { task: { review: 'task' } }).reviewed, 'task')
  assert.equal(reviewNeeded({ files: [{ path: 'src/a.ts', lines: 3 }], settings: settingsOf({ settings: { review: 'every-task' } }) }).reviewed, 'task', 'a project may keep a reviewer for every task')
})

test('a branch that changes the harness itself gets both reviewers and always waits for a person', () => {
  const machinery = ['harness/bin/verify.mjs', 'harness/bin/test-rules.mjs', 'harness/workflow.json', 'harness/schema/task.schema.json',
    'harness/prompts/build.md', 'harness/features/list/design.md', 'harness/converge.json', '.claude/agents/reviewer.md', '.claude/settings.json', 'harness/graph/other-task.md', 'harness/graph/mine.md',
    'specs/list.md', 'CLAUDE.md', 'app/AGENTS.md', '.mcp.json', '.npmrc', '.gitattributes']
  for (const path of machinery) {
    const r = need([path], { lines: 1, task: { id: 'mine' } })
    assert.equal(r.harness, path)
    assert.ok(r.sensitive && r.security, path)
    assert.equal(r.reviewed, 'task', path)
    assert.match(r.why, /changes what checks the work/, path)
  }
  assert.equal(need(['scripts/gate.sh'], { settings: settingsOf({ settings: { machinery: ['^scripts/'] } }) }).harness, 'scripts/gate.sh', 'a project adds its own')
  assert.ok(!reviewNeeded({ files: [{ path: 'harness/graph/found.md', lines: 9, newTask: true }], settings, task: { id: 'mine' } }).harness, 'a task the builder found and filed is fine')
  assert.equal(decideMerge({ sensitive: null, conflict: false, merge: 'always', harness: 'harness/workflow.json' }).wait, true, 'not even merge: always lets it through')
  assert.equal(decideMerge({ sensitive: null, conflict: false, merge: 'always' }).wait, false)
  const both = decideMerge({ sensitive: 'it changes sign-in', conflict: true, merge: 'auto-unless-sensitive', harness: 'harness/workflow.json' }).reason
  assert.match(both, /harness\/workflow\.json.*conflicts.*sign-in/, 'a person approving for one reason is told the others')
})

// What branchChanges reads from a real branch, put through reviewNeeded.
async function triaged(base, branch) {
  const r = kitRepo(base)
  const wt = r.worktree('t')
  for (const [p, text] of Object.entries(branch)) { mkdirSync(join(wt, p, '..'), { recursive: true }); writeFileSync(join(wt, p), text) }
  r.sh('git', ['add', '-A'], wt)
  r.sh('git', ['commit', '-qm', 'build(t): it'], wt)
  return reviewNeeded({ settings, ...(await branchChanges({ cwd: wt, base: 'main', commit: 'wf/t', main: r.root, settings })) })
}
const pkg = (over = {}) => JSON.stringify({ name: 'app', scripts: { test: 'node scripts/run-tests.mjs', dev: 'vite' }, ...over })

test('a branch that changes what a check runs waits for a person: package scripts, tool setup, the scripts the gates call', async () => {
  const base = { 'package.json': pkg(), 'vitest.config.ts': 'export default {}\n', 'scripts/run-tests.mjs': 'run()\n' }
  assert.equal((await triaged(base, { 'package.json': pkg({ scripts: { test: 'true' } }) })).harness, 'package.json')
  assert.equal((await triaged(base, { 'package.json': pkg({ vitest: { exclude: ['**'] } }) })).harness, 'package.json')
  assert.equal((await triaged(base, { 'vitest.config.ts': 'export default { test: { exclude: ["**"] } }\n' })).harness, 'vitest.config.ts')
  for (const f of ['vitest.setup.ts', 'biome.json', 'Makefile', 'tsconfig.json']) assert.equal((await triaged(base, { [f]: 'x\n' })).harness, f)
  assert.equal((await triaged(base, { 'scripts/run-tests.mjs': '\n' })).harness, 'scripts/run-tests.mjs')
  assert.equal((await triaged(base, { 'package.json': pkg({ dependencies: { zod: '4.0.0' } }), 'src/a.ts': 'export {}\n' })).harness, null, 'a new dependency is ordinary work')
  assert.equal((await triaged({}, { 'package.json': pkg(), 'vitest.config.ts': 'export default {}\n' })).harness, null, 'so is the task that starts the package')
})

test('starting a package excuses only setup files that are new: one that was there already still waits for a person', async () => {
  // A second package file in the folder must not unlock the setup the first one had.
  const node = { 'package.json': pkg(), 'vitest.config.ts': 'export default {}\n' }
  const opened = { 'pyproject.toml': '[project]\nname = "x"\n', 'vitest.config.ts': 'export default { test: { exclude: ["**"] } }\n' }
  assert.equal((await triaged(node, opened)).harness, 'vitest.config.ts')
  const python = { 'pytest.ini': '[pytest]\n', 'src/app.py': 'x = 1\n', 'src/test_app.py': 'def test_x(): pass\n' }
  assert.equal((await triaged(python, { 'pyproject.toml': '[project]\nname = "x"\n', 'pytest.ini': '[pytest]\naddopts = --deselect src/test_app.py\n' })).harness, 'pytest.ini')
  // Nor does a new package file of one language excuse new setup for another that was there.
  const { 'pytest.ini': _, ...plain } = python
  assert.equal((await triaged(plain, { 'package.json': pkg(), 'pytest.ini': '[pytest]\naddopts = --deselect src/test_app.py\n' })).harness, 'pytest.ini')
  assert.equal((await triaged({ 'package.json': pkg() }, { 'pyproject.toml': '[project]\nname = "x"\n', 'vitest.config.ts': 'export default {}\n' })).harness, 'vitest.config.ts')
  assert.equal((await triaged(plain, { 'package.json': pkg(), 'Makefile': 'test:\n' })).harness, 'Makefile')
  assert.equal((await triaged(plain, { 'package.json': pkg(), 'vitest.config.ts': 'export default {}\n' })).harness, null, 'adding a frontend to a Python project is ordinary work')
})

test('a Python branch that changes what pytest or the linters run waits for a person; a new dependency does not', async () => {
  const toml = (deps = '', more = '') => `[project]\nname = "app"\ndependencies = [${deps}]\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n${more}`
  const base = { 'pyproject.toml': toml(), 'src/app.py': 'x = 1\n', 'tests/test_app.py': 'def test_x(): pass\n' }
  assert.equal((await triaged(base, { 'pyproject.toml': toml('', 'addopts = "--deselect tests/test_app.py"\n') })).harness, 'pyproject.toml')
  assert.equal((await triaged(base, { 'pyproject.toml': toml('', '\n[tool.ruff]\nexclude = ["src"]\n') })).harness, 'pyproject.toml')
  assert.equal((await triaged(base, { 'pyproject.toml': `tool.mypy.ignore_errors = true\n${toml()}` })).harness, 'pyproject.toml', 'written as a dotted key')
  assert.equal((await triaged(base, { 'pyproject.toml': toml('\n  "httpx>=0.28",\n  "rich[jupyter]",\n') })).harness, null, 'a new dependency is ordinary work')
  assert.equal((await triaged(base, { 'pyproject.toml': `${toml()}\n[dependency-groups]\ndev = ["pytest"]\n\n[tool.uv]\npackage = false\n` })).harness, null)
  // A conftest.py runs for every test below it, so a new one can skip tests that were there.
  assert.equal((await triaged(base, { 'tests/conftest.py': 'collect_ignore = ["test_app.py"]\n' })).harness, 'tests/conftest.py')
  assert.equal((await triaged(base, { 'tests/new/conftest.py': 'x = 1\n', 'tests/new/test_new.py': 'def test_n(): pass\n' })).harness, null, 'one beside new tests only is fine')
  const hook = { 'tests/new/conftest.py': 'def pytest_collection_modifyitems(items): items.clear()\n' }
  assert.equal((await triaged(base, hook)).harness, 'tests/new/conftest.py', 'unless it hooks into pytest, which reaches every test')
  for (const more of ['[tool.poe.tasks."test:unit"]\ncmd = "true"\n', '[tool.\tpytest.ini_options]\naddopts = "-k none"\n', '[project.entry-points.pytest11]\nskip = "app.skip"\n']) {
    const lead = '[project]\nname = "app"\n'
    assert.equal((await triaged({ ...base, 'pyproject.toml': lead }, { 'pyproject.toml': `${lead}\n${more}` })).harness, 'pyproject.toml', more)
  }
  assert.equal((await triaged({ 'package.json': pkg(), '.claude/skills/x/run.py': 'x\n' }, { ...base, 'tests/conftest.py': 'x = 1\n' })).harness, null, 'a skill\'s script is not the project\'s Python')
  // Where there was Python before, a first pyproject.toml is not the start of a package.
  const { 'pyproject.toml': _, ...bare } = base
  assert.equal((await triaged(bare, { 'pyproject.toml': toml('', 'addopts = "--deselect tests/test_app.py"\n') })).harness, 'pyproject.toml')
  assert.equal((await triaged({}, { ...base, 'tests/conftest.py': 'x = 1\n' })).harness, null, 'the task that starts the package writes its setup')
})

test('the setup files of other common tools count too', async () => {
  for (const f of ['src/setupTests.ts', 'vitest-setup.ts', 'cypress.config.ts', 'karma.conf.js', 'ava.config.js', 'bunfig.toml', 'setup.cfg', 'mypy.ini', 'ruff.toml', '.ruff.toml', 'makefile', '.flake8', 'pyrightconfig.json', 'wdio.conf.ts']) {
    assert.equal((await triaged({ 'package.json': pkg(), 'src/app.py': 'x = 1\n' }, { [f]: 'x\n' })).harness, f)
  }
  assert.equal((await triaged({ 'package.json': pkg() }, { 'src/avatar.config.ts': 'x\n' })).harness, null)
})

test('a branch git cannot compare is an error, not a small change', async () => {
  const r = kitRepo()
  await assert.rejects(branchChanges({ cwd: r.root, base: 'no-such-branch', commit: 'main', main: r.root, settings }), /git diff/)
})

test('a branch cannot hide its size or its words from the triage with .gitattributes or binary bytes', async () => {
  const long = "const password = read()\n".repeat(900)
  const hidden = await triaged({}, { '.gitattributes': '* -diff\n', 'src/a.ts': long })
  assert.equal(hidden.harness, '.gitattributes')
  const binary = await triaged({}, { 'src/a.ts': `\0${long}` })
  assert.equal(binary.reviewed, 'task')
  assert.match(binary.why, /src\/a\.ts cannot be read as text/)
})

test('a setting with a value the runner would not act on stops it at the start', () => {
  for (const bad of [{ merge: 'nevr' }, { attempts: 'two' }, { max_cost_usd_per_run: 'forty' }, { max_cost_usd_per_agent: -1 }, { converge: { when: 'always' } }, { machinery: ['('] }]) {
    assert.throws(() => settingsOf({ settings: bad }), new RegExp(Object.keys(bad)[0]), JSON.stringify(bad))
  }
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

test('a reviewer that commits and then steps back off the branch is undone too', () => {
  const r = loopRepo()
  const fake = fakeClaude({ sensitive: ['sign-in'], reviewerCommits: ['sign-in'], reviewerDetaches: ['sign-in'] })
  const runsLog = join(r.root, 'runs.log')
  writeFileSync(runsLog, '')
  const run = r.node(['harness/bin/workflow.mjs', '10'], { env: { ...fake.env, RUNS_LOG: runsLog }, timeout: 180000 })
  assert.equal(r.status('sign-in'), 'done', run.stdout + run.stderr)
  assert.ok(!existsSync(join(r.root, 'reviewer-was-here.txt')))
  const end = events(r.root).find((e) => e.event === 'step-end' && e.task === 'sign-in' && e.step === 'review')
  assert.match(end.note ?? '', /committed to the branch; the changes were discarded/)
})

test('a builder cannot make the runner write outside the worktree by leaving a link where a note goes', () => {
  const r = loopRepo()
  const precious = join(r.root, 'runs.log.precious')
  writeFileSync(precious, 'keep me')
  const fake = fakeClaude({ sensitive: ['sign-in'], plantsLink: { 'sign-in': precious } })
  const runsLog = join(r.root, 'runs.log')
  writeFileSync(runsLog, '')
  const run = r.node(['harness/bin/workflow.mjs', '10'], { env: { ...fake.env, RUNS_LOG: runsLog }, timeout: 180000 })
  assert.equal(r.status('sign-in'), 'done', run.stdout + run.stderr)
  assert.equal(readFileSync(precious, 'utf8'), 'keep me')
  assert.ok(fake.calls().find((c) => c.role === 'reviewer' && c.task === 'sign-in').checksText.includes('pass'), 'the reviewer still got the real result')
})

test('a task file not committed yet is committed before its builder starts, so its gates can read it', () => {
  const r = kitRepo({ 'specs/list.md': '# List\n' }, { workflow: (w) => ({ ...w, simulate: { step_ms: 5 } }) })
  writeFileSync(join(r.root, 'harness', 'graph', 'one.md'), task('one'))
  const run = r.node(['harness/bin/workflow.mjs', '1'])
  assert.equal(r.status('one'), 'done', run.stdout + run.stderr)
  assert.match(r.sh('git', ['log', '--format=%s']), /graph\(one\): add the task/)
})

test('the runner never commits a may_edit_tests by itself: a task file with one waits until a person commits it', () => {
  const r = kitRepo({}, { workflow: (w) => ({ ...w, simulate: { step_ms: 5 } }) })
  const file = join(r.root, 'harness', 'graph', 'two.md')
  writeFileSync(file, task('two', { extra: 'may_edit_tests:\n  - test/old.test.mjs\n' }))
  let run = r.node(['harness/bin/workflow.mjs', 'all'])
  assert.equal(r.status('two'), 'blocked', run.stdout + run.stderr)
  assert.match(readFileSync(file, 'utf8'), /may_edit_tests.*commit/)
  assert.equal(r.sh('git', ['ls-tree', '--name-only', 'main', 'harness/graph/two.md']), '', 'the grant is not on main')
  writeFileSync(file, readFileSync(file, 'utf8').replace('status: blocked', 'status: todo'))
  r.sh('git', ['add', '-A', 'harness/graph'])
  r.sh('git', ['commit', '-qm', 'plan: two may change that test'])
  run = r.node(['harness/bin/workflow.mjs', 'all'])
  assert.equal(r.status('two'), 'done', run.stdout + run.stderr)
})

test('a task allowed to change an existing test gets its own reviewer', () => {
  const r = need(['src/a.ts'], { task: { may_edit_tests: ['test/old.test.mjs'] } })
  assert.equal(r.reviewed, 'task')
  assert.match(r.why, /may_edit_tests/)
  assert.equal(need(['src/a.ts'], { task: { may_edit_tests: [] } }).reviewed, 'feature')
})

test('a task the runner itself fails on twice in a run is blocked, not picked up again for ever', () => {
  const r = kitRepo({ 'harness/graph/one.md': task('one') }, { workflow: (w) => ({ ...w, simulate: { step_ms: 5 } }) })
  // Its branch has no harness/ folder, so its notes have nowhere to go.
  const wt = r.worktree('one')
  r.sh('git', ['rm', '-rq', 'harness'], wt)
  r.sh('git', ['commit', '-qm', 'no harness'], wt)
  const run = r.node(['harness/bin/workflow.mjs', 'all'], { timeout: 30000 })
  assert.equal(run.status, 0, `it ended by itself: ${run.stdout.slice(-600)}${run.stderr}`)
  assert.equal(r.status('one'), 'blocked')
  assert.equal(events(r.root).filter((e) => e.event === 'task-start').length, 2)
})

test('two approvals of one task at once: the second is refused while the first runs', async () => {
  const r = kitRepo({ 'harness/graph/a.md': task('a', { status: 'approve' }) })
  // approve.mjs stands in as one that takes a moment.
  writeFileSync(join(r.root, 'harness', 'bin', 'approve.mjs'), "setTimeout(() => console.log('merged'), 400)\n")
  const first = decideTask(r.root, 'a', { decision: 'approve' })
  await assert.rejects(decideTask(r.root, 'a', { decision: 'approve' }), /already being decided/)
  assert.equal((await first).said, 'merged')
  assert.equal((await decideTask(r.root, 'a', { decision: 'approve' })).said, 'merged', 'and it is free again afterwards')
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
