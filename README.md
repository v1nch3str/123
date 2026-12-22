# GGUF Resume

Resume interrupted downloads of public GGUF files from Hugging Face and verify
their SHA-256 digest before making them available. Works with Node.js 24+
using built-in modules only. Extracted from KRam and packaged as a standalone
TypeScript module with a command-line client.

## Try it offline

```sh
git clone https://github.com/v1nch3str/123.git
cd 123
npm run demo
npm test
```

The demo interrupts a synthetic 64 KiB transfer after 8 KiB. It checks that
the second request starts at byte 8192, verifies the result, and removes its
temporary directory. Tests use a loopback HTTP server. Neither command needs
an account, a model download, or an npm install.

## Download a public file

Get the **full 40-character commit ID**, repository-relative file path, exact
byte count and **64-character SHA-256** of the weights from a trusted source.
Use lowercase hexadecimal for both hashes. Substitute the placeholders below.

```sh
node cli.ts <owner/repo> <commit> <path.gguf> <byte-count> <sha256>
```

Press Ctrl+C to stop. Repeat the same command to resume. Progress goes to
stderr and the verified local path goes to stdout. The client stores files
inside `./models/` under a key derived from all five arguments. Changing the
revision starts a separate download. Existing completed files are rechecked
locally before reuse.

## How it works

1. Validate the file identity and check for enough free space to finish the
   download with 512 MiB left over.
2. Stream into a `.part` file. On resume, accept only a matching HTTP 206
   response with the expected byte range. If the server ignores the range,
   keep the partial file and report an error.
3. Read back the entire file in 1 MiB blocks. If the digest matches, create
   the `.gguf` hard link and remove the temporary name. A mismatched download
   is discarded. Existing completed files are never overwritten.

See [demo.ts](demo.ts) for the module API with a custom transport and
[cli.ts](cli.ts) for the fetch adapter. Pass `restart: true` to `download`
to discard a partial download when a server cannot resume.

## Limits

Use a private working directory on a filesystem that supports hard links.
Run only one process per target. The in-memory lock covers one process.
The CLI handles one public file at a time and follows HTTP redirects.
It does not authenticate, assemble shards or inspect GGUF contents.
The digest checks equality with the expected bytes. Verify the source of
that digest and the model's terms before use.

## Кратко по-русски

Загрузчик сохраняет прогресс при обрыве связи. Для проверки запусти
`npm run demo`, затем `npm test`. Для загрузки передай в `node cli.ts`
имя репозитория, полный хеш коммита, путь к файлу, размер в байтах
и SHA-256. Повтор той же команды продолжит загрузку. После проверки
программа выведет путь к файлу в папке `models`.
