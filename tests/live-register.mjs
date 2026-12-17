import {bridge,scratch,current,children,events,final,settled} from './bridge.mjs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomBytes} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const dir=scratch(),token=randomBytes(6).toString('hex')
const windows=process.argv.includes('--windows')
let b=bridge(dir)
const options={timeout:125000,trace:true}
async function external(id='',prefix=id?'UPDATED-':'EXT-'){
 const env={...process.env}
 for(const k of Object.keys(env))if(k.startsWith('CODEX_')||k==='OPENAI_API_KEY')delete env[k]
 const args=['exec',...(id?['resume']:[]),'--skip-git-repo-check','--json','-c','model_reasoning_effort="low"',...(id?[id]:[]),'No tools. Reply exactly '+prefix+token]
 let cmd=join(homedir(),'.local/bin/wcodex')
 if(windows){
  assert.ok(!id||/^[\da-f-]{36}$/.test(id))
  assert.match(prefix,/^[A-Z0-9-]+$/)
  cmd='/usr/bin/ssh'
  const remote='wcodex.cmd exec '+(id?'resume ':'-C C:\\Windows\\Temp ')+'--skip-git-repo-check --json -c model_reasoning_effort=low '+(id?id+' ':'')+'"No tools. Reply exactly '+prefix+token+'"'
  args.splice(0,args.length,'-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','terra-windows',remote)
 }
 const run=promisify(execFile)(cmd,args,{cwd:b.work,env,timeout:90000,maxBuffer:8e6})
 run.child.stdin.end()
 const {stdout}=await run
 const rows=stdout.trim().split('\n').map(s=>JSON.parse(s))
 const tid=rows.find(x=>x.type==='thread.started')?.thread_id
 assert.ok(tid);assert.ok(stdout.includes(token))
 return tid
}
console.log('Test directory',dir)
try{
 await b.call('boot')
 const tid=await external()
 console.log('External W CLI',tid)
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low'}})
 await b.call('send',{room,text:'I started a '+(windows?'Windows':'local')+' Codex CLI session. Call terra-register-session once with title External and session_id '+tid+'. '+(windows?'Specify source wcodex and host terra-windows.':'Omit source.')+' Reply REGISTERED. Do nothing else until Terra delivers its result. Upon each such delivery, reply with RECEIVED followed by the exact summary on one line. Do not poll, retry or launch anything.'})
 const s=await b.wait(s=>settled(s)&&(current(s).state==='failed'||final(s).includes('EXT-'+token)||children(s).some(c=>c.state==='failed')),{...options,title:'cross-account auto-discovery'})
 const child=children(s)[0]
 assert.equal(child.source,windows?'wcodex@terra-windows':'wcodex')
 if(windows)assert.equal(child.cwd,'C:\\Windows\\Temp')
 assert.equal(child.thread,tid)
 assert.ok(final(s).includes('EXT-'+token))
 assert.equal(events(s).filter(m=>m.link===child.id&&m.kind==='done').length,1)
 console.log('PASS discovered wcodex thread by ID and forwarded latest result')
 assert.equal(await external(tid),tid)
 const next=await b.wait(s=>settled(s)&&final(s).includes('UPDATED-'+token),{...options,title:'registered external CLI follow-up'})
 const detail=await b.call('snapshot',{child:child.id})
 assert.ok(detail.details.filter(m=>m.role==='ai').length>=2)
 assert.equal(events(next).filter(m=>m.link===child.id&&m.kind==='done').length,2)
 await delay(5000)
 assert.equal(events(await b.call('snapshot')).filter(m=>m.link===child.id&&m.kind==='done').length,2)
 const registered=events(next).find(m=>m.kind==='dispatch'&&m.link===child.id)
 const incoming=events(next).filter(m=>m.kind==='done'&&m.link===child.id)
 assert.ok(registered.dispatchId&&registered.dispatchId!==child.id)
 assert.ok(events(next).filter(m=>m.kind==='dispatch'&&m.link===child.id).every(m=>m.dispatchId===registered.dispatchId))
 assert.ok(incoming.every(m=>m.notification.task_id===registered.dispatchId&&m.notification.notification_id===m.id))
 assert.notEqual(incoming[0].id,incoming[1].id)
 console.log('PASS watched external resume + delivered once per turn + matched registration ID')
 if(process.argv.includes('--restart-burst')){
  await b.close()
  assert.equal(await external(tid,'ASLEEP-A-'),tid)
  assert.equal(await external(tid,'ASLEEP-B-'),tid)
  b=bridge(dir)
  await b.call('boot')
  const complete=await b.wait(s=>settled(s)&&events(s).filter(m=>m.kind==='done'&&m.status==='read').length===4,{...options,child:child.id,title:'missed turns from persisted transcript'})
  const results=events(complete).filter(m=>m.kind==='done')
  assert.deepEqual(results.slice(-2).map(m=>m.detail.trim()),['ASLEEP-A-'+token,'ASLEEP-B-'+token])
  assert.equal(results[2].group,results[3].group)
  assert.equal(new Set(results.map(m=>m.id)).size,4)
  assert.equal(new Set(results.map(m=>m.dispatchId)).size,1)
  assert.equal(new Set(results.map(m=>m.notification.turn_id)).size,4)
  assert.equal(current(complete).id,room)
  assert.equal(current(complete).thread,current(s).thread)
  assert.equal(children(complete)[0].id,child.id)
  assert.equal(children(complete)[0].turnCount,4)
  assert.equal(complete.details.filter(m=>m.role==='ai'&&m.kind==='final_answer').length,4)
  await b.close()
  b=bridge(dir)
  await b.call('boot')
  await delay(2200)
  const again=await b.call('snapshot')
  assert.equal(events(again).filter(m=>m.kind==='done').length,4)
  assert.equal(current(again).turnCount,current(complete).turnCount)
  console.log('PASS two offline completions, one batch, no duplicate after a second restart')
 }
}finally{await b.close()}
