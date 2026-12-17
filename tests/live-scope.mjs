// Same account, work directory, task name and argv. Only the room IDs differ.
import {desktop} from './ui-driver.mjs'
import {scratch,current,events,settled,final} from './bridge.mjs'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const dir=scratch()
console.log('Test directory',dir)
const ui=await desktop({dir})
const {b,page:p,shot}=ui
const opts={timeout:125000,trace:true}
const label='构建预览包'
const gate=join(b.work,'release.gate')
const argv=['/bin/sh','-c','while [ ! -f ./release.gate ]; do sleep 0.15; done; /usr/bin/uuidgen']
const cases=[]
async function dispatch(title){
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low'},title})
 await b.call('send',{room,text:'请用一次 terra-background，任务名称严格为「'+label+'」，argv 严格为 '+JSON.stringify(argv)+'，timeout_seconds 设为 180。不要自行打开闸门或等待。发完只回复完整 task_id 并结束本轮。自动回传时只回复完整 task_id 和本次实际输出的 UUID。不要重新运行或使用其他工具。'})
 const s=await b.wait(settled,opts)
 assert.equal(s.jobs.length,1)
 const job=s.jobs[0]
 assert.equal(job.title,label)
 assert.equal(job.room,room)
 assert.equal(job.state,'running')
 assert.ok(final(s).includes(job.id))
 cases.push({room,title,id:job.id})
}
async function inspect(c,other,running){
 const {room,title,id}=c
 await p.locator('.thread-main[data-id="'+room+'"]').click()
 await p.waitForFunction(({title,id})=>document.querySelector('#boardRoom')?.textContent===title&&document.querySelector('#tasks [data-act=job]')?.dataset.id===id,c)
 const s=await b.call('snapshot')
 assert.equal(s.selected,room)
 assert.deepEqual(s.jobs.map(j=>j.id),[id])
 assert.equal(s.jobs[0].state,running?'running':'done')
 assert.equal(await p.locator('#tasks .command-row').count(),1)
 assert.equal(await p.locator('#counts b').first().textContent(),running?'1':'0')
 assert.ok(!JSON.stringify(s.messages).includes(other.id))
 for(const key of ['job','stopJob'])await assert.rejects(b.call(key,{id:other.id}),/当前会话/)
 await assert.rejects(b.call('history',{room:other.room}),/当前会话/)
 await p.locator('#tasks [data-act=job]').click()
 await p.waitForSelector('#jobInfo .console-output')
 assert.equal(await p.locator('#jobInfo [data-id="'+id+'"]').count()>=1,true)
 assert.equal(await p.locator('#jobInfo [data-id="'+other.id+'"]').count(),0)
 if(!running){
  const out=(await b.call('job',{id})).output.trim()
  assert.match(out,/^[0-9a-f-]{36}$/i)
  assert.ok((await p.locator('#jobInfo .console-output').innerText()).includes(out))
  assert.ok(final(s).toUpperCase().includes(out.toUpperCase())&&final(s).includes(id))
  const notices=events(s).filter(m=>m.notification)
  assert.equal(notices.length,1)
  assert.equal(notices[0].notification.task_id,id)
  assert.equal(notices[0].status,'read')
  assert.equal(current(s).turnCount,2)
  Object.assign(c,{out,batch:notices[0].group,notice:notices[0].id})
 }
 await p.keyboard.press('Escape')
 await p.locator('#dialog').waitFor({state:'hidden'})
}
try{
 await dispatch('会话隔离 A')
 await dispatch('会话隔离 B')
 const [a,c]=cases
 assert.notEqual(a.id,c.id)
 await inspect(a,c,true)
 await inspect(c,a,true)
 await shot('scope-running')
 console.log('PASS same CLI, directory and name, exactly one running job per board, foreign ID denied')
 writeFileSync(gate,'open')
 const end=await b.wait(s=>cases.every(x=>s.rooms.some(r=>r.id===x.room&&r.state==='done'&&r.turnCount===2)),opts)
 assert.equal(end.selected,c.room)
 assert.ok(end.rooms.find(r=>r.id===a.room).unread)
 await inspect(a,c,false)
 await inspect(c,a,false)
 for(const field of ['id','out','batch','notice'])assert.notEqual(a[field],c[field])
 assert.deepEqual(ui.errors,[])
 console.log('PASS two independent wakeups, receipts, UUIDs, replies and details after switching in Chrome')
 console.log('Room prefixes',a.room.slice(0,9),c.room.slice(0,9))
}finally{
 writeFileSync(gate,'open')
 await ui.close()
}
