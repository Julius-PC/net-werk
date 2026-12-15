// A throwaway git repo holding the kit's harness, for tests that need real git and the real
// harness/bin (never a stand-in for one of its files). Git config is isolated from the machine's.

import { after } from 'node:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

export const KIT = join(dirname(fileURLToPath(import.meta.url)), '..', 'kit')
const made = []
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

const gitconfig = (() => {
  const d = mkdtempSync(join(tmpdir(), 'kit-gitconfig-'))
  made.push(d)
  const f = join(d, 'gitconfig')
  writeFileSync(f, '[user]\n\tname = Test\n\temail = test@net-werk.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n')
  return f
})()
export const env = (() => {
  const e = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' }
  for (const k of Object.keys(e)) if (k.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(k)) delete e[k]
  delete e.NODE_TEST_CONTEXT
  delete e.HARNESS_BASE
  return e
})()

export const write = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }
export const task = (id, { status = 'todo', deps = [], phase = 'core', owner = 'agent', spec = null, extra = '' } = {}) =>
  `---\nid: ${id}\ntitle: Do the ${id} part\nphase: ${phase}\nstatus: ${status}\nowner: ${owner}\ndepends_on: [${deps.join(', ')}]\n${spec ? `spec: ${spec}\n` : ''}${extra}acceptance:\n  - it works as described\n---\n\nBrief.\n`

/** A repo with the kit's harness/ (and .claude/agents), the given files, one commit on main. */
export function kitRepo(files = {}, { workflow = null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kit-repo-')))
  made.push(root)
  const sh = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  sh('git', ['init', '-q', '-b', 'main'])
  // The repo's own identity too, for the runner and the scripts the tests start with the machine's env.
  sh('git', ['config', 'user.name', 'Test'])
  sh('git', ['config', 'user.email', 'test@net-werk.invalid'])
  cpSync(join(KIT, 'harness'), join(root, 'harness'), { recursive: true })
  cpSync(join(KIT, 'claude', 'agents'), join(root, '.claude', 'agents'), { recursive: true })
  mkdirSync(join(root, 'harness', 'graph'), { recursive: true })
  // A busy machine must not hold a test's tasks back: the load gate has its own unit test.
  const w = JSON.parse(readFileSync(join(root, 'harness', 'workflow.json'), 'utf8'))
  w.settings.max_load_per_core = 1000
  writeFileSync(join(root, 'harness', 'workflow.json'), JSON.stringify(workflow ? workflow(w) : w, null, 2))
  write(join(root, '.gitignore'), 'harness/.loop.log\nharness/runs/\nharness/.worktrees/\nharness/.packages/\n')
  for (const [p, text] of Object.entries(files)) write(join(root, p), text)
  sh('git', ['add', '-A'])
  sh('git', ['commit', '-qm', 'start'])
  const node = (args, opts = {}) => spawnSync(process.execPath, args, { cwd: opts.cwd ?? root, env: { ...env, ...(opts.env ?? {}) }, encoding: 'utf8', timeout: opts.timeout ?? 120000 })
  const status = (id) => readFileSync(join(root, 'harness', 'graph', `${id}.md`), 'utf8').match(/^status: (\S+)/m)[1]
  /** A task's worktree on wf/<id>, as the runner makes it. */
  const worktree = (id) => {
    const wt = join(root, 'harness', '.worktrees', id)
    sh('git', ['worktree', 'add', '-q', '-b', `wf/${id}`, wt])
    return wt
  }
  return { root, sh, node, status, worktree }
}
