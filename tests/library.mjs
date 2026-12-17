// Exercise the live desktop catalogue against a disposable copy of preserved sessions.
import assert from 'node:assert/strict'
import {cpSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {scratch,current} from './bridge.mjs'
import {desktop,selectDebug} from './ui-driver.mjs'
const seed=process.argv[2]
readFileSync(join(seed,'.terra-test'))
const dir=scratch()
let ui,p,b
async function open(){
 ui=await desktop({dir,width:1120,height:520})
 p=ui.page
 b=ui.b
}
async function close(){
 const errors=ui.errors
 await ui.close()
 ui=null
 assert.deepEqual(errors,[])
}
const active=async title=>{
 try{await p.waitForFunction(t=>document.querySelector('#roomTitle').textContent===t&&document.querySelector('#boardRoom').textContent===t,title)}
 catch(e){
  console.error('expected',title,'stored',current(await b.call('snapshot')).title,'shown',await p.evaluate(()=>['#roomTitle','#boardRoom','#flash'].map(s=>document.querySelector(s)?.textContent)))
  await ui.shot('catalog-error')
  throw e
 }
}
const folded=async()=>{
 assert.equal(await p.locator('.recordings,#recordsToggle').count(),0)
 const s=await b.call('snapshot')
 assert.ok(!s.debugOpen&&s.rooms.every(r=>r.sessionKind==='chat'&&!r.record))
}
const reveal=async()=>{
 await p.keyboard.press('Meta+Alt+Shift+KeyD')
 await p.waitForSelector('.recordings .thread.current')
}
try{
 await open()
 assert.equal(await p.isVisible('.recordings'),false)
 await close()
 rmSync(join(dir,'state'),{recursive:true,force:true})
 cpSync(join(seed,'state'),join(dir,'state'),{recursive:true})
 await open()
 await folded()
 const ordinary=(await b.call('snapshot')).selected
 const phone=await b.call('phone',{op:'list'})
 assert.ok(!phone.rooms.some(r=>r.record||r.sessionKind==='debug'))
 await reveal()
 const records=(await b.call('snapshot')).rooms.filter(r=>!r.parent&&r.sessionKind==='debug')
 assert.ok(records.length>=20)
 assert.equal((await b.call('phone',{op:'list'})).total,phone.total)
 await assert.rejects(b.call('phone',{op:'read',room:records[0].id}),/会话不存在/)
 assert.equal(await p.locator('#recordThreads .thread').count(),6)
 assert.equal(Number(await p.innerText('#recordsToggle .count-small')),records.length)
 await p.click('#recordPager [aria-label=下一页]')
 assert.equal(await p.innerText('#recordPager span'),'2 / '+Math.ceil(records.length/6))
 assert.equal(await p.locator('#recordThreads').evaluate(n=>n.scrollTop),0)
 await p.click('#recordPager [aria-label=上一页]')
 let selected
 for(const [title,turns,origin] of [['Terra 工具识别与回执',3,'Terra 调度'],['Terra Subagent 跨账号续聊',2,'Terra 调度'],['Codex 原生三轮追问',3,'Codex 原生']]){
  await selectDebug(p,title)
  await active(title)
  const mainId=(await b.call('snapshot')).selected
  assert.equal(await p.locator('#roomSession .session-code').count(),1)
  assert.equal(await p.getAttribute('#roomSession .session-code','data-id'),mainId)
  assert.equal(await p.innerText('#roomSession .sid-title'),'Session ID')
  const native=origin==='Codex 原生'
  const source=native?'Codex 原生':'wcodex'
  const done=p.locator('#timeline .event-title').filter({hasText:source}).filter({hasText:'已完成'})
  assert.equal(await done.count(),turns)
  if(native)await ui.shot('archive-native-main')
  await done.last().click()
  await p.waitForFunction(n=>document.querySelectorAll('#childFeed .turn-title').length===n,turns)
  const receipts=await p.locator('#childFeed .turn-receipt').evaluateAll(list=>list.map(n=>n.dataset.id))
  assert.equal(new Set(receipts).size,turns)
  assert.equal(await p.getAttribute('#childFeed .receipt-focus .turn-receipt','data-id'),receipts.at(-1))
  assert.ok(await p.locator('#childFeed .receipt-focus').evaluate(el=>{
   const row=el.getBoundingClientRect(),feed=el.parentElement.getBoundingClientRect()
   return row.top>=feed.top&&row.bottom<=feed.bottom
  }))
  assert.ok(receipts.every(r=>r&&r.length>20))
  assert.equal(await p.innerText('#childInfo .agent-channel'),origin)
  const child=(await b.call('snapshot')).rooms.find(r=>r.parent===mainId)
  assert.ok(child && child.id!==mainId)
  if(native)assert.equal(child.session,current(await b.call('snapshot')).session)
  assert.equal(await p.locator('#childInfo .session-code').count(),1)
  assert.equal(await p.getAttribute('#childInfo .session-code','data-id'),child.id)
  assert.equal(await p.innerText('#childInfo .sid-title'),'Session ID')
  assert.match(await p.innerText('#childInfo .access'),/免审批/)
  assert.equal(await p.getAttribute('#childViews [data-id=key]','aria-pressed'),'true')
  assert.equal(await p.isEnabled('#childInput'),true)
  assert.equal(await p.locator('#childInfo').evaluate(n=>n.scrollHeight<=n.clientHeight+1),true)
  assert.equal(await p.locator('#childInfo .agent-options dd').nth(1).evaluate(n=>n.textContent.length>0),true)
  await ui.shot(native?'archive-native':turns===2?'archive-terra':'archive-ai')
  await p.keyboard.press('Escape')
  selected=(await b.call('snapshot')).selected
 }
 await close()
 await open()
 await folded()
 assert.equal((await b.call('snapshot')).selected,ordinary)
 await assert.rejects(b.call('select',{room:selected}),/会话不存在/)
 await reveal()
 assert.equal((await b.call('snapshot')).selected,selected)
 assert.equal(await p.getAttribute('#roomSession .session-code','data-id'),selected)
 assert.equal(await p.locator('#recordThreads .thread.current').count(),1)
 await p.click('#quotaTab')
 assert.equal(await p.isVisible('.recordings'),false)
 await p.click('#chatTab')
 await b.call('pin',{room:selected})
 await p.keyboard.press('Meta+Alt+Shift+KeyD')
 await p.waitForSelector('.recordings',{state:'detached'})
 await folded()
 assert.equal((await b.call('snapshot')).selected,ordinary)
 console.log('PASS hidden debug sessions, separate pinning, phone isolation, restoration and two real AI types')
 let draft
 for(let i=0;i<43;i++)draft=await b.call('create',{source:'codex',cwd:b.work,title:'日常 '+i})
 await active('日常 42')
 await folded()
 await p.fill('#message','持久化草稿')
 await b.wait(s=>s.draft==='持久化草稿',{timeout:6000})
 await p.click('#conversations [aria-label=下一页]')
 const older=p.locator('#conversations .thread-main').first()
 const old=await older.getAttribute('data-id')
 await older.click()
 await b.wait(s=>s.selected===old,{timeout:6000})
 await close()
 await open()
 assert.equal((await b.call('snapshot')).selected,old)
 assert.equal(await p.getAttribute('#conversations .thread.current','data-room'),old)
 assert.match(await p.innerText('#conversations .list-page span'),/^2 \/ /)
 await p.click('#newChat')
 await p.click('#setup [type=submit]')
 const created=await b.wait(s=>s.selected!==old,{timeout:6000})
 assert.equal(current(created).turnCount,0)
 await p.waitForFunction(id=>document.querySelector('#conversations .current')?.dataset.room===id,created.selected)
 await close()
 await open()
 const final=await b.call('snapshot')
 assert.equal(final.selected,created.selected)
 assert.equal(current(final).turnCount,0)
 assert.equal(await p.getAttribute('#conversations .thread.current','data-room'),created.selected)
 await folded()
 const saved=final.rooms.find(r=>r.id===draft)
 assert.equal(saved.title,'日常 42')
 await p.locator(`#conversations [data-id="${draft}"][data-act=switch]`).click()
 await active(saved.title)
 assert.equal(await p.inputValue('#message'),'持久化草稿')
 await ui.shot('library-reopened')
 console.log('PASS regular pagination, empty session and draft durable after restarts')
}finally{
 if(ui)await close()
 rmSync(dir,{recursive:true,force:true})
}
