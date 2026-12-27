import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'
import { captureActorReadScope, isActorReadScopeCurrent, invalidateActorReadChannel } from '../src/api/actorReadScope.ts'
import { directMutationRefusedBeforeWrite } from '../src/utils/directMutationRequest.ts'
import { saleStatusDisplay } from '../src/utils/saleStatusDisplay.ts'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'src/components/sales/Sales.tsx'), 'utf8')
const start = source.indexOf('  const handleBulkStatusUpdate = async')
const end = source.indexOf('  const exportVisibleSales =', start)
const handler = ts.transpileModule(`${source.slice(start,end)}; return handleBulkStatusUpdate`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const selected = [{id:1,sale_status:'awaiting_payment',updated_at:'v1'},{id:2,sale_status:'completed',updated_at:'v2'}]
const storage = new Map<string,string>()
let calls: Record<string,unknown>[] = [], notices: string[] = [], selection: unknown, loads=0, historyLoads=0, reject=false
let statusPrompt: unknown
const frozen = {current:[] as unknown[]}
const context = {
  selectedSales:selected, canBulkSales:true, canChangeSaleStatus:true, bulkStatusInFlightRef:{current:false}, bulkStatusSelectionRef:frozen, bulkStatusSaving:'',
  beginSingleAction:()=>true, finishSingleAction:()=>{}, setCancelPrompt:()=>{}, setStatusPrompt:(value:unknown)=>{statusPrompt=value},
  translateOr:(_key:string,fallback:string)=>fallback, getStatusLabel:(value:string)=>value, transitionMovesStock:()=>false, t:()=>'', setBulkStatusSaving:()=>{},
  updateSalesBulkStatus:async(payload:Record<string,unknown>)=>{calls.push(payload);if(reject)throw Error('stale');return {changedCount:1,unchangedCount:1}},
  setSelectedIds:(value:unknown)=>{selection=value}, loadSales:async()=>{loads++},actionHistory:{refreshServerItems:async()=>{historyLoads++}},
  notify:(value:string)=>{notices.push(value)},getErrorMessage:(error:Error)=>error.message,
  sessionStorage:{getItem:(key:string)=>storage.get(key)||null,setItem:(key:string,value:string)=>storage.set(key,value),removeItem:(key:string)=>storage.delete(key)},
  window:{dispatchEvent:()=>{}},CustomEvent:class { constructor(_name:string,_payload:unknown){} },crypto:globalThis.crypto,
  pendingBulkRequest:null as Record<string,unknown>|null, directMutationRefusedBeforeWrite, saleStatusDisplay,
  savePendingBulkRequest:(request:Record<string,unknown>|null)=>{
    context.pendingBulkRequest=request
    if(request) storage.set('pending',JSON.stringify(request)); else storage.delete('pending')
  },
}
const run = async(status:string,extra?:Record<string,unknown>|null,confirmed?:boolean,retryOriginal?:boolean) => new Function(...Object.keys(context),handler)(...Object.values(context))(status,extra,confirmed,retryOriginal)
await run('completed')
assert.ok(statusPrompt);assert.equal(calls.length,0)
selected[0].updated_at='background-refresh'
await run('completed',null,true)
assert.equal(calls.length,1);assert.ok(!('skip_stock' in calls[0]),'the retired tick is never sent')
assert.equal((calls[0].items as Array<{expected_updated_at:string}>)[0].expected_updated_at,'v1')
assert.equal(loads,1);assert.equal(historyLoads,1)
assert.ok(selection instanceof Set && selection.size===0)
assert.match(notices.at(-1)!,/Updated 1 sales; 1 unchanged/)
console.log('PASS confirmation freezes displayed states; one request with no skip flag; exact counts and one refresh')

reject=true;selection='retained';loads=0;historyLoads=0;calls=[]
await run('completed',null,true)
const retryId=calls[0].client_request_id
const originalBody=JSON.stringify(calls[0])
// Normal reopen after websocket refresh must not create another request.
selected[0].sale_status='completed';selected[0].updated_at='committed-v3'
await run('awaiting_delivery')
assert.equal(calls.length,1)
// Simulate reload (only persisted original body survives), with no selection.
context.pendingBulkRequest=JSON.parse(storage.get('pending')!)
selected.splice(0)
await run('completed',null,true,true)
assert.equal(calls[1].client_request_id,retryId)
assert.equal(JSON.stringify(calls[1]),originalBody)
assert.equal(selection,'retained');assert.equal(loads,0);assert.equal(historyLoads,0)
console.log('PASS lost response + refreshed states + normal reopen + reload retain exact original request and id')

context.savePendingBulkRequest(null);calls=[];statusPrompt=null
selected.push(...Array.from({length:50},(_,id)=>({id:id+1,sale_status:'completed',updated_at:'v1'})))
await run('awaiting_delivery')
assert.equal(calls.length,0);assert.equal(statusPrompt,null);assert.match(notices.at(-1)!,/at most 25/)
selected.splice(25)
await run('awaiting_delivery')
assert.ok(statusPrompt);assert.equal(calls.length,0)
console.log('PASS 50-row selection blocked before confirmation; 25 rows can confirm; no silent chunking')

{
  const refusal = Object.assign(Error('Sale 1 changed. Refresh before retrying.'), { status: 409 })
  let refuse: unknown = refusal
  context.updateSalesBulkStatus = async (payload: Record<string, unknown>) => { calls.push(payload); throw refuse }
  calls = []; loads = 0
  selected.splice(1)
  await run('completed', { skip_stock: false }, true)
  assert.equal(calls.length, 1)
  assert.equal(context.pendingBulkRequest, null, 'a first send the Worker refused before writing does not lock bulk status')
  assert.equal(loads, 1, 'the refused rows are reloaded so the next group starts from their current versions')
  refuse = Error('lost')
  await run('completed', { skip_stock: false }, true)
  const frozenId = (context.pendingBulkRequest as Record<string, unknown> | null)?.client_request_id
  assert.ok(frozenId, 'an unknown outcome stays frozen')
  refuse = refusal
  await run('completed', null, true, true)
  assert.equal((context.pendingBulkRequest as Record<string, unknown> | null)?.client_request_id, frozenId, 'a refused Retry proves nothing about the earlier send')
  context.savePendingBulkRequest(null)
  console.log('PASS a refused first bulk send is released and reloaded; unknown and retried sends stay frozen')
  // A request saved before the update can carry the retired tick: the Worker refuses it, so the Retry card must go.
  refuse = Error('lost')
  await run('completed', null, true)
  assert.ok(context.pendingBulkRequest)
  refuse = Object.assign(Error('Stock cannot be left out of a status change. Nothing was changed.'), { status: 400, code: 'sale_skip_stock_retired' })
  await run('completed', null, true, true)
  assert.equal(context.pendingBulkRequest, null, 'a refused saved request is cleared')
  console.log('PASS a saved request refused as sale_skip_stock_retired is cleared')
}

const transport=fs.readFileSync(path.join(root,'src/api/salesTransport.ts'),'utf8')
assert.match(transport,/navigator.onLine === false/)
assert.match(transport,/route\('sales:bulkStatus',[^\n]*null, true\)/)
assert.doesNotMatch(source.slice(start,end),/pushAction|runConcurrentTasks|updateSaleStatus\(/)
const history=fs.readFileSync(path.join(root,'src/utils/actionHistory.ts'),'utf8')
assert.match(history,/expected_generation: payload.generation/)
assert.match(history,/navigator.onLine === false/)
for(const language of ['en','km']) {
  const labels=JSON.parse(fs.readFileSync(path.join(root,`src/lang/${language}.json`),'utf8'))
  for(const key of ['sale_bulk_status_result','sale_bulk_history_summary','sale_bulk_history_details']) assert.ok(labels[key])
}
console.log('PASS online-only transport, server replay generation, no duplicate closure/history, EN/KM strings')

// Execute actual transport and actual cache functions, with a warm history cache.
const http=fs.readFileSync(path.join(root,'src/api/http.ts'),'utf8')
const cacheCode=http.slice(http.indexOf('export function cacheGet('),http.indexOf('// Y18:'))
const cacheStateStart=http.indexOf('const _cache:')
const cacheStateEnd=http.indexOf('const CACHE_TTL',cacheStateStart)
const clearInflightStart=http.indexOf('function clearInflight(')
assert.ok(cacheStateStart>=0 && cacheStateEnd>cacheStateStart && clearInflightStart>=0)
const cacheState=http.slice(cacheStateStart,cacheStateEnd)
const clearInflight=http.slice(clearInflightStart,http.indexOf('\n}',clearInflightStart)+2)
const cache=new Function('captureActorReadScope','isActorReadScopeCurrent','invalidateActorReadChannel',ts.transpileModule(`${cacheState}; const CACHE_TTL=20000; ${clearInflight}; ${cacheCode.replace(/export /g,'')}; return {cacheGet,cacheSet,cacheInvalidate,_inflight,_inflightStartedAt,_readCacheTokens}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(captureActorReadScope,isActorReadScopeCurrent,invalidateActorReadChannel)
cache.cacheSet('actionHistory:get:sales',[])
assert.deepEqual(cache.cacheGet('actionHistory:get:sales'),[], 'history cache is genuinely warm under the actual actor scope before the mutation')
cache._inflight['actionHistory:get:sales']=Promise.resolve([])
cache._inflightStartedAt['actionHistory:get:sales']=Date.now()
const historyRead={channel:'actionHistory:get:sales',valid:true,pending:1}
const unrelatedRead={channel:'customers:search:keep',valid:true,pending:1}
cache._readCacheTokens.add(historyRead)
cache._readCacheTokens.add(unrelatedRead)
const transportCode=transport.slice(transport.indexOf('export async function updateSalesBulkStatus'),transport.indexOf('export function createSaleWithoutWriteDedupe'))
const write=new Function('route','apiFetch','cacheInvalidate','navigator','confirmServerReachable',ts.transpileModule(`${transportCode.replace('export ','')}; return updateSalesBulkStatus`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(async(_key:string,fn:()=>unknown)=>fn(),async()=>({actionHistoryId:7}),cache.cacheInvalidate,{onLine:true},async()=>true)
await write({client_request_id:'test',items:[],target_status:'completed'})
assert.equal(cache.cacheGet('actionHistory:get:sales'),null)
assert.equal(cache._inflight['actionHistory:get:sales'],undefined)
assert.equal(cache._inflightStartedAt['actionHistory:get:sales'],undefined)
assert.equal(historyRead.valid,false,'a pre-mutation history read must not refill the invalidated cache')
assert.equal(unrelatedRead.valid,true,'unrelated pending reads retain their cache ownership')
console.log('PASS actual bulk transport invalidates warm actionHistory cache before resolving')

// Execute the production persistence hooks, not a signature-only test shim.
const persistenceStart=source.indexOf('  const bulkRetryKey =')
const persistenceSource=source.slice(persistenceStart,source.indexOf('  useEffect(() => {',persistenceStart))
const persistenceCode=ts.transpileModule(`${persistenceSource}; return {pendingBulkRequest,savePendingBulkRequest}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
const mount=(actor:number,unavailable=false)=>new Function('user','useState','useRef','useMemo','sessionStorage',persistenceCode)(
  {id:actor},(initial:unknown)=>[initial,()=>{}],(initial:unknown)=>({current:initial}), (fn:()=>unknown)=>fn(),
  unavailable ? {getItem:()=>{throw Error('blocked')},setItem:()=>{throw Error('blocked')},removeItem:()=>{throw Error('blocked')}} : context.sessionStorage,
)
const persistedRequest=JSON.parse(originalBody)
mount(7).savePendingBulkRequest(persistedRequest)
assert.deepEqual(mount(7).pendingBulkRequest,persistedRequest)
assert.equal(mount(8).pendingBulkRequest,null)
mount(7).savePendingBulkRequest(null)
assert.equal(mount(7).pendingBulkRequest,null)
assert.equal(mount(7,true).pendingBulkRequest,null)
assert.doesNotThrow(()=>mount(7,true).savePendingBulkRequest(persistedRequest))
for(const language of ['en','km']) {
  const labels=JSON.parse(fs.readFileSync(path.join(root,`src/lang/${language}.json`),'utf8'))
  for(const key of ['sale_bulk_limit','sale_bulk_pending','sale_bulk_retry','sale_bulk_discard','sale_bulk_discard_warning']) assert.ok(labels[key])
}
assert.match(source,/handleBulkStatusUpdate\(pendingBulkRequest.target_status, null, true, true\)/)
// FX-ui: the discard question is the shared ConfirmDialog, not window.confirm.
assert.match(source,/const confirmDiscardRetry = useCallback\(\(\) => askToConfirm\(\{[\s\S]*?message: translateOr\('sale_bulk_discard_warning'/)
assert.match(source,/void confirmDiscardRetry\(\)\.then\(\(confirmed\) => \{ if \(confirmed\) savePendingBulkRequest\(null\) \}\)/)
assert.doesNotMatch(source,/window\.confirm\(/)
console.log('PASS real persistence hooks restore full request after remount, isolate actor, discard and tolerate storage failures; EN/KM retry UX')
