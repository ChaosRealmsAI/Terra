// Real, isolated old-conversation test. No pre-existing user's thread is ever modified.
import assert from 'node:assert/strict'
import {desktop} from './ui-driver.mjs'
import {bridge,current,settled,events,final,children,scratch} from './bridge.mjs'
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {realpathSync,writeFileSync,readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
if(!process.argv.includes('--live'))throw Error('Use --live for a real signed-in CLI test.')
const base=scratch(),dir=scratch()
console.log('Test directory',dir)
console.log('Original directory',base)
const seed=randomBytes(5).toString('hex')
writeFileSync(join(base,'work','check.txt'),'file-'+seed)
const opts={timeout:180000,trace:true}
const title='续聊与本机默认配置'
let first,sub,task,defaultSettings
let ui=await desktop({dir:base})
try {
 const {b,page:p}=ui
 const ready=await b.wait(s=>s.profiles.codex?.models?.length&&s.profiles.codex.defaults?.model)
 defaultSettings=ready.profiles.codex.defaults
 console.log('Local configuration',defaultSettings)
 await p.click('#newChat')
 await p.click('#setup [data-act=folder]')
 await p.waitForFunction(d=>document.querySelector('#dir').value===d,b.work)
 assert.equal(await p.locator('#setup select').inputValue(),'')
 await p.waitForFunction(()=>document.querySelector('#setup select').options[0].textContent.includes('跟随 CLI 默认'))
 await ui.shot('resume-defaults')
 await p.click('#setup [type=submit]')
 await p.waitForFunction(d=>document.querySelector('#roomPath').title.endsWith('/work'),b.work)
 await p.fill('#message','请记住本次对话的识别码 '+seed+'。使用一次 terra-subagent，让 wcodex 以 low 推理新建子会话「核对识别码」，提示词为「请记住识别码 '+seed+'，现在只回复 FIRST-'+seed+'，不要调用工具。」派发后先结束本轮。自动回传时原样复述子会话的答复，不再调度。')
 await p.press('#message','Enter')
 const s=await b.wait(s=>settled(s)&&(current(s).state==='failed'||final(s).includes('FIRST-'+seed)&&children(s)[0]?.state==='done'),opts)
 first=current(s);sub=children(s)[0]
 assert.ok(sub&&first.thread&&sub.thread)
 assert.equal(sub.source,'wcodex')
 assert.deepEqual(first.settings,{model:'',effort:'',fast:null})
 assert.deepEqual(first.effective,defaultSettings)
 task=events(s).find(m=>m.notification?.terra_id===sub.id&&m.notification.session_id===sub.session)?.dispatchId
 assert.ok(task)
 assert.deepEqual(ui.errors,[])
 console.log('PASS real CLI defaults and two original threads')
}finally{await ui.close()}
await bridge(dir).close()
const manifest=join(dir,'runs.json')
writeFileSync(manifest,JSON.stringify([{dir:base,title,note:'默认配置 · 重开主会话 · 追加子指令'}]))
execFileSync('python3',[fileURLToPath(new URL('preserve.py',import.meta.url)),manifest,'--to',join(dir,'state'),'--focus-first'],{stdio:'inherit'})
ui=await desktop({dir})
try {
 const {page:p,b}=ui
 await p.keyboard.press('Meta+Alt+Shift+KeyD')
 await p.waitForSelector('.recordings .current')
 const before=await b.wait(s=>s.profiles.codex?.defaults?.model&&s.profiles.codex.mode==='ready')
 assert.equal(current(before).id,first.id)
 assert.equal(current(before).turnCount,first.turnCount)
 assert.equal(current(before).thread,first.thread)
 assert.equal(current(before).session,first.session)
 assert.ok(current(before).cwd.startsWith(realpathSync(join(dir,'state','workspaces'))+'/'))
 assert.equal(readFileSync(join(current(before).cwd,'check.txt'),'utf8'),'file-'+seed)
 assert.equal(await p.locator('.composer').isVisible(),true)
 assert.equal(await p.locator('.brand .wordmark,.brand .logo').count(),0)
 await p.fill('#message','接着上次，上一轮的识别码是什么？不用工具，只回复 AGAIN- 加原识别码。')
 await p.press('#message','Enter')
 const again=await b.wait(s=>settled(s)&&current(s).turnCount>first.turnCount,opts)
 assert.ok(final(again).includes('AGAIN-'+seed))
 assert.equal(current(again).thread,first.thread)
 assert.equal(current(again).session,first.session)
 assert.deepEqual(current(again).effective,defaultSettings)
 assert.ok(current(again).continued)
 assert.equal(children(again).length,1)
 assert.equal(again.jobs.length,0)
 console.log('PASS after import and restart, the original session recalled the random code without a new thread')
 await p.click('#tasks .ai-row .review-link')
 await p.waitForSelector('#childInput:enabled')
 await p.fill('#childInput','接上上一轮，不用工具。只回复 SECOND- 加你刚刚记住的原识别码。')
 await p.press('#childInput','Enter')
 const end=await b.wait(s=>settled(s)&&children(s)[0].turnCount>sub.turnCount&&children(s)[0].state==='done'&&events(s).some(m=>m.notification?.terra_id===sub.id&&m.notification.session_id===sub.session&&m.status==='read'&&m.dispatchId!==task),{...opts,child:sub.id})
 const next=children(end)[0]
 assert.equal(next.thread,sub.thread)
 assert.equal(next.session,sub.session)
 assert.equal(next.id,sub.id)
 assert.ok(end.details.some(m=>m.role==='ai'&&m.text.includes('SECOND-'+seed)))
 const notices=events(end).filter(m=>m.notification?.terra_id===sub.id&&m.notification.session_id===sub.session)
 assert.equal(notices.length,2)
 assert.ok(notices[1].notification.task_id!==task&&notices[1].detail.includes('SECOND-'+seed))
 assert.ok(events(end).some(m=>m.kind==='dispatch'&&m.dispatchId===notices[1].notification.task_id))
 assert.equal(current(end).thread,first.thread)
 assert.equal(current(end).turnCount,first.turnCount+2)
 assert.deepEqual(ui.errors,[])
 await p.waitForFunction(t=>document.querySelector('#childFeed').innerText.includes(t),'SECOND-'+seed)
 await ui.shot('resume-child')
 await p.keyboard.press('Escape')
 await ui.shot('resume-main')
 console.log('PASS child input reuses the same W thread, new task ID, automatic result to original parent only')
}finally{await ui.close()}
const reopened=bridge(dir)
try{
 const ordinary=await reopened.call('snapshot')
 assert.ok(!ordinary.rooms.some(r=>r.id===first.id))
 await reopened.call('debugSessions',{enabled:true})
 const s=await reopened.call('snapshot',{child:sub.id})
 assert.ok(current(s).continued&&current(s).id===first.id&&current(s).thread===first.thread)
 assert.ok(s.details.some(m=>m.text.includes('SECOND-'+seed)))
 assert.equal(s.jobs.length,0)
 console.log('PASS second restart preserved replies, same main and child IDs and saved work directory')
}finally{await reopened.close()}
