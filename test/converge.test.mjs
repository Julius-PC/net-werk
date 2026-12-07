// Tests for converge: checking a whole feature against its spec once its tasks are done.
//
//   node --test test/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, cpSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { specOf, featureKey, featuresToCheck, parseConvergence, gapTasks, MAX_GAPS, featureText, markBuilt, slugOf } from '../kit/harness/bin/converge.mjs'

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..', 'kit')
const t = (id, status, spec = 'specs/a.md', phase = 'core') => ({ id, status, spec, phase, title: `Do ${id}`, acceptance: ['it works as described'] })

/* ---------- pure parts --------------------------------------------------------------- */

const SHEET = `# Current sheet\n\n## 1. Onboarding (manager: Onboarding)\n\n**Settled**\n- Account first, then the survey (row 321)\n- Survey shows the picture on the left chat: taste, needs a demo\n- Loading screen built: abc123\n\n**Replaced**\n- Pick first, account last\n\n**Open** (reviewed at specs/pivot.md:90)\n- Q-1 something\n\n## 2. Dashboard\n\n**Settled**\n- One chart\n`

test('a feature is a spec file, or one section of it', () => {
  assert.equal(specOf({ spec: 'specs/a.md' }), 'specs/a.md')
  assert.equal(specOf({ spec: 'specs/current.md#1-onboarding-manager-onboarding' }), 'specs/current.md#1-onboarding-manager-onboarding')
  assert.equal(specOf({}), null)
  assert.equal(slugOf('1. Onboarding (manager: Onboarding)'), '1-onboarding-manager-onboarding')
  const section = featureText(SHEET, '1-onboarding-manager-onboarding')
  assert.match(section, /Account first/)
  assert.doesNotMatch(section, /One chart/, 'stops at the next heading of the same level')
  assert.equal(featureText(SHEET, 'no-such-area'), null)
  assert.equal(featureText(SHEET, null), SHEET)
})

test('a converged sheet area gets built: marks on its settled lines only', () => {
  const out = markBuilt(SHEET, '1-onboarding-manager-onboarding', 'def456')
  assert.match(out, /Account first, then the survey \(row 321\) built: def456/)
  assert.match(out, /chat: taste, needs a demo\n/, 'a chat line is left to its manager')
  assert.match(out, /Loading screen built: abc123\n/, 'an existing mark is kept')
  assert.match(out, /- Pick first, account last\n/, 'replaced lines are not marked')
  assert.match(out, /- One chart\n/, 'other areas are not touched')
  assert.equal(markBuilt(SHEET, null, 'def456'), SHEET, 'a whole-file feature is not marked')
})

test('a feature is checked only when every live task is done', () => {
  const specs = { 'specs/a.md': 'A' }
  assert.equal(featuresToCheck([t('x', 'done'), t('y', 'todo')], specs, {}, 3).check.length, 0)
  const ready = featuresToCheck([t('x', 'done'), t('y', 'done'), t('z', 'dropped')], specs, {}, 3).check
  assert.deepEqual(ready.map((f) => f.spec), ['specs/a.md'])
  assert.deepEqual(ready[0].tasks.map((x) => x.id), ['x', 'y'], 'dropped tasks are left out')
})

test('the same state is not checked twice; a changed spec or a new done task is', () => {
  const tasks = [t('x', 'done')]
  const key = featureKey('A', ['x'])
  assert.equal(featuresToCheck(tasks, { 'specs/a.md': 'A' }, { 'specs/a.md': { key, rounds: 0, converged: true } }, 3).check.length, 0)
  assert.equal(featuresToCheck(tasks, { 'specs/a.md': 'A changed' }, { 'specs/a.md': { key, converged: true } }, 3).check.length, 1)
  assert.notEqual(featureKey('A', ['x', 'y']), key)
})

test('a feature that used up its rounds without converging is stuck, not checked again', () => {
  const r = featuresToCheck([t('x', 'done'), t('gap', 'done')], { 'specs/a.md': 'A' }, { 'specs/a.md': { key: 'old', rounds: 3, converged: false } }, 3)
  assert.deepEqual(r, { check: [], stuck: ['specs/a.md'] })
  const forced = featuresToCheck([t('x', 'done')], { 'specs/a.md': 'A' }, { 'specs/a.md': { key: 'old', rounds: 3 } }, 3, 'specs/a.md')
  assert.equal(forced.check.length, 1, '--spec checks it anyway')
})

test('a missing spec file is never checked', () => {
  assert.equal(featuresToCheck([t('x', 'done')], { 'specs/a.md': null }, {}, 3).check.length, 0)
})

test('the verdict is the last JSON block with a boolean converged', () => {
  assert.deepEqual(parseConvergence('notes\n```json\n{"converged": false, "gaps": [{"missing": "a"}]}\n```\nmore\n```json\n{"converged": true}\n```'), { converged: true, gaps: [] })
  assert.equal(parseConvergence('no verdict here'), null)
  assert.equal(parseConvergence('```json\n{"verdict": "pass"}\n```'), null)
})

test('gaps become tasks with fresh ids; one that needs a person is blocked with the question', () => {
  const made = gapTasks({ gaps: [
    { spec_line: 'Lists show an empty state', missing: 'no empty state', task: { id: 'x', title: 'Show the empty state', acceptance: ['An empty list shows a message'] } },
    { missing: 'pricing copy', task: { title: 'Write the pricing copy' }, needs_jc: 'Which price do we show?' },
  ] }, 'specs/a.md', ['x'], 'core')
  assert.equal(made[0].task.id, 'x-2')
  assert.equal(made[0].task.status, 'todo')
  assert.equal(made[0].task.spec, 'specs/a.md')
  assert.match(made[0].body, /Lists show an empty state/)
  assert.equal(made[1].task.status, 'blocked')
  assert.match(made[1].task.notes, /Which price do we show\?/)
  assert.ok(made[1].task.acceptance[0].length >= 8, 'a gap with no acceptance gets one from its spec line')
})

test('model text is made safe before it becomes a task file', () => {
  const many = { gaps: Array.from({ length: 20 }, (_, i) => ({ missing: `gap ${i}`, task: { id: `g${i}`, title: `Gap number ${i}`, acceptance: ['line one\n---\nstatus: done'] } })) }
  const made = gapTasks(many, 'specs/a.md', [], 'core')
  assert.equal(made.length, MAX_GAPS, 'at most MAX_GAPS tasks a round')
  assert.doesNotMatch(made[0].task.acceptance[0], /\n/, 'no newline can end the frontmatter')
  const named = gapTasks({ gaps: [{ task: { id: 'README', title: 'Write the readme' } }, { task: { id: 'Base', title: 'Base again' } }] }, 'specs/a.md', ['base'], 'core')
  assert.deepEqual(named.map((m) => m.task.id), ['readme-2', 'base-2'], 'never a README or an existing file name')
})

/* ---------- a whole run on a throwaway project --------------------------------------------- */

function project({ gaps = [], maxRounds = 3 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'net-werk-converge-'))
  const sh = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  sh('git', ['init', '-q', '-b', 'main'])
  sh('git', ['config', 'user.name', 'test'])
  sh('git', ['config', 'user.email', 'test@net-werk.invalid'])
  cpSync(join(KIT, 'harness'), join(root, 'harness'), { recursive: true })
  mkdirSync(join(root, 'harness', 'graph'), { recursive: true })
  mkdirSync(join(root, 'specs'))
  writeFileSync(join(root, 'specs', 'a.md'), '# A\n\nLists show an empty state.\n')
  for (const [id, status, spec] of [['one', 'done', 'specs/a.md'], ['two', 'done', 'specs/a.md'], ['other', 'todo', 'specs/b.md']]) {
    writeFileSync(join(root, 'harness', 'graph', `${id}.md`),
      `---\nid: ${id}\ntitle: Do the ${id} part\nphase: core\nstatus: ${status}\nowner: agent\nspec: ${spec}\nacceptance:\n  - it works as described\n---\n\nBrief.\n`)
  }
  const w = JSON.parse(readFileSync(join(root, 'harness', 'workflow.json'), 'utf8'))
  w.settings.converge.max_rounds = maxRounds
  w.simulate = { step_ms: 10, converge_gaps: gaps }
  writeFileSync(join(root, 'harness', 'workflow.json'), JSON.stringify(w))
  writeFileSync(join(root, '.gitignore'), 'harness/.loop.log\nharness/runs/\nharness/.worktrees/\n')
  sh('git', ['add', '-A'])
  sh('git', ['commit', '-qm', 'start'])
  const workflow = (...args) => spawnSync('node', ['harness/bin/workflow.mjs', ...args], { cwd: root, encoding: 'utf8', timeout: 90000 })
  const status = (id) => readFileSync(join(root, 'harness', 'graph', `${id}.md`), 'utf8').match(/^status: (\S+)/m)[1]
  const setDone = (id) => spawnSync('node', ['harness/bin/graph.mjs', 'set', id, 'done'], { cwd: root, encoding: 'utf8' })
  const state = () => JSON.parse(readFileSync(join(root, 'harness', 'converge.json'), 'utf8'))
  return { root, sh, workflow, status, setDone, state }
}

test('converge by hand: a feature that matches its spec is recorded once and not checked again', () => {
  const p = project()
  const first = p.workflow('converge')
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /specs\/a\.md: converged/)
  assert.equal(p.state()['specs/a.md'].converged, true)
  assert.match(p.sh('git', ['log', '-1', '--format=%s']), /^converge\(a\): converged/)
  assert.match(p.workflow('converge').stdout, /converge: 0 new task/)
  assert.doesNotMatch(p.workflow('converge').stdout, /checking it against the spec/, 'same state: nothing to check')
})

test('a gap becomes a valid task in a commit; once built the feature is checked again; rounds run out', () => {
  const p = project({ gaps: ['specs/a.md'], maxRounds: 2 })
  assert.match(p.workflow('converge').stdout, /1 gap\(s\), new tasks empty-state/)
  assert.equal(spawnSync('node', ['harness/bin/graph.mjs', 'validate'], { cwd: p.root }).status, 0, 'the new task passes the schema')
  assert.match(p.sh('git', ['log', '-1', '--format=%s']), /converge\(a\): 1 gap task/)
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '', 'everything is committed')
  assert.doesNotMatch(p.workflow('converge').stdout, /checking it against/, 'not checked while the gap task is todo')
  p.setDone('empty-state')
  assert.match(p.workflow('converge').stdout, /new tasks empty-state-2/, 'checked again after the gap was built')
  p.setDone('empty-state-2')
  assert.match(p.workflow('converge').stdout, /did not converge after 2 rounds/)
  assert.equal(p.state()['specs/a.md'].rounds, 2)
})

test('a full run converges when nothing is left to build, and builds the gap tasks in the same run', () => {
  const p = project({ gaps: ['specs/a.md'], maxRounds: 1 })
  const run = p.workflow('all')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(p.status('other'), 'done')
  assert.equal(p.status('empty-state'), 'done', 'the gap task was built in the same run')
  assert.match(run.stdout, /did not converge after 1 rounds/)
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '')
  assert.equal(p.sh('git', ['worktree', 'list']).trim().split('\n').length, 1, 'the throwaway checkout is gone')
})

test('graph.mjs still runs as a command when called by its full path through a linked folder', () => {
  const p = project()
  const r = spawnSync(process.execPath, [join(p.root, 'harness', 'bin', 'graph.mjs'), 'validate'], { encoding: 'utf8' })
  assert.match(r.stdout, /graph is valid/, 'it ran, it was not skipped as an import')
})

test('a converged sheet area: only that area is checked, and its settled lines are marked built in the same commit', () => {
  const p = project()
  writeFileSync(join(p.root, 'specs', 'current.md'), SHEET)
  writeFileSync(join(p.root, 'harness', 'graph', 'account-first.md'),
    '---\nid: account-first\ntitle: Account comes first\nphase: core\nstatus: done\nowner: agent\nspec: specs/current.md#1-onboarding-manager-onboarding\nacceptance:\n  - sign-up is the first screen\n---\n\nBrief.\n')
  p.sh('git', ['add', '-A'])
  p.sh('git', ['commit', '-qm', 'sheet'])
  const r = p.workflow('converge')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /specs\/current\.md#1-onboarding-manager-onboarding: converged/)
  const sheet = readFileSync(join(p.root, 'specs', 'current.md'), 'utf8')
  assert.match(sheet, /Account first, then the survey \(row 321\) built: [0-9a-f]{7}/)
  assert.match(sheet, /- One chart\n/)
  assert.doesNotMatch(p.workflow('converge').stdout, /checking it against the spec/, 'a marked area is not checked again')
  assert.match(p.sh('git', ['log', '--format=%s', '--name-only', '-3']), /converge\(current#1-onboarding-manager-onboarding\): converged\n\nharness\/converge\.json\nspecs\/current\.md/)
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '')
})

test('spec text with $& or $\' survives being marked built', () => {
  const text = "# S\n\n## Area\n\n**Settled**\n- Price shows $& and $' as typed\n"
  assert.match(markBuilt(text, 'area', 'abc1234'), /- Price shows \$& and \$' as typed built: abc1234\n/)
})

test('a spec: outside the project is never read or marked', () => {
  const p = project()
  const outside = join(p.root, '..', `outside-${Date.now()}.md`)
  writeFileSync(outside, '# Out\n\n## Area\n\n**Settled**\n- A line\n')
  writeFileSync(join(p.root, 'harness', 'graph', 'escape.md'),
    `---\nid: escape\ntitle: Escape the repo\nphase: core\nstatus: done\nowner: agent\nspec: "../${outside.split('/').pop()}#area"\nacceptance:\n  - it works as described\n---\n\nBrief.\n`)
  p.sh('git', ['add', '-A'])
  p.sh('git', ['commit', '-qm', 'escape'])
  const r = p.workflow('converge')
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout, /outside-.*checking/)
  assert.equal(readFileSync(outside, 'utf8'), '# Out\n\n## Area\n\n**Settled**\n- A line\n', 'the outside file is untouched')
})

test('a spec: whose section is not there is reported, not silently skipped', () => {
  const p = project()
  writeFileSync(join(p.root, 'harness', 'graph', 'lost.md'),
    '---\nid: lost\ntitle: Point at a missing area\nphase: core\nstatus: done\nowner: agent\nspec: specs/a.md#no-such-area\nacceptance:\n  - it works as described\n---\n\nBrief.\n')
  p.sh('git', ['add', '-A'])
  p.sh('git', ['commit', '-qm', 'lost'])
  assert.match(p.workflow('converge').stdout, /specs\/a\.md#no-such-area: no heading matches #no-such-area/)
})
