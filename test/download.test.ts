import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { download, diskReserve, fileKey, type ModelFile, type Progress } from '../src/download.ts'

const body = Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(65532, 17)])
const file: ModelFile = {
  repo: 'studio/demo',
  revision: 'a'.repeat(40),
  path: 'dev/demo-Q4_K_M.gguf',
  size: body.length,
  sha256: createHash('sha256').update(body).digest('hex'),
}

async function setup(t: TestContext, serve: RequestListener) {
  const root = await mkdtemp(join(tmpdir(), 'gguf-download-'))
  const server = createServer(serve).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const request = (path: string, headers: Record<string, string>, signal: AbortSignal) =>
    fetch('http://127.0.0.1:' + address.port + path, { headers, signal, redirect: 'manual' })
  return { root, request, signal: new AbortController().signal }
}
async function names(root: string) {
  return readdir(root)
}
function cut(res: Parameters<RequestListener>[1]) {
  res.writeHead(200, { 'content-length': body.length })
  res.write(body.subarray(0, 8000))
  setTimeout(() => res.destroy(), 40)
}
test('interruption leaves only a partial file, resume the exact revision and verify before commit', async (t) => {
  const requests: string[] = []
  const ctx = await setup(t, (req, res) => {
    assert.equal(req.url, '/studio/demo/resolve/' + file.revision + '/' + file.path)
    requests.push(req.headers.range ?? 'full')
    if (requests.length === 1) return cut(res)
    res.writeHead(206, {
      'Content-Range': 'bytes 8000-65535/65536',
      'x-repo-commit': file.revision,
    })
    res.end(body.subarray(8000))
  })
  await assert.rejects(download(file, ctx))
  const partial = await names(ctx.root)
  assert.equal(partial.length, 1)
  assert.match(partial[0], /\.part$/)
  const events: Progress[] = []
  const dest = await download(file, {
    ...ctx,
    progress: (x) => events.push(x),
    free: async () => diskReserve + file.size - 8000,
  })
  assert.deepEqual(requests, ['full', 'bytes=8000-'])
  assert.deepEqual(await readFile(dest), body)
  assert.equal((await names(ctx.root)).length, 1)
  assert.match(dest, /\.gguf$/)
  assert.ok(events.some((e) => e.phase === 'verify'))
  assert.equal(await download(file, ctx), dest)
  assert.equal(requests.length, 2)
  await writeFile(dest, 'other')
  await assert.rejects(download(file, ctx))
  assert.equal((await readFile(dest)).toString(), 'other')
})
test('new revision never reuses old bytes, server ignoring Range leaves partial intact', async (t) => {
  let step = 0
  const ctx = await setup(t, (req, res) => {
    if (step++ === 0) return cut(res)
    if (step === 2) {
      assert.equal(req.headers.range, 'bytes=8000-')
      return res.end(body)
    }
    assert.equal(req.headers.range, undefined)
    assert.ok(req.url?.includes('b'.repeat(40)))
    res.end(body)
  })
  await assert.rejects(download(file, ctx))
  await assert.rejects(download(file, ctx), /диапазон/i)
  const dest = await download({ ...file, revision: 'b'.repeat(40) }, ctx)
  assert.deepEqual(await readFile(dest), body)
  const part = (await names(ctx.root)).find((n) => n.endsWith('.part'))!
  assert.equal((await readFile(join(ctx.root, part))).length, 8000)
})
test('unexpected revision, response range, size, encoding, redirect and hash cannot publish a file', async (t) => {
  let step = 0
  const ctx = await setup(t, (_, res) => {
    switch (step++) {
      case 0:
        res.setHeader('x-repo-commit', 'c'.repeat(40))
        break
      case 1:
        res.writeHead(206, { 'Content-Range': 'bytes 1-65536/65537' })
        break
      case 2:
        return res.end(body.subarray(0, 500))
      case 3:
        res.setHeader('Content-Encoding', 'gzip')
        break
      case 4:
        res.writeHead(302, { Location: '/untrusted' })
        break
      case 5:
        res.writeHead(200)
        return res.end(Buffer.alloc(body.length + 1))
      case 6:
        return res.end(Buffer.alloc(body.length))
    }
    res.end(body)
  })
  for (let n = 0; n < 6; n++) await assert.rejects(download(file, ctx))
  await assert.rejects(download(file, ctx), /SHA-256/)
  assert.deepEqual(await names(ctx.root), [])
  assert.deepEqual(await readFile(await download(file, ctx)), body)
})
test('invalid file identity or insufficient disk space do not send requests', async (t) => {
  let calls = 0
  const ctx = await setup(t, (_, res) => {
    calls++
    res.end(body)
  })
  for (const delta of [
    { repo: 'a/..' },
    { revision: 'main' },
    { sha256: '' },
    { size: -1 },
    { size: 0.1 },
    { path: '../out.gguf' },
    { path: 'demo.exe' },
    { path: 'c:/test.gguf' },
    { path: 'a/.hidden/model.gguf' },
  ]) {
    await assert.rejects(download({ ...file, ...delta }, ctx))
  }
  for (const free of [NaN, 0, diskReserve + file.size - 1])
    await assert.rejects(download(file, { ...ctx, free: async () => free }), /места/i)
  assert.equal(calls, 0)
  assert.deepEqual(await names(ctx.root), [])
})
test('cancel midstream, lock competing transfer and refuse linked partial', async (t) => {
  const abort = new AbortController()
  let calls = 0
  const ctx = await setup(t, (_, res) => {
    calls++
    res.write(body.subarray(0, 8000))
  })
  const first = download(file, {
    ...ctx,
    signal: abort.signal,
    progress: (e) => {
      if (e.bytes > 0) abort.abort()
    },
  })
  await assert.rejects(download(file, ctx), /уже/)
  await assert.rejects(first, { name: 'AbortError' })
  const [name] = await names(ctx.root)
  assert.equal((await readFile(join(ctx.root, name))).length, 8000)
  await link(join(ctx.root, name), join(ctx.root, 'other'))
  await assert.rejects(download(file, ctx))
  assert.equal(calls, 1)
})
test('empty part and crash between publish and unlink recover without clobbering another file', async (t) => {
  let calls = 0
  const ctx = await setup(t, (_, res) => {
    calls++
    res.end(body)
  })
  const part = join(ctx.root, fileKey(file) + '.part')
  await writeFile(part, '')
  const path = await download(file, ctx)
  await link(path, part)
  assert.equal(await download(file, ctx), path)
  assert.equal((await names(ctx.root)).length, 1)
  assert.equal(calls, 1)
  await link(path, join(ctx.root, 'elsewhere'))
  await assert.rejects(download(file, ctx))
})
test('restart is explicit after a server ignores Range', async (t) => {
  let calls = 0
  const ctx = await setup(t, (req, res) => {
    if (calls++ === 0) return cut(res)
    if (calls === 3) assert.equal(req.headers.range, undefined)
    res.end(body)
  })
  await assert.rejects(download(file, ctx))
  await assert.rejects(download(file, ctx), /диапазон/)
  const path = await download(file, { ...ctx, restart: true })
  assert.deepEqual(await readFile(path), body)
})
