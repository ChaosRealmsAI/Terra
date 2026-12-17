// Two independent real sessions. Each runs a single 10s task and no polling.
import {bridge,scratch,current,events,settled,final} from './bridge.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const b=bridge(scratch())
console.log('Test directory',b.dir)
try{
 await b.call('boot')
 for(const busy of [false,true]){
  const mode=busy?'busy':'idle'
  if(process.argv.includes('--busy')&&!busy||process.argv.includes('--idle')&&busy)continue
  const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low',fast:false}})
  const prompt='This is a Terra delivery test. First call terra-background ONCE with title TenSeconds and argv ["/bin/sh","-c","sleep 10; /usr/bin/uuidgen"]. Do not poll the job or run it again. '+(busy?
   'After the tool returns, do other foreground work in THIS turn by running exactly one regular foreground shell tool with command "sleep 15; /usr/bin/uuidgen > foreground.txt; printf FOREGROUND_OK" and yield_time_ms 20000. Use no other tools or tasks. When you see both results, reply only FOREGROUND_OK followed by the actual UUID returned by Terra.':
   'As soon as the tool accepts the job reply ARMED and end this turn immediately. No other tools. Only once the completion arrives in a later turn, reply with the exact UUID you received.')
  await b.call('send',{room,text:prompt})
  const scheduled=await b.wait(s=>s.jobs.length||settled(s),{trace:true,timeout:60000})
  assert.equal(scheduled.jobs.length,1)
  const turn=scheduled.messages[0].turn
  const start=scheduled.jobs[0].started
  assert.ok(turn)
  if(!busy){
   const release=await b.wait(s=>settled(s)||s.jobs[0].state!=='running',{timeout:20000,trace:true})
   assert.equal(current(release).state,'done')
   assert.equal(release.jobs[0].state,'running')
   assert.match(final(release),/ARMED/i)
   console.log('PASS parent released before command finished',Date.now()-start,'ms')
  }
  const pushed=await b.wait(s=>events(s).some(m=>m.kind==='done'&&m.status==='read')||s.retry.length,{timeout:26000,trace:true,interval:75,title:'10s injection acknowledged'})
  const receipt=events(pushed).find(m=>m.kind==='done'&&m.status==='read')
  assert.ok(receipt)
  const job=await b.call('job',{id:pushed.jobs[0].id})
  assert.ok(job.ended-start>=9850)
  assert.match(job.output.trim(),/^[0-9A-Fa-f-]{36}$/)
  assert.equal(receipt.turn===turn,busy)
  assert.equal(current(pushed).thread,current(scheduled).thread)
  if(busy)assert.equal(current(pushed).active,turn)
  assert.equal(events(pushed).some(m=>m.kind==='command'),false)
  const finished=await b.wait(s=>settled(s),{trace:true,timeout:90000})
  assert.equal(events(finished).filter(m=>m.kind==='done').length,1)
  assert.ok(!events(finished).some(m=>['command','files','tool','plan'].includes(m.kind)))
  assert.equal(finished.jobs.length,1)
  assert.equal(current(finished).turnCount,busy?1:2)
  assert.ok(final(finished).toUpperCase().includes(job.output.trim().toUpperCase()))
  if(busy){
   assert.ok(final(finished).includes('FOREGROUND_OK'))
   assert.match(readFileSync(join(b.work,'foreground.txt'),'utf8').trim(),/^[0-9A-F-]{36}$/i)
   assert.equal(events(finished).filter(m=>m.kind==='dispatch').length,1)
   console.log('PASS ordinary shell executed privately and only the Terra dispatch and completion are shown')
  }
  console.log('PASS',mode,'thread',current(finished).thread,'original turn',turn,'delivery turn',receipt.turn,'elapsed',job.ended-start,'ms')
 }
}finally{await b.close()}
