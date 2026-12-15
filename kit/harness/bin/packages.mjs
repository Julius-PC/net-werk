#!/usr/bin/env node
// One package install per lockfile, shared by every task's copy of the code. (From the net-werk kit.)
//
//   node harness/bin/packages.mjs        link this checkout's node_modules to the shared install
//                                        for its lockfile, installing it first if there is none
//
// Each task builds in its own git worktree, and a worktree has no node_modules. Installing in
// each one ran the same npm ci again and again: minutes each time, gigabytes of copies, and a
// storm of file events (on a 16 GB Mac the file watcher grew to 31 GB). Instead the runner keeps
// one install per lockfile in harness/.packages/<dir>-<hash>/ (gitignored) and links each
// worktree's node_modules to it. A worktree whose lockfile changes (a task adds a package, or a
// merge of the base brings one) is linked to the install for its new lockfile, made once.
//
// The shared install must not change under the worktrees that use it. Never run `npm install`
// in a task's worktree: change package.json, run `npm install --package-lock-only`, then this
// command. An install whose files changed anyway (npm rewrites node_modules/.package-lock.json on
// every install) is no longer trusted: the next link puts a fresh one in its place.
//
// Set it in harness/workflow.json, settings.packages:
//   {"dirs": [".", "web"], "install": "npm ci --prefer-offline --no-audit --no-fund"}
// Without it, the root's package-lock.json is used if there is one. The main checkout keeps its
// own node_modules: only worktrees are linked.
//
// A builder can still write inside the shared install through its link. So the batch merge's
// full run, the one check before code reaches the base, does not use the shared installs: its
// worktree gets an install of its own (own: true), which goes with it.

import { createHash } from 'node:crypto'
import { exec } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, readlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { excludeEverywhere, mainCheckout } from './proc.mjs'
import { withLock } from './lock.mjs'
import { PACKAGES_INSTALL } from './settings.mjs'

const LOCK = 'package-lock.json'
const STAMP = '.harness-packages.json'
const sha = (s) => createHash('sha256').update(s).digest('hex')

/** The package folders and install command for the checkout at `root`, from settings.packages. */
export function packagesOf(settings, root) {
  const p = settings.packages
  if (p === false) return { dirs: [], install: PACKAGES_INSTALL }
  const dirs = p?.dirs ?? (existsSync(join(root, LOCK)) ? ['.'] : [])
  return { dirs, install: p?.install ?? PACKAGES_INSTALL }
}

/** Which shared install a package folder needs: its lockfile, package.json, Node version and install command. */
export function installKey(dir, install) {
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '')
  return sha([read(LOCK), read('package.json'), process.version, install].join('\0')).slice(0, 16)
}

/** What node_modules looks like right after an install: npm's own record of it. */
const contents = (nm) => { const f = join(nm, '.package-lock.json'); return existsSync(f) ? sha(readFileSync(f)) : null }

/** The shared install folder for package folder `rel` of the project at `main` with `key`. */
export const storeFor = (main, rel, key) => join(main, 'harness', '.packages', `${rel === '.' ? 'root' : rel.replace(/[^\w.-]+/g, '-')}-${key}`)

/** A store that is whole and was not changed since it was installed. */
export function storeIsGood(store) {
  try {
    const s = JSON.parse(readFileSync(join(store, STAMP), 'utf8'))
    return existsSync(join(store, 'node_modules')) && s.contents === contents(join(store, 'node_modules'))
  } catch { return false }
}

/**
 * Make sure the store for package folder `dir` exists and is good, installing it once if not.
 * The install runs in a temporary folder beside it and is renamed into place whole, under a lock
 * folder, so two worktrees asking at once install once. `exec(cmd, cwd)` runs the install.
 */
export async function ensureStore(store, dir, { install, exec, say = () => {}, pollMs = 2000 }) {
  if (storeIsGood(store)) return { ok: true, installed: false }
  mkdirSync(dirname(store), { recursive: true })
  const install1 = async () => {
    if (storeIsGood(store)) return { ok: true, installed: false }
    if (existsSync(store)) { say(`» packages: ${store} changed since it was installed; installing it again`); rmSync(store, { recursive: true, force: true }) }
    const tmp = `${store}.tmp-${process.pid}`
    rmSync(tmp, { recursive: true, force: true })
    mkdirSync(tmp, { recursive: true })
    for (const f of [LOCK, 'package.json', '.npmrc']) if (existsSync(join(dir, f))) cpSync(join(dir, f), join(tmp, f))
    const r = await exec(install, tmp)
    if (!r.ok || !existsSync(join(tmp, 'node_modules'))) {
      rmSync(tmp, { recursive: true, force: true })
      return { ok: false, note: `shared install failed: ${String(r.out ?? '').trim().slice(-300)}` }
    }
    writeFileSync(join(tmp, STAMP), JSON.stringify({ at: new Date().toISOString(), contents: contents(join(tmp, 'node_modules')) }) + '\n')
    renameSync(tmp, store)
    return { ok: true, installed: true }
  }
  // Another worktree installing the same store holds the lock; once its install is good, use it.
  return (await withLock(`${store}.lock`, install1, { task: 'packages', pollMs, ready: () => storeIsGood(store) })) ?? { ok: true, installed: false }
}

const isLink = (p) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }

/**
 * Link node_modules in each package folder of the worktree `wt` to the shared install for its
 * lockfile (`main` is the main checkout, which holds harness/.packages). Relinks only what changed.
 * A folder whose shared install fails gets its own install instead, and says so. Returns the lines said.
 */
export async function linkPackages(wt, { main, settings, own = false, exec = shell, say = () => {} }) {
  const { dirs, install } = packagesOf(settings, wt)
  const told = []
  const tell = (l) => { told.push(l); say(l) }
  for (const rel of dirs) {
    const dir = resolve(wt, rel)
    if (!existsSync(join(dir, 'package.json'))) continue
    const nm = join(dir, 'node_modules')
    if (own) {
      if (isLink(nm)) unlinkSync(nm)
      const r = await exec(install, dir)
      tell(r.ok ? `» packages: ${rel}: installed for this checkout only` : `» packages: ${rel}: install failed: ${String(r.out ?? '').trim().slice(-300)}`)
      continue
    }
    const store = storeFor(main, rel, installKey(dir, install))
    const s = await ensureStore(store, dir, { install, exec, say: tell })
    if (!s.ok) {
      tell(`» packages: ${rel}: ${s.note}; installing in this worktree instead`)
      if (isLink(nm)) unlinkSync(nm)
      const r = await exec(install, dir)
      if (!r.ok) tell(`» packages: ${rel}: install failed: ${String(r.out ?? '').trim().slice(-300)}`)
      continue
    }
    const target = join(store, 'node_modules')
    if (isLink(nm) && readlinkSync(nm) === target) continue
    rmSync(nm, { recursive: true, force: true })
    excludeEverywhere(wt, 'node_modules', 'shared package installs, linked by harness/bin/packages.mjs')
    symlinkSync(target, nm, 'dir')
    tell(`» packages: ${rel}: linked to ${s.installed ? 'a new' : 'the'} shared install ${store.split('/').pop()}`)
  }
  return told
}

/** Stores no worktree links to, except the newest per package folder: removed. Returns their names. */
export function prunePackages(main, worktrees) {
  const root = join(main, 'harness', '.packages')
  if (!existsSync(root)) return []
  const used = new Set()
  for (const wt of worktrees) {
    for (const nm of findLinks(wt)) { try { used.add(dirname(realpathSync(nm))) } catch { /* dangling */ } }
  }
  const stores = readdirSync(root).filter((n) => !/\.(lock|tmp-\d+)(\.|$)/.test(n)).map((n) => join(root, n))
  const newest = new Map()
  for (const s of stores) {
    const dir = s.slice(0, s.lastIndexOf('-'))
    const t = statSync(s).mtimeMs
    if (!newest.has(dir) || newest.get(dir).t < t) newest.set(dir, { s, t })
  }
  const keep = new Set([...newest.values()].map((x) => x.s))
  const gone = stores.filter((s) => !used.has(realpathSync(s)) && !keep.has(s))
  for (const s of gone) rmSync(s, { recursive: true, force: true })
  return gone.map((s) => s.split('/').pop())
}

/** node_modules links at the top of `wt` and one folder down. */
function findLinks(wt) {
  const out = []
  if (!existsSync(wt)) return out
  for (const d of ['.', ...readdirSync(wt).filter((n) => !n.startsWith('.') && n !== 'node_modules')]) {
    const nm = join(wt, d, 'node_modules')
    if (isLink(nm)) out.push(nm)
  }
  return out
}

/** Runs `cmd` in `cwd` through the shell: { ok, out }. */
export function shell(cmd, cwd) {
  return new Promise((res) => exec(cmd, { cwd, maxBuffer: 64 << 20 }, (err, stdout, stderr) => res({ ok: !err, out: `${stdout}${stderr}` })))
}

/**
 * A task's or a batch's worktree readied for its agents and the gates: node_modules linked to the
 * shared install for its lockfile (or, with `own`, installed for it alone), then
 * settings.worktree_setup if any. `main` is the main checkout.
 */
export async function prepareWorktree(id, wt, { main, settings, own = false, say = () => {} }) {
  await linkPackages(wt, { main, settings, own, say: (l) => say(l.replace('» packages', `» ${id}: packages`)) })
  if (settings.worktree_setup) {
    const r = await shell(settings.worktree_setup, wt)
    if (!r.ok) say(`» ${id}: worktree setup failed: ${r.out.slice(-400)}`)
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { projectSettings } = await import('./settings.mjs')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const main = mainCheckout(root)
  if (realpathSync(main) === realpathSync(root)) { console.log('the main checkout keeps its own node_modules; nothing to link'); process.exit(0) }
  const told = await linkPackages(root, { main, settings: projectSettings(root), say: (l) => console.log(l) })
  if (!told.length) console.log('packages: every node_modules is already linked to its shared install')
}
