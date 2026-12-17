import {bridge,current,events,settled,final} from './bridge.mjs'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const dir=process.argv[3]
if(process.argv[2]!=='--live'||!dir||!existsSync(join(dir,'.terra-test')))throw Error('Pass --live <pre-Monitor test directory>')
const b=bridge(dir)
try{
 const s=await b.call('boot')
 const room=s.selected,tid=current(s).thread
 assert.ok(tid)
 const previous=events(s).length
 await b.call('send',{room,text:'New independent test. Use the Terra Monitor feature to monitor this short-lived signal command once: /usr/bin/uuidgen . Name it Migration. Use only the built-in Terra tools in this session, not an ordinary shell. End your turn when armed, no polling. When Terra sends the monitor event, reply with the exact new UUID from that monitor. Do not relaunch.'})
 const check=await b.wait(s=>settled(s)&&events(s).length>previous&&s.monitors.length&&events(s).some(e=>e.kind==='monitor'&&e.status==='read')&&/^[\s\S]*[0-9a-f-]{36}/i.test(final(s)),{timeout:65000,trace:true,title:'legacy thread event delivery'})
 assert.equal(current(check).thread,tid)
 const notice=events(check).find(e=>e.kind==='monitor')
 assert.equal(notice.detail.trim().length,36)
 assert.ok(final(check).toLowerCase().includes(notice.detail.trim().toLowerCase()))
 console.log('PASS pre-Monitor thread retained, new CLI event delivered to original thread')
}finally{await b.close()}
