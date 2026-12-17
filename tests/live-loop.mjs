// A short-lived in-app interval in an isolated database. No OS scheduler or other automation is used.
import {bridge,scratch,current,events,settled,final} from './bridge.mjs'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
const nonce=randomBytes(5).toString('hex')
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const dir=scratch(),b=bridge(dir)
console.log('Test directory',dir)
try{
 await b.call('boot')
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low'}})
 await b.call('send',{room,text:'请在 Terra 里设置一条名为「循环验收」的短期循环提醒，5 秒后首次触发，然后每 12 秒一次。提示词是「只回复 TICK-'+nonce+'，不调用工具、不再设置提醒」。只建一次，设置后立即告诉我，不用等，我会在第二次收到后取消。'})
 const armed=await b.wait(s=>s.timers.length||settled(s),{trace:true,timeout:35000})
 assert.equal(armed.timers.length,1)
 const t=armed.timers[0]
 assert.equal(t.target,room)
 assert.equal(t.interval,12000)
 const twice=await b.wait(s=>events(s).filter(e=>e.kind==='timer'&&e.status==='read').length===2,{trace:true,timeout:35000,title:'two real loop deliveries'})
 await b.call('timer',{room,id:t.id,action:'cancel'})
 const end=await b.wait(s=>settled(s)&&s.timers.length===1&&!s.timers[0].enabled&&s.timers[0].cancelled>0,{trace:true,timeout:45000})
 assert.equal(current(end).thread,current(twice).thread)
 assert.ok(final(end).includes('TICK-'+nonce))
 assert.equal(events(end).filter(e=>e.kind==='timer'&&e.detail.includes(nonce)).length,2)
 const notes=events(end).filter(e=>e.kind==='timer')
 assert.ok(notes.every(e=>e.dispatchId===t.id&&e.notification.dispatch_id===t.id&&e.notification.notification_id===e.id))
 assert.notEqual(notes[0].id,notes[1].id)
 console.log('PASS real Loop two ticks, stable dispatch and unique notifications, original thread, cancelled',current(end).turnCount)
}finally{await b.close()}
