const $=q=>document.querySelector(q)
const $$=q=>Array.from(document.querySelectorAll(q))
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const icon=(name,cls='')=>`<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`
const btn=(act,label,glyph,id='')=>`<button type="button" class="icon-btn" data-act="${act}" data-id="${esc(id)}" aria-label="${esc(label)}" title="${esc(label)}">${icon(glyph)}</button>`
$$('[data-i]').forEach(el=>el.outerHTML=icon(el.dataset.i))
const bot=`<div class="bot-avatar" aria-label="Codex">${icon('codex')}</div>`
const app=$('#app'),dialog=$('#dialog'),viewer=$('#artViewer'),popover=$('#popover'),chat=$('#chat'),box=$('#message')
const sourceName=k=>{
 const [cli,host]=(k||'CLI').split('@')
 const label=({codex:'Codex',claude:'Claude Code',gemini:'Gemini',agy:'Agy'})[cli]||cli
 return host?'Windows · '+label:label
}
const pad=n=>String(n).padStart(2,'0')
const stamp=t=>{const d=new Date(t);return pad(d.getHours())+':'+pad(d.getMinutes())}
const timecode=t=>stamp(t)+':'+pad(new Date(t).getSeconds())
function dateLabel(t){
 const d=new Date(t),today=new Date(),yesterday=new Date()
 yesterday.setDate(today.getDate()-1)
 if(d.toDateString()===today.toDateString())return tr("今天")
 if(d.toDateString()===yesterday.toDateString())return tr("昨天")
 return TerraLocale.dateLabel(d,d.getFullYear()!==today.getFullYear())
}
const shortTime=t=>dateLabel(t)===tr("今天")?stamp(t):dateLabel(t)
const dateTime=t=>dateLabel(t)+' '+timecode(t)
const abbrev=(s,n)=>{s=String(s||'').trim().replace(/\s+/g,' ');return s.length>n?s.slice(0,n)+'…':s}
const byTime=(a,b)=>b.at-a.at
const isDefaultTitle=r=>r.title==='新会话' && !r.turnCount && !r.preview
const roomName=r=>isDefaultTitle(r)?tr('新会话'):r.title
const sample=r=>r?.sessionKind==='debug'
const threadOrder=(a,b)=>Number(sample(a))-Number(sample(b))||Number(b.pinned)-Number(a.pinned)||(sample(a)?a.recordOrder-b.recordOrder:0)||byTime(a,b)
const native=(cmd,args={})=>window.__TAURI__.core.invoke(cmd,args)
const call=(type,args={})=>native('dispatch',{action:{type,...args}})
const snapshotArgs=()=>{
 const setup=$('#setup')
 return {child:review.id,keyEvents:!!review.id&&review.keyEvents,compact:true,catalog:db?.catalog,setup:dialog.open&&setup?{source:setup.elements.origin.value,cwd:setup.elements.path.value.trim()}:undefined}
}
const stateNames = () => ({idle:tr("就绪"),queued:tr("排队中"),running:tr("运行中"),waiting:tr("等待中"),done:tr("已完成"),interrupted:tr("已中断"),failed:tr("失败")})
const review={id:'',filter:'all',sort:'recent',history:null,keyEvents:true,target:null}
const listPages=new Map()
const roomIndex=new Map()
const closed=new Set(),drafts=new Map(),localText=new Map(),scrolled=new Map()
const texts=new WeakMap()
function update(el,html){
 if(el&&texts.get(el)!==html){el.innerHTML=html;texts.set(el,html);return true}
 return false
}
let db=null,mainHistory=null,draftTimer=0,flashTimer=0,fetching=false,refreshAgain=false,debounce=0,modal='',modalId='',sentLock=false,preparing=0
const getRoom=id=>roomIndex.get(id)
const current=()=>getRoom(db?.selected)
const getProfile=src=>db?.profiles[src]||{}
const getChildren=()=>db.rooms.filter(r=>r.parent)
const working=r=>!!r.active||['queued','running','waiting'].includes(r.state)
const formatPath=p=>p===db.home?'~':p.startsWith(db.home+'/')?'~'+p.slice(db.home.length):p
const pendingFiles=()=>drafts.get(db.selected)||[]
const atEnd=el=>el.scrollHeight-el.clientHeight-el.scrollTop<62
const allMessages=()=>[...(mainHistory?.items??db.messages),...(review.history?.items??db.details)]
function goLatest(){
 if(mainHistory){mainHistory=null;showFeed();loadThumbs()}
 follow()
}
function flash(text){
 const el=$('#flash')
 const parent=viewer.open?viewer:dialog.open?dialog:document.body
 parent.append(el);el.textContent=String(text);el.hidden=false
 clearTimeout(flashTimer);flashTimer=setTimeout(()=>{el.hidden=true;document.body.append(el)},3200)
}
function clearFlash(){const f=$('#flash');if(f){document.body.append(f);f.hidden=true}}
function handleError(e){flash(tr(e?.message||String(e)))}
function run(fn){Promise.resolve().then(fn).catch(handleError)}
function follow(){
 chat.scrollTop=chat.scrollHeight;$('#jump').hidden=true
}
function syncSoon(){
 if(refreshAgain||debounce)return
 debounce=setTimeout(()=>{debounce=0;run(()=>sync())},40)
}
async function sync(boot=false){
 if(fetching){refreshAgain=true;return}
 fetching=true
 try{
  do{
   refreshAgain=false
   const snapshot=await call(boot?'boot':'snapshot',snapshotArgs())
   boot=false
   const switched=snapshot.selected!==db?.selected
   if(switched){
    if(db)scrolled.set(db.selected,atEnd(chat)||mainHistory?null:chat.scrollTop)
    mainHistory=null;review.id='';review.history=null;foldedTaskGroups.clear()
    for(const key of ['agents','tasks','timers'])listPages.delete(key)
    if(viewer.open)viewer.close()
    if(dialog.open&&modal!=='setup')dialog.close()
    closeMenu()
   }
   const catalogChanged=!!snapshot.rooms
   db=catalogChanged?snapshot:{...db,...snapshot}
   if(catalogChanged){
    const priorRooms = Array.from(roomIndex.keys())
    roomIndex.clear()
    for(const room of db.rooms)roomIndex.set(room.id,room)
    for(const id of priorRooms) if(!roomIndex.has(id)){
      for(const collection of [drafts,localText,scrolled,childDrafts])collection.delete(id)
      clearTimeout(draftDelays.get(id));draftDelays.delete(id)
      if(dialog.open && modal.startsWith('room-') && id===modalId)dialog.close()
    }
   }
   if(switched){
    box.value=localText.get(db.selected)??db.draft
    resizeBox();displayDrafts();$('#rightScroll').scrollTop=0
   }
   render(switched,catalogChanged)
  }while(refreshAgain)
 }finally{fetching=false}
}
function render(switched,catalogChanged){
 if(catalogChanged){showThreads(switched);showTasks()}
 showContext();showFeed(switched);showQuota();showNotices()
 if(dialog.open){
  if(modal==='agents')paintAgents()
  if(modal==='session'&&$('#sessionDetails'))update($('#sessionDetails'),sessionInfo(current()))
  if(modal==='setup')setupModels()
  if(modal==='timer')paintTimer()
  if(modal==='job')updateJob()
  if(modal==='monitor')paintMonitor()
 }
 loadThumbs()
}
function hidePanels(){app.classList.remove('left-drawer','right-drawer');$('#shade').hidden=true}
function closeMenu(){
 for(const key of ['model','effort'])$('#'+key).setAttribute('aria-expanded','false')
 popover.hidden=true;popover.innerHTML=''
}
function panel(title,content,kind='',name='',id=''){
 clearFlash();closeMenu();modal=name;modalId=id
 if(name!=='agents')review.id=''
 dialog.className=kind
 dialog.innerHTML=`<div class="dialog-header"><h2 id="modalTitle">${esc(title)}</h2>${btn('dismiss',tr("关闭"),'x')}</div><div class="dialog-content">${content}</div>`
 if(!dialog.open)dialog.showModal()
}
function sessionDisplay(id,title='Session ID',compact=false){
 if(!id)return ''
 const text=compact&&id.length>15
  ?esc(id.slice(0,8))+'<span class="id-mid">'+esc(id.slice(8,-4))+'</span><span class="id-ellipsis"></span>'+esc(id.slice(-4))
  :esc(id)
 return `<button type="button" class="session-code" data-act="copy-session" data-id="${esc(id)}" title="${tr("复制")} ${esc(title)} · ${esc(id)}" aria-label="${tr("复制")} ${esc(title)} ${esc(id)}">
    <span class="sid-title">${esc(title)}</span><code>${text}</code><span class="sid-icon">${icon('copy')}</span></button>`
}
// The UI exposes only the stable local session ID. Native siblings can share the
// provider session, and a provider thread may not yet exist at creation.
function sessionIds(r,compact=false){
 return sessionDisplay(r.id,'Session ID',compact)
}
function identity(r){
 return `<div class="session-links">${sessionIds(r)}</div>`
}
async function copySession(button){
 if(!await putClipboard(button.dataset.id))return flash(tr("复制失败"))
 const mark=button.querySelector('.sid-icon')
 if(mark){mark.innerHTML=icon('check');button.classList.add('copied')
 setTimeout(()=>{button.classList.remove('copied');mark.innerHTML=icon('copy')},1200)}
}
function showNotices(){
 const p=getProfile(current().source),q=db.questions.find(q=>q.owner===db.selected)
 const line=$('#noticeBar')
 const message=p.mode==='error'?p.detail:p.login==='需要登录'?tr("请先在终端登录 ")+current().source:''
 line.hidden=!message&&!q
 update(line,q?`<button data-act="question" data-id="${q.id}">${icon('message')}${esc(getRoom(q.room)?.title||getRoom(q.owner)?.title)} ${tr("· Codex 等待你的回复")} ${icon('right')}</button>`:message?`<button data-act="reconnect">${icon('alert')}${esc(abbrev(message,105))} ${tr("· 重新连接")}</button>`:'')
}
