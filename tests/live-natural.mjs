// Chinese requests deliberately do not name tools or provide schema hints.
import {bridge,scratch,current,events,settled,final} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import {writeFileSync,appendFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const b=bridge(scratch()),log=join(b.work,'service.log')
console.log('Test directory',b.dir)
const opts={trace:true,timeout:120000}
writeFileSync(log,'INFO 0\n')
try{
 await b.call('boot')
 const room=await b.call('create',{source:'codex',cwd:b.work})
 await b.call('send',{room,text:'帮我在后台跑一下这个命令，名字叫「检查预览包」。派出去就告诉我，别等它，也不用查进度。完成后再把实际输出发我。\n/bin/sh -c "sleep 10; /usr/bin/uuidgen"'})
 const ready=await b.wait(settled,opts)
 assert.equal(ready.jobs.length,1)
 assert.equal(ready.jobs[0].state,'running')
 const answer=await b.wait(s=>settled(s)&&s.jobs[0]?.state==='done'&&current(s).turnCount>=2,opts)
 const key=events(answer).find(m=>m.kind==='done').detail.trim()
 assert.equal(key.length,36);assert.ok(final(answer).toUpperCase().includes(key))
 const r=current(answer)
 console.log('PASS natural background dispatch and delivery. Inherited CLI defaults',r.effective)
 assert.equal(r.effective.effort,answer.profiles.codex.defaults.effort)
 await b.call('send',{room,text:'再帮我一直盯着当前目录的 service.log。只关注从现在起新追加的含 ERROR 的行，出现就把整行内容告诉我。启动后这轮先结束，不要一直等。我自己来停。'})
 const watching=await b.wait(s=>settled(s)&&current(s).turnCount>r.turnCount,opts)
 assert.equal(watching.monitors.length,1)
 const monitor=watching.monitors[0]
 assert.equal(monitor.state,'running')
 const token='ERROR-'+randomBytes(5).toString('hex')
 appendFileSync(log,'INFO 1\n'+token+'\n')
 const reacted=await b.wait(s=>settled(s)&&events(s).some(m=>m.kind==='monitor'&&m.status==='read'&&m.detail.includes(token)),opts)
 assert.ok(final(reacted).includes(token))
 assert.equal(current(reacted).thread,r.thread)
 await b.call('stopMonitor',{id:monitor.id})
 await b.wait(s=>s.monitors[0]?.state==='stopped',{timeout:15000})
 console.log('PASS natural keyword monitoring and completion on the original thread')
}finally{await b.close()}
