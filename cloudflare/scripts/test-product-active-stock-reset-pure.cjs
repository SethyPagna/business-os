const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const fixture = require('./test-product-active-stock-products-route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const { rawDb, db, seed } = fixture
db.staging = db
const originalPrepare = db.prepare.bind(db)
db.prepare = sql => {
 const statement = originalPrepare(sql), run = statement.run
 statement.run = params => { const result = run(params); return {...result,lastInsertRowid:Number(result.meta.last_row_id),changes:result.meta.changes} }
 return statement
}
const guard = require('./harness/product_stock_guard.cjs')
let actor, backupFails = false, backupCalls = 0, duringBackup = null
let stockTransaction
function load(name, dependencies = {}) {
  const file = path.join(__dirname, '../src', name)
  const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', output)(mod, mod.exports, id => {
    if (Object.hasOwn(dependencies, id)) return dependencies[id]
    if (id === './stockTransaction' || id === '../lib/stockTransaction') return stockTransaction
    if (!id.startsWith('.')) return require(id)
    throw new Error(`Unmapped reset dependency ${id}`)
  })
  return mod.exports
}
stockTransaction = load('lib/stockTransaction.ts')
const core = load('lib/coreDataInvariants.ts', {
 './db': {getDb:()=>db}, './productStockGuard':guard,
 './customTableName':load('lib/customTableName.ts'), './sqlBinding':load('lib/sqlBinding.ts'), './passwordHash':{hashPassword:async()=> 'test-hash'}, './passwordPolicy':load('lib/passwordPolicy.ts'), './roleDefaults':load('lib/roleDefaults.ts'),
})
const backup = async()=>{backupCalls++; if(backupFails) throw new Error('fixture backup refused'); duringBackup?.()}
const noop = async()=>{}
const { withStepUp } = require('./harness/step_up_lib.cjs')
const app = withStepUp(load, 'routes/system.ts', {
 hono:require('hono'), '../lib/auth':{closeLiveConnections:async()=>{},requireAuth:async(c,next)=>{c.set('user',actor);return next()}},
 '../lib/permissions':load('lib/permissions.ts'), '../lib/db':{getDb:()=>db}, '../lib/audit':{audit:noop,auditRefusalOnce:noop},
 '../lib/dataIntegrity':{}, '../lib/contactDeleteGuard':load('lib/contactDeleteGuard.ts'), '../lib/productStockGuard':guard,
 '../lib/r2':{listObjects:async()=>[],deleteObject:noop,deleteObjectsBulk:async()=>({deleted:0,errors:[]})},
 '../lib/imageVariantStore':{variantKeysForUploadKeys:()=>[]}, '../lib/productProposals':{removeProposals:async()=>{}},'../lib/uploadReferences':load('lib/uploadReferences.ts'), '../lib/importRetention':{}, '../lib/media':{sanitizeMediaList:x=>x},
 '../lib/coreDataInvariants':{...core,dropAllCustomTables:async()=>[]},
 '../lib/backup':{BACKUP_TABLES: ['sales', 'products', 'customers'], WRITTEN_BY_THE_APP: [], readBackBackup: async () => null,createBackupForReset:async()=>{await backup();return{ready:true,copied:0,total:0}},createSectionBackup:async(env,tables)=>{assert.ok(tables.includes('damaged_stock_lots'));await backup();return{key:'s'}}},
 '../durable-objects/broadcastHub':{broadcast:noop}, '../lib/cache':{bumpVersion:noop,bumpVersions:noop}, '../lib/errorReporting':{},
 '../lib/rateLimit':{}, '../lib/actorSnapshot':{actorSnapshot:u=>u.username}, '../lib/planTier':load('lib/planTier.ts'),
 '../lib/currentPasswordGuard':{verifyCurrentPassword:async(c,ids,password)=>({ok:password==='current-secret'}),CURRENT_PASSWORD_RATE_LIMITED_ERROR:'rate limited'},
}).default
const env={DB:db,ASSETS:{},BUSINESS_OS_ADMIN_PASSWORD:'seed-secret',CACHE:{get:async()=>null,put:noop}}
const context={waitUntil:p=>p.catch(()=>{}),passThroughOnException(){}}
const phrases={sales:'RESET SALES',products:'RESET PRODUCTS',all:'DELETE ALL DATA',factory:'FACTORY RESET'}
// What the session lookup puts on the request: the account row joined to its role.
const sessionOf = id => rawDb.prepare('SELECT u.id,u.username,u.role_id,u.permissions,r.code AS role_code,r.permissions AS role_permissions FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id=@id').get({id})
function setup(id = 901) {
 seed('batch')
 rawDb.exec("INSERT OR IGNORE INTO roles(id,name,code,is_system,permissions) VALUES(901,'Default admin','admin',1,'{\"all\":true}'),(902,'Other admin','admin',0,'{}'),(903,'Manager','manager',1,'{\"backup_restore\":true}'),(904,'Seller','seller',0,'{\"backup\":true}')")
 rawDb.exec('UPDATE roles SET is_system=1 WHERE id=901')
 rawDb.exec("DELETE FROM users WHERE id IN(901,902,903,904,905); INSERT INTO users(id,username,name,password,role_id,is_active,permissions) VALUES(901,'admin','Default admin','current-hash',901,1,'{}'),(902,'owner','Other admin','hash',902,1,'{}'),(903,'keeper','All grants','hash',904,1,'{\"all\":true}'),(904,'manager','Manager','hash',903,1,'{}'),(905,'admin2','Seller','hash',904,1,'{}')")
 seedStockFixture(rawDb, () => {
  rawDb.prepare("INSERT INTO damaged_stock_lots(product_id,product_name,branch_id,quantity,quantity_remaining,reason,condition_tag,source) VALUES(1,'Guard fixture',1,3,3,'test','damaged','return')").run()
  rawDb.prepare('UPDATE products SET stock_quantity=5 WHERE id=1').run()
 })
 rawDb.exec("DELETE FROM inventory_movements; INSERT INTO inventory_movements(product_id,product_name,branch_id,movement_type,quantity) VALUES(1,'Historical name',1,'stock_in',5)")
 actor=sessionOf(id)
 backupFails=false;backupCalls=0;duringBackup=null
}
function snapshot(){return JSON.stringify(['products','branch_stock','branch_batch_stock','damaged_stock_lots'].map(t=>rawDb.prepare(`SELECT * FROM ${t}`).all()))}
async function post(mode,patch={}) {
 const body={mode,confirm:phrases[mode],acknowledged:true,currentPassword:'current-secret',...patch}
 const response=await app.request(mode==='factory'?'/factory-reset':'/reset-data',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)},env,context)
 return {status:response.status,json:await response.json()}
}
function assertWiped(mode) {
 assert.equal(rawDb.prepare('SELECT COUNT(*) n FROM damaged_stock_lots').get().n,0)
 if(mode==='sales') assert.equal(rawDb.prepare('SELECT stock_quantity FROM products WHERE id=1').get().stock_quantity,0)
 else assert.equal(rawDb.prepare('SELECT COUNT(*) n FROM products').get().n,0)
 if(mode==='products') assert.equal(rawDb.prepare('SELECT product_name FROM inventory_movements').get().product_name,'Historical name')
}
const off = "UPDATE users SET is_active=0 WHERE id=901"
const gone = "UPDATE users SET deleted_at='2026-10-08' WHERE id=901"
async function main() {
 for(const mode of ['sales','products','all','factory']) {
  // Who may: an administrator under any name, and for the three data resets anyone holding the right.
  const may = [['the seeded admin',901],['a renamed admin',901,"UPDATE users SET username='renamed-admin' WHERE id=901"],['another administrator',902],['an all-grant account',903]]
  if(mode!=='factory') may.push(['a manager holding the right',904])
  for(const [label,id,mutate] of may) {
   setup(id); if(mutate) { rawDb.exec(mutate); actor=sessionOf(id) }
   const result=await post(mode);assert.equal(result.status,200,`${mode} ${label}: ${JSON.stringify(result)}`);assert.equal(backupCalls,1)
   assertWiped(mode)
  }
  setup(905);let before=snapshot();let result=await post(mode)
  assert.equal(result.status,403,JSON.stringify(result));assert.equal(result.json.error,'You do not have permission to perform this action');assert.equal(snapshot(),before);assert.equal(backupCalls,0)
  if(mode==='factory') {
   setup(904);before=snapshot();result=await post(mode)
   assert.equal(result.status,403,JSON.stringify(result));assert.equal(result.json.code,'factory_reset_admin_only');assert.equal(result.json.error,'Only an administrator can run a factory reset.');assert.equal(snapshot(),before);assert.equal(backupCalls,0)
  }
  // Switched off or deleted after sign-in: refused at the password step, before any backup.
  for(const mutate of [off,gone]) {
   setup();rawDb.exec(mutate);before=snapshot();result=await post(mode)
   assert.equal(result.status,403,JSON.stringify(result));assert.equal(result.json.error,'Please sign in again to continue.');assert.equal(snapshot(),before);assert.equal(backupCalls,0)
  }
  // Changed while the backup was being taken: the delete itself stops.
  for(const mutate of [off,gone,"UPDATE users SET role_id=904 WHERE id=901","UPDATE users SET permissions='{\"all\":false}' WHERE id=901"]) {
   setup();before=snapshot();duringBackup=()=>rawDb.exec(mutate);result=await post(mode)
   assert.equal(result.status,409,`${mode} ${mutate}: ${JSON.stringify(result)}`);assert.deepEqual(result.json,{success:false,code:'reset_actor_changed',error:'Your account or its rights changed, so the reset stopped.'});assert.equal(snapshot(),before)
  }
  for(const patch of [{currentPassword:undefined},{currentPassword:'wrong'}]) {
   setup();before=snapshot();result=await post(mode,patch);assert.equal(result.json.code,patch.currentPassword?'incorrect_password':'current_password_required',JSON.stringify(result));assert.equal(snapshot(),before);assert.equal(backupCalls,0)
  }
  for(const patch of [{acknowledged:undefined},{acknowledged:'true'},{confirm:undefined},{confirm:phrases[mode]+' '}]) {
   setup();before=snapshot();result=await post(mode,patch);assert.equal(result.status,400,JSON.stringify(result));assert.equal(snapshot(),before);assert.equal(backupCalls,0)
  }
  setup();backupFails=true;before=snapshot();result=await post(mode);assert.equal(result.status,500,JSON.stringify(result));assert.equal(snapshot(),before)
  setup();assert.throws(()=>rawDb.prepare('DELETE FROM products WHERE id=1').run(),/stock_transaction_required/)
  before=snapshot()
  await assert.rejects(()=>stockTransaction.executeStockTransaction(db,[{sql:'DELETE FROM products WHERE id=1'}],'once'),/product_has_stock/)
  assert.equal(snapshot(),before)
  assert.equal(rawDb.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").get().n,0)
  console.log(`PASS ${mode}: who may and who may not, repeated confirmation, backup refusal, four-ledger guarded reset`)
 }
}
if(require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
