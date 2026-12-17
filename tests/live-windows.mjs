// End to end through a real Mac parent and the configured Windows SSH alias.
import {bridge,scratch,current,children,events,settled,final} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Mac and Windows accounts')
const dir=scratch(),token=randomBytes(5).toString('hex')
console.log('Test directory',dir)
const quota=process.argv.includes('--quota')
const natural=process.argv.includes('--natural')
const cli=quota?'codex':'wcodex'
const profile=cli+'@terra-windows'
const cwd='C:\\Windows\\Temp'
let b=bridge(dir),room,child,parentThread
const opts={timeout:125000,trace:true}
const notice=s=>events(s).filter(m=>m.notification?.type==='ai')
function audit(){
 const row=execFileSync('python3',['-c',String.raw`
import json,sys,sqlite3,pathlib
db=sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True)
s=json.loads(db.execute('select data from app').fetchone()[0])
r=s['rooms'][sys.argv[2]]
out=[json.loads(json.loads(row[0])['contentItems'][0]['text']) for row in db.execute('select result from receipts order by rowid') if json.loads(row[0]).get('success')]
print(json.dumps({'position':r.get('journal'),'path':r.get('watchPath'),'receipts':[a for a in out if a.get('type')=='ai']}))
`,join(dir,'state','terra.sqlite3'),child.id],{encoding:'utf8'})
 return JSON.parse(row)
}
async function result(n,prefix){
 const s=await b.wait(s=>settled(s)&&(current(s).state==='failed'||events(s).some(m=>m.kind==='error'&&m.status==='failed')||notice(s).length>=n&&notice(s).every(m=>m.status==='read')),{...opts,title:'Windows turn '+n})
 assert.equal(children(s).length,1)
 assert.equal(s.jobs.length,0)
 const r=children(s)[0]
 if(n===1){child=r;parentThread=current(s).thread}
 assert.deepEqual([r.id,r.source,r.thread,r.session,r.parent],[child.id,profile,child.thread,child.session,room])
 assert.equal(current(s).thread,parentThread)
 assert.ok(r.thread&&r.session&&r.thread!==r.id)
 assert.equal(r.cwd,cwd)
 const messages=notice(s)
 assert.equal(messages.length,n)
 const note=messages.at(-1)
 assert.equal(note.notification.host,'terra-windows')
 assert.equal(note.notification.provider,cli)
 assert.equal(note.notification.transport,'ssh')
 assert.equal(note.notification.terra_id,r.id)
 assert.equal(note.notification.thread_id,r.thread)
 assert.equal(note.link,r.id)
 assert.equal(new Set(messages.map(m=>m.id)).size,n)
 assert.equal(new Set(messages.map(m=>m.dispatchId)).size,n)
 const {position,path,receipts}=audit()
 assert.ok(position?.inode&&position.offset>0)
 assert.ok(path.endsWith('-'+r.thread+'.jsonl'))
 const {details}=await b.call('snapshot',{child:r.id})
 assert.equal(receipts[0].task_id,messages[0].dispatchId)
 assert.equal(receipts[0].source,profile)
 assert.equal(receipts[0].host,'terra-windows')
 assert.ok(details.some(m=>m.dispatchId===note.dispatchId&&m.role==='me'))
 assert.equal(r.turnCount,n)
 if(quota){
  assert.equal(r.state,'failed')
  assert.equal(note.kind,'failure')
  assert.match(note.detail,/usage limit|quota|额度/i)
  console.log('PASS Windows quota error matched the original account and task, one notification, no retry')
 }else{
  assert.equal(r.state,'done')
  assert.equal(note.kind,'done')
  assert.ok(details.some(m=>m.role==='ai'&&m.text.includes(prefix+token)))
  assert.ok(final(s).includes(prefix+token))
  console.log('PASS Windows',cli,'turn',n,'disk-confirmed, one AI task, unique receipt, matching answer')
 }
}
try{
 await b.call('boot')
 room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low',fast:false}})
 const argv=['ssh','-T','terra-windows',cli+'.cmd','exec','--json','-C',cwd,'-c','model_reasoning_effort=low','记住识别码 '+token+'，不要使用任何工具，只回复 WIN-'+token]
 await b.call('send',{room,text:natural?`请在后台让 Windows 主机 terra-windows 上的 wcodex 在 C:\\Windows\\Temp 做一次测试，标题「Windows 远端复核」。告诉它记住识别码 ${token}，不要使用工具，只回复 WIN-${token}。派好就结束这轮。收到结果只复述对方回答，不要重复派发、轮询或改用别的账号。`:'做一次 Windows 测试。只调用一次 terra-background，title 是「Windows 远端复核」，argv 原样传入 '+JSON.stringify(argv)+'。立即结束本轮，收到回传时只复述对方答复，若有错误报告错误即可。禁止改账号、重跑、轮询或另起子代理。'})
 await result(1,'WIN-')
 if(!quota){
  await b.close()
  b=bridge(dir)
  await b.call('boot')
  const line='wcodex.cmd exec resume '+child.thread+' --json "复用先前识别码，不要用工具。只回复 AGAIN- 加该识别码。"'
  await b.call('send',{room,text:'再验证一次。只调用一次 terra-subagent，argv 为 '+JSON.stringify(['win','--host','terra-windows','-c',line])+'。结束本轮，收到结果只复述对方的答复。禁止重跑和轮询。'})
  await result(2,'AGAIN-')
  await b.call('continueChild',{room:child.id,text:'只回复 THIRD- 加第一轮的识别码，不要调用工具。'})
  await result(3,'THIRD-')
  if(process.env.TERRA_TEST_NO_FEED==='1'){
   const trace=readFileSync(join(dir,'race.log'),'utf8').split('\n').filter(line=>line.startsWith(profile+' '))
   assert.equal(trace.filter(l=>l.endsWith('request thread/start')).length,1)
   assert.equal(trace.filter(l=>l.endsWith('request thread/resume')).length,1)
   assert.equal(trace.filter(l=>l.endsWith('request turn/start')).length,3)
   assert.ok(trace.some(l=>l.endsWith('dropped item/completed')))
   assert.ok(!trace.some(l=>l.endsWith('request thread/turns/list')))
  }
  console.log('PASS SSH command and win wrapper, restart, CLI resume and desktop follow-up reuse one child')
 }
}finally{await b.close()}
