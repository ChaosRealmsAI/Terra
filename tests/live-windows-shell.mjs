// Exercise a real provider shell command, without asking for any Terra tools.
import {bridge,scratch,current,children,events,settled,final} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Mac and Windows accounts')
const dir=scratch(),token=randomBytes(6).toString('hex')
console.log('Test directory',dir)
let b=bridge(dir)
const opts={timeout:135000,trace:true}
try{
 await b.call('boot')
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low',fast:false}})
 const line=process.argv.includes('--stdin')?String.raw`win --host terra-windows --stdin <<'PS'
Set-Location -LiteralPath C:\Windows\Temp
wcodex.cmd exec --skip-git-repo-check -c model_reasoning_effort=low "Remember ${token}. No tools. Reply only RAW-${token}"
PS`:String.raw`ssh -T -o BatchMode=yes terra-windows 'wcodex.cmd exec --skip-git-repo-check --json -C C:\Windows\Temp -c model_reasoning_effort=low "Remember ${token}. No tools. Reply only RAW-${token}"'`
 await b.call('send',{room,text:'做一次本机终端调用测试。只调用一次内置 shell 命令执行工具，在本机完整原样执行下行命令。给足运行时间，若命令未结束则等同一进程结束。不要调用 Terra 工具或子代理，不要改命令、重跑或换账号。仅复述远端最终答复，若有错报告错误。\n'+line})
 const s=await b.wait(s=>settled(s),{...opts,title:'Raw Windows SSH'})
 assert.equal(current(s).state,'done')
 assert.ok(final(s).includes('RAW-'+token))
 console.log('PASS direct SSH answered')
 assert.equal(children(s).length,1)
 assert.equal(s.jobs.length,0)
 const child=children(s)[0]
 assert.equal(child.source,'wcodex@terra-windows')
 assert.equal(child.parent,room)
 assert.ok(child.thread)
 const confirmed=await b.wait(x=>children(x)[0]?.session,{...opts,timeout:26000,title:'verified Windows account metadata'})
 assert.equal(children(confirmed)[0].cwd,'C:\\Windows\\Temp')
 assert.equal(children(confirmed)[0].thread,child.thread)
 assert.equal(current(confirmed).turnCount,1)
 console.log('PASS Windows provider identity and cwd confirmed without another AI turn')
 assert.equal(child.state,'done')
 assert.equal(child.turnCount,1)
 const {details}=await b.call('snapshot',{child:child.id})
 assert.ok(details.some(m=>m.role==='ai'&&m.text.includes('RAW-'+token)))
 assert.ok(details.some(m=>m.role==='me'&&m.text.includes('Remember '+token)))
 assert.equal(events(s).filter(m=>m.link===child.id).length,1)
 assert.equal(current(s).turnCount,1)
 console.log('PASS direct shell detected once, no duplicate notification or command')
 await b.close()
 b=bridge(dir)
 await b.call('boot')
 const dispatch=await b.call('continueChild',{room:child.id,text:'No tools. Reply only BACK- followed by the original code you memorized in the previous turn.'})
 assert.equal(dispatch.terra_id,child.id)
 const t=await b.wait(s=>settled(s)&&events(s).some(m=>m.notification?.type==='ai'&&m.status==='read'),{...opts,title:'Windows SSH continued from Terra'})
 const r=children(t)[0]
 assert.equal(children(t).length,1)
 assert.deepEqual([r.id,r.thread,r.turnCount,r.state],[child.id,child.thread,2,'done'])
 assert.ok(r.session)
 const again=await b.call('snapshot',{child:r.id})
 assert.deepEqual(again.details.filter(m=>m.role==='ai'&&m.kind==='final_answer').map(m=>m.text.trim()),['RAW-'+token,'BACK-'+token])
 assert.equal(events(t).filter(m=>m.notification?.type==='ai').length,1)
 assert.equal(current(t).turnCount,2)
 console.log('PASS app restart and takeover of original Windows CLI preserved context, no replay')
}finally{await b.close()}
