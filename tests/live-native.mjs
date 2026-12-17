// Exercise Codex native delegation without using a Terra dynamic tool for the dispatch.
import assert from 'node:assert/strict'
import {bridge,children,current,events,final,scratch,settled} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import {desktop} from './ui-driver.mjs'
if(!process.argv.includes('--live'))throw Error('Use --live to exercise a signed-in provider.')
const dir=scratch(),token='PROBE-'+randomBytes(4).toString('hex')
console.log('Test directory',dir)
let b=bridge(dir),identity,room,keys,child
try{
 room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low'}})
 await b.call('send',{room,text:'请在这个隔离工作区只用 Codex 的原生子代理工具派一个名为 native_check 的子代理，第一轮告诉它「不要调用工具，只回复 '+token+'」。收到答复后通过原生工具向同一个子代理追加「只回复上一轮的完整内容，不用工具」。等待两轮原生结果并汇报两次答复。不要用 Terra 调度，不要创建第二个代理。'})
 const s=await b.wait(settled,{timeout:150000,trace:true})
 assert.ok(final(s).includes(token))
 assert.equal(children(s).length,1)
 child=children(s)[0]
 const body=await b.call('snapshot',{child:child.id})
 identity=[child.id,child.session,child.thread]
 console.log('Native',child.origin,child.state,child.turnCount,child.agentPath,child.effective,identity.map(id=>!!id))
 console.log('Items',body.details.map(i=>[i.kind,i.role,i.status,Boolean(i.turn),!!i.dispatchId]))
 assert.ok(identity.every(Boolean))
 assert.notEqual(child.id,child.session)
 assert.equal(child.origin,'native')
 assert.equal(child.parent,room)
 assert.equal(child.state,'done')
 assert.equal(child.turnCount,2)
 assert.ok(child.effective.model)
 assert.equal(body.details.filter(m=>m.role==='ai'&&m.text.includes(token)).length,2)
 const starts=body.details.filter(m=>m.kind==='dispatch')
 keys=starts.map(m=>m.dispatchId)
 assert.equal(starts.length,2)
 assert.ok(starts.every(m=>m.parameters?.model&&m.dispatchId&&m.turn))
 assert.equal(new Set(keys).size,2)
 assert.equal(new Set(starts.map(m=>m.turn)).size,2)
 assert.deepEqual(body.details.filter(m=>m.kind==='done').map(m=>m.dispatchId),keys)
 assert.equal(events(s).filter(m=>m.notification||['command','tool','dispatch'].includes(m.kind)).length,0)
 assert.deepEqual(events(s).filter(m=>m.kind==='done'&&m.link===child.id).map(m=>m.dispatchId),keys)
 assert.equal(current(s).turnCount,1)
 assert.ok(!s.jobs.length&&!s.monitors.length&&!s.timers.length)
 console.log('PASS live native delegation with 2 turns, one thread, per-turn task receipts, zero duplicate injections')
}finally{await b.close()}
b=bridge(dir)
try{
 const s=await b.call('snapshot',{child:child.id})
 const next=children(s)[0]
 assert.deepEqual([next.id,next.session,next.thread],identity)
 assert.deepEqual(s.details.filter(m=>m.kind==='dispatch').map(m=>m.dispatchId),keys)
 assert.equal(s.selected,room)
 assert.equal(current(s).turnCount,1)
 const other=await b.call('create',{source:'codex',cwd:b.work})
 assert.equal((await b.call('snapshot',{child:child.id})).details.length,0)
 await b.call('select',{room})
 assert.notEqual(other,room)
 console.log('PASS native records persist and are scoped to the original parent after restart')
}finally{await b.close()}

// Native children stay provider-managed. The original supervisor receives
// the user's request and routes it down the same native path.
if(process.argv.includes('--followup')){
 const ui=await desktop({dir})
 b=ui.b
 const p=ui.page
 try{
  await p.waitForFunction(()=>document.querySelector('#engine')?.innerText.includes('主线程'))
  await p.fill('#message','父会话的独立草稿')
  await p.click('#engine')
  await p.waitForFunction(()=>document.querySelector('#sessionDetails')?.innerText.includes('内嵌技能已加载'))
  await ui.shot('subagent-skill')
  await p.keyboard.press('Escape')
  await p.locator('#subagentsRows .ai-row button').first().click()
  await p.waitForSelector('#childInput:enabled')
  assert.equal(await p.locator('#childFeed .turn-title').count(),2)
  assert.equal(await p.locator('#childInfo .agent-channel').innerText(),'Codex 原生')
  await ui.shot('subagent-original')
  await p.fill('#childInput','沿用前两轮上下文，仅回复 AGAIN- 加刚才重复的完整识别码。不要调用工具。')
  await p.press('#childInput','Enter')
  const queued=await b.wait(s=>events(s).some(m=>m.kind==='dispatch'&&m.link===child.id),{timeout:6000})
  const receipt={task_id:events(queued).find(m=>m.kind==='dispatch'&&m.link===child.id).dispatchId}
  assert.ok(receipt.task_id&&!keys.includes(receipt.task_id))
  const end=await b.wait(s=>settled(s)&&children(s)[0]?.turnCount>=3&&children(s)[0].state==='done'&&current(s).turnCount===2&&s.details.some(m=>m.kind==='done'&&m.dispatchId===receipt.task_id),{child:child.id,timeout:75000,trace:true})
  const next=children(end)[0]
  assert.deepEqual([next.id,next.session,next.thread],identity)
  assert.ok(end.details.some(m=>m.role==='ai'&&m.text.includes('AGAIN-'+token)))
  assert.equal(next.origin,'native')
  assert.equal(next.forwarding,false)
  assert.equal(events(end).filter(m=>m.notification).length,0)
  assert.deepEqual(events(end).filter(m=>m.kind==='done'&&m.link===child.id).map(m=>m.dispatchId),[...keys,receipt.task_id])
  assert.equal(events(end).filter(m=>m.dispatchId===receipt.task_id&&m.status==='read').length,1)
  assert.ok(end.details.some(m=>m.role==='me'&&m.dispatchId===receipt.task_id&&m.text.includes('完整识别码')))
  assert.ok(next.sandbox && next.approvalPolicy, 'Codex returned its active permissions')
  await p.waitForFunction(()=>document.querySelectorAll('#childFeed .turn-title').length===3)
  await ui.shot('subagent-followup')
  await p.keyboard.press('Escape')
  assert.equal(await p.locator('#message').inputValue(),'父会话的独立草稿')
  await p.fill('#message','')
  await b.wait(s=>!s.draft,{timeout:6000})
  assert.deepEqual(ui.errors,[])
  console.log('PASS third native turn through the UI via the same parent after restart, one task ID, reported permissions and zero duplicate wakes')
 }finally{await ui.close()}
}
