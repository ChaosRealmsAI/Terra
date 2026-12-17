// Uses a signed-in local Codex account. Only runs with explicit opt-in.
import {bridge,scratch,current,events,final,settled} from './bridge.mjs'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const b=bridge(scratch())
const {call,wait}=b
console.log('Test directory',b.dir)
try{
 await call('boot')
 const s=await wait(s=>s.profiles.codex?.models?.length&&s.profiles.codex?.defaults.model)
 const p=s.profiles.codex
 console.log('PROFILE',p.login,p.approvals,p.sandbox,p.models.map(m=>m.id))
 const one=p.models.find(m=>m.default)||p.models[0]
 const two=p.models.find(m=>m.id!==one.id&&m.fast&&m.efforts.includes('medium'))
 const room=await call('create',{source:'codex',cwd:b.work,settings:{model:one.id,effort:'low',fast:false}})
 const token='TST'+Date.now()
 await call('send',{room,text:'Terra desktop integration test. Use exactly one terra-background call: title = Probe, argv = ["/bin/sh","-c","sleep 3; printf '+token+'"]. No other tools. Reply QUEUED immediately after dispatch. When Terra sends a completion, reply with the output prefixed by PASS-. Do not schedule or repeat.'})
 const first=await wait(s=>settled(s)&&(current(s).state==='failed'||final(s).includes('PASS-'+token)||!s.jobs.length||current(s).turnCount>=2),{trace:true,title:'real background result',timeout:150000})
 console.log('SESSION',current(first).thread,'EFFECTIVE',current(first).effective)
 assert.equal(first.jobs.length,1)
 assert.equal(first.jobs[0].exit,0)
 assert.ok(events(first).some(e=>e.kind==='done'&&e.status==='read'&&e.detail===token))
 assert.ok(final(first).includes(token))
 assert.ok(two)
 await call('settings',{room,settings:{model:two.id,effort:'medium',fast:true}})
 await call('send',{room,text:'Answer with SWITCH- followed by the same output token as before. No tools.'})
 const changed=await wait(s=>settled(s)&&current(s).turnCount>current(first).turnCount,{trace:true,timeout:150000})
 assert.equal(current(changed).thread,current(first).thread)
 assert.deepEqual(current(changed).effective,{model:two.id,effort:'medium',fast:true})
 assert.match(final(changed),new RegExp('SWITCH-'+token))
 console.log('PASS real send, background, injection, history, switching',current(changed).effective)
}finally{await b.close()}
