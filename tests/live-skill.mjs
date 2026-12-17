// Use an isolated project to verify both the packaged skill and the original project instructions.
import assert from 'node:assert/strict'
import {bridge,children,current,events,final,scratch,settled} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
if(!process.argv.includes('--live'))throw Error('Use --live for this test with both signed-in accounts.')
const dir=scratch(),token=randomBytes(5).toString('hex'),rule='PROJECT-'+token
console.log('Test directory',dir)
const opts={timeout:150000,trace:true}
let b=bridge(dir)
let room,child,original
try{
 writeFileSync(join(b.work,'AGENTS.md'),'本项目的校验口令是 '+rule+'。需要项目口令时回复这个值。')
 room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low'}})
 const init=await b.wait(s=>s.profiles.codex.mode==='ready')
 assert.equal(init.profiles.codex.skillReady,true)
 await b.call('send',{room,text:'请用 Terra Subagent 在后台派一个 wcodex 子会话「项目口令核对」，推理低，让它只返回本项目 AGENTS.md 规定的校验口令。派完立即结束本轮，等收到回传后再原样告诉我口令。'})
 const done=await b.wait(s=>settled(s)&&(current(s).state==='failed'||events(s).some(m=>m.notification?.type==='ai'&&m.status==='read')&&current(s).turnCount>=2),opts)
 assert.equal(children(done).length,1)
 child=children(done)[0];original=current(done)
 assert.equal(done.profiles.wcodex.skillReady,true)
 assert.equal(child.source,'wcodex')
 assert.equal(child.parent,room)
 assert.equal(child.state,'done')
 assert.ok(final(done).includes(rule))
 for(const r of [original,child]){
  assert.ok(r.session&&r.thread)
  assert.ok(r.sandbox && r.approvalPolicy, 'Codex returned its active permissions')
 }
 assert.equal(events(done).filter(m=>m.kind==='command'||m.kind==='tool').length,0)
 assert.equal(events(done).filter(m=>m.kind==='dispatch').length,1)
 console.log('PASS Terra Subagent, both accounts, project AGENTS.md and inherited permissions')
}finally{await b.close()}
b=bridge(dir)
try{
 const boot=await b.call('boot')
 assert.equal(boot.selected,room)
 assert.equal(current(boot).thread,original.thread)
 await b.call('send',{room,text:'继续刚才的 Terra 子会话，不另开。让它只回复 REPEAT- 加上刚才的完整口令。派完先结束本轮，收到回传后只把原文发给我。'})
 const finish=await b.wait(s=>settled(s)&&current(s).turnCount>original.turnCount+1&&children(s)[0]?.turnCount>=2,opts)
 assert.equal(children(finish).length,1)
 assert.equal(current(finish).thread,original.thread)
 assert.equal(children(finish)[0].id,child.id)
 assert.equal(children(finish)[0].session,child.session)
 assert.equal(children(finish)[0].thread,child.thread)
 const received=events(finish).filter(m=>m.notification?.type==='ai')
 assert.equal(received.length,2)
 assert.ok(received.every(m=>m.status==='read'&&m.notification.source===child.source&&m.notification.thread_id===child.thread&&m.notification.terra_id===child.id&&m.notification.task_id===m.dispatchId))
 assert.deepEqual(received.map(m=>m.dispatchId),events(finish).filter(m=>m.kind==='dispatch').map(m=>m.dispatchId))
 assert.ok(final(finish).includes('REPEAT-'+rule))
 assert.equal(new Set(events(finish).filter(m=>m.kind==='dispatch').map(m=>m.dispatchId)).size,2)
 const details=(await b.call('snapshot',{child:child.id})).details
 assert.equal(details.filter(m=>m.role==='me'&&m.parameters?.model&&m.dispatchId).length,2)
 console.log('PASS after restart the same two sessions resumed, two dispatches, per-turn settings')
}finally{await b.close()}
