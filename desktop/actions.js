mdRoutes.clear()
async function action(el,event){
 if(!db)return
 const {act,id,key}=el.dataset
 switch(act){
  case 'left':case 'right':{
   if(innerWidth<=(act==='left'?760:1050)){
    const show=!app.classList.contains(act+'-drawer')
    hidePanels();app.classList.toggle(act+'-drawer',show);$('#shade').hidden=!show
   }else{
    app.classList.toggle(act+'-closed')
    localStorage.setItem('terra-'+act,app.classList.contains(act+'-closed')?'closed':'open')
   }
   break
  }
  case 'switch':
   await saveDraft();await call('select',{room:id})
   hidePanels();sideTab('chat');await sync();box.focus();break
  case 'new':showSetup();break
  case 'folder':{
   const input=$('#dir')
   const path=await native('choose_folder',{start:input.value, language:locale()})
   if(path&&input.isConnected){input.value=path;refreshSetup()}
   break
  }
  case 'recent':$('#dir').value=id;$('#dir').focus();refreshSetup();break
  case 'tab':sideTab(id);break
  case 'quota-refresh':await call('quota');break
  case 'task-group':{
   foldedTaskGroups.has(id)?foldedTaskGroups.delete(id):foldedTaskGroups.add(id)
   showTasks()
   $('[data-act="task-group"][data-id="'+id+'"]')?.focus({preventScroll:true})
   break
  }
  case 'agent-list':openAgents(key||'',id||'all');break
  case 'filter-agents':
   review.filter=id;listPages.delete('agents');dialog.classList.remove('view-detail');paintAgents()
   $('#agentList').scrollTop=0;break
  case 'child-view':
   if(review.keyEvents!==(id==='key')){
    review.keyEvents=id==='key';review.history=null;review.target=null
    await sync()
   }
   break
  case 'agent':pickAgent(id);break
  case 'parent':review.filter='all';pickAgent(id);break
  case 'agent-back':dialog.classList.remove('view-detail');$('#agentList [aria-current=true]')?.focus();break
  case 'effort':case 'model':switchMenu(act);break
  case 'select':await setControl(key,id);break
  case 'fast':await setControl('fast',!options(current()).fast);break
  case 'inherit':await setControl();break
  case 'records':await toggleRecords(false);break
  case 'group':closed.has(id)?closed.delete(id):closed.add(id);showThreads();break
  case 'dismiss':dialog.close();break
  case 'close-view':viewer.close();break
  case 'prev-image':moveImage(-1);break
  case 'next-image':moveImage(1);break
  case 'viewer-compare':viewing.compare=!viewing.compare;moveImage();break
  case 'preview':case 'compare':preview(id,act==='compare');break
  case 'attach':$('#files').click();break
  case 'remove-file':drafts.set(db.selected,pendingFiles().filter(f=>f.id!==id));displayDrafts();break
  case 'send':await send();break
  case 'pin':await call('pin',{room:id});await sync();break
  case 'copy-session':await copySession(el);break
  case 'copy-code':case 'copy-answer':case 'copy-prompt':await copySnippet(el,answerById);break
  case 'expand-answer':await toggleFullAnswer(el);break
  case 'event':await showEvent(id);break
  case 'session':showSession();break
  case 'job':openJob(id);break
  case 'monitor':openMonitor(id);break
  case 'monitor-page':await changeMonitorPage(id);break
  case 'stop-monitor':await call('stopMonitor',{id});await sync();break
  case 'stop-job':await call('stopJob',{id});break
  case 'timer':openTimer(id);break
  case 'timer-action':{
   const timer=db.timers.find(t=>t.id===id);if(!timer)return
   if(key==='cancel'&&timer.next&&el.dataset.armed!=='true'){
    el.dataset.armed='true';el.textContent=tr("确认取消")
    setTimeout(()=>{el.dataset.armed='';el.textContent=tr("取消任务")},3500)
    return
   }
   await call('timer',{room:timer.room,id,action:key})
   if(key==='cancel')dialog.close()
   await sync();break
  }
  case 'held-notice':showHeld(id);break
  case 'retry':await call('retry',{id});dialog.close();break
  case 'question':showQuestion(id);break
  case 'suggest':
   box.value+=suggestions()[Number(id)][2];box.focus();inputChanged();break
  case 'stop':await call('stop',{room:id||db.selected});break
  case 'receipt':toggleReceipt(el);break
  case 'output':await openOutput(el);break
  case 'list-page':
   listPages.set(key,Number(id))
   if(key==='agents'){paintAgents();$('#agentList').scrollTop=0}
   else if(key==='chats'||key==='records'){
    showThreads()
    $(key==='records'?'#recordThreads':'#conversations').scrollTop=0
   }else{
    showTasks()
    $(key==='tasks'?'#monitorRows':'#scheduleList').scrollIntoView({block:'nearest'})
   }
   break
  case 'older':case 'newer':case 'latest':
   if(!el.disabled){el.disabled=true;try{await pageFeed(id==='child',act)}finally{el.disabled=false}}
   break
  case 'reconnect':await call('source',{source:current().source});break
  case 'jump':goLatest();box.focus();break
 }
}
$('#files').onchange=e=>{
 const files=[...e.target.files];e.target.value=''
 run(()=>selectFiles(files))
}
box.oninput=inputChanged
box.onkeydown=e=>{
 if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();run(send)}
}
box.onpaste=e=>{
 const files=[...e.clipboardData.files]
 if(files.length){e.preventDefault();run(()=>selectFiles(files))}
}
app.ondragover=e=>e.preventDefault()
app.ondrop=e=>{e.preventDefault();const files=[...e.dataTransfer.files];if(files.length)run(()=>selectFiles(files))}
chat.onscroll=()=>{$('#jump').hidden=atEnd(chat)&&!mainHistory}
for(const d of [viewer,dialog]){
 d.addEventListener('click',e=>{
  if(e.target!==d)return
  const r=d.getBoundingClientRect()
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)d.close()
 })
 d.addEventListener('close',()=>{
  if(d.open)return
  clearFlash();d.innerHTML=''
  if(d===dialog){review.id='';review.history=null;modal='';modalId=''}
  else viewing=null
 })
}
$('#shade').onclick=hidePanels
document.addEventListener('click',e=>{
 const link=e.target.closest('a')
 if(link){
  e.preventDefault()
  if(/^https?:\/\//i.test(link.href))run(()=>native('open_link',{address:link.href}))
  return
 }
 const el=e.target.closest('[data-act]')
 if(!e.target.closest('#popover,#model,#effort'))closeMenu()
 if(el)run(()=>action(el,e))
})
document.addEventListener('keydown',e=>{
 if(viewer.open){
  if(e.key==='ArrowLeft'||e.key==='ArrowRight')moveImage(e.key==='ArrowLeft'?-1:1)
  return
 }
 if(dialog.open||$('#relay-panel')?.open)return
 if(e.metaKey&&e.altKey&&e.shiftKey&&e.code==='KeyD'&&!e.isComposing){
  e.preventDefault()
  if(!e.repeat)run(()=>toggleRecords())
  return
 }
 if(e.target.closest?.('.side-tabs')&&['ArrowRight','ArrowLeft','Home','End'].includes(e.key)){
  e.preventDefault()
  const next=e.key==='Home'?'chat':e.key==='End'?'quota':e.target.dataset.id==='quota'?'chat':'quota'
  sideTab(next);$('#'+next+'Tab').focus();return
 }
 if(!popover.hidden){
  if(e.key==='Escape'||e.key==='Tab'){const focus=$('.control[aria-expanded=true]');closeMenu();focus?.focus();return}
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
   e.preventDefault();const list=$$('#popover .menu-item')
   list[(list.indexOf(document.activeElement)+(e.key==='ArrowDown'?1:-1)+list.length)%list.length]?.focus();return
  }
 }
 if(e.key==='Escape')hidePanels()
 if((e.altKey||e.metaKey)&&e.code==='KeyN'){e.preventDefault();$('#newChat').click()}
})
window.addEventListener('resize',()=>{hidePanels();closeMenu()})
document.addEventListener('visibilitychange',()=>{
 if(document.hidden)run(saveDraft)
 else syncSoon()
})
window.addEventListener('focus',()=>{if(db)syncSoon()})
window.addEventListener('blur',()=>{if(db)run(saveDraft)})
for(const side of ['left','right'])if(localStorage.getItem('terra-'+side)==='closed')app.classList.add(side+'-closed')
async function launch(){
 await window.__TAURI__.event.listen('terra',e=>{
  if(e.payload.kind==='window-hidden'&&db?.debugOpen){run(()=>toggleRecords(false));return}
  if(e.payload.kind==='fatal'){flash(e.payload.message);box.disabled=true;return}
  if(!document.hidden)syncSoon()
 })
 await sync(true)
 box.focus({preventScroll:true})
}
launch().catch(e=>{$('#timeline').innerHTML=`<div class="empty">${icon('alert')}${tr("无法连接 Terra 本地服务")}<br>${esc(e.message||e)}</div>`})
