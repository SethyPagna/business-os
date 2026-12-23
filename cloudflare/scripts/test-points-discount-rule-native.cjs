// POST /api/sales checks the points discount against the points spent, with the body shape the till sends.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const { createHash } = require('node:crypto'), { build } = require('esbuild'), { Miniflare, Log, LogLevel } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')
const root = process.env.POINTS_DISCOUNT_BASELINE || path.resolve(__dirname, '..')
const script = `
import worker from './src/index.ts';
import { executeRawStockTransaction } from './src/lib/stockTransaction.ts';
let active=[],wrapped;
const note=(sql,r)=>active.push({sql,rows:r.results?.length||0});
function statement(sql,s){return {inner:s,sql,bind(...v){return statement(sql,s.bind(...v))},async all(){const r=await s.all();note(sql,r);return r},async run(){const r=await s.run();note(sql,r);return r},async first(c){const r=await this.all();return c?r.results[0]?.[c]??null:r.results[0]??null}}}
export default {async fetch(request,env,ctx){
const input=await request.json();
if(input.op==='seed'){for(const s of input.statements){try{await env.DB.prepare(s.sql).bind(...(s.params||[])).run()}catch(e){return Response.json({error:String(e),sql:s.sql})}}return Response.json({ok:true})}
if(input.op==='seedStock'){try{await executeRawStockTransaction(env.DB,input.statements.map(s=>env.DB.prepare(s.sql).bind(...(s.params||[]))));return Response.json({ok:true})}catch(error){return Response.json({error:String(error)})}}
if(input.op==='read')return Response.json((await env.DB.prepare(input.sql).all()).results);
if(!wrapped)wrapped={prepare:sql=>statement(sql,env.DB.prepare(sql)),async batch(items){const r=await env.DB.batch(items.map(x=>x.inner));r.forEach((v,i)=>note(items[i].sql,v));return r}};
active=[];const pending=[];const saved=globalThis.caches;globalThis.caches={default:{match:async()=>undefined,put:async()=>{},delete:async()=>false}};
const headers={cookie:'bos_session='+input.token,origin:'https://admin.scope.example','content-type':'application/json'};
const response=await worker.fetch(new Request('https://admin.scope.example'+input.path,{method:input.method||(input.body?'POST':'GET'),headers,...(input.body?{body:JSON.stringify(input.body)}:{})}),{...env,DB:wrapped,BROADCAST_HUB:{idFromName:n=>n,get:()=>({fetch:async()=>Response.json({recipients:0})})}},{waitUntil(p){pending.push(p)},passThroughOnException(){}});
await Promise.allSettled(pending);globalThis.caches=saved;return Response.json({status:response.status,body:await response.text().then(text=>{try{return JSON.parse(text)}catch{return text}}),log:active});
}};`
async function main() {
  const bundle = await build({ stdin: { resolveDir: root, loader: 'ts', contents: script }, bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', external: ['node:*', 'cloudflare:workers'], logLevel: 'silent' })
  const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'], port: 0, d1Databases: ['DB'], kvNamespaces: ['CACHE'], bindings: { PLAN_TIER: 'free', BUSINESS_OS_ADMIN_URL: 'https://admin.scope.example' }, log: new Log(LogLevel.ERROR) })
  const call = async input => {
    const response = await mf.dispatchFetch('http://local/', { method: 'POST', body: JSON.stringify(input) })
    const text = await response.text()
    try { return JSON.parse(text) } catch { throw new Error(input.op + ': ' + text) }
  }
  const seed = async statements => { const r = await call({ op: 'seed', statements }); assert.equal(r.ok, true, JSON.stringify(r)) }
  try {
    const files = fs.readdirSync(path.join(root, 'migrations')).filter(n => n.endsWith('.sql')).sort()
    const list = []
    for (const name of files) {
      for (const sql of split(fs.readFileSync(path.join(root, 'migrations', name), 'utf8'))) {
        if (name === '0098_user_aliases.sql' && /^INSERT OR IGNORE INTO user_aliases/i.test(sql.trim())) continue
        list.push({ sql })
      }
    }
    for (let i = 0; i < list.length; i += 50) await seed(list.slice(i, i + 50))
    const token = 'synthetic-points-rule-session', hash = createHash('sha256').update(token).digest('hex')
    const setting = (key, value) => ({ sql: 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', params: [key, value] })
    await seed([
      { sql: "INSERT OR IGNORE INTO roles(code,name,permissions) VALUES('admin','Administrator','{\"all\":true}')" },
      { sql: "INSERT INTO users(id,username,name,password,role_id,permissions,is_active) SELECT 71,'synthetic-rule','Rule admin','fixture',id,'{\"all\":true}',1 FROM roles WHERE code='admin' LIMIT 1" },
      { sql: 'INSERT INTO user_sessions(user_id,token_hash,created_at,expires_at,last_seen_at) VALUES(71,?,?,?,?)', params: [hash, new Date(Date.now() - 3600000).toISOString(), new Date(Date.now() + 86400000).toISOString(), new Date().toISOString()] },
      setting('loyalty_points_enabled', 'true'), setting('customer_portal_points_basis', 'usd'), setting('customer_portal_points_per_usd', '1.5'),
      setting('customer_portal_redeem_points', '10'), setting('customer_portal_redeem_value_usd', '0.25'), setting('customer_portal_redeem_value_khr', ''),
      setting('exchange_rate', '4100'),
      { sql: "INSERT INTO customers(id,name,membership_number) VALUES(9901,'Synthetic rule member','LC-9901')" },
      { sql: "INSERT INTO sales(id,receipt_number,customer_id,total_usd,total_khr,sale_status,loyalty_accrual) VALUES(9003,'POINTS-EARNED',9901,140,574000,'completed',1)" },
      { sql: "INSERT INTO branches(id,name,role,is_default,is_active) VALUES(1,'Synthetic shop','shop',1,1)" },
    ])
    const stock = await call({ op: 'seedStock', statements: [
      { sql: "INSERT INTO products(id,name,sku,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) VALUES(10,'Powder','RULE-PRODUCT',10,9.5,38950,4,16400,1)" },
      { sql: 'INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(10,1,10)' },
      { sql: "INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,expiry_date,received_at,is_active,batch_number) VALUES(500,10,'rule-lot','RULE-LOT','2027-06-01','2026-09-01',1,1)" },
      { sql: 'INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(500,1,10)' },
    ] })
    assert.equal(stock.ok, true, JSON.stringify(stock))
    const request = (p, body) => call({ path: p, token, body })
    const checkout = (id, points, usd, khr) => ({
      offline_owner: { version: 1, actor_id: 71, organization_id: null, authority: 'https://admin.scope.example', runtime: 'cloudflare-workers' },
      client_request_id: id, money_precision_version: 1, branch_id: 1,
      customer_name: 'Synthetic rule member', customer_id: 9901, customer_membership_number: 'LC-9901', customer_phone: null, customer_address: null,
      items: [{ product_id: 10, id: 10, name: 'Powder', quantity: 1, branch_id: 1, batch_id: 500, price_usd: 9.5, price_khr: 38950, applied_price_usd: 9.5, applied_price_khr: 38950,
        client_line_key: 'rule-line', pricing_source: 'selling', pricing_quote: { gross_usd: 9.5, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 9.5, total_khr: 38950 } }],
      discount_usd: 0, discount_khr: 0,
      membership_discount_usd: usd, membership_discount_khr: khr, membership_points_redeemed: points, loyalty_accrual: false,
      exchange_rate: 4100, payment_method: 'Cash', payment_currency: 'USD', amount_paid_usd: Number((9.5 - usd).toFixed(2)), amount_paid_khr: 0,
    })
    const recorded = async id => (await call({ op: 'read', sql: "SELECT COUNT(*) n FROM sales WHERE client_request_id='" + id + "'" }))[0].n
    const refuse = async (id, points, usd, khr, code) => {
      const r = await request('/api/sales', checkout(id, points, usd, khr))
      assert.equal(r.status, 400, id + ' ' + JSON.stringify(r.body))
      assert.equal(r.body.code, code, id + ' ' + JSON.stringify(r.body))
      assert.ok(typeof r.body.error === 'string' && r.body.error.length < 80, id)
      assert.equal(await recorded(id), 0, id + ' records nothing')
    }
    const accept = async (id, points, usd, khr) => {
      const r = await request('/api/sales', checkout(id, points, usd, khr))
      assert.equal(r.status, 200, id + ' ' + JSON.stringify(r.body))
      assert.equal(await recorded(id), 1, id + ' is recorded once')
      const row = (await call({ op: 'read', sql: "SELECT membership_points_redeemed p, membership_discount_usd u, membership_discount_khr k FROM sales WHERE client_request_id='" + id + "'" }))[0]
      assert.deepEqual([row.p, row.u, row.k], [points, usd, khr], id + ' stores the figures the till sent')
    }
    await refuse('rule-zero-points', 0, 0.5, 2050, 'membership_discount_without_points')
    await refuse('rule-half-unit', 15, 0.25, 1025, 'membership_points_not_whole_units')
    await refuse('rule-usd-above', 20, 0.51, 2091, 'membership_discount_above_points_value')
    await refuse('rule-khr-above', 20, 0.5, 10001, 'membership_discount_above_points_value')
    await accept('rule-honest-v1', 20, 0.5, 2050)
    await accept('rule-honest-older', 30, 0.75, 15000)
    await accept('rule-basket-capped', 100, 1, 4100)
    console.log('PASS points discount rule on POST /api/sales: honest v1, older and basket-capped sales recorded as sent; zero points, half unit, usd above and khr above refused with codes and nothing recorded')
  } finally { await mf.dispose() }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
