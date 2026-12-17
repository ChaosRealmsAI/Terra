import {bridge,scratch,current,events,settled,final} from './bridge.mjs'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const b=bridge(scratch(),{race:true})
console.log('Test directory',b.dir)
try{
 await b.call('boot')
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low',fast:false}})
 await b.call('send',{room,text:'Call terra-background exactly once, title Race, argv ["/usr/bin/uuidgen"]. Return immediately with QUEUED, do not wait. Reply to the later completion with the exact UUID. Do not run other tools or repeat.'})
 const s=await b.wait(s=>s.retry.length||settled(s)&&current(s).turnCount>=2,{timeout:100000,trace:true,title:'genuine no-active-turn + automatic turn/start retry'})
 const trace=readFileSync(join(b.dir,'race.log'),'utf8')
 assert.match(trace,/start\ndelayed steer\nturn completed\nno active turn to steer\nstart\n/)
 const [job]=s.jobs
 assert.equal(s.jobs.length,1);assert.equal(s.retry.length,0)
 const uuid=(await b.call('job',{id:job.id})).output.trim()
 const notifications=events(s).filter(m=>m.kind==='done')
 assert.equal(notifications.length,1)
 assert.equal(notifications[0].status,'read')
 assert.notEqual(notifications[0].turn,s.messages[0].turn)
 assert.equal(uuid.length,36)
 assert.ok(final(s).toUpperCase().includes(uuid.toUpperCase()))
 console.log('PASS real turn end race, 1 execution, 1 notification, 2 turns')
}finally{await b.close()}
