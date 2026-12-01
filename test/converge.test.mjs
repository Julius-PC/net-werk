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
import { specOf, featureKey, featuresToCheck, parseConvergence, gapTasks } from '../kit/harness/bin/converge.mjs'

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..', 'kit')
const t = (id, status, spec = 'specs/a.md', phase = 'core') => ({ id, status, spec, phase, title: `Do ${id}`, acceptance: ['it works as described'] })

/* ---------- pure parts --------------------------------------------------------------- */

test('a feature is the spec file, without its anchor; tasks without a spec belong to none', () => {
  assert.equal(specOf({ spec: 'specs/a.md#empty-state' }), 'specs/a.md')
  assert.equal(specOf({}), null)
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
  for (const [id, status] of [['one', 'done'], ['two', 'done'], ['other', 'todo']]) {
    writeFileSync(join(root, 'harness', 'graph', `${id}.md`),
      `---\nid: ${id}\ntitle: Do the ${id} part\nphase: core\nstatus: ${status}\nowner: agent\nspec: ${id === 'other' ? 'specs/b.md' : 'specs/a.md'}\nacceptance:\n  - it works as described\n---\n\nBrief.\n`)
  }
  const w = JSON.parse(readFileSync(join(root, 'harness', 'workflow.json'), 'utf8'))
  w.settings.max_converge_rounds = maxRounds
  w.simulate = { converge_gaps: gaps }
  writeFileSync(join(root, 'harness', 'workflow.json'), JSON.stringify(w))
  sh('git', ['add', '-A'])
  sh('git', ['commit', '-qm', 'start'])
  const converge = (...args) => spawnSync('node', ['harness/bin/converge.mjs', '--simulate', ...args], { cwd: root, encoding: 'utf8' })
  const summary = (r) => JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('CONVERGE ')).slice(9))
  const setDone = (id) => spawnSync('node', ['harness/bin/graph.mjs', 'set', id, 'done'], { cwd: root, encoding: 'utf8' })
  return { root, sh, converge, summary, setDone }
}

test('a finished feature that matches its spec is recorded once and not checked again', () => {
  const p = project()
  const first = p.converge()
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(p.summary(first).converged, ['specs/a.md'])
  assert.equal(JSON.parse(readFileSync(join(p.root, 'harness', 'converge.json'), 'utf8'))['specs/a.md'].converged, true)
  assert.match(p.sh('git', ['log', '-1', '--format=%s']), /^converge\(a\): converged/)
  assert.equal(p.summary(p.converge()).checked, 0, 'same state: nothing to check')
})

test('a gap becomes a valid task in a commit; once it is built the feature is checked again; rounds run out', () => {
  const p = project({ gaps: ['specs/a.md'], maxRounds: 2 })
  const first = p.summary(p.converge())
  assert.equal(first.created, 1)
  assert.ok(existsSync(join(p.root, 'harness', 'graph', 'empty-state.md')))
  assert.equal(spawnSync('node', ['harness/bin/graph.mjs', 'validate'], { cwd: p.root }).status, 0, 'the new task passes the schema')
  assert.match(p.sh('git', ['log', '-1', '--format=%s']), /converge\(a\): 1 gap task/)
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '', 'everything is committed')
  assert.equal(p.summary(p.converge()).checked, 0, 'not checked while the gap task is still todo')

  p.setDone('empty-state')
  const second = p.summary(p.converge())
  assert.equal(second.created, 1, 'checked again after the gap was built')
  p.setDone('empty-state-2')
  const third = p.summary(p.converge())
  assert.deepEqual(third.stuck, ['specs/a.md'], 'after max_converge_rounds it waits for a person')
  assert.equal(third.created, 0)
})

test('the workflow runner converges at the end of a run and builds the gap tasks in the same run', () => {
  const p = project({ gaps: ['specs/a.md'], maxRounds: 1 })
  writeFileSync(join(p.root, '.gitignore'), 'harness/.loop.log\nharness/runs/\nharness/.worktrees/\n')
  p.sh('git', ['add', '-A'])
  p.sh('git', ['commit', '-qm', 'ignore run files'])
  const w = JSON.parse(readFileSync(join(p.root, 'harness', 'workflow.json'), 'utf8'))
  w.simulate.step_ms = 10
  writeFileSync(join(p.root, 'harness', 'workflow.json'), JSON.stringify(w))
  p.sh('git', ['commit', '-qam', 'fast'])
  const run = spawnSync('node', ['harness/bin/workflow.mjs', 'all'], { cwd: p.root, encoding: 'utf8', timeout: 90000 })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /converge: checking finished features/)
  const status = (id) => readFileSync(join(p.root, 'harness', 'graph', `${id}.md`), 'utf8').match(/^status: (\S+)/m)[1]
  assert.equal(status('other'), 'done')
  assert.equal(status('empty-state'), 'done', 'the gap task was built in the same run')
  assert.match(run.stdout, /did not converge after 1 rounds/)
  assert.equal(p.sh('git', ['status', '--porcelain']).trim(), '')
})
