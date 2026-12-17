// A readable, replayable acceptance run. The temporary files contain test data only.
import {bridge,scratch,children,events,current,settled,final} from './bridge.mjs'
import {writeFileSync,appendFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomBytes,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
if(!process.argv.includes('--live'))throw Error('Pass --live to use real Codex quota')
const b=bridge(scratch())
console.log('Test directory',b.dir)
const sample=()=>randomBytes(3).toString('hex').toUpperCase()
const build='RC-'+sample(),check='OK-'+sample(),note='FIX-'+sample(),signal='ERR-'+sample()
const write=(f,x)=>writeFileSync(join(b.work,f),x)
write('manifest.json',JSON.stringify({用途:'Terra 验收样例',版本:build,已导出视角:['正面','侧面','背面'],待复核:'第四个视角'},null,2)+'\n')
write('checks.log',check+' 3 项通过，缺少左侧视图。\n')
write('preview.log','INFO 验收目录初始化\n')
const digest=createHash('sha256').update(readFileSync(join(b.work,'manifest.json'))).digest('hex')
const opts={timeout:170000,trace:true}
try{
 await b.call('boot')
 const room=await b.call('create',{source:'codex',title:'预览包联合验收',cwd:b.work,settings:{effort:'low',fast:false}})
 const send=text=>b.call('send',{room,text})
 await send('这是独立的测试目录。请用 Terra 调度一个名为「清单复核」的 wcodex 子会话，推理选低。让它用 cat 读取 manifest.json，再由它用 Terra 调度一个名为「日志检查」的 codex 子会话，用 cat 读取 checks.log，推理也选低。都只读，不要改文件。每一层派出后立即结束本轮，收到回传再继续。最后用中文汇总，保留原始版本号和检查编号。')
 const s=await b.wait(x=>settled(x)&&children(x).length===2&&children(x).every(c=>c.state==='done')&&final(x).includes(check),{...opts,title:'two-hop report'})
 const mid=children(s).find(c=>c.parent===room),leaf=children(s).find(c=>c.parent===mid?.id)
 assert.equal(mid.source,'wcodex')
 assert.equal(leaf.source,'codex')
 assert.ok(final(s).includes(build))
 for (const [r,code] of [[mid,build],[leaf,check]]){
  const snap=await b.call('snapshot',{child:r.id})
  assert.ok(snap.details.some(m=>m.kind==='command'&&m.detail.includes(code)))
 }
 console.log('PASS nested dispatch, actual shell output and two result deliveries')
 write('changes.txt',note+' 已补导左侧视图，四个视角齐全。\n')
 await send('我刚补了一份 changes.txt。请让原来的「清单复核」wcodex 会话再用 cat 读一遍这份新文件，结合上一轮结论做复核。不新开会话，也不用再调日志检查。收到结果后告诉我修复编号和还缺几个视角。')
 const s2=await b.wait(x=>settled(x)&&final(x).includes(note),{...opts,title:'resume review'})
 assert.equal(children(s2).length,2)
 assert.equal(children(s2).find(c=>c.id===mid.id).thread,mid.thread)
 assert.ok(children(s2).find(c=>c.id===mid.id).turnCount>mid.turnCount)
 const sends=events(s2).filter(m=>m.kind==='dispatch'&&m.link===mid.id)
 const replies=events(s2).filter(m=>m.kind==='done'&&m.link===mid.id)
 assert.equal(sends.length,2)
 assert.ok(sends[0].dispatchId&&sends[1].dispatchId&&sends[0].dispatchId!==sends[1].dispatchId)
 assert.equal(replies.at(-1).dispatchId,sends[1].dispatchId)
 assert.ok(replies.some(m=>m.dispatchId===sends[0].dispatchId))
 assert.ok(replies.every(m=>m.notification?.terra_id===mid.id&&m.notification.session_id===mid.session&&m.notification.notification_id===m.id&&m.notification.task_id===m.dispatchId&&m.notification.task_id!==mid.id))
 console.log('PASS existing child continued with fresh file and distinct dispatch IDs')
 await send('接下来两件事同时做。开一个名为「预览日志」的 Monitor，持续监听 preview.log，只关注新增的 ERROR 行，出现就把整行发我。再用后台任务「清单校验」运行 /bin/sh -c "sleep 8; /usr/bin/shasum -a 256 manifest.json"，完成后把完整校验值告诉我。发出后别等，先结束这一轮。监控我来手动停。')
 const run=await b.wait(x=>settled(x)&&x.monitors.some(m=>m.state==='running')&&x.jobs.some(j=>j.state==='done')&&final(x).toLowerCase().includes(digest),{...opts,title:'checksum'})
 assert.equal(run.jobs.length,1);assert.equal(run.monitors.length,1)
 appendFileSync(join(b.work,'preview.log'),'INFO 检查完成\nERROR '+signal+' 缓存目录不可用（验收测试）\n')
 const end=await b.wait(x=>settled(x)&&final(x).includes(signal),{...opts,title:'monitor notification'})
 assert.equal(current(end).thread,current(s).thread)
 for(const kind of ['monitor','command']){
  const m=events(end).find(m=>m.notification?.type===kind)
  assert.ok(m?.notification?.notification_id===m.id&&m?.dispatchId===m.link&&m.notification.task_id===m.link)
 }
 assert.ok(events(end).some(m=>m.kind==='monitor'&&m.status==='read'&&m.detail.includes(signal)))
 await b.call('stopMonitor',{id:run.monitors[0].id})
 await b.wait(x=>x.monitors[0].state==='stopped',{timeout:16000})
 console.log('PASS background checksum, filtered CLI monitoring and original session',current(end).turnCount)
}finally{await b.close()}
