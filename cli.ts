import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { download, fileKey } from './src/download.ts'

async function main(args: string[]) {
  if (args.length !== 5) {
    throw new Error('Usage: node cli.ts owner/repo revision path.gguf size-in-bytes sha256')
  }
  const [repo, revision, path, size, sha256] = args
  const file = { repo, revision, path, size: Number(size), sha256 }
  fileKey(file)
  const root = resolve('models')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  let last = ''
  const dest = await download(file, {
    root,
    signal: controller.signal,
    request: (url, headers, signal) => fetch('https://huggingface.co' + url, { headers, signal }),
    progress: ({ phase, bytes, size }) => {
      const message = phase + ' ' + Math.floor((bytes / size) * 100) + '%'
      if (message !== last) console.error(message)
      last = message
    },
  })
  console.log(dest)
}

main(process.argv.slice(2)).catch((error) => {
  console.error(
    error.name === 'AbortError' ? 'Interrupted. Repeat the command to resume.' : error.message,
  )
  process.exitCode = 1
})
