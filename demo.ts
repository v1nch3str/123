import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { download, type Request } from './src/download.ts'

// Simulate an interrupted response and a second request entirely in memory.
const bytes = Buffer.from('GGUF' + 'x'.repeat(65532))
const file = {
  repo: 'examples/synthetic',
  revision: 'a'.repeat(40),
  path: 'example.gguf',
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
}
const request: Request = async (_, headers) => {
  if (!headers.Range) return new Response(bytes.subarray(0, 8192))
  assert.equal(headers.Range, 'bytes=8192-')
  console.log('Resuming with Range', headers.Range)
  return new Response(bytes.subarray(8192), {
    status: 206,
    headers: { 'Content-Range': 'bytes 8192-65535/65536' },
  })
}
const root = await mkdtemp(join(tmpdir(), 'gguf-demo-'))
const options = { root, request, signal: new AbortController().signal }
try {
  await assert.rejects(download(file, options), /Загрузка прервана/)
  console.log('Interrupted after 8192 of 65536 bytes')
  const saved = await download(file, options)
  assert.deepEqual(await readFile(saved), bytes)
  console.log('Verified SHA-256 and all 65536 bytes')
} finally {
  await rm(root, { recursive: true, force: true })
}
