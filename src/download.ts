import { createHash } from 'node:crypto'
import { link, lstat, open, statfs, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

export type ModelFile = {
  repo: string
  revision: string
  path: string
  size: number
  sha256: string
}
export type Progress = { phase: 'download' | 'verify'; bytes: number; size: number }
export type Request = (
  path: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<Response>
export type Options = {
  root: string
  request: Request
  signal: AbortSignal
  progress?: (value: Progress) => void
  restart?: boolean
  free?: (root: string) => Promise<number>
}
export const diskReserve = 512 * 1024 ** 2
const active = new Set<string>()

function component(s: string) {
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,180}$/.test(s) && !s.endsWith('.') && !s.includes('..')
}
export function validRepo(repo: string) {
  return (
    typeof repo === 'string' && repo.split('/').length === 2 && repo.split('/').every(component)
  )
}
export function validFile(file: ModelFile) {
  return (
    validRepo(file.repo) &&
    typeof file.path === 'string' &&
    file.path.length <= 512 &&
    /\.gguf$/i.test(file.path) &&
    file.path.split('/').every(component) &&
    typeof file.revision === 'string' &&
    /^[a-f0-9]{40}$/.test(file.revision) &&
    typeof file.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(file.sha256) &&
    Number.isSafeInteger(file.size) &&
    file.size > 0 &&
    file.size <= 1024 ** 4
  )
}

// Repository names never become local paths. Different revisions have different partials.
export function fileKey(file: ModelFile) {
  if (!validFile(file)) throw new Error('Проверьте параметры файла GGUF')
  return createHash('sha256')
    .update(JSON.stringify([file.repo, file.revision, file.path, file.size, file.sha256]))
    .digest('hex')
}
async function available(root: string) {
  const stats = await statfs(root)
  return stats.bavail * stats.bsize
}
async function regular(path: string) {
  try {
    const s = await lstat(path)
    if (!s.isFile() || s.nlink !== 1) throw new Error('Путь занят или связан с другим файлом')
    return s
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}
async function checkHash(handle: FileHandle, file: ModelFile, options: Options) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 ** 2)
  let bytes = 0
  while (bytes < file.size) {
    options.signal.throwIfAborted()
    const read = await handle.read(buffer, 0, Math.min(buffer.length, file.size - bytes), bytes)
    if (!read.bytesRead) throw new Error('Файл неполный')
    hash.update(buffer.subarray(0, read.bytesRead))
    bytes += read.bytesRead
    options.progress?.({ phase: 'verify', bytes, size: file.size })
  }
  options.signal.throwIfAborted()
  return (await handle.stat()).size === file.size && hash.digest('hex') === file.sha256
}
function validateResponse(res: Response, file: ModelFile, start: number) {
  const commit = res.headers.get('x-repo-commit')
  if (commit !== null && commit !== file.revision) throw new Error('Сервер изменил ревизию')
  if (res.status === 401 || res.status === 403) throw new Error('Нужен доступ к файлу')
  if (res.status === 429) throw new Error('Лимит запросов. Попробуйте позже')
  if (res.status !== 200 && res.status !== 206) throw new Error('Сервер вернул код ' + res.status)
  const range = res.headers.get('content-range')
  if (
    res.status === 206
      ? range !== 'bytes ' + start + '-' + (file.size - 1) + '/' + file.size
      : start !== 0 || range !== null
  )
    throw new Error('Сервер не подтвердил диапазон байтов')
  const size = res.headers.get('content-length')
  if (size !== null && size !== String(file.size - start)) throw new Error('Размер файла изменился')
  const encoding = res.headers.get('content-encoding')
  if (encoding && encoding !== 'identity') throw new Error('Сервер изменил кодирование')
}

async function recoverPublication(dest: string, part: string) {
  // A crash after link() can leave exactly two names for the same verified file.
  const final = await lstat(dest, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
  if (!final?.isFile() || final.nlink !== 2n || !final.ino) return
  const tmp = await lstat(part, { bigint: true }).catch(() => null)
  if (tmp?.isFile() && tmp.nlink === 2n && final.dev === tmp.dev && final.ino === tmp.ino)
    await unlink(part)
}

async function receive(path: string, file: ModelFile, start: number, options: Options) {
  const { request, signal, progress } = options
  const headers: Record<string, string> = { 'Accept-Encoding': 'identity' }
  if (start) headers.Range = 'bytes=' + start + '-'
  const response = await request(
    '/' + file.repo + '/resolve/' + file.revision + '/' + file.path,
    headers,
    signal,
  )
  const reader = response.body?.getReader()
  try {
    validateResponse(response, file, start)
    if (!reader) throw new Error('Нет данных')
    signal.throwIfAborted()
    const handle = await open(path, start ? 'r+' : 'wx', 0o600)
    let overflow = false
    try {
      const current = await handle.stat()
      if (!current.isFile() || current.nlink !== 1 || current.size !== start)
        throw new Error('Временный файл изменён')
      let bytes = start
      for (;;) {
        signal.throwIfAborted()
        const { done, value } = await reader.read()
        signal.throwIfAborted()
        if (done) break
        if (bytes + value.length > file.size) {
          overflow = true
          throw new Error('Превышен размер файла')
        }
        let offset = 0
        while (offset < value.length) {
          const { bytesWritten } = await handle.write(value, offset, value.length - offset, bytes)
          if (!bytesWritten) throw new Error('Запись прервана')
          bytes += bytesWritten
          offset += bytesWritten
        }
        progress?.({ phase: 'download', bytes, size: file.size })
      }
      if (bytes !== file.size) throw new Error('Загрузка прервана')
      await handle.sync()
    } finally {
      await handle.close()
      if (overflow) await unlink(path)
    }
  } finally {
    await reader?.cancel().catch(() => {})
  }
}

// root is a private local directory controlled by the caller. One writer per model in this app instance.
export async function download(input: ModelFile, options: Options) {
  const file = { ...input }
  const key = fileKey(file)
  const { root, signal, progress } = options
  const dest = join(root, key + '.gguf')
  const part = join(root, key + '.part')
  if (active.has(dest)) throw new Error('Файл уже загружается')
  active.add(dest)
  try {
    signal.throwIfAborted()
    if (!(await lstat(root)).isDirectory()) throw new Error('Нужна папка без ссылок')
    await recoverPublication(dest, part)
    const existing = await regular(dest)
    if (existing && existing.size !== file.size) throw new Error('Файл на диске изменён')
    if (!existing) {
      const pending = await regular(part)
      const start = options.restart ? 0 : (pending?.size ?? 0)
      if (start > file.size) throw new Error('Неверный размер временного файла')
      if (start < file.size) {
        const free = await (options.free ?? available)(root)
        if (!Number.isSafeInteger(free) || free < file.size - start + diskReserve)
          throw new Error('Недостаточно места с учётом запаса 512 МиБ')
        signal.throwIfAborted()
        progress?.({ phase: 'download', bytes: start, size: file.size })
        signal.throwIfAborted()
        if (start === 0 && pending) await unlink(part)
        await receive(part, file, start, options)
      }
    }
    const handle = await open(existing ? dest : part, 'r')
    let valid: boolean
    try {
      valid = await checkHash(handle, file, options)
    } finally {
      await handle.close()
    }
    signal.throwIfAborted()
    if (!valid) {
      if (!existing) await unlink(part)
      throw new Error('SHA-256 не совпадает. Файл отклонён')
    }
    if (!existing) {
      // link publishes atomically without replacing a pre-existing destination on NTFS.
      await link(part, dest)
      await unlink(part)
    }
    return dest
  } finally {
    active.delete(dest)
  }
}
