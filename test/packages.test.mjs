// Rule 5, from a project's harness into the kit: one package install shared by every task's copy
// of the code, and packages reinstalled (here: relinked to the install for the new lockfile) when a
// merge changes the lockfile. A stand-in install command logs each install, so the counts are exact.
//
//   node --test test/packages.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { kitRepo, write, env } from './kit-repo.mjs'
import { linkPackages, prunePackages, storeIsGood } from '../kit/harness/bin/packages.mjs'

const lock = (v) => JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { 'node_modules/dep': { version: v } } }, null, 2) + '\n'

// A stand-in for npm ci: node_modules/dep at the locked version, and npm's own record of the install.
const INSTALL = `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
const v = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages['node_modules/dep'].version
if (process.env.FAIL_INSTALL && !process.cwd().includes('.worktrees')) process.exit(1)
appendFileSync(process.env.INSTALL_LOG, process.cwd() + '\\n')
mkdirSync('node_modules/dep', { recursive: true })
writeFileSync('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: v, type: 'module', main: 'index.js' }))
writeFileSync('node_modules/dep/index.js', 'export default ' + JSON.stringify(v) + '\\n')
writeFileSync('node_modules/.package-lock.json', readFileSync('package-lock.json'))
`

function repo() {
  const r = kitRepo({ 'package.json': '{"name": "app", "type": "module"}\n', 'package-lock.json': lock('1.0.0') })
  const tool = join(r.root, '..', `${r.root.split('/').pop()}-install.mjs`)
  writeFileSync(tool, INSTALL)
  const log = join(r.root, '..', `${r.root.split('/').pop()}-installs.log`)
  writeFileSync(log, '')
  process.env.INSTALL_LOG = log
  const settings = { packages: { dirs: ['.'], install: `node ${tool}` } }
  const link = (wt, extra = {}) => linkPackages(wt, { main: r.root, settings: { ...settings, ...extra }, say: () => {} })
  const installs = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
  const dep = (wt) => spawnSync(process.execPath, ['--input-type=module', '-e', "import d from 'dep'; console.log(d)"], { cwd: wt, encoding: 'utf8' }).stdout.trim()
  return { ...r, link, installs, dep, settings }
}

test('task worktrees with the same lockfile share one install, linked, never copied', async () => {
  const r = repo()
  const a = r.worktree('a')
  const b = r.worktree('b')
  await r.link(a)
  await r.link(b)
  assert.equal(r.installs().length, 1, 'installed once for both')
  assert.ok(lstatSync(join(a, 'node_modules')).isSymbolicLink())
  assert.equal(realpathSync(join(a, 'node_modules')), realpathSync(join(b, 'node_modules')))
  assert.equal(r.dep(a), '1.0.0', 'code in the worktree finds its packages through the link')
  assert.equal(r.sh('git', ['status', '--porcelain'], a).trim(), '', 'the link is not an untracked file')
  await r.link(a)
  assert.equal(r.installs().length, 1, 'linking again changes nothing')
})

test('a merge that changes the lockfile relinks the worktree to an install for the new lockfile', async () => {
  const r = repo()
  const a = r.worktree('a')
  await r.link(a)
  writeFileSync(join(r.root, 'package-lock.json'), lock('2.0.0'))
  r.sh('git', ['commit', '-qam', 'dep 2'])
  r.sh('git', ['merge', '-q', 'main'], a)
  await r.link(a)
  assert.equal(r.installs().length, 2)
  assert.equal(r.dep(a), '2.0.0', 'the gates now run on main\'s packages')
  const b = r.worktree('b')
  await r.link(b)
  assert.equal(r.installs().length, 2, 'the next worktree on the new lockfile reuses that install')
})

test('a shared install changed under its worktrees is not trusted: the next link installs a fresh one', async () => {
  const r = repo()
  const a = r.worktree('a')
  await r.link(a)
  appendFileSync(join(a, 'node_modules', '.package-lock.json'), ' ') // what an npm install in the worktree does
  assert.equal(storeIsGood(join(r.root, 'harness', '.packages', readdirSync(join(r.root, 'harness', '.packages'))[0])), false)
  await r.link(r.worktree('b'))
  assert.equal(r.installs().length, 2, 'installed again')
  assert.equal(r.dep(a), '1.0.0')
})

test('when the shared install fails, the worktree installs for itself and says so', async () => {
  const r = repo()
  const a = r.worktree('a')
  process.env.FAIL_INSTALL = '1'
  try {
    const said = await r.link(a)
    assert.match(said.join('\n'), /shared install failed.*installing in this worktree instead/)
    assert.ok(existsSync(join(a, 'node_modules', 'dep')) && !lstatSync(join(a, 'node_modules')).isSymbolicLink())
  } finally { delete process.env.FAIL_INSTALL }
})

test('the batch run installs its own packages: a package file changed inside the shared install is not what it tests with', async () => {
  const r = repo()
  const a = r.worktree('a')
  await r.link(a)
  // A builder writes through the link into the shared install, leaving npm's record as it was.
  writeFileSync(join(a, 'node_modules', 'dep', 'index.js'), 'export default "tampered"\n')
  assert.equal(r.dep(a), 'tampered')
  const batch = r.worktree('batch-x')
  await linkPackages(batch, { main: r.root, settings: r.settings, own: true, say: () => {} })
  assert.ok(!lstatSync(join(batch, 'node_modules')).isSymbolicLink(), 'a folder of its own, not a link')
  assert.equal(r.dep(batch), '1.0.0', 'the packages the lockfile names')
})

test('installs no worktree uses are removed, but the newest is kept for the next task', async () => {
  const r = repo()
  const a = r.worktree('a')
  await r.link(a)
  writeFileSync(join(a, 'package-lock.json'), lock('3.0.0'))
  await r.link(a)
  const stores = () => readdirSync(join(r.root, 'harness', '.packages')).filter((n) => !n.endsWith('.lock'))
  assert.equal(stores().length, 2)
  assert.equal(prunePackages(r.root, [a]).length, 1, 'the 1.0.0 install, which nothing links, goes')
  assert.equal(stores().length, 1)
  assert.equal(r.dep(a), '3.0.0')
  assert.deepEqual(prunePackages(r.root, []), [], 'the newest stays even when nothing links it')
})

test('packages.mjs relinks a worktree after the builder changes the lockfile, and leaves the main checkout alone', () => {
  const r = repo()
  const a = r.worktree('a')
  const wf = JSON.parse(readFileSync(join(a, 'harness', 'workflow.json'), 'utf8'))
  wf.settings.packages = r.settings.packages
  writeFileSync(join(a, 'harness', 'workflow.json'), JSON.stringify(wf))
  const cli = (cwd) => spawnSync(process.execPath, ['harness/bin/packages.mjs'], { cwd, env: { ...env, INSTALL_LOG: process.env.INSTALL_LOG }, encoding: 'utf8' })
  let out = cli(a)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /linked to a new shared install/)
  writeFileSync(join(a, 'package-lock.json'), lock('4.0.0'))
  out = cli(a)
  assert.match(out.stdout, /linked to a new shared install/)
  assert.equal(r.dep(a), '4.0.0')
  out = cli(r.root)
  assert.match(out.stdout, /main checkout keeps its own node_modules/)
  assert.ok(!existsSync(join(r.root, 'node_modules')))
})

test('a project without packages links nothing', async () => {
  const r = kitRepo()
  const a = r.worktree('a')
  assert.deepEqual(await linkPackages(a, { main: r.root, settings: {}, say: () => {} }), [])
  write(join(a, 'x.txt'), 'x')
})
