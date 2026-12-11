// Names for a project's spec areas, so the graph can be split by them. Every task says which
// spec it serves (`spec: specs/alpha.md`, or one section of it: `specs/current.md#4-streaming`).
// This reads each spec's title and section headings, and which orchestrator owns which spec:
// an entry in ~/.claude/orchestrators.json may list its specs (`"specs": ["specs/current.md"]`).
// Read only, like the rest of net-werk.

import { readFileSync, existsSync, realpathSync } from 'node:fs'
import { join, basename, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { ownerOf } from './checkouts.mjs'
import { specFile, specSection } from '../public/areas.js'

const real = (p) => { try { return realpathSync(p) } catch { return p } }

export const ORCHESTRATORS = join(homedir(), '.claude', 'orchestrators.json')

// The anchor a markdown heading gets: lower case, punctuation dropped, spaces to hyphens.
export const anchorOf = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-')

const dropAside = (s) => s.replace(/\s*\([^()]*\)\s*$/, '').trim()
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1)

// "yLLM — markets, news and litigation" in project yLLM reads "Markets, news and litigation";
// "Artist data — sources, limits…" reads "Artist data"; a closing bracket goes.
export function shortTitle(h1, project) {
  let t = dropAside(h1.replace(/^#\s*/, ''))
  const lead = t.match(/^(.+?)\s*(?:—|–|:)\s+(.+)$/)
  if (lead && lead[1].toLowerCase() === project.toLowerCase()) t = capital(lead[2])
  return t.split(/\s+[—–]\s+/)[0].replace(/`/g, '').trim()
}

// "12. Account (manager: About me and account)" reads "12. Account"; "0. Foundation: what Mila
// is" reads "0. Foundation".
export const sectionTitle = (heading) => dropAside(heading).split(/:\s/)[0].trim()

// "MVP3: Mila orchestrator (after MVP2)" reads "MVP3"; "Mila Alpha orchestration" reads "Alpha".
export function orchestratorName(title, project) {
  if (title.includes(':')) return title.split(':')[0].trim()
  const words = title.split(/\s+/).filter((w) => w.toLowerCase() !== project.toLowerCase() && !/^orchestrat/i.test(w))
  return words.join(' ').trim() || title
}

function readOrchestrators(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')).orchestrators ?? [] } catch { return [] }
}

// { files: { <spec file>: { title, owner, rank } }, sections: { <file#anchor>: title } }
// rank orders the owned specs the way orchestrators.json lists them; unowned ones have none.
export function specAreas(root, tasks, { orchestrators = ORCHESTRATORS } = {}) {
  const repo = ownerOf(root)?.parent ?? root
  const project = basename(repo)
  const owners = new Map()
  readOrchestrators(orchestrators)
    .filter((o) => o.project && real(o.project) === real(repo) && Array.isArray(o.specs))
    .forEach((o, i) => { for (const s of o.specs) if (!owners.has(s)) owners.set(s, { name: orchestratorName(o.title ?? '', project), rank: i }) })

  const files = {}
  const sections = {}
  const used = new Set(tasks.map((t) => specSection(t.spec)).filter(Boolean))
  for (const file of new Set(tasks.map((t) => specFile(t.spec)).filter(Boolean))) {
    // Only files inside the checkout: a spec line like ../../x names an area but is never read.
    const path = resolve(root, file)
    const inside = path.startsWith(resolve(root) + sep)
    const text = inside && existsSync(path) ? (() => { try { return readFileSync(path, 'utf8') } catch { return '' } })() : ''
    const h1 = text.match(/^# (.+)$/m)?.[1]
    const owner = owners.get(file)
    files[file] = { title: h1 ? shortTitle(h1, project) : basename(file).replace(/\.md$/, ''), owner: owner?.name ?? null, rank: owner?.rank ?? null }
    for (const m of text.matchAll(/^## (.+)$/gm)) {
      const key = `${file}#${anchorOf(m[1])}`
      if (used.has(key)) sections[key] = sectionTitle(m[1])
    }
  }
  return { files, sections }
}
