// Replay the real Windows samples on a disposable copy. No commands are launched.
import {strict as assert} from 'node:assert'
import {join} from 'node:path'
import {cpSync,readFileSync,rmSync} from 'node:fs'
import {desktop,selectDebug} from './ui-driver.mjs'
import {children,scratch} from './bridge.mjs'
const source=process.argv[2],dir=scratch()
readFileSync(join(source,'.terra-test'))
cpSync(join(source,'state'),join(dir,'state'),{recursive:true})
let ui
try{
 ui=await desktop({dir,width:1430,height:875})
 const {page:p,b,shot}=ui
 const ordinary=await b.call('snapshot')
 assert.equal(ordinary.debugOpen,false)
 assert.ok(!ordinary.rooms.some(r=>r.sessionKind==='debug'||r.record))
 assert.equal(await p.locator('.recordings,#recordsToggle').count(),0)
 const phone=await b.call('phone',{op:'list'})
 await p.keyboard.press('Meta+Alt+Shift+KeyD')
 await p.waitForSelector('.recordings .thread.current')
 for(const [suffix,rounds,origin] of [
  ['中文调度',3,'terra'],['跨机续聊',3,'terra'],['终端识别',2,'cli'],['离线补收',4,'registered'],['额度报错',1,'terra']
 ]){
  const title='Windows · '+suffix
  await selectDebug(p,title)
  await p.waitForFunction(t=>document.querySelector('#roomTitle').textContent===t&&document.querySelector('#boardRoom').textContent===t,title)
  const s=await b.call('snapshot')
  assert.equal(children(s).length,1)
  const r=children(s)[0]
  assert.equal(r.origin,origin)
  assert.equal(r.source,(rounds===1?'codex':'wcodex')+'@terra-windows')
  assert.equal(r.turnCount,rounds)
  assert.equal(r.state,rounds===1?'failed':'done')
  assert.equal(r.watch,false)
  assert.equal(await p.locator('#subagentsRows .ai-row').count(),1)
  assert.equal(await p.locator('#monitorRows .command-row').count(),0)
  assert.match(await p.innerText('#subagentsRows'),/Windows/)
  assert.equal((await b.call('phone',{op:'list'})).total,phone.total)
  await assert.rejects(b.call('phone',{op:'read',room:s.selected}),/会话不存在/)
  const visible=s.messages.filter(m=>m.notification?.type==='ai')
  assert.equal(visible.length,origin==='cli'?1:rounds)
  assert.equal(new Set(visible.map(m=>m.id)).size,visible.length)
  assert.ok(visible.every(m=>m.link===r.id&&m.notification.terra_id===r.id&&m.notification.host==='terra-windows'))
  if(suffix==='中文调度')await shot('windows-board')
  await p.click('#subagentsRows .ai-row .review-link')
  await p.waitForSelector('#childInfo .session-code')
  await p.waitForFunction(n=>document.querySelectorAll('#childFeed .turn-title').length===n,rounds)
  assert.deepEqual(await p.locator('#childInfo .session-code').evaluateAll(list=>list.map(b=>b.dataset.id)),[r.id])
  assert.match(await p.innerText('#childInfo .agent-options'),/codex · terra-windows/)
  assert.equal(await p.locator('#childInput').isEditable(),true)
  if(origin!=='registered'){
   const receipts=await p.locator('#childFeed .turn-receipt').evaluateAll(list=>list.map(n=>n.dataset.id))
   assert.equal(new Set(receipts).size,rounds)
  }
  await p.click('#childViews [data-id=all]')
  await p.waitForSelector('#childViews [data-id=all][aria-pressed=true]')
  assert.equal(await p.locator('#subagentsRows .ai-caption span:last-child').innerText(),'· '+rounds+' 轮')
  await p.waitForFunction(n=>document.querySelectorAll('#childFeed .turn-title').length===n,rounds)
  if(suffix==='中文调度')await shot('windows-detail')
  if(origin==='cli')await shot('windows-direct')
  if(rounds===1)await shot('windows-quota')
  await p.keyboard.press('Escape')
  console.log('PASS',title,rounds,'rounds, one scoped AI, no command or phone disclosure')
 }
 await p.click('#recordsToggle')
 await p.waitForSelector('.recordings',{state:'detached'})
 assert.equal((await b.call('snapshot')).selected,ordinary.selected)
 assert.deepEqual(ui.errors,[])
}finally{
 if(ui)await ui.close()
 rmSync(dir,{recursive:true,force:true})
}
