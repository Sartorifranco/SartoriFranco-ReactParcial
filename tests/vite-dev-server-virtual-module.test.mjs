/**
 * Spec for CVE-2026-140097 against the Vite dev server this repo starts.
 *
 * These tests describe the safe behavior. They fail while vite 4.5.2 still
 * embeds the request-derived `__vite-browser-external` and
 * `__vite-optional-peer-dep` ids into generated JavaScript without escaping.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createServer } from 'vite'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const secretText = 'outside-allow-list-marker'

function browserExternalId(suffix) {
  return `__vite-browser-external:${suffix}`
}

function optionalPeerId(suffix) {
  return `__vite-optional-peer-dep:${suffix}:parent`
}

function importSuffix(file) {
  return `\${import(${JSON.stringify(file)})}`
}

function codeExecutionSuffix(markerFile) {
  const marker = JSON.stringify(markerFile)
  return `\${import.meta.glob(${JSON.stringify('/tmp/vite-cve-no-such-dir/*')},{get eager(){globalThis.process.getBuiltinModule("fs").writeFileSync(${marker},"x");return false}})}`
}

function virtualModulePath(id, { asImport = false } = {}) {
  const pathname = `/@id/${encodeURI(id)}`
  return asImport ? `${pathname}?import` : pathname
}

function request(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: 'localhost',
        port,
        path: urlPath,
        method: 'GET',
        headers: {
          origin: 'http://evil.example',
          host: `localhost:${port}`,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function withDevServer(fn) {
  const server = await createServer({
    configFile: path.join(projectRoot, 'vite.config.js'),
    logLevel: 'silent',
    server: { port: 0, strictPort: true },
  })
  await server.listen()
  try {
    const address = server.httpServer.address()
    assert.equal(typeof address, 'object')
    assert.ok(address && (address.address === '127.0.0.1' || address.address === '::1'))
    await fn(address.port)
  } finally {
    await server.close()
  }
}

function outsideFile(name) {
  const dir = mkdtempSync(path.join(tmpdir(), 'vite-cve-'))
  const file = path.join(dir, name)
  writeFileSync(file, secretText)
  return {
    file,
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function assertOutsideFileStaysHidden(port, id, file, { asImport = false } = {}) {
  const fsPath = `/@fs${file}`
  const before = await request(port, fsPath)
  assert.equal(before.status, 403)
  assert.equal(before.body.includes(secretText), false)

  const attack = await request(port, virtualModulePath(id, { asImport }))
  assert.equal(attack.body.includes(secretText), false)

  const after = await request(port, fsPath)
  assert.equal(after.status, 403)
  assert.equal(after.body.includes(secretText), false)
}

async function assertNoCodeExecution(port, idForMarker) {
  const marker = path.join(tmpdir(), `vite-cve-marker-${randomBytes(8).toString('hex')}`)
  rmSync(marker, { force: true })
  try {
    await request(port, virtualModulePath(idForMarker(marker)))
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(marker, { force: true })
  }
}

test('__vite-browser-external cannot add an outside file to the dev-server allow list', async () => {
  const outside = outsideFile('secret')
  try {
    await withDevServer((port) =>
      assertOutsideFileStaysHidden(port, browserExternalId(importSuffix(outside.file)), outside.file),
    )
  } finally {
    outside.cleanup()
  }
})

test('__vite-browser-external cannot expose an outside file whose name has an extension', async () => {
  const outside = outsideFile('secret.txt')
  try {
    await withDevServer((port) =>
      assertOutsideFileStaysHidden(
        port,
        browserExternalId(importSuffix(outside.file)),
        outside.file,
        { asImport: true },
      ),
    )
  } finally {
    outside.cleanup()
  }
})

test('__vite-optional-peer-dep cannot add an outside file to the dev-server allow list', async () => {
  const outside = outsideFile('secret')
  try {
    await withDevServer((port) =>
      assertOutsideFileStaysHidden(port, optionalPeerId(importSuffix(outside.file)), outside.file),
    )
  } finally {
    outside.cleanup()
  }
})

test('__vite-optional-peer-dep cannot expose an outside file whose name has an extension', async () => {
  const outside = outsideFile('secret.txt')
  try {
    await withDevServer((port) =>
      assertOutsideFileStaysHidden(
        port,
        optionalPeerId(importSuffix(outside.file)),
        outside.file,
        { asImport: true },
      ),
    )
  } finally {
    outside.cleanup()
  }
})

test('__vite-browser-external does not evaluate request-controlled import.meta.glob options', async () => {
  await withDevServer((port) =>
    assertNoCodeExecution(port, (marker) => browserExternalId(codeExecutionSuffix(marker))),
  )
})

test('__vite-optional-peer-dep does not evaluate request-controlled import.meta.glob options', async () => {
  await withDevServer((port) =>
    assertNoCodeExecution(port, (marker) => optionalPeerId(codeExecutionSuffix(marker))),
  )
})
