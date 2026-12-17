const effortNames = () => ({none:tr("无"),minimal:tr("最低"),low:tr("低"),medium:tr("中"),high:tr("高"),xhigh:tr("超高"),max:tr("最高"),ultra:tr("极高"),persistent:tr("持久")})
const effortLabel=v=>effortNames()[v]||v||tr("默认")
function options(r,actual=false){
 const p=getProfile(r.source),models=p.models||[],local=r.defaults||p.defaults||{}
 const settings=r.settings||{},used=actual?r.effective||{}:{}
 const model=used.model||settings.model||local.model||models.find(m=>m.default)?.id||r.effective?.model||''
 const match=models.find(m=>m.id===model)
 const efforts=match?.efforts||[]
 const effort=used.effort||settings.effort||(efforts.includes(local.effort)?local.effort:match?.effort||local.effort||'')
 const fast=used.fast??settings.fast??local.fast??false
 return {models,model,efforts,effort,fast,canFast:!!match?.fast,local}
}
function intensity(level){
 const i=['none','minimal','low','medium','high','xhigh','max','ultra','persistent'].indexOf(level)
 const lit=i<1?0:i<=2?1:i<=3?2:i<5?3:4
 return `<span class="intensity" aria-hidden="true">${[1,2,3,4].map(i=>`<i class="${i<=lit?'lit':''}"></i>`).join('')}</span>`
}
function threadGlyph(r){
 if(sample(r)){
  if(/联合|调度|注册/.test(r.title))return ['codex','purple']
  if(/日志|Monitor/.test(r.title))return ['pulse','green']
  if(/循环|唤醒/.test(r.title))return ['clock','ice']
  if(/图片/.test(r.title))return ['image','orange']
  return ['terminal','blue']
 }
 const k=(r.title+r.cwd.split('/').pop()).toLowerCase()
 if(/模型|studio|3d/.test(k))return ['cube','blue']
 if(/sql|数据库/.test(k))return ['database','orange']
 if(/图|绘|设计/.test(k))return ['pen','purple']
 if(/代码|脚本|接口|api/.test(k))return ['code','green']
 if(/构建|cli|终端/.test(k))return ['terminal','purple']
 return r.source==='wcodex'?['message','purple']:['message','blue']
}
// Keep each list bounded without hiding the total counts or dropping older records.
function pageOf(key,items,size){
 const pages=Math.max(1,Math.ceil(items.length/size))
 const page=Math.max(0,Math.min(listPages.get(key)||0,pages-1))
 const nav=pages<2?'':`<div class="list-page" data-list="${key}">
   <button data-act="list-page" data-key="${key}" data-id="${page-1}" ${page?'':'disabled'} aria-label="${tr("上一页")}">${icon('right','previous')}</button>
   <span>${page+1} / ${pages}</span>
   <button data-act="list-page" data-key="${key}" data-id="${page+1}" ${page+1<pages?'':'disabled'} aria-label="${tr("下一页")}">${icon('right')}</button>
 </div>`
 return {items:items.slice(page*size,(page+1)*size),nav}
}
function threadRow(r){
 const [glyph,tint]=threadGlyph(r),mark=localText.get(r.id)??(r.id===db.selected?db.draft:'')
 const preview=mark?tr("草稿 · ")+abbrev(mark,100):sample(r)&&r.record&&!r.continued?r.record:(r.preview&&plainPreview(r.preview))||formatPath(r.cwd)
 const pending=db.questions.some(q=>q.owner===r.id)
 return `<div class="thread ${r===current()?'current':''}" data-room="${r.id}">
  <button class="thread-main" data-act="switch" data-id="${r.id}" aria-current="${r===current()}" title="${esc(roomName(r))}">
  <span class="tile t-${tint}">${icon(glyph)}</span><span class="thread-data">
  <span class="thread-top"><b class="truncate">${esc(roomName(r))}</b><time>${shortTime(r.at)}</time></span>
  <span class="thread-bottom"><span class="truncate">${esc(r.activity==='compacting'?activityText(r):preview)}</span>${pending?icon('alert','attention'):activityText(r)?icon('running','active-dot'):r.unread?'<span class="unread"></span>':''}</span>
  </span></button><button class="icon-btn pin-toggle" data-act="pin" data-id="${r.id}" aria-label="${r.pinned?tr("取消置顶"):tr("置顶会话")}" title="${r.pinned?tr("取消置顶"):tr("置顶会话")}">${icon('pin')}</button></div>`
}
function groupRows(name,items){
 const open=!closed.has(name)
 return `<section class="group">
  <button class="group-name" data-act="group" data-id="${name}" aria-expanded="${open}">${name===tr("置顶")?icon('pin'):''}${name}<span class="count-small">${items.length}</span><span class="fold">${icon(open?'down':'right')}</span></button>
  ${open?items.map(threadRow).join(''):''}</section>`
}
let changingLibrary=false
async function toggleRecords(enabled=!db?.debugOpen){
 if(!db||changingLibrary||db.debugOpen===enabled)return
 changingLibrary=true
 try{
  await saveDraft()
  const opened=await call('debugSessions',{enabled})
  if(opened){
   sideTab('chat')
   if(innerWidth<=760){hidePanels();app.classList.add('left-drawer');$('#shade').hidden=false}
   else app.classList.remove('left-closed')
  }
  await sync()
 }finally{changingLibrary=false}
}
// The ordinary view has no archive button or off-screen list.
function renderDebugList(records){
 let dock=$('.recordings')
 if(!db.debugOpen||!records.length){
  dock?.remove()
  listPages.delete('records')
  return
 }
 if(!dock){
  dock=document.createElement('section')
  dock.className='recordings'
  dock.innerHTML=`<button class="group-name" id="recordsToggle" data-act="records" title="${tr("退出调试 ⌘⌥⇧D")}" aria-label="${tr("退出调试会话")}">
   ${icon('terminal')}${tr("调试会话")}<span class="count-small"></span><span class="fold">${icon('x')}</span>
   </button><nav id="recordList" aria-label="${tr("调试会话")}"><div id="recordThreads"></div><div id="recordPager"></div></nav>`
  $('#chatPane').append(dock)
 }
 update(dock.querySelector('.count-small'),String(records.length))
 const archive=pageOf('records',records,6)
 update($('#recordThreads'),archive.items.map(threadRow).join(''))
 update($('#recordPager'),archive.nav)
}
function showThreads(reveal=false){
 const roots=db.rooms.filter(r=>!r.parent).sort(threadOrder)
 const groups=new Map(),live=roots.filter(r=>!sample(r)),records=roots.filter(sample)
 const browsing=sample(current()),chatSize=40,recordSize=6
 const groupKey=r=>r.pinned?tr("置顶"):dateLabel(r.at)
 if(reveal){
  const index=(browsing?records:live).indexOf(current())
  if(index>=0)listPages.set(browsing?'records':'chats',Math.floor(index/(browsing?recordSize:chatSize)))
  if(!browsing)closed.delete(groupKey(current()))
 }
 const chats=pageOf('chats',live,chatSize)
 for(const r of chats.items){
  const key=groupKey(r)
  if(!groups.has(key))groups.set(key,[])
  groups.get(key).push(r)
 }
 update($('#conversations'),[...groups].map(([k,items])=>groupRows(k,items)).join('')+chats.nav)
 renderDebugList(records)
 if(reveal)$('#chatPane .thread.current')?.scrollIntoView({block:'nearest'})
}
function showContext(){
 const r=current(),p=getProfile(r.source),o=options(r),busy=working(r)
 app.classList.toggle('debug-view',!!db.debugOpen)
 $('#roomTitle').textContent=roomName(r)
 $('#roomTitle').title=roomName(r)
 update($('#roomPath'),icon('folder')+`<span class="truncate">${esc(formatPath(r.cwd))}</span>`)
 $('#roomPath').title=r.cwd
 update($('#roomSession'),sessionIds(r,true))
 const status=busy?roomStatus(r,stateNames()[r.state]):p.mode==='connecting'?tr("连接中"):p.mode==='error'?tr("未连接"):tr("主线程")
 update($('#engine'),icon('codex')+`<span>${sourceName(r.source)} · ${status}</span><i class="connection ${r.activity&&r.activity!=='waiting'?'live':p.mode==='error'?'bad':p.mode==='ready'?'ready':''}"></i>`)
 $('#engine').title=tr("查看会话信息")
 update($('#model'),icon('codex')+`<span class="truncate">${esc(o.model||tr("默认模型"))}</span>`+icon('down','caret'))
 update($('#effort'),intensity(o.effort)+`<span><span class="effort-label">${tr("推理 ·")} </span>${esc(effortLabel(o.effort))}</span>`+icon('down','caret'))
 $('#fast').setAttribute('aria-checked',String(o.fast))
 for(const [key,able,title] of [['model',true,o.model||tr("默认模型")],['effort',o.efforts.length,effortLabel(o.effort)+' · '+o.effort],['fast',o.canFast,o.fast?tr("关闭 Fast"):tr("开启 Fast")]]){
  const el=$('#'+key)
  el.disabled=busy||!able
  el.title=busy?tr("本轮结束后可修改参数"):!able?tr("当前模型不支持此选项"):title
 }
 box.placeholder=r.active?tr("追加消息到当前轮…"):tr("发消息给 ")+sourceName(r.source)+'…'
 $('#halt').hidden=!r.active
 if(busy&&!popover.hidden)closeMenu()
}
function switchMenu(key){
 const anchor=$('#'+key),opened=!popover.hidden&&anchor.getAttribute('aria-expanded')==='true'
 closeMenu();if(opened||working(current()))return
 const o=options(current()),model=key==='model',label=model?tr("切换模型"):tr("推理等级")
 const items=model?o.models.map(m=>m.id):o.efforts
 if(!items.length){run(()=>call('source',{source:current().source}));return flash(tr("正在读取模型列表"))}
 anchor.setAttribute('aria-expanded','true')
 popover.innerHTML=`<div class="menu-label">${label}</div>`+items.map(value=>`<button class="menu-item" role="menuitemradio" data-act="select" data-id="${esc(value)}" data-key="${key}" aria-checked="${o[key]===value}">${model?icon('codex'):intensity(value)}${esc(model?value:effortLabel(value))}${model?'':'<span class="effort-code">'+esc(value)+'</span>'}${value===o.local[key]?`<small class="default-tag">${tr("默认")}</small>`:''}${value===o[key]?icon('check','check'):''}</button>`).join('')+`<button class="menu-item inherit" role="menuitem" data-act="inherit">${icon('reset')}${tr("跟随 CLI 默认设置")}</button>`
 popover.hidden=false
 const rect=anchor.getBoundingClientRect()
 popover.style.left=Math.max(10,Math.min(rect.left-4,innerWidth-popover.offsetWidth-10))+'px'
 popover.style.top=Math.max(10,rect.top-popover.offsetHeight-8)+'px'
 popover.querySelector('[aria-checked=true]')?.focus({preventScroll:true})
}
async function setControl(key,value){
 const r=current()
 let settings={...r.settings}
 if(!key)settings={}
 else if(key==='model'){
  settings.model=value
  const old=options(r),next=options({...r,settings})
  if(!next.efforts.includes(settings.effort||old.effort))settings.effort=next.effort
  if(!next.canFast)settings.fast=false
 }else settings[key]=value
 closeMenu()
 await call('settings',{room:r.id,settings})
 await sync()
 box.focus()
}
function setupDefaults(form,src){
 const preview=db.setup
 return preview?.source===src&&preview.cwd===form.elements.path.value.trim()?preview.defaults:(getProfile(src).defaults||{})
}
function refreshSetup(){
 const form=$('#setup')
 if(!form||!dialog.open)return
 const source=form.elements.origin.value,cwd=form.elements.path.value.trim()
 run(async()=>{await call('source',{source,cwd});if(form.isConnected)await sync()})
}
function setupModels(){
 const form=$('#setup');if(!form)return
 const src=form.elements.origin.value,profile=getProfile(src),models=profile.models||[]
 const select=form.elements.model,old=select.value
 const defaults=setupDefaults(form,src)
 const local=defaults.model||models.find(m=>m.default)?.id
 const html=`<option value="">${tr("跟随 CLI 默认")}${local?' · '+esc(local):''}</option>`+models.map(m=>`<option value="${esc(m.id)}">${esc(m.id)}</option>`).join('')
 if(update(select,html)&&models.some(m=>m.id===old)&&select.dataset.src===src)select.value=old
 select.dataset.src=src
 const o=options({source:src,settings:{model:select.value},defaults})
 $('#setupParams').textContent=tr("推理 · ")+effortLabel(o.effort)+'　 Fast '+(o.canFast&&o.fast?tr("开启"):tr("关闭"))
 $('#sourceState').textContent=profile.mode==='error'?profile.detail:profile.login==='需要登录'?tr("请先在终端登录 ")+src:tr("沿用 Codex 权限设置")
}
function showSetup(){
 const path=sample(current())?db.rooms.filter(r=>!r.parent&&!sample(r)).sort(byTime)[0]?.cwd||db.home:current().cwd
 const recent=[...new Set([path,db.home,...db.rooms.filter(r=>!r.parent&&!sample(r)).sort(byTime).map(r=>r.cwd)])].slice(0,4)
 panel(tr("新建会话"),`<form id="setup">
   <fieldset><legend>${tr("CLI 来源")}</legend><div class="sources">${db.sources.map((src,i)=>`<label class="source-choice"><input type="radio" name="origin" value="${src}" ${i?'':'checked'}><span>${icon('prompt')}<b>${src}</b>${i?'':`<small class="default-tag">${tr("默认")}</small>`}${icon('check','check')}</span></label>`).join('')}</div></fieldset>
   <label class="setup-label"><span class="setup-model-head">${tr("模型")}<small id="setupParams"></small></span><span class="field-with-icon">${icon('codex')}<select name="model" aria-label="${tr("新会话模型")}"></select>${icon('down','caret')}</span></label>
   <label class="setup-label">${tr("工作目录")}<span class="field-with-icon">${icon('folder')}<input id="dir" name="path" aria-label="${tr("工作目录路径")}" value="${esc(path)}" autocomplete="off" spellcheck="false" required><button type="button" data-act="folder">${tr("选择")}</button></span></label>
   <div class="recents">${recent.map(p=>`<button type="button" data-act="recent" data-id="${esc(p)}" title="${esc(p)}">${esc(formatPath(p).split('/').pop()||'/')}</button>`).join('')}</div>
   <div class="form-actions"><small id="sourceState"></small><button type="button" class="sub-button" data-act="dismiss">${tr("取消")}</button><button type="submit" class="primary">${tr("创建会话")}</button></div>
  </form>`,'setup-dialog','setup')
 setupModels()
 refreshSetup()
 const form=$('#setup')
 let dirTimer=0
 form.elements.path.oninput=()=>{
  clearTimeout(dirTimer)
  dirTimer=setTimeout(()=>{if(form.isConnected&&dialog.open)refreshSetup()},320)
 }
 form.onchange=e=>{
  if(e.target.name==='model')return setupModels()
  if(e.target.name!=='origin')return
  form.elements.model.value='';setupModels();refreshSetup()
 }
 form.onsubmit=e=>{
  e.preventDefault()
  run(async()=>{
   const button=form.querySelector('[type=submit]');button.disabled=true
   try{
    const src=form.elements.origin.value,model=form.elements.model.value
    const settings={model}
    if(model){
     const o=options({source:src,settings,defaults:setupDefaults(form,src)})
     if(!o.efforts.includes(o.local.effort))settings.effort=o.effort
     if(!o.canFast)settings.fast=false
    }
    await saveDraft()
    await call('create',{source:src,cwd:$('#dir').value.trim(),settings})
    dialog.close();sideTab('chat');hidePanels();closed.delete(tr("今天"));await sync()
    box.focus()
   }finally{button.disabled=false}
  })
 }
}

const suggestions=()=>[
 ['terminal',tr("后台命令"),tr("请在后台运行以下命令，完成后告诉我结果。\n")],
 ['layers',tr("调度 AI"),tr("请用 Terra Subagent 派发一个子会话，完成后汇总结果。\n")],
 ['pulse',tr("持续监控"),tr("请启动一个 Monitor，发生变化时通知当前会话。需要监控的是\n")],
 ['clock',tr("定时跟进"),tr("请在 15 分钟后提醒当前会话，届时需要做的是\n")]
]
function welcome(){
 const r=current()
 return `<div class="welcome"><svg class="orbit-logo" viewBox="0 0 40 40" aria-hidden="true"><use href="#terra"></use></svg>
 <h2>${isDefaultTitle(r)?tr("开始新会话"):esc(roomName(r))}</h2>
 <p>${sourceName(r.source)} · ${esc(formatPath(r.cwd))}</p>
 <div class="examples">${suggestions().map(([glyph,label],i)=>`<button data-act="suggest" data-id="${i}">${icon(glyph)}${label}</button>`).join('')}</div></div>`
}
function bubbleStamp(m){
 const mark=m.role!=='me'?'':m.status==='read'?icon('read'):['failed','uncertain','interrupted'].includes(m.status)?icon('alert','failed'):icon('clock')
 const hint=m.role==='me'?({read:tr("Codex 已接收"),failed:tr("发送失败"),uncertain:tr("送达待确认"),queued:tr("等待送达")}[m.status]||''):''
 return `<span class="stamp" title="${hint}"><time>${stamp(m.at)}</time>${mark}</span>`
}
const isIssue=m=>['error','failure'].includes(m.kind)||['failed','uncertain'].includes(m.status)
function eventLine(m){
 const bad=isIssue(m),alarm=['timer','schedule'].includes(m.kind)
 const glyph=bad?'alert':alarm?'clock':m.kind.startsWith('monitor')?'pulse':m.kind==='done'?'success':({plan:'layout',command:'terminal',files:'folder',tool:'code',imageGeneration:'image',info:'codex'}[m.kind]||'dispatch')
 const active=['queued','running','streaming'].includes(m.status)
 const hint=bad||m.kind==='timer'||m.kind==='monitor'?abbrev(bad?tr(m.detail):m.detail,72):m.kind==='command'?abbrev(m.detail?.split('\n')[0].replace(/^\$ (?:\/bin\/)?(?:ba|z)?sh -\w*c ['"]?(.*?)['"]?$/,'$1'),45):''
 const hasClick=!!(m.detail||m.link||m.group)
 const inline=hasClick&&!m.link&&['command','files','tool','plan'].includes(m.kind)
 const tag=hasClick?'button':'div'
 const cls=bad?' event-error codex-notice':alarm?' timer-event':''
 const child=m.link&&getRoom(m.link)
 const source=m.notification?.source||child?.source
 const origin=child?.parent&&source&&m.text!=='已注册 · '+source?sourceName(source)+(child.origin==='native'?tr(" 原生"):'')+' · ':''
 const receipt=m.dispatchId?`<button class="receipt-toggle" data-act="receipt" aria-expanded="false" data-id="${esc(m.id)}" title="${tr("查看任务与通知 ID")}" aria-label="${tr("查看任务与通知 ID")}">ID</button>`:''
 return `<div class="event${cls}${inline?' expandable':''}${receipt?' has-receipt':''}" role="note" data-message="${esc(m.id)}"><${tag} class="event-note" ${hasClick?(inline?'data-act="output" aria-expanded="false"':'data-act="event"')+' data-id="'+esc(m.id)+'"':''}>
 ${icon(glyph,glyph)}<span class="event-body"><span class="event-title">${esc(origin+(eventLabel(m.kind,m.text)))}</span>${hint?'<span class="reason">'+esc(hint)+'</span>':''}</span>
 ${active?'<i class="busy-dot"></i>':''}<time>${origin?timecode(m.at):stamp(m.at)}</time>${hasClick?icon('right','go'):''}</${tag}>${receipt}</div>`
}
function post(m,prev,next){
 if(m.role==='event')return eventLine(m)
 const out=m.role==='me',f=m.file
 const joint=p=>out&&p?.role===m.role&&Math.abs(p.at-m.at)<90000&&dateLabel(p.at)===dateLabel(m.at)
 const body=f?mediaBubble(f):out?`<div class="bubble"><span class="text">${esc(m.text)}</span></div>`:aiBubble(m)
 const action=out&&isIssue(m)?`<button class="resend" data-act="event" data-id="${esc(m.id)}">${icon('alert')} ${tr("检查送达")}</button>`:''
 const expand=!out&&!f&&m.moreText?`<button class="answer-expand" data-act="expand-answer" aria-expanded="false">${tr("展开完整回复")}</button>`:''
 const footer=`<div class="post-meta">${action}${bubbleStamp(m)}${expand}${!out&&!f?copyAnswerButton():''}</div>`
 return `<div class="post ${out?'out':'in'} post-${f?.kind||'text'}${joint(prev)?' consecutive':''}${joint(next)?' continues':''}${m.kind==='commentary'?' commentary':''}${m.status==='streaming'?' streaming':''}" data-message="${esc(m.id)}">${out?'':bot}${body}${footer}</div>`
}
// Reuse stable rows. A delta in the last answer must not replace older selected text,
// an image being decoded, or a horizontally scrolled code block.
function renderRows(target,rows){
 const children=new Map([...target.children].map(c=>[c.dataset.row,c]))
 let anchor=target.firstElementChild
 const template=document.createElement('template')
 for(const [key,signature,create] of rows){
  let el=children.get(key)
  if(!el||el._signature!==signature||el._language!==locale()){
   template.innerHTML=create()
   const fresh=template.content.firstElementChild
   fresh.dataset.row=key;fresh._signature=signature;fresh._language=locale()
   if(el){
    const scrollers='.md-code pre,.md-table'
    const left=[...el.querySelectorAll(scrollers)].map(node=>node.scrollLeft)
    el.replaceWith(fresh);if(el===anchor)anchor=fresh
    if(left.some(Boolean))fresh.querySelectorAll(scrollers).forEach((node,i)=>{if(left[i])node.scrollLeft=left[i]})
   }
   el=fresh
  }
  children.delete(key)
  if(el!==anchor)target.insertBefore(el,anchor)
  anchor=el.nextElementSibling
 }
 for(const old of children.values())old.remove()
}
function feedRows(items,paging,child=false){
 const rows=[]
 let day='',lastTurn=''
 if(paging?.older)rows.push(['more','',()=>`<button class="older" data-act="older" data-id="${child?'child':'main'}">${icon('up')}${tr("更早的消息")}</button>`])
 items.forEach((m,i)=>{
  const date=dateLabel(m.at)
  if(date!==day&&!child){rows.push(['day-'+m.id,date,()=>`<div class="day">${date}</div>`]);day=date}
  if(child&&m.turn&&m.turn!==lastTurn){
   const config=m.parameters
   const label=(m.role==='me'?tr("调度指令"):m.kind==='dispatch'?tr("原生调度"):m.kind==='timer'?tr("定时触发"):m.kind==='done'?tr("结果回传"):tr("会话记录"))+' · '+dateTime(m.at)+(config?.model?' · '+config.model+' · '+effortLabel(config.effort)+(config.fast?' · Fast':''):'')
   const key=m.kind==='dispatch'?m.dispatchId:''
   const badge=key?`<button data-act="copy-session" class="turn-receipt" data-id="${esc(key)}" title="${tr("复制任务 ID ·")} ${esc(key)}">${tr("任务")} <code>${esc(key.slice(0,8))}</code><span class="sid-icon">${icon('copy')}</span></button>`:''
   rows.push(['turn-'+m.id,label+key,()=>`<div class="turn-title"><span>${esc(label)}</span>${badge}</div>`])
   lastTurn=m.turn
  }
  const prev=items[i-1],next=items[i+1]
  const signature=JSON.stringify([m.id,m.status,m.kind,m.file?.id,m.text,m.detail?.slice(0,150),m.link,m.link&&getRoom(m.link)?.source,m.at,m.dispatchId,m.moreText,prev?.id,next?.id])
  rows.push([m.id,signature,()=>post(m,prev,next)])
  if(m.moreText&&m.role!=='ai')rows.push(['full-'+m.id,signature,()=>`<div class="full-message" data-message="${esc(m.id)}"><button class="older" data-act="output" aria-expanded="false" data-id="${esc(m.id)}">${tr("查看完整原文")} ${icon('down')}</button></div>`])
 })
 if(paging?.newer)rows.push(['newer','',()=>`<div class="feed-nav"><button class="older" data-act="newer" data-id="${child?'child':'main'}">${icon('down')}${tr("更新的消息")}</button><button class="older" data-act="latest" data-id="${child?'child':'main'}">${tr("回到最新")} ${icon('arrow-down')}</button></div>`])
 return rows
}
function showFeed(switched=false){
 const bottom=atEnd(chat),r=current(),items=mainHistory?.items??db.messages
 const rows=feedRows(items,mainHistory||db.page)
 const held=db.retry.find(d=>d.category==='notifications')
 if(held&&!items.some(m=>m.link===held.id)){
  rows.push(['held',held.id,()=>`<div class="event event-error" role="note"><button class="event-note" data-act="held-notice" data-id="${esc(held.id)}">${icon('alert')}${tr("任务通知暂停 · 查看送达状态")}${icon('right')}</button></div>`])
 }
 if(!items.length)rows.push(['welcome',r.id+r.title,welcome])
 const hint=activityText(r,items.at(-1)?.status==='streaming')
 if(!mainHistory&&hint){
  rows.push(['thinking',hint,()=>`<div class="typing" role="status">${bot}<span>${hint}<i></i><i></i><i></i></span></div>`])
 }
 renderRows($('#timeline'),rows)
 if(switched){
  const last=scrolled.get(r.id)
  if(last!=null)chat.scrollTop=last
  else if(sample(r))chat.scrollTop=0
  else follow()
 }else if(bottom&&!mainHistory)follow()
 $('#jump').hidden=atEnd(chat)&&!mainHistory
}
async function pageFeed(child,direction){
 const room=child?review.id:db.selected
 const page=child?review.history||db.childPage:mainHistory||db.page
 if(!room||!page)return
 const keyEvents=child&&review.keyEvents
 const target=direction==='latest'?null:await call('page',{room,keyEvents,...(direction==='older'?{before:page.older}:{after:page.newer})})
 if(room!==(child?review.id:db.selected)||(child&&keyEvents!==review.keyEvents))return
 const list=child?$('#childFeed'):chat
 if(!list)return
 const archived=target?.newer?target:null
 if(child){review.target=null;review.history=archived;paintAgents()}
 else {mainHistory=archived;showFeed()}
 list.scrollTop=direction==='newer'?0:list.scrollHeight
 loadThumbs()
}
function toggleReceipt(el){
 const row=el.closest('.event'),m=allMessages().find(m=>m.id===el.dataset.id)
 if(!m||!row)return
 const old=row.querySelector('.receipt-panel')
 if(old){old.remove();el.setAttribute('aria-expanded','false');return}
 const senders=m.notification?.dispatch_ids||[m.dispatchId]
 const child=getRoom(m.link)
 const linked=child?.parent===m.room?child:null
 const label={queued:tr("等待合并送达"),failed:tr("送达失败"),uncertain:tr("送达待确认"),read:tr("Codex 已接收本批通知")}
 const status=m.notification?label[m.status]||tr("通知"):/^native-(result|notice):/.test(m.id)?tr("原生结果"):tr("派发回执")
 const section=document.createElement('div')
 section.className='receipt-panel'
 section.innerHTML=`<header><b>${status}</b><span>${timecode(m.at)}</span></header>
 <div class="session-links">${senders.map(key=>sessionDisplay(key,tr("任务 ID"))).join('')}
 ${m.notification?sessionDisplay(m.id,tr("通知 ID"))+sessionDisplay(m.group,tr("批次 ID")):''}</div>
 ${linked?'<div class="receipt-owner">'+esc(agentSource(linked))+' · '+esc(linked.title)+'</div>'+identity(linked):''}`
 row.append(section)
 el.setAttribute('aria-expanded','true')
 section.scrollIntoView({block:'nearest'})
}
function answerById(id){
 const m=allMessages().find(m=>m.id===id&&m.role==='ai')
 if(!m?.moreText)return m?.text
 return call('message',{room:m.room,id:m.id}).then(full=>full.text)
}
async function toggleFullAnswer(el){
 if(el.disabled)return
 const row=el.closest('.post.in'),id=row?.dataset.message
 const message=allMessages().find(m=>m.id===id&&m.role==='ai')
 if(!message)return
 const expand=el.getAttribute('aria-expanded')!=='true'
 el.disabled=true
 try{
  const text=expand?await answerById(id):message.text
  if(!row.isConnected||!text)return
  const template=document.createElement('template')
  template.innerHTML=aiBubble({text})
  row.querySelector('.bubble').replaceWith(template.content.firstElementChild)
  el.setAttribute('aria-expanded',String(expand))
  el.textContent=expand?tr("收起"):tr("展开完整回复")
  if(!expand)row.scrollIntoView({block:'nearest'})
 }finally{el.disabled=false}
}
async function openOutput(el){
 const line=el.closest('[data-message]')
 const m=allMessages().find(m=>m.id===el.dataset.id)
 if(!line||!m)return
 const old=line.querySelector('.run-detail')
 if(old){old.remove();el.setAttribute('aria-expanded','false');return}
 const full=m.moreDetail||m.moreText?await call('message',{room:m.room,id:m.id}):m
 if(!line.isConnected||line.querySelector('.run-detail'))return
 const output=document.createElement('pre')
 output.className='console-output run-detail'
 output.textContent=full.detail||full.text
 line.append(output)
 el.setAttribute('aria-expanded','true')
 output.scrollIntoView({block:'nearest'})
}
function showHeld(id){
 const batch=db.retry.find(item=>item.id===id)
 if(!batch)return
 const warning=batch.stage==='uncertain'?tr("上次没有收到确认。重发可能会让 Codex 再次收到这一批通知。"):tr("请先检查对应账号的连接与可用额度。")
 panel(tr("任务通知暂停"),`<div class="info-content"><p>${warning}</p><p>${tr("后续通知已保存在本机，重试时沿用原来的 ID。")}</p>
 ${sessionDisplay(batch.id,tr("批次 ID"))}<div class="form-actions"><button class="sub-button" data-act="dismiss">${tr("关闭")}</button><button class="primary" data-act="retry" data-id="${esc(id)}">${tr("重试本批")}</button></div></div>`,'info-dialog','event')
}
async function showEvent(id){
 let m=allMessages().find(m=>m.id===id);if(!m)return
 if(m.moreDetail){
  const owner=db.selected
  m=await call('message',{room:m.room,id})
  if(db.selected!==owner)return
 }
 const retry=db.retry.find(d=>d.id===m.group||d.id===m.link)
 if(!retry){
  if(m.link==='quota'){dialog.close();return sideTab('quota',true)}
  if(getRoom(m.link)?.parent){
   if(dialog.open&&modal==='agents'){review.filter='all';return pickAgent(m.link,true,m)}
   return openAgents(m.link,'all',m)
  }
  if(db.monitors.some(c=>c.id===m.link))return openMonitor(m.link,m.kind==='monitor'?m:null)
  if(db.jobs.some(j=>j.id===m.link))return openJob(m.link)
  if(db.timers.some(t=>t.id===m.link))return openTimer(m.link)
 }
 const status=m.status==='read'?`<span>${tr("Codex 已接收")}</span>`:''
 const content=`<div class="info-content"><div class="event-meta">${status}${dateTime(m.at)}</div>
 <pre class="console-output">${esc(m.detail||m.text)}</pre>${retry?`<p>${retry.stage==='uncertain'?tr("上次发送未拿到回执，重发可能会重复。"):tr("请先检查本机 CLI 连接。")}</p>
 <div class="form-actions"><button class="sub-button" data-act="dismiss">${tr("关闭")}</button><button class="primary" data-act="retry" data-id="${retry.id}">${tr("重新发送")}</button></div>`:''}</div>`
 panel(m.role==='event'?(eventLabel(m.kind,m.text)):tr("消息送达"),content,'info-dialog','event')
}
function resizeBox(){
 box.style.height='';const h=box.clientHeight
 if(box.scrollHeight>h)box.style.height=Math.min(innerHeight*.28,box.scrollHeight+1)+'px'
}
async function saveDraft(){
 clearTimeout(draftTimer)
 if(!db)return
 if(localText.has(db.selected)){
  await call('draft',{room:db.selected,text:box.value})
  showThreads()
 }
}
function inputChanged(){
 if(!db)return
 resizeBox()
 localText.set(db.selected,box.value)
 clearTimeout(draftTimer);draftTimer=setTimeout(()=>run(saveDraft),320)
}
async function send(){
 if(!db||sentLock)return
 if(preparing)return flash(tr("附件还在处理中"))
 const room=db.selected,original=box.value,text=original.trim(),files=pendingFiles().map(f=>f.id)
 if(!text&&!files.length)return box.focus()
 sentLock=true;clearTimeout(draftTimer)
 try{
  await call('send',{room,text,files})
  drafts.delete(room)
  if(db.selected===room){
   if(box.value===original){box.value='';db.draft='';localText.delete(room);resizeBox()}
   else inputChanged()
   displayDrafts();box.focus();goLatest()
  }
  await sync()
  if(db.selected===room)follow()
 }finally{sentLock=false}
}
