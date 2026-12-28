// Vite's dev server for one test. Import createServer from here, not from 'vite'.
// Vite empties its folder of prepared packages when a server with other plugins starts on it, even under a test that is still being served from it: the page
// then gets "504 (Outdated Optimize Dep)" and never finishes. Tests run side by side, so every run has a folder of its own, removed at the end.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer as start, type InlineConfig, type ViteDevServer } from 'vite'

export { transformWithEsbuild } from 'vite'

export async function createServer(config: InlineConfig): Promise<ViteDevServer> {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bos-vite-'))
  process.once('exit', () => {
    try { fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* still held; left for the system's clean-up */ }
  })
  return await start({ cacheDir, ...config })
}
