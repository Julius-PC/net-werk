// Small helpers every harness script shares: running a command, git, the repo's shared git
// folder, and clipping text to one short line. (From the net-werk kit.)

import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_OUTPUT = 256 * 1024 * 1024 // a list of every file in a large repo is megabytes

/** A command, without a shell: { ok, code, stdout, stderr }. Never throws. */
export const run = (cmd, args, opts = {}) => new Promise((res) => {
  execFile(cmd, args, { maxBuffer: MAX_OUTPUT, ...opts }, (err, stdout, stderr) =>
    res({ ok: !err, code: err ? err.code ?? 1 : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
})

/** git in `root`, its output trimmed; throws if git fails. */
export const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: MAX_OUTPUT, stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** git in `root`, or null if it fails. */
export const tryGit = (root, args) => { try { return git(root, args) } catch { return null } }

/** The fields of git output asked for with -z: file names as they are, never quoted or escaped. */
export const fields = (out) => String(out ?? '').split('\0').filter(Boolean)

/** The repo's shared git folder: the same for the main checkout and every worktree. */
export const commonDir = (cwd) => git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])

/** The main checkout of the repo `cwd` is in. */
export const mainCheckout = (cwd) => dirname(commonDir(cwd))

/** Adds `entry` to the repo's info/exclude, which every checkout of it shares (a node_modules link
 *  is a file to git, which `node_modules/` in .gitignore does not cover). `why` heads it. */
export function excludeEverywhere(cwd, entry, why) {
  const exclude = git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'])
  const text = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  if (text.split('\n').includes(entry)) return
  mkdirSync(dirname(exclude), { recursive: true })
  writeFileSync(exclude, `${text}${text && !text.endsWith('\n') ? '\n' : ''}# ${why}\n${entry}\n`)
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** The local time as hh:mm:ss, for log lines. */
export const clock = () => new Date().toTimeString().slice(0, 8)

const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
/** `s` on one line, at most `n` characters: the start kept. */
export const clip = (s, n = 400) => { const o = one(s); return o.length > n ? o.slice(0, n - 1) + '…' : o }
/** `s` on one line, at most `n` characters: the end kept. */
export const clipEnd = (s, n = 400) => { const o = one(s); return o.length > n ? '…' + o.slice(-(n - 1)) : o }
