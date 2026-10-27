// The page inside Keng (?in=keng): it hides its own brand and theme, takes Keng's theme, and
// keeps the graph as the main view in a frame narrower than 1180px.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')
const html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
const css = readFileSync(join(PUBLIC, 'style.css'), 'utf8')
const js = readFileSync(join(PUBLIC, 'app.js'), 'utf8')

test('the embedded mode needs both ?in=keng and a parent frame', () => {
  assert.match(html, /q\.get\('in'\) === 'keng' && window\.parent !== window/)
})

test('only dark or light is taken from the URL, and a direct open keeps its own theme', () => {
  assert.match(html, /if \(t === 'dark' \|\| t === 'light'\) d\.dataset\.theme = t/)
  assert.match(html, /else \{ const t = localStorage\.getItem\('theme'\)/)
})

test('a theme message is taken only from the parent, and only sets the theme', () => {
  const block = js.slice(js.indexOf("window.addEventListener('message'"), js.indexOf('// In a frame narrower'))
  assert.match(block, /e\.source !== window\.parent \|\| e\.data\?\.type !== 'keng-theme'/)
  assert.match(block, /e\.data\.theme !== 'dark' && e\.data\.theme !== 'light'/)
  assert.doesNotMatch(block, /fetch|loopAction|markTask|decide|location/)
})

test('inside Keng its own brand and theme button are hidden', () => {
  assert.match(css, /:root\[data-embed="keng"\] \.brand, :root\[data-embed="keng"\] \.theme \{ display: none; \}/)
})

test('below 1180px the graph stays beside the status cards and the details slide over it', () => {
  const narrow = css.slice(css.indexOf('@media (max-width: 1180px) and (min-width: 641px)'))
  assert.match(narrow, /grid-template: "top top" auto "rail canvas" 1fr/)
  assert.match(narrow, /:root\[data-embed="keng"\] \.inspector \{\s*grid-area: canvas; justify-self: end;/)
})

test('the close button is not mistaken for a tab', () => {
  assert.match(js, /querySelectorAll\('\.tabs button\[data-tab\]'\)\.forEach\(\(b\) => b\.addEventListener/)
})
