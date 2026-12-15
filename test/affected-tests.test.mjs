// Rules 5 and 6: affected-test selection in the kit, without the two faults of the project
// harness it came from.
//
//   Fault 1: that harness's test put a stand-in over graph.mjs, and workflow.mjs imports
//   parseFrontmatter and serialize from it, so everything importing workflow.mjs broke. Here every
//   test runs the real harness/bin, and a test checks each module imports from a plain copy of it.
//   Fault 2: its share test measured one real checkout against a 10% limit and failed (median 75
//   of 569 test files), because names and folder scans linked tests to files they never import.
//   Here a file reaches a test only through imports, and the share is measured on a fixture whose
//   shape is known, so the limit tests the selector and not one repo's history.
//
//   node --test test/affected-tests.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { kitRepo, write, KIT } from './kit-repo.mjs'
import { buildGraph, selectTests, importsOf } from '../kit/harness/bin/affected-tests.mjs'
import { testsOf } from '../kit/harness/bin/settings.mjs'

// Each made-up test logs its own path when it runs, so which tests ran is read from the log.
const logged = (name, imports = '') => `${imports}\nimport { test } from 'node:test'\nimport { appendFileSync } from 'node:fs'\ntest(${JSON.stringify(name)}, () => { appendFileSync(process.env.RAN_LOG, ${JSON.stringify(name)} + '\\n') })\n`

//   src/a.mjs <- src/b.mjs <- test/b.test.mjs        test/a.test.mjs -> src/a.mjs
//   src/c.mjs <- test/c.test.mjs                     (unrelated to a)
//   src/d.mjs <- src/e.mjs (as '@/d.mjs', jsconfig paths) <- test/e.test.mjs
//   src/f.ts  <- src/g.mjs (as './f.js') ;  data/table.json read by test/c.test.mjs at run time only
const FILES = {
  'package.json': '{"name": "app", "type": "module"}\n',
  'jsconfig.json': '{ // paths, as an app sets them\n "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } }\n}\n',
  'src/a.mjs': 'export const a = 1\n',
  'src/b.mjs': "import { a } from './a.mjs'\nexport const b = a + 1\n",
  'src/c.mjs': 'export const c = 3\n',
  'src/d.mjs': 'export const d = 4\n',
  'src/e.mjs': "import { d } from '@/d.mjs'\nexport const e = d\n",
  'src/f.ts': 'export const f = 6\n',
  'src/g.mjs': "export { f } from './f.js'\n",
  'src/started.mjs': 'console.log(1)\n',
  'data/table.json': '[]\n',
  'test/a.test.mjs': logged('test/a.test.mjs', "import { a } from '../src/a.mjs'"),
  'test/b.test.mjs': logged('test/b.test.mjs', "import { b } from '../src/b.mjs'"),
  'test/c.test.mjs': logged('test/c.test.mjs', "import { c } from '../src/c.mjs'\nconst name = 'table'\nconst rows = `../data/${name}.json`"),
  // Node itself cannot resolve '@/', so the test loads e.mjs only when asked; the selector still sees it.
  'test/e.test.mjs': logged('test/e.test.mjs', "const e = () => import('../src/e.mjs')"),
  'test/g.test.mjs': logged('test/g.test.mjs', "const g = () => import('../src/g.mjs')"),
  'test/url.test.mjs': logged('test/url.test.mjs', "const script = new URL('../src/started.mjs', import.meta.url)"),
}
const ALL = Object.keys(FILES).filter((f) => f.endsWith('.test.mjs')).sort()

function project() {
  const r = kitRepo(FILES, { workflow: (w) => { w.settings.tests = { run: 'node --test', full: 'node --test' }; return w } })
  const log = join(r.root, '..', `${r.root.split('/').pop()}-ran.log`)
  /** Change files in a fresh task worktree (committed unless `commit` is false); then which tests verify ran. */
  const ran = (changes, { commit = true, gate = 'tests', args = [] } = {}) => {
    const wt = r.worktree(`t${Math.random().toString(36).slice(2, 8)}`)
    for (const [p, text] of Object.entries(changes)) text === null ? rmSync(join(wt, p)) : write(join(wt, p), text)
    if (commit) { r.sh('git', ['add', '-A'], wt); r.sh('git', ['commit', '-q', '--allow-empty', '-m', 'build(t): change'], wt) }
    writeFileSync(log, '')
    const out = r.node(['harness/bin/verify.mjs', gate, ...args], { cwd: wt, env: { RAN_LOG: log } })
    return { out, wt, tests: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).sort() }
  }
  return { ...r, ran }
}

test('fault 1 is gone: every kit module imports from a plain copy of harness/bin, with the real graph.mjs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-bin-copy-'))
  try {
    cpSync(join(KIT, 'harness'), join(dir, 'harness'), { recursive: true })
    const cli = new Set(['verify.mjs', 'approve.mjs', 'stream.mjs']) // run on import: started as commands instead
    for (const f of readdirSync(join(dir, 'harness', 'bin')).filter((x) => x.endsWith('.mjs') && !cli.has(x))) {
      await assert.doesNotReject(import(pathToFileURL(join(dir, 'harness', 'bin', f)).href), f)
    }
    const wf = await import(pathToFileURL(join(dir, 'harness', 'bin', 'workflow.mjs')).href)
    assert.equal(typeof wf.reviewNeeded, 'function')
    assert.ok(!FILES['harness/bin/graph.mjs'], 'the fixture puts no stand-in over a kit file')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a changed file runs its own tests and the tests that import it, directly or through other files, not unrelated ones', () => {
  const p = project()
  const { out, tests } = p.ran({ 'src/a.mjs': 'export const a = 2\n' })
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.deepEqual(tests, ['test/a.test.mjs', 'test/b.test.mjs'])
  assert.match(out.stdout, /2 affected test file\(s\); the full suite runs in the batch merge/)
})

test('imports through a jsconfig/tsconfig path alias, a .js name for a .ts file, import() and new URL count', () => {
  const p = project()
  assert.deepEqual(p.ran({ 'src/d.mjs': 'export const d = 5\n' }).tests, ['test/e.test.mjs'])
  assert.deepEqual(p.ran({ 'src/f.ts': 'export const f = 7\n' }).tests, ['test/g.test.mjs'])
  assert.deepEqual(p.ran({ 'src/started.mjs': 'console.log(2)\n' }).tests, ['test/url.test.mjs'])
})

test('a changed test file alone runs that test; uncommitted edits count', () => {
  const p = project()
  assert.deepEqual(p.ran({ 'test/c.test.mjs': FILES['test/c.test.mjs'] + '\n' }).tests, ['test/c.test.mjs'])
  assert.deepEqual(p.ran({ 'src/c.mjs': 'export const c = 4\n' }, { commit: false }).tests, ['test/c.test.mjs'])
})

test('when unsure it runs everything: packages, config, harness/bin, a file no test imports, a deleted file, no changes', () => {
  const p = project()
  for (const [what, change] of [
    ['package.json', { 'package.json': '{"name": "app", "type": "module", "version": "2.0.0"}\n' }],
    ['jsconfig.json', { 'jsconfig.json': '{}\n' }],
    ['harness/bin', { 'harness/bin/graph.mjs': readFileSync(join(KIT, 'harness', 'bin', 'graph.mjs'), 'utf8') + '\n// changed\n' }],
    ['a data file read by a name built at run time', { 'data/table.json': '[1]\n' }],
  ]) {
    const { out, tests } = p.ran(change)
    assert.deepEqual(tests, ALL, `${what}: ${out.stdout}`)
  }
  // A deleted file: the full suite runs, and the test that imported it fails there.
  const gone = p.ran({ 'src/b.mjs': null })
  assert.equal(gone.out.status, 1)
  assert.deepEqual(gone.tests, ALL.filter((t) => t !== 'test/b.test.mjs'))
  assert.deepEqual(p.ran({}).tests, ALL, 'no changes: the full suite, never an empty run')
  assert.deepEqual(p.ran({ 'harness/graph/new-task.md': '---\n---\n' }, { gate: 'tests' }).tests, ALL, 'a task file alone is no change: full')
})

test('--full, and the main checkout, always run the full suite', () => {
  const p = project()
  assert.deepEqual(p.ran({ 'src/a.mjs': 'export const a = 3\n' }, { args: ['--full'] }).tests, ALL)
  const log = join(p.root, '..', 'main-ran.log')
  writeFileSync(log, '')
  const out = p.node(['harness/bin/verify.mjs', 'tests'], { env: { RAN_LOG: log } })
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), ALL)
})

test('a test file name is never read by the shell', () => {
  const p = project()
  const name = 'test/$(touch pwned)`touch pwned2`.test.mjs'
  const { out, wt, tests } = p.ran({ [name]: logged(name, "import { a } from '../src/a.mjs'"), 'src/a.mjs': 'export const a = 5\n' })
  assert.deepEqual(tests, ['test/a.test.mjs', 'test/b.test.mjs', name].sort(), out.stdout + out.stderr)
  assert.ok(!existsSync(join(wt, 'pwned')) && !existsSync(join(wt, 'pwned2')), 'the name ran no command')
})

test('an affected run still fails when a selected test fails', () => {
  const p = project()
  const { out } = p.ran({ 'src/a.mjs': 'export const a = 2\n', 'test/a2.test.mjs': "import { a } from '../src/a.mjs'\nimport { test } from 'node:test'\ntest('a is 1', () => { if (a !== 1) throw new Error('a changed') })\n" })
  assert.equal(out.status, 1)
  assert.match(out.stderr, /✗ gate 'tests' failed/)
  assert.match(out.stderr, /a is 1/)
})

test('fault 2 is gone: on a fixture of known shape, a typical one-file change selects at most 10% of the tests, and nothing always runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-share-'))
  try {
    // 60 features, each a module with its own test, all on one shared helper. Each test also holds
    // fixture text that names other modules' files, which a name-matching selector would link.
    write(join(dir, 'src', 'shared.mjs'), 'export const one = 1\n')
    for (let i = 0; i < 60; i++) {
      write(join(dir, 'src', `m${i}.mjs`), `import { one } from './shared.mjs'\nexport const m${i} = one + ${i}\n`)
      write(join(dir, 'test', `m${i}.test.mjs`), `import { m${i} } from '../src/m${i}.mjs'\nconst fixture = 'see m${(i + 1) % 60}.mjs and m${(i + 2) % 60}.mjs'\n`)
    }
    const tests = testsOf({ tests: { run: 'node --test' } })
    const graph = buildGraph(dir, tests)
    assert.equal(graph.tests.length, 60)
    const counts = []
    for (let i = 0; i < 60; i++) counts.push(selectTests({ changed: [`src/m${i}.mjs`], graph, tests }).files.length)
    counts.push(selectTests({ changed: ['src/shared.mjs'], graph, tests }).files.length)
    counts.sort((x, y) => x - y)
    const median = counts[Math.floor(counts.length / 2)]
    assert.equal(median, 1, 'a feature module selects only its own test')
    assert.ok(median <= graph.tests.length * 0.1)
    assert.equal(counts.at(-1), 60, 'the shared helper selects every test that reaches it')
    assert.equal(counts[0], 1, 'no test runs for every change')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('imports are read from text for JavaScript and TypeScript alike', () => {
  const src = "import a from './a'\nimport { b,\n  c } from \"../b.js\"\nexport * from './x'\nimport './side.css'\nconst d = await import('./d.mjs')\nconst e = require('./e.cjs')\nimport type { T } from './types'\n"
  assert.deepEqual(importsOf(src).sort(), ['../b.js', './a', './d.mjs', './e.cjs', './side.css', './types', './x'])
})
