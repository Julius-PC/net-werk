// Who may frame net-werk's page: the parser, and a real server's headers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { frameAncestors } from '../lib/frame.mjs'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'net-werk.mjs')

test('with nothing set, only net-werk itself may frame it', () => {
  for (const value of [undefined, '', '  ']) {
    assert.deepEqual(frameAncestors(value), { allowed: [], ignored: [], policy: "frame-ancestors 'self'" })
  }
})

test('listed origins are added; anything but scheme://host[:port] is ignored', () => {
  const f = frameAncestors("http://127.0.0.1:8787 http://localhost:8787/, https://[::1]:9000 http://127.0.0.1:8787")
  assert.equal(f.policy, "frame-ancestors 'self' http://127.0.0.1:8787 http://localhost:8787 https://[::1]:9000")
  const bad = ['*', "'none'", 'https://*.example.com', 'http://x.test/path', 'http://u@x.test', 'ftp://x.test',
    'x.test', 'http://x.test:99999', "http://x.test;script-src"]
  const g = frameAncestors(['http://ok.test', ...bad].join(' '))
  assert.deepEqual(g.ignored, bad)
  assert.equal(g.policy, "frame-ancestors 'self' http://ok.test")
})

const freePort = () => new Promise((ok) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)) })
})

async function serve(env) {
  const port = await freePort()
  const empty = mkdtempSync(join(tmpdir(), 'net-werk-frame-'))
  const child = spawn(process.execPath, [BIN, 'serve', '--port', String(port)], {
    env: { ...process.env, NET_WERK_CONFIG: empty, NET_WERK_DISCOVER: empty, ...env },
  })
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  await new Promise((ok, fail) => {
    child.stdout.on('data', (d) => String(d).includes('net-werk →') && ok())
    child.on('exit', (code) => fail(new Error(`server exited ${code}: ${stderr}`)))
  })
  return { url: `http://127.0.0.1:${port}`, stderr: () => stderr, stop: () => child.kill() }
}

test('every response says who may frame it, by default and with a listed origin', async () => {
  const plain = await serve({ NET_WERK_FRAME_ANCESTORS: '' })
  try {
    for (const path of ['/', '/api/projects', '/nope']) {
      const res = await fetch(plain.url + path)
      assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'self'", path)
    }
    // A refused write still carries it, and the existing checks are unchanged.
    const write = await fetch(plain.url + '/api/projects/x/loop/start', { method: 'POST' })
    assert.equal(write.status, 403)
    assert.equal(write.headers.get('content-security-policy'), "frame-ancestors 'self'")
  } finally { plain.stop() }

  const listed = await serve({ NET_WERK_FRAME_ANCESTORS: 'http://127.0.0.1:8787 not-an-origin' })
  try {
    const res = await fetch(listed.url + '/')
    assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'self' http://127.0.0.1:8787")
    assert.match(listed.stderr(), /ignoring "not-an-origin"/)
  } finally { listed.stop() }
})
