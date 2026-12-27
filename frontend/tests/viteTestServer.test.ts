// Tests that run side by side must not take Vite's prepared packages from each other (viteTestServer.ts).
// 1. The fault itself, with Vite as it comes: a second server with another plugin starts on the same folder, and the first can no longer serve a package
//    that its page asks for a moment later (504). 2. The same two servers through viteTestServer.ts: served. 3. No test starts Vite on the shared folder.
//
// Run: node tests/viteTestServer.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as vite from 'vite'
import { createServer } from './viteTestServer.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bos-vite-two-servers-'))
// Without a package.json here Vite looks for one further up and keeps its folder there.
fs.writeFileSync(path.join(root, 'package.json'), '{"private":true}')
for (const name of ['now', 'later']) {
  const dir = path.join(root, 'node_modules', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = '${name}'`)
}

type Start = (config: vite.InlineConfig) => Promise<vite.ViteDevServer>
async function page(start: Start, plugin: string, packages: string[]) {
  const id = `virtual:${plugin}`
  const server = await start({
    root, configFile: false, logLevel: 'silent', appType: 'custom', server: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: plugin,
      resolveId: (source) => (source === id ? `\0${id}` : null),
      // The first package with the page, the others on demand, like the code behind a button.
      load: (source) => (source === `\0${id}` ? packages.map((name, index) => (index ? `window.${name} = () => import('${name}')` : `import '${name}'`)).join('\n') : null),
    }],
  })
  await server.listen()
  const address = server.httpServer!.address() as { port: number }
  const get = async (url: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${url}`)
    return { status: response.status, text: await response.text() }
  }
  const code = (await get(`/@id/${id}`)).text
  const urls = Object.fromEntries(packages.map((name) => [name, new RegExp(`["']([^"'\\s]*/deps/${name}\\.js[^"'\\s]*)["']`).exec(code)?.[1] || '']))
  assert.ok(Object.values(urls).every(Boolean), `the page names its prepared packages: ${code}`)
  return { server, get: (name: string) => get(urls[name]) }
}

async function twoTests(start: Start): Promise<number> {
  const first = await page(start, 'first-test', ['now', 'later'])
  assert.equal((await first.get('now')).status, 200, 'the first page starts well')
  const second = await page(start, 'second-test', ['now'])
  assert.equal((await second.get('now')).status, 200, 'the second page starts well')
  const { status, text } = await first.get('later')
  if (status === 200) assert.match(text, /later/)
  await first.server.close()
  await second.server.close()
  return status
}

const unsafe = (source: string): boolean => /import \{[^}]*\bcreateServer\b[^}]*\} from 'vite'/.test(source) && !/\bcacheDir\b|noDiscovery: true/.test(source)

try {
  assert.equal(await twoTests(vite.createServer), 504, 'control: on one folder the second server takes the packages of the first')
  assert.equal(await twoTests(createServer), 200, 'with a folder each both pages are served')

  assert.ok(unsafe("import { createServer, transformWithEsbuild } from 'vite'\nawait createServer({ root })"), 'control: the rule sees a server on the shared folder')
  assert.ok(!unsafe("import { createServer } from './viteTestServer.ts'\nawait createServer({ root })"))
  // These two get their folder on another branch; the names go out when it is merged.
  const later = ['resolveBrowserFixture.ts', 'foldPhoneTapOutside.test.ts']
  const files = fs.readdirSync(import.meta.dirname).filter((name) => /\.(ts|mjs|cjs)$/.test(name) && !later.includes(name))
  assert.ok(files.length > 500, `the rule reads the test folder (${files.length} files)`)
  assert.deepEqual(files.filter((name) => unsafe(fs.readFileSync(path.join(import.meta.dirname, name), 'utf8'))), [], "these start Vite on the shared folder: import createServer from './viteTestServer.ts'")
  // A folder named in the test itself must be named in one test only.
  const named = files.flatMap((name) => [...fs.readFileSync(path.join(import.meta.dirname, name), 'utf8').matchAll(/cacheDir\s*[:=]\s*(?:path\.)?join\(\w+(?:\(\))?, '([^']+)'\)/g)].map((match) => match[1]))
  assert.ok(named.length >= 5, `the named folders are found (${named.length})`)
  assert.deepEqual(named.filter((name, index) => named.indexOf(name) !== index), [], 'two tests name the same folder')
  console.log('PASS two test servers keep their prepared packages, and no test starts Vite on the shared folder')
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
