// Real tool call, ordinary CLI recognition and a follow-up by local ID.
// Uses a brand new conversation, an isolated workspace and no existing user threads.
import {bridge,scratch,current,children,events,settled,final} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import assert from 'node:assert/strict'

if(!process.argv.includes('--live')) throw Error('Use --live to spend real local CLI quota.')
const dir=scratch(),seed=randomBytes(5).toString('hex')
console.log('Test directory',dir)
let b=bridge(dir),child,main
const opts={timeout:165000,trace:true}
function receipts(){
 const out=execFileSync('python3',['-c',String.raw`
from pathlib import Path
import json,sqlite3,sys
c=sqlite3.connect(Path(sys.argv[1]).as_uri()+"?mode=ro",uri=True)
print(json.dumps([json.loads(json.loads(row[0])['contentItems'][0]['text']) for row in c.execute('select result from receipts order by rowid') if json.loads(row[0]).get('success')]))
`,join(dir,'state','terra.sqlite3')],{encoding:'utf8'})
 return JSON.parse(out).filter(r=>r.type==='ai')
}
async function check(n,prompt,word){
 await b.call('send',{room:main.id,text:prompt})
 const s=await b.wait(s=>settled(s)&&(current(s).state==='failed'||events(s).some(m=>m.kind==='failure')||final(s).includes(word+seed)&&events(s).filter(m=>m.notification?.type==='ai'&&m.status==='read').length>=n),{...opts,title:word})
 assert.ok(final(s).includes(word+seed))
 const next=children(s)[0]
 assert.equal(s.jobs.length,0)
 assert.equal(children(s).length,1)
 assert.equal(next.source,'wcodex')
 assert.equal(next.state,'done')
 assert.ok(next.session&&next.thread&&next.id!==next.session)
 assert.ok(current(s).session&&current(s).session!==current(s).id)
 assert.equal(current(s).id,main.id)
 if(n===1){child=next;main=current(s)}
 assert.deepEqual([current(s).id,current(s).session,current(s).thread],[main.id,main.session,main.thread])
 assert.deepEqual([next.id,next.session,next.thread,next.turnCount],[child.id,child.session,child.thread,n])
 const out=receipts()
 assert.equal(out.length,n)
 const ids=out.at(-1)
 assert.equal(ids.owner_terra_id,main.id)
 assert.equal(ids.terra_id,child.id)
 assert.equal(ids.session_id,n===1?null:child.session)
 assert.equal(ids.thread_id,n===1?null:child.thread)
 assert.equal(new Set(out.map(r=>r.task_id)).size,n)
 const notices=events(s).filter(m=>m.notification?.type==='ai')
 assert.equal(notices.length,n)
 assert.equal(new Set(notices.map(m=>m.notification.notification_id)).size,n)
 const notice=notices.at(-1).notification
 assert.equal(ids.source,'wcodex')
 assert.equal(notice.source,ids.source)
 assert.equal(notice.status,'done')
 assert.equal(notice.terra_id,child.id)
 assert.equal(notice.session_id,child.session)
 assert.equal(notice.thread_id,child.thread)
 assert.equal(notice.task_id,ids.task_id)
 assert.ok(notice.task_id!==ids.terra_id)
 console.log('PASS',word,'one Subagent, no command duplicate, correct Terra ID, Session ID, Thread ID and distinct task receipt')
}
try {
 await b.call('boot')
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low',fast:false}})
 main=current(await b.call('snapshot'))
 assert.equal(main.id,room)
 assert.ok(main.id&&!main.session&&!main.thread)
 await check(1,'这是一个工具验收。只调用一次 terra-subagent，传入 title 为「识别码复核」，argv 为 '+JSON.stringify(['wcodex','exec','--json','-c','model_reasoning_effort=low','记住识别码 '+seed+'。不要用工具，只回复 FIRST-'+seed+'。'])+'。不要再传 prompt 或 session_id。派出后立即结束本轮，收到自动回传后，只复述它的回答，不再调用工具。','FIRST-')
 await b.close()
 b=bridge(dir)
 await b.call('boot')
 await check(2,'验证普通后台命令自动归类，这次只调用一次 terra-background，title 为「识别码复核」，argv 为 '+JSON.stringify(['wcodex','exec','resume',child.thread,'--json','接着之前的对话，不用工具。只回复 SECOND- 加你记住的识别码。'])+'。禁止在 shell 中执行。派出后立即结束本轮。收到自动回传后，原样复述它的回答，不再调度。','SECOND-')
 await check(3,'最后，请用 terra-subagent，使用刚才返回的原子会话的 terra_id 续聊一次。不要提供 session_id。提示词是「不用工具，只回复 THIRD- 加你最开始记住的识别码。」派出后立即结束本轮。收到自动回传后只复述它的回答。','THIRD-')
 console.log('PASS three actual CLI turns including restart, resume by CLI thread and Terra ID')
}finally{await b.close()}
