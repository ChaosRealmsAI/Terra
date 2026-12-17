// Four real CLI commands wait for a shared local gate. A single result turn
// must correlate unpredictable process output with previously issued receipts.
import {bridge,scratch,current,events,settled,final} from './bridge.mjs'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const dir=scratch(),b=bridge(dir)
console.log('Test directory',dir)
const opts={timeout:150000,trace:true}
try{
 await b.call('boot')
 const room=await b.call('create',{title:'批量通知与回执',source:'codex',cwd:b.work,settings:{effort:'low'}})
 const names=['预览清单','材质索引','渲染日志','资源校验']
 const command='while [ ! -f ./release.gate ]; do sleep 0.15; done; /usr/bin/uuidgen'
 await b.call('send',{room,text:'帮我验收并发通知。请用 terra-background 各启动一次这四个后台命令，名称分别是「'+names.join('」「')+'」，四个命令都用同一个 argv '+JSON.stringify(['/bin/sh','-c',command])+'，timeout_seconds 设为 150。不要自己打开闸门或等待。发完用表格列出每个名字及完整 dispatch_id 并结束本轮。收到自动回传时，对照之前的回执，用表格逐条列出名称、完整派发 ID、完整通知 ID 和命令实际输出。不要重跑。'})
 const started=await b.wait(settled,opts)
 assert.equal(started.jobs.length,4)
 assert.equal(current(started).turnCount,1)
 for(const job of started.jobs){
  assert.ok(names.includes(job.title)&&final(started).includes(job.id))
  assert.ok(events(started).some(m=>m.dispatchId===job.id&&m.kind==='dispatch'))
 }
 console.log('PASS four real receipts with unique dispatch IDs')
 writeFileSync(join(b.work,'release.gate'),'open')
 const finished=await b.wait(s=>settled(s)&&events(s).filter(e=>e.kind==='done'&&e.status==='read').length===4,opts)
 const outcomes=events(finished).filter(e=>e.kind==='done')
 assert.equal(current(finished).turnCount,2)
 assert.equal(new Set(outcomes.map(m=>m.group)).size,1)
 assert.equal(new Set(outcomes.map(m=>m.turn)).size,1)
 assert.equal(new Set(outcomes.map(m=>m.id)).size,4)
 assert.equal(new Set(outcomes.map(m=>m.dispatchId)).size,4)
 for(const e of outcomes){
  assert.equal(e.dispatchId,e.link)
  assert.equal(e.notification.notification_id,e.id)
  assert.equal(e.notification.dispatch_id,e.dispatchId)
  const row=final(finished).toUpperCase().split('\n').find(s=>s.includes(e.id.toUpperCase()))
  assert.ok(row?.includes(e.detail.trim().toUpperCase())&&row.includes(e.dispatchId.toUpperCase()),'Result must be on the same row as its receipt')
 }
 console.log('PASS four simultaneous commands, one wakeup, four notification IDs matched with actual UUID payloads')
 const item=outcomes[1]
 await b.call('send',{room,text:'现在请单独使用一次 terra-notifications，按 notification_id 查询 '+item.id+'。只告诉我查到的派发 ID 和当时的命令输出，不重新执行命令。'})
 const check=await b.wait(s=>settled(s)&&current(s).turnCount===3,opts)
 assert.ok(final(check).includes(item.dispatchId)&&final(check).toUpperCase().includes(item.detail.trim().toUpperCase()))
 assert.equal(check.jobs.length,4)
 console.log('PASS by-ID follow-up in the same real session without rerunning any command')
}finally{
 writeFileSync(join(b.work,'release.gate'),'closed')
 await b.close()
}
