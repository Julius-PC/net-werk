// Who may show net-werk's page inside a frame. By default only net-werk itself, so no other web
// page can frame the dashboard invisibly and lead a click onto ▶ or Approve. NET_WERK_FRAME_ANCESTORS
// adds origins (space- or comma-separated) for a local dashboard that shows net-werk as a section.

// Scheme, host and optional port; nothing else (no path, query, wildcard or CSP keyword), so a
// listed value can't widen the policy or add a directive.
const ORIGIN = /^https?:\/\/([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(:\d{1,5})?\/?$/i

export function frameAncestors(value = '') {
  const allowed = []
  const ignored = []
  for (const entry of value.split(/[\s,]+/).filter(Boolean)) {
    let origin = null
    try { if (ORIGIN.test(entry)) origin = new URL(entry).origin } catch {} // e.g. port 99999
    if (!origin) ignored.push(entry)
    else if (!allowed.includes(origin)) allowed.push(origin)
  }
  return { allowed, ignored, policy: ["frame-ancestors 'self'", ...allowed].join(' ') }
}
