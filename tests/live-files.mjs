import {bridge,scratch,current,children,events,replies,final,settled} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const b=bridge(scratch())
const code=randomBytes(5).toString('hex')
const html=Buffer.from('<!doctype html><meta charset="utf-8"><h2>Terra</h2><p>Validation code '+code+'</p>')
const image=readFileSync(new URL('../src-tauri/icons/icon.png',import.meta.url))
console.log('Test directory',b.dir)
try{
 await b.call('boot')
 const room=await b.call('create',{source:'codex',cwd:b.work,settings:{effort:'low',fast:false}})
 const files=[]
 for(const [name,bytes] of [['card.html',html],['tile.png',image]]){
  writeFileSync(join(b.work,name),bytes)
  const staged=await b.call('stage',{name,data:bytes.toString('base64')})
  files.push(staged.id)
 }
 await b.call('send',{room,text:'Terra file handoff test. First read the validation code in the attached HTML. Use terra-subagent exactly once with title Assets, source wcodex, effort low and exact prompt "Use terra-attach twice, once for tile.png and once for card.html in your current directory. No other tools. Reply exactly READY." First reply with QUEUED and the validation code. When the child result arrives, use terra-read-session with its session_id to confirm the history, then call terra-read-session twice with the two different artifact_id values and share_in_chat true to show both attachments here. End with a Markdown heading ### Verified and a list containing the validation code in bold. Do not relaunch the child or run other commands.',files})
 const end=await b.wait(s=>settled(s)&&(current(s).state==='failed'||s.messages.filter(m=>m.role==='ai'&&m.file).length===2||events(s).some(e=>e.kind==='done'||e.kind==='failure')),{timeout:150000,trace:true,title:'real child attachment share'})
 const child=children(end)[0]
 assert.ok(child&&child.state==='done')
 const rcpt=events(end).find(m=>m.link===child.id&&m.kind==='dispatch')
 const notice=events(end).find(m=>m.link===child.id&&m.kind==='done')
 assert.ok(rcpt.dispatchId!==child.id&&rcpt.dispatchId===notice.notification.task_id)
 assert.equal(notice.notification.artifacts.length,2)
 const detail=(await b.call('snapshot',{child:child.id})).details
 for(const list of [detail.filter(m=>m.role==='ai'&&m.file),end.messages.filter(m=>m.role==='me'&&m.file),end.messages.filter(m=>m.role==='ai'&&m.file)]){
  assert.deepEqual(list.map(m=>m.file.kind).sort(),['html','image'])
  for(const m of list){
   const data=await b.call('media',{id:m.file.id})
   assert.ok(Buffer.from(data.split(',')[1],'base64').equals(m.file.kind==='image'?image:html))
  }
 }
 assert.ok(final(end).includes(code))
 assert.ok(replies(end).some(m=>m.text.includes('###')))
 assert.ok(end.messages.filter(m=>m.role==='me').every(m=>m.status==='read'))
 console.log('PASS real HTML and image input, child artifacts, read/forward to parent, Markdown, byte equality')
}finally{await b.close()}
