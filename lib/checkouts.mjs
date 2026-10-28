// One project, however many checkouts it has.
//
// A git worktree of a project (Claude Code makes them in <repo>/.claude/worktrees/<name>, the
// workflow runner in <repo>/harness/.worktrees/<task>) has its own harness/graph/ and can run its
// own loop. Registered or discovered on its own, it used to show up as a project of its own,
// named after its folder ("elated-bose-dcbcde"). Here every worktree belongs to the repo it was
// made from: one project per repo, and the worktrees are that project's other checkouts.
//
// Nothing is moved or deleted: a worktree path in the registry stays there and is read as a
// checkout of its repo.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, basename, resolve, isAbsolute } from 'node:path'
import { isHarness, real } from './project.mjs'

// The two places worktrees are made in, by path alone.
const WORKTREE_PATH = /^(.+?)\/(?:\.claude\/worktrees|harness\/\.worktrees)\/([^/]+)\/?$/

// A linked worktree has a `.git` file ("gitdir: <repo>/.git/worktrees/<name>"), not a folder.
function gitDirOf(root) {
  const dotgit = join(root, '.git')
  try {
    if (statSync(dotgit).isDirectory()) return { dir: dotgit }
    const m = readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+)$/m)
    if (!m) return null
    const dir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(root, m[1].trim())
    return { dir }
  } catch {
    return null
  }
}

// Which repo a checkout belongs to: { parent, name } for a worktree made in one of the two places
// above, null otherwise. Only the path decides: a worktree someone keeps as a folder of its own
// elsewhere (say ~/src/app-seed, made from ~/src/app) is a project in its own right, under the
// name they gave that folder.
export function ownerOf(root) {
  const m = root.match(WORKTREE_PATH)
  return m ? { parent: m[1], name: m[2] } : null
}

// The branch a checkout is on, read from its HEAD file (no git process): "claude/x", or a short
// hash when detached, or null when it isn't a git checkout.
export function branchOf(root) {
  const g = gitDirOf(root)
  if (!g) return null
  try {
    const head = readFileSync(join(g.dir, 'HEAD'), 'utf8').trim()
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/)
    return ref ? ref[1] : head.slice(0, 7)
  } catch {
    return null
  }
}

// A worktree under <repo>/.claude/worktrees that has run something: a loop log, workflow runs,
// or a loop running in it now. Claude Code makes many worktrees for interactive sessions; only
// the ones a loop ran in are part of the build.
function ranHere(root, procs) {
  return existsSync(join(root, 'harness', '.loop.log')) || existsSync(join(root, 'harness', 'runs')) || !!procs?.get(real(root))?.length
}

function claudeWorktrees(repo, procs) {
  const dir = join(repo, '.claude', 'worktrees')
  if (!existsSync(dir)) return []
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  return names.map((n) => join(dir, n)).filter((p) => isHarness(p) && ranHere(p, procs))
}

// Roots (from the registry and discovery) → projects. Each project:
//   { slug, root, checkouts: [{ name, branch, root, main }] }
// `root` is the repo's own folder when it has a harness, else its first worktree. `name` is null
// for the repo's own checkout and the worktree's folder name for the others.
// `procs` (cwd → loop processes, or null) lets a worktree with a loop running count before it
// has written any log.
export function groupProjects(roots, { procs = null } = {}) {
  const groups = new Map()
  const group = (repo) => {
    if (!groups.has(repo)) groups.set(repo, { repo, worktrees: new Set() })
    return groups.get(repo)
  }
  for (const root of roots) {
    const own = ownerOf(root)
    if (own) group(own.parent).worktrees.add(root)
    else group(root)
  }
  const out = []
  for (const { repo, worktrees } of groups.values()) {
    for (const wt of claudeWorktrees(repo, procs)) worktrees.add(wt)
    const checkouts = []
    if (isHarness(repo)) checkouts.push({ name: null, branch: branchOf(repo), root: repo, main: true })
    for (const wt of [...worktrees].filter(isHarness).sort()) {
      checkouts.push({ name: ownerOf(wt)?.name ?? basename(wt), branch: branchOf(wt), root: wt, main: false })
    }
    if (!checkouts.length) continue
    out.push({ slug: basename(repo), root: checkouts[0].root, repo, checkouts })
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo))
}

// slug (+ optional worktree name) → { project, checkout }. A slug that names a worktree (an old
// link or bookmark to /p/elated-bose-dcbcde, or `net-werk start` run inside a worktree) finds
// that worktree inside its project.
export function resolveCheckout(projects, slug, wt = null) {
  let project = projects.find((p) => p.slug === slug)
  if (!project) {
    project = projects.find((p) => p.checkouts.some((c) => c.name === slug))
    if (!project) return null
    wt = slug
  }
  const checkout = wt ? project.checkouts.find((c) => c.name === wt) : project.checkouts[0]
  return checkout ? { project, checkout } : null
}
