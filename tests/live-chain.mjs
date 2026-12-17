// Real accounts, actual dispatch and auto-delivery on both sides. No fake responses.
import {bridge,scratch,current,children,events,final,settled} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const dir=scratch()
let b=bridge(dir)
console.log('Test directory',dir)
const opts={trace:true,timeout:180000}
const code=randomBytes(5).toString('hex')
try{
 await b.call('boot')
 await b.call('quota')
 const boot=await b.wait(s=>['wcodex','codex'].every(k=>s.profiles[k]?.models?.length&&s.profiles[k].defaults.model&&s.profiles[k].login),{timeout:30000})
 const model=boot.profiles.codex.models.find(m=>m.default).id
 const second=boot.profiles.wcodex.models.find(m=>m.default).id
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{model,effort:'low',fast:false}})
 const inner='Use exactly one terra-subagent call with title Leaf, source codex, model '+model+', effort low, fast false, prompt "Reply with exactly LEAF-'+code+'. Do not call tools." Then reply MID-QUEUED. When Terra delivers the leaf result, reply with exactly MID-'+code+'. Never use other tools or dispatch again.'
 const outer='Test a two-hop Terra dispatch. Use exactly one terra-subagent call with title Relay, source wcodex, model '+second+', effort low, fast false and the following exact prompt as text for the other agent: '+JSON.stringify(inner)+'. Reply ROOT-QUEUED immediately. No other tools. When Terra sends MID-QUEUED say WAITING. When Terra delivers MID-'+code+' reply exactly ROOT-'+code+'. Never retry dispatch on your own.'
 await b.call('send',{room,text:outer})
 const chain=await b.wait(s=>settled(s)&&(current(s).state==='failed'||final(s).includes('ROOT-'+code)||children(s).some(c=>c.state==='failed')),{...opts,title:'grandchild → child → main'})
 const middle=children(chain).find(r=>r.parent===room),leaf=children(chain).find(r=>r.parent===middle?.id)
 console.log('Tree',chain.rooms.filter(r=>r.thread).map(r=>[r.source,r.thread,r.turnCount,r.state]))
 assert.equal(middle.source,'wcodex');assert.equal(leaf.source,'codex')
 assert.equal(new Set([current(chain).thread,middle.thread,leaf.thread]).size,3)
 assert.equal(leaf.turnCount,1)
 assert.ok(events(chain).some(e=>e.link===middle.id&&e.status==='read'&&e.detail.includes('MID-'+code)))
 assert.ok(!events(chain).some(e=>e.link===leaf.id))
 const transcript=await b.call('snapshot',{child:middle.id})
 assert.ok(transcript.details.some(m=>m.link===leaf.id&&m.status==='read'&&m.detail.includes('LEAF-'+code)))
 assert.equal(current(chain).state,'done')
 assert.ok(final(chain).includes('ROOT-'+code))
 assert.equal(children(chain).length,2)
 console.log('PASS codex → wcodex → codex → wcodex → codex')
 await b.close()
 b=bridge(dir)
 const reopened=await b.call('boot')
 assert.equal(reopened.selected,room)
 assert.equal(current(reopened).thread,current(chain).thread)
 await b.call('send',{room,text:'New request. Use terra-subagent once to continue existing child '+middle.id+' with title Relay and prompt "New turn. Reply exactly AGAIN- followed by the original hexadecimal code after MID-. Do not call tools." Reply CONTINUED. Upon its result reply with exactly SEEN- followed by the same hexadecimal code. Do not create new sessions.'})
 const next=await b.wait(s=>settled(s)&&(current(s).state==='failed'||final(s).includes('SEEN-'+code)),{...opts,title:'resume same child after restart'})
 assert.equal(current(next).thread,current(chain).thread)
 assert.equal(children(next).length,2)
 const child=next.rooms.find(r=>r.id===middle.id)
 assert.equal(child.thread,middle.thread)
 assert.ok(child.turnCount>middle.turnCount)
 assert.ok(events(next).some(m=>m.link===middle.id&&m.status==='read'&&m.detail.includes('AGAIN-'+code)))
 const sent=events(next).filter(m=>m.kind==='dispatch'&&m.link===middle.id)
 const got=events(next).filter(m=>m.kind==='done'&&m.link===middle.id)
 assert.equal(sent.length,2)
 assert.notEqual(sent[0].dispatchId,sent[1].dispatchId)
 assert.ok(sent.every(m=>m.dispatchId!==middle.id&&got.some(g=>g.notification.task_id===m.dispatchId)))
 console.log('PASS app restart + main and child resume + distinct task IDs per dispatch',child.turnCount)
}finally{await b.close()}
