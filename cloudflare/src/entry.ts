// What Cloudflare starts. A fresh copy of the Worker runs this file alone and answers the addresses of src/frontDoor.ts from it; the app
// (src/index.ts) is loaded with the first request, queue message or timed job that needs it. Everything imported here is paid for by every
// fresh copy: scripts/test-light-start-pure.cjs holds the size.
import { Hono } from 'hono'
import { TrieRouter } from 'hono/router/trie-router'
import { frontDoor, hasAnswer } from './frontDoor'
import { databaseBackendRefusal } from './lib/sql/selectBackend'
import type { Env } from './index'

export { SyncUploadSession } from './durable-objects/syncUploadSession'
export { BroadcastHub } from './durable-objects/broadcastHub'

const door = new Hono<{ Bindings: Env }>({ router: new TrieRouter() }).route('/', frontDoor)
door.onError((error) => { throw error })

const app = async () => (await import('./index')).default

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (hasAnswer(door, request) && !databaseBackendRefusal(env)) {
      try { return await door.fetch(request, env, ctx) } catch { /* the app asks again, answers the error and reports it */ }
    }
    return (await app()).fetch(request, env, ctx)
  },
  queue: async (batch: MessageBatch<unknown>, env: Env) => (await app()).queue(batch, env),
  scheduled: async (controller: ScheduledController, env: Env, ctx: ExecutionContext) => (await app()).scheduled(controller, env, ctx),
}
