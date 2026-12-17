function sideTab(name,reveal=false){
 for(const key of ['chat','quota']){
  const active=name===key,tab=$('#'+key+'Tab')
  tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1
  $('#'+key+'Pane').hidden=!active
 }
 if(reveal){
  if(innerWidth<=760){app.classList.remove('right-drawer');app.classList.add('left-drawer');$('#shade').hidden=false}
  else app.classList.remove('left-closed')
 }
 if(name==='quota')run(()=>call('quota'))
}
function showQuota(){
 if($('#quotaPane').hidden)return
 update($('#quotaPane'),`<div class="quota-heading"><h2>${tr("Codex 周额度")}</h2>${btn('quota-refresh',tr("刷新额度"),'reset')}</div>`+db.sources.map(src=>{
  const p=getProfile(src),w=p.weekly,x=w?.used
  const valid=typeof x==='number',used=valid?Math.min(100,Math.max(0,x)):0
  const error=p.quotaError||(p.mode==='error'?p.detail:p.login==='需要登录'?tr("请先在终端登录"):'')
  return `<article class="quota-card ${used>=100?'spent':''}">
   <div class="quota-top"><span class="tile ${src==='codex'?'t-blue':'t-purple'}">${icon('prompt')}</span><b>${src}</b>${src===current().source?`<span class="current-source">${tr("当前会话")}</span>`:''}</div>
   ${valid?`<div class="quota-balance"><div><strong>${100-used}<span>%</span></strong><span>${tr("剩余")}</span></div><small>${tr("已用")} ${used}%</small></div>
    <div class="usage-meter" role="meter" aria-label="${src} ${tr("本周已用")}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${used}"><div style="width:${used}%"></div></div>
    <div class="quota-reset">${icon('reset')}${w.resetsAt?dateTime(w.resetsAt*1000)+tr(" 重置"):tr("重置时间待更新")}</div>`:''}
   ${error||!valid?`<div class="quota-reset">${esc(error||tr("正在读取本周额度…"))}</div>`:''}
   ${p.lastRefresh?`<small class="quota-at">${esc(w?.plan?.toUpperCase()||'')} · ${timecode(p.lastRefresh)} ${tr("更新")}</small>`:''}
  </article>`
 }).join(''))
}
const labels = () => ({all:[tr("全部")],running:[tr("运行中"),tr("运行"),'running'],waiting:[tr("等待中"),tr("等待"),'clock'],done:[tr("已完成"),tr("完成"),'success'],failed:[tr("异常"),tr("异常"),'failure']})
const groupState=r=>r.state==='done'?'done':r.state==='running'?'running':['failed','interrupted'].includes(r.state)?'failed':'waiting'
const agentCounts=list=>Object.keys(labels()).map(k=>[k,k==='all'?list.length:list.filter(r=>groupState(r)===k).length])
const stateTag=r=>`<span class="agent-state" data-state="${groupState(r)}">${icon(labels()[groupState(r)][2])}${stateNames()[r.state]||labels()[groupState(r)][0]}</span>`
const health=(ok,finished=false)=>`<span class="health ${ok?'ok':'bad'}">${icon(!ok?'failure':finished?'success':'pulse')}${!ok?tr("异常"):finished?tr("完成"):tr("健康")}</span>`
const foldedTaskGroups=new Set()
function taskGroup(key,name,label,glyph,total,body,side=''){
 const folded=foldedTaskGroups.has(key)
 const heading=key==='loops'?'scheduleHeading':key+'Heading'
 const count=key==='loops'?'scheduleCount':key+'Count'
 return `<section class="board-group board-${key}" data-kind="${key}" aria-labelledby="${heading}">
   <header><h3 id="${heading}"><button class="group-toggle" data-act="task-group" data-id="${key}" aria-expanded="${!folded}" aria-controls="${key}Rows">
    ${icon(glyph)}<b>${name}</b>${label?'<span class="board-label">'+label+'</span>':''}<span class="board-count" id="${count}">${total}</span>
    ${icon(folded?'right':'down','group-caret')}</button></h3>${side}</header>
   <div class="board-content" id="${key}Rows" ${folded?'hidden':''}>${body}</div>
 </section>`
}
function jobRow(j){
 const role=j.state==='running'?tr("运行中"):j.state==='done'?tr("完成"):stateNames()[j.state]||tr("已结束")
 const sub=j.state==='running'?tr("后台命令 · ")+timecode(j.started):j.exit!=null?tr("命令 · 退出码 ")+j.exit:tr("后台命令")
 return `<li class="command-row"><button class="review-link" data-act="job" data-id="${j.id}" title="${esc(j.title)}" aria-haspopup="dialog">
  <span class="tile t-blue">${icon('terminal')}</span><span class="review-name"><b class="truncate">${esc(j.title)}</b><small>${esc(sub)}</small></span>
  ${j.state==='running'||j.state==='done'?health(true,j.state==='done'):`<span class="monitor-state danger">${esc(role)}</span>`}${icon('right','go')}</button></li>`
}
function agentOrigin(r){
 if(r.origin==='cli')return tr("CLI 识别")
 if(r.origin==='native')return tr("原生")
 if(r.origin==='registered'||r.external)return tr("注册")
 return 'Terra'
}
function agentSource(r){return agentOrigin(r)+' · '+(r.source?sourceName(r.source):tr("识别中"))}
function agentCaption(r){
 // The group and detail header already label the dispatch type.
 return r.source?.includes('@')?sourceName(r.source):agentSource(r)
}
function subagentRow(r){
 const sub=agentCaption(r)
 const note=r.turnCount||r.thread||r.session?r.turnCount+tr(" 轮"):working(r)?tr("连接中"):stateNames()[r.state]||tr("未连接")
 return `<li class="ai-row"><button class="review-link" data-act="agent-list" data-key="${r.id}" title="${esc(r.title)}" aria-haspopup="dialog">
   <span class="tile t-purple">${icon(r.origin==='cli'?'terminal':'codex')}</span><span class="review-name"><b class="truncate">${esc(r.title)}</b><small class="ai-caption" title="${esc(agentSource(r))}"><span class="truncate">${esc(sub)}</span><span>· ${note}</span></small></span>
   ${stateTag(r)}${icon('right','go')}</button></li>`
}
function showTasks(){
 const scope=$('#boardRoom')
 scope.textContent=roomName(current())
 scope.title=tr("仅显示当前会话「")+roomName(current())+tr("」及其子会话的任务")
 $('#inspector').setAttribute('aria-label',scope.title)
 const children=getChildren().sort((a,b)=>Number(working(b))-Number(working(a))||byTime(a,b))
 const commands=[...db.monitors,...db.jobs].sort((a,b)=>Number(working(b))-Number(working(a))||b.started-a.started)
 const timers=[...db.timers].sort((a,b)=>Number(b.enabled)-Number(a.enabled)||a.next-b.next)
 const list=[...children,...commands],count=list.filter(working).length
 const failed=list.filter(r=>groupState(r)==='failed').length
 const healthy=list.filter(r=>working(r)&&r.state!=='waiting').length
 $('#liveCount').textContent=count||''
 update($('#counts'),[[tr("运行中"),count,'blue'],[tr("健康"),healthy,'mint'],[tr("异常"),failed,'danger']].map(([label,n,color])=>`<div class="stat" style="--tint:var(--${color})"><b>${n}</b><span>${label}</span></div>`).join(''))
 signal(count)
 const taskPage=pageOf('tasks',commands,4)
 const jobs=taskPage.items.map(j=>'batches' in j?monitorRow(j):jobRow(j)).join('')
 const monitor=taskGroup('monitor','Monitor',tr("命令与监控"),'pulse',commands.length,jobs?`<ul class="watch-list">${jobs}</ul>${taskPage.nav}`:`<p class="board-empty">${tr("暂无命令或监控")}</p>`)
 const rows=children.slice(0,3).map(subagentRow).join('')
 const filters=children.length>3?`<div class="task-outcomes">${agentCounts(children).slice(1).map(([k,n])=>`<button data-act="agent-list" data-id="${k}" data-state="${k}" aria-label="${labels()[k][0]}，${n} ${tr("个子会话")}"><i></i>${labels()[k][1]} <span>${n}</span></button>`).join('')}</div>`:''
 const all=children.length?`<button class="board-all" data-act="agent-list" aria-haspopup="dialog" aria-label="${tr("查看全部")} ${children.length} ${tr("个 AI 子会话")}">${tr("全部")}${icon('right')}</button>`:''
 const subagents=taskGroup('subagents','Terra Subagent','','dispatch',children.length,rows?`<ul class="watch-list">${rows}</ul>${filters}`:`<p class="board-empty">${tr("暂无子会话")}</p>`,all)
 update($('#tasks'),monitor+subagents)
 const clockPage=pageOf('timers',timers,3)
 const clockRows=clockPage.items.map(t=>`<button class="schedule-row" data-act="timer" data-id="${t.id}" aria-haspopup="dialog">
  <span class="tile ${repeat(t)?'t-ice':'t-orange'}">${icon(repeat(t)?'repeat':'calendar')}</span>
  <span class="schedule-name"><b class="truncate">${esc(t.title)}</b><small>${timerText(t)}</small></span>
  <span class="repeat-kind">${t.enabled?repeat(t)?tr("循环"):tr("单次"):timerKind(t)}</span>${icon('right','go')}</button>`).join('')
 const active=timers.filter(t=>t.enabled).length
 const summary=active?`<span class="loop-active">${active} ${tr("个启用")}</span>`:''
 update($('#schedulePane'),taskGroup('loops','Loop',tr("定时任务"),'repeat',timers.length,`<div id="scheduleList">${clockRows||`<p class="board-empty">${tr("暂无定时任务")}</p>`}${clockPage.nav}</div>`,summary))
}
const repeat=t=>!!(t.interval||t.daily)
const timerKind=t=>t.cancelled?tr("已取消"):!t.enabled?(t.next?tr("暂停"):tr("完成")):repeat(t)?tr("循环"):tr("单次")
function timerText(t){
 if(t.daily)return tr("每天 ")+esc(t.daily)
 if(!t.interval)return dateTime(t.start)
 const n=t.interval/1000
 return tr("每 ")+(n%86400===0?n/86400+tr(" 天"):n%3600===0?n/3600+tr(" 小时"):n%60===0?n/60+tr(" 分钟"):n+tr(" 秒"))
}
function openTimer(id){
 const t=db.timers.find(t=>t.id===id);if(!t)return
 panel(t.title,'<div class="timer-content"></div>','timer-dialog','timer',id);paintTimer()
}
function paintTimer(){
 const t=db.timers.find(t=>t.id===modalId);if(!t){dialog.close();return}
 const el=$('.timer-content')
 if(el.dataset.id!==t.id){
  el.dataset.id=t.id
  run(async()=>{
   const detail=await call('timerInfo',{id:t.id})
   if(el.isConnected){el.promptText=detail.prompt;paintTimer()}
  })
 }
 const r=getRoom(t.target)
 update(el,`<div class="timing"><span>${tr("触发方式")}</span><b>${timerKind(t)} · ${timerText(t)}</b></div>
 <div class="destination"><div><span>${tr("目标会话")}</span><b>${r?.parent?tr("子会话"):tr("主线程")} · ${esc(r?.title)}</b></div>
 ${r?identity(r):sessionDisplay(t.target)}</div>
 <div class="session-links">${sessionDisplay(t.id,tr("任务 ID"))}</div><div class="review-label">${tr("提醒提示词")}</div><blockquote>${esc(el.promptText??tr("正在读取…"))}</blockquote>
 ${t.enabled?`<div class="timing"><span>${tr("下次提醒")}</span><b>${dateTime(t.next)}</b></div>`:''}
 ${t.last?`<div class="timing"><span>${tr("上次提醒")}</span><b>${dateTime(t.last)}</b></div>`:''}
 <div class="timer-foot"><span>${t.cancelled?dateTime(t.cancelled)+tr(" 已取消"):!t.next?tr("本次提醒已完成"):tr("关闭窗口后继续运行，退出应用后暂停")}</span>
 ${r?.parent?`<button data-act="agent-list" data-key="${r.id}">${tr("查看子会话")} ${icon('right')}</button>`:''}</div>
 <div class="form-actions" ${!t.next?'hidden':''}>${t.next?`<button class="sub-button" data-act="timer-action" data-key="${t.enabled?'pause':'resume'}" data-id="${t.id}">${t.enabled?tr("暂停"):tr("恢复")}</button>`:''}
 <button class="sub-button warn" data-act="timer-action" data-key="cancel" data-id="${t.id}">${tr("取消任务")}</button></div>`)
}
function openJob(id){
 const job=db.jobs.find(j=>j.id===id);if(!job)return
 panel(job.title,'<div id="jobInfo" class="info-content"></div>','info-dialog','job',id);updateJob()
}
function updateJob(){
 const x=$('#jobInfo'),id=modalId,job=db.jobs.find(j=>j.id===id)
 if(!job||!x||x.dataset.status===job.state)return
 x.dataset.status=job.state
 run(async()=>{
  const j=await call('job',{id})
  if(!x.isConnected)return
  x.innerHTML=`<div class="event-meta">${stateTag(j)}<span>${dateTime(j.started)} ${tr("启动")}${j.ended?' · '+timecode(j.ended)+tr(" 结束"):''}</span></div>
   <div class="watch-context">${esc(getRoom(j.room)?.title)} · ${esc(getRoom(j.room)?.source)}${identity(getRoom(j.room))}<div class="session-links">${sessionDisplay(j.id,tr("任务 ID"))}</div></div>
   <p>${esc(formatPath(j.cwd))}</p><pre class="console-output">$ ${esc(j.command.map(s=>/\s/.test(s)?JSON.stringify(s):s).join(' '))}\n${j.output?'\n'+esc(j.output):''}</pre>
   ${j.exit!=null?`<p>${tr("退出码")} ${j.exit}</p>`:''}
   ${j.state==='running'?`<div class="form-actions"><button class="sub-button warn" data-act="stop-job" data-id="${j.id}">${tr("停止任务")}</button></div>`:''}`
 })
}
function parameterGrid(r){
 const o=r.external?r.effective||{}:options(r,true)
 const rows=[[tr("来源"),r.source?.includes('@')?r.source.replace('@',' · '):r.source||tr("定位中")],[tr("模型"),o.model||(r.external?tr("未提供"):tr("CLI 默认"))],[tr("推理等级"),r.external&&!o.effort?tr("未提供"):effortLabel(o.effort)],['Fast',o.fast==null?tr("未提供"):o.fast?tr("开启"):tr("关闭")]]
 return `<dl class="agent-options">${rows.map(([title,x])=>`<div><dt>${title}</dt><dd title="${esc(x)}">${esc(x)}</dd></div>`).join('')}</dl>`
}
function accessLabel(r){
 if(!r.sandbox||!r.approvalPolicy)return r.external?tr("权限未提供"):tr("沿用 Codex 权限设置")
 if(['danger-full-access','dangerFullAccess'].includes(r.sandbox)&&r.approvalPolicy==='never')return tr("完全访问 · 免审批")
 const mode={readOnly:tr("只读"),workspaceWrite:tr("工作区可写"),dangerFullAccess:tr("完全访问")}[r.sandbox]||r.sandbox
 return mode+' · '+r.approvalPolicy
}
function sessionInfo(r){
 const p=getProfile(r.source)
 const state=p.mode==='connecting'?tr("连接中"):p.mode!=='ready'?tr("待连接"):p.skillReady?tr("内嵌技能已加载"):tr("使用内置提示词")
 return identity(r)+parameterGrid(r)+`<div class="skill-info" title="${tr("仅对 Terra 启动的 CLI 生效")}">${icon('dispatch')}<b>Terra Subagent</b><span>${state}</span></div>
  <div class="event-meta"><span>${esc(accessLabel(r))}${!r.external&&['danger-full-access','dangerFullAccess'].includes(r.sandbox)?tr(" · 无沙盒"):''}</span><span>${r.turnCount} ${tr("轮")}</span></div>`
}
function showSession(){
 const r=current()
 panel(tr("会话信息"),`<div class="info-content"><div class="event-meta">${stateTag(r)}<span>${esc(sourceName(r.source))} ${tr("主线程")}</span></div>
  <form id="rename"><input aria-label="${tr("会话名称")}" value="${esc(r.title)}" maxlength="68" required><button class="sub-button">${tr("重命名")}</button></form>
  <p>${esc(r.cwd)}</p><div id="sessionDetails">${sessionInfo(r)}</div></div>`,'info-dialog','session')
 $('#rename').onsubmit=e=>{e.preventDefault();run(async()=>{await call('rename',{room:r.id,title:e.target.querySelector('input').value});dialog.close();await sync()})}
}

const childDrafts=new Map(),draftDelays=new Map(),pendingChild=new Set()
function storeChildDraft(id){
 clearTimeout(draftDelays.get(id))
 draftDelays.delete(id)
 if(childDrafts.has(id))return call('childDraft',{room:id,text:childDrafts.get(id)})
}
function sizeChildInput(el){
 el.style.height='auto'
 el.style.height=Math.min(el.scrollHeight,112)+'px'
}
function bindChildComposer(){
 const form=$('#childComposer'),input=$('#childInput')
 input.oninput=()=>{
  const room=input.dataset.room
  if(!room)return
  childDrafts.set(room,input.value)
  clearTimeout(draftDelays.get(room))
  draftDelays.set(room,setTimeout(()=>run(()=>storeChildDraft(room)),300))
  sizeChildInput(input)
  form.querySelector('button').disabled=!input.value.trim()||pendingChild.has(room)
 }
 input.onblur=()=>{
  const id=input.dataset.room
  if(draftDelays.has(id))run(()=>storeChildDraft(id))
 }
 input.onkeydown=e=>{
  if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){
   e.preventDefault()
   if(!form.querySelector('button').disabled)form.requestSubmit()
  }
 }
 form.onsubmit=e=>{
  e.preventDefault()
  const room=input.dataset.room,original=input.value,text=original.trim()
  if(!text||!room||room!==review.id||input.disabled||pendingChild.has(room))return
  clearTimeout(draftDelays.get(room));draftDelays.delete(room)
  pendingChild.add(room)
  form.querySelector('button').disabled=true
  review.filter='all';review.history=null
  run(async()=>{
   try{
    await call('continueChild',{room,text})
    if(childDrafts.get(room)===original)childDrafts.set(room,'')
    if(room===review.id&&input.isConnected&&input.dataset.room===room){
     if(input.value===original){input.value='';sizeChildInput(input)}
     $('#childFeed').scrollTop=$('#childFeed').scrollHeight
     input.focus()
    }
    await sync()
    if(room===review.id&&input.isConnected)$('#childFeed').scrollTop=$('#childFeed').scrollHeight
   }finally{
    pendingChild.delete(room)
    if(input.isConnected&&input.dataset.room===room)paintChildComposer(getRoom(review.id))
   }
  })
 }
}
function paintChildComposer(r){
 const form=$('#childComposer'),input=$('#childInput')
 form.hidden=!r
 if(!r)return
 const observed=r.origin==='cli',finished=['done','failed','interrupted'].includes(r.state)
 const noResume=observed&&finished&&!r.observedResumable
 const waiting=noResume||r.forwarding||r.external&&(!r.thread||!finished)
 const ready=r.id===db.child
 if(input.dataset.room!==r.id){
  input.dataset.room=r.id
  input.value=childDrafts.get(r.id)??(ready?db.childDraft||'':'')
  input.dataset.loaded=ready?'1':''
  sizeChildInput(input)
 }else if(!input.dataset.loaded&&ready){
  input.value=childDrafts.get(r.id)??db.childDraft??''
  input.dataset.loaded='1'
  sizeChildInput(input)
 }
 input.disabled=waiting||!ready
 input.placeholder=noResume?(r.session?tr("请用原 CLI 的续聊命令继续"):tr("本次 CLI 未提供可续聊的会话编号")):r.forwarding?tr("等待上级会话转交追问…"):waiting?tr("等待外部会话结束后继续…"):r.origin==='native'?tr("通过上级会话追问原生子代理…"):r.active?tr("追加到当前轮…"):tr("追加指令给 ")+sourceName(r.source)+tr("，结果回传至")+(getRoom(r.parent)?.parent?tr("上级会话"):tr("主会话"))+'…'
 form.querySelector('button').disabled=input.disabled||pendingChild.has(r.id)||!input.value.trim()
}
function openAgents(id='',filter='all',receipt=null){
 if(!getChildren().length)return
 clearFlash();closeMenu();modal='agents';modalId=''
 listPages.delete('agents');review.filter=filter;review.id='';review.history=null;review.keyEvents=true;review.target=null
 dialog.className='review-dialog'
 dialog.innerHTML=`<header class="dialog-header">
 <button class="icon-btn return-list" data-act="agent-back" aria-label="${tr("返回子会话列表")}">${icon('right')}</button>
 <span class="tile t-purple">${icon('codex')}</span>
 <h2 id="modalTitle">Terra Subagent</h2>
 <div class="state-tabs" role="group" aria-label="${tr("筛选子会话状态")}"></div>${btn('dismiss',tr("关闭查看"),'x')}</header>
 <div class="review-layout">
 <nav class="review-nav" aria-label="${tr("子会话列表")}">
  <header class="review-label">${tr("子会话")} <span id="matchedAgents"></span>
   <label class="agent-sort">${icon('sort')}<select id="agentOrder" aria-label="${tr("子会话排序")}">
   <option value="recent">${tr("最近更新")}</option><option value="active">${tr("运行优先")}</option><option value="tree">${tr("调度关系")}</option></select>${icon('down')}</label></header>
  <div class="review-choices" id="agentList"></div><div id="agentPager"></div>
 </nav>
 <section id="reviewDetail" aria-label="${tr("子会话详情")}">
  <div class="detail-head" id="childInfo"></div>
  <div id="childViews" hidden>
   <div role="group" aria-label="${tr("子会话信息流")}">
    <button data-act="child-view" data-id="key" aria-pressed="true" aria-controls="childFeed">${tr("关键事件")}</button>
    <button data-act="child-view" data-id="all" aria-pressed="false" aria-controls="childFeed">${tr("全部记录")}</button>
   </div>
   <span class="truncate" id="childWorkspace"></span>
  </div>
  <div id="childFeed" role="log" aria-label="${tr("子会话消息")}"></div>
  <form id="childComposer" hidden>
    <textarea id="childInput" rows="1" aria-label="${tr("给子会话追加指令")}" placeholder="${tr("追加指令…")}" maxlength="250000"></textarea>
    <button type="submit" aria-label="${tr("发送给子会话")}" title="${tr("发送给子会话  ↵")}" disabled>${icon('send')}</button>
  </form>
 </section></div>`
 bindChildComposer()
 const order=$('#agentOrder')
 order.value=review.sort;order.onchange=()=>{review.sort=order.value;listPages.delete('agents');paintAgents()}
 $('#agentList').onkeydown=e=>{
  if(!['Home','End','ArrowDown','ArrowUp'].includes(e.key))return
  const buttons=$$('#agentList button'),pos=buttons.indexOf(e.target)
  if(pos<0)return
  e.preventDefault()
  const last=buttons.length-1
  const n=e.key==='Home'?0:e.key==='End'?last:Math.max(0,Math.min(last,pos+(e.key==='ArrowDown'?1:-1)))
  pickAgent(buttons[n].dataset.id,false);$('#agentList [aria-current=true]')?.focus()
 }
 if(!dialog.open)dialog.showModal()
 if(id)pickAgent(id,true,receipt);else paintAgents()
}
function orderAgents(){
 const rank={running:0,waiting:1,failed:2,done:3}
 const items=getChildren().sort((a,b)=>(review.sort==='active'?rank[groupState(a)]-rank[groupState(b)]:0)||byTime(a,b))
 if(review.sort==='tree'){
  const sorted=[],byParent=new Map()
  for(const child of items){
   if(!byParent.has(child.parent))byParent.set(child.parent,[])
   byParent.get(child.parent).push(child)
  }
  function visit(id,depth){
   for(const child of byParent.get(id)||[]){
    sorted.push({...child,depth});visit(child.id,depth+1)
   }
  }
  visit(db.selected,0);return sorted
 }
 return items
}
function pickAgent(id,expand=true,receipt=null){
 if(!getRoom(id)?.parent)return
 review.target=receipt?.dispatchId?{room:id,task:receipt.dispatchId,turn:receipt.notification?.turn_id||''}:null
 if(review.id!==id){
  review.history=null
  const i=orderAgents().filter(r=>review.filter==='all'||review.filter===groupState(r)).findIndex(r=>r.id===id)
  if(i>=0)listPages.set('agents',Math.floor(i/32))
 }
 review.id=id
 dialog.classList.toggle('view-detail',expand)
 paintAgents()
 $('#agentList [aria-current=true]')?.scrollIntoView({block:'nearest'})
 if(db.child!==id)syncSoon()
}
function focusReceipt(feed,items){
 const t=review.target
 if(!t||t.room!==review.id)return
 const item=items.find(m=>m.kind==='dispatch'&&m.dispatchId===t.task)||
  (t.turn&&items.find(m=>m.turn===t.turn))
 if(item){
  review.target=null
  const rows=[...feed.children]
  const el=rows.find(n=>n.dataset.row==='turn-'+item.id)||rows.find(n=>n.dataset.row===item.id)
  if(el){
   feed.scrollTop+=el.getBoundingClientRect().top-feed.getBoundingClientRect().top-10
   feed.querySelector('.receipt-focus')?.classList.remove('receipt-focus')
   el.classList.add('receipt-focus')
  }
 }else if(!t.loading){
  t.loading=true
  const keyEvents=review.keyEvents
  run(async()=>{
   const page=await call('page',{room:t.room,task:t.task,turn:t.turn,keyEvents})
   if(review.target!==t||review.id!==t.room||!dialog.open||modal!=='agents'||review.keyEvents!==keyEvents)return
   if(page?.items?.length){review.history=page;paintAgents()}
   else review.target=null
  })
 }
}
function paintAgents(){
 const children=orderAgents(),list=children.filter(r=>review.filter==='all'||review.filter===groupState(r))
 update($('.state-tabs'),agentCounts(children).map(([k,n])=>`<button data-act="filter-agents" data-id="${k}" data-state="${k}" aria-pressed="${review.filter===k}" aria-controls="agentList">${k==='all'?'':'<i></i>'}<span>${labels()[k][0]}</span><b>${n}</b></button>`).join(''))
 $('#matchedAgents').textContent=list.length
 const page=pageOf('agents',list,32)
 update($('#agentPager'),page.nav)
 if(!page.items.some(r=>r.id===review.id)){
  review.id=page.items[0]?.id||'';review.history=null
  if(review.id)syncSoon();else dialog.classList.remove('view-detail')
 }
 const head=$('#childInfo'),feed=$('#childFeed'),r=getRoom(review.id)
 update($('#agentList'),page.items.map(a=>`<button data-act="agent" aria-current="${a.id===review.id}" data-id="${a.id}" title="${esc(a.title)}" style="padding-left:${12+(a.depth||0)*11}px">
  <span class="tile t-${a.source?.split('@')[0]==='wcodex'?'purple':'blue'}">${icon(a.origin==='native'?'dispatch':a.watch||a.external?'terminal':'codex')}</span>
  <span class="agent-name"><span><b class="truncate">${esc(a.title)}</b>${stateTag(a)}</span>
  <small><span class="ai-caption" title="${esc(agentSource(a))}"><span class="truncate">${esc(agentCaption(a))}</span><span>· ${a.turnCount} ${tr("轮")}</span></span><time>${shortTime(a.at)}</time></small></span></button>`).join('')||`<div class="empty">${tr("暂无匹配的子会话")}</div>`)
 paintChildComposer(r)
 $('#childViews').hidden=!r
 if(!r){update(head,'');feed.replaceChildren();return}
 for(const btn of $$('#childViews button'))btn.setAttribute('aria-pressed',String((btn.dataset.id==='key')===review.keyEvents))
 const dir=$('#childWorkspace')
 dir.textContent='\u200e'+formatPath(r.cwd)+'\u200e'
 dir.title=r.cwd
 const matches=r.id===db.child&&review.keyEvents===db.childKeyEvents
 const items=matches?review.history?.items||db.details:[]
 const images=items.filter(m=>m.file?.kind==='image'&&m.role==='ai')
 const parent=getRoom(r.parent)
 update(head,`<header class="agent-heading"><h3 class="truncate">${esc(r.title)}</h3>${stateTag(r)}
 <span class="agent-time">${icon('clock')}${stamp(r.created)} ${r.origin==='native'?tr("启动"):r.origin==='cli'?tr("识别"):r.external?tr("注册"):tr("派发")}</span></header>
 <div class="child-origin"><span class="agent-channel" title="${esc([r.agentPath,r.agentName].filter(Boolean).join(' · '))}">${r.origin==='native'?esc(sourceName(r.source))+tr(" 原生"):r.origin==='cli'?(r.external?tr("CLI 自动识别"):tr("CLI 自动识别 · 已接管")):r.external?tr("CLI 注册"):tr("Terra 调度")}</span>
 ${parent?.parent?`<button data-act="parent" data-id="${parent.id}">${icon('dispatch')}${tr("来自")} ${esc(parent.title)}</button>`:tr("来自主线程")}
 <span class="access" title="${esc([r.approvalPolicy,r.sandbox].filter(Boolean).join(' · '))}">${esc(accessLabel(r))}</span>
 ${images.length>1?`<button data-act="compare" data-id="${images.at(-1).file.id}">${icon('compare')}${tr("对比图片 ·")} ${images.length}</button>`:''}
 ${r.active&&!r.external?`<button class="warn" data-act="stop" data-id="${r.id}">${icon('stop')}${tr("停止本轮")}</button>`:''}</div>
 ${identity(r)}${parameterGrid(r)}`)
 const changed=feed.dataset.room!==r.id||feed.dataset.mode!==String(review.keyEvents)
 const pinned=atEnd(feed)||changed
 const rows=feedRows(items,matches?review.history||db.childPage:null,true)
 if(!rows.length)rows.push(['waiting',r.id+r.state,()=>`<div class="empty">${esc(matches?r.preview||tr("等待第一条回复"):tr("正在读取会话…"))}</div>`])
 renderRows(feed,rows)
 if(matches){feed.dataset.room=r.id;feed.dataset.mode=String(review.keyEvents)}
 if(sample(current())&&changed)feed.scrollTop=0
 else if(pinned&&!review.history)feed.scrollTop=feed.scrollHeight
 if(matches)focusReceipt(feed,items)
 loadThumbs()
}
function showQuestion(id){
 const q=db.questions.find(q=>q.id===id);if(!q)return
 const questions=q.questions||[]
 const inputs=questions.map((p,k)=>`<fieldset><legend>${esc(p.header)}</legend><p>${esc(p.question)}</p>
 ${(p.options||[]).map(o=>`<label class="option"><input type="radio" name="ans${k}" value="${esc(o.label)}"><span>${esc(o.label)}<small>${esc(o.description)}</small></span></label>`).join('')}
 <input class="free" name="text${k}" type="${p.isSecret?'password':'text'}" autocomplete="off" placeholder="${tr("输入回复")}"></fieldset>`).join('')
 const command=q.command||q.permissions||q.arguments
 panel(questions.length?tr("Codex 等待回复"):tr("Codex 请求确认"),`<form id="reply" class="info-content"><p>${esc(q.reason||q.cwd||q.source)}</p>
 ${inputs||`<pre class="console-output">${esc(typeof command==='string'?command:JSON.stringify(command,null,2))}</pre>`}
 <div class="form-actions"><button type="submit" class="sub-button" value="no">${tr("拒绝")}</button><button type="submit" class="primary" value="yes">${questions.length?tr("回复"):tr("允许本次")}</button></div></form>`,'info-dialog','reply',id)
 $('#reply').onsubmit=e=>{
  e.preventDefault()
  const allow=e.submitter?.value==='yes',data=new FormData(e.target)
  const answers=Object.fromEntries(questions.map((p,k)=>[p.id,data.get('text'+k)||data.get('ans'+k)||'']))
  run(async()=>{await call('resolve',{id,allow,answers});dialog.close()})
 }
}

function monitorRow(m){
  const running=m.state==='running'
  return `<li class="command-row monitor-row"><button class="review-link" data-act="monitor" data-id="${m.id}" title="${esc(m.title)}">
   <span class="tile t-green">${icon('pulse')}</span><span class="review-name"><b class="truncate">${esc(m.title)}</b>
   <small>${m.interval?tr("周期检查"):tr("监控")} · ${m.events} ${tr("条事件")}</small></span>
   ${running?health(true):`<span class="monitor-state ${m.state==='failed'?'danger':''}">${monitorStatus(m)}</span>`}${icon('right','go')}</button></li>`
}
function monitorStatus(m){
 return {running:tr("监控中"),stopping:tr("停止中"),stopped:tr("已停止"),done:tr("已结束"),failed:tr("异常"),interrupted:tr("已中断")}[m.state]||tr("已停止")
}
function openMonitor(id,focus=null){
 const m=db.monitors.find(m=>m.id===id);if(!m)return
 panel(m.title,'<div class="info-content" id="monitorInfo"></div>','info-dialog monitor-dialog','monitor',id)
 $('#monitorInfo').focusEvent=focus
 paintMonitor()
}
function drawMonitorBatches(el,page){
 const log=el.querySelector('.monitor-history')
 const chosen=el.focusEvent
 const items=[...page.items].reverse()
 const focus=chosen&&!items.some(row=>row.id===chosen.id)&&!page.newer?chosen:null
 el.historyPage=page
 const rowView=row=>`<div class="${row.id===chosen?.id?'current-batch':''}"><time title="${dateTime(row.at)}">${timecode(row.at)}</time><pre>${esc(row.detail)}</pre></div>`
 log.innerHTML=(focus?rowView(focus):'')+items.map(rowView).join('')||`<p>${el.periodic?tr("只在检查结果发生变化时通知"):tr("暂无匹配的输出")}</p>`
 const button=(id,title,svg)=>`<button data-act="monitor-page" data-id="${id}">${icon(svg)}${title}</button>`
 el.querySelector('.monitor-nav').innerHTML=(page.older?button('older',tr("更早记录"),'up'):'')+(page.newer?button('newer',tr("更新记录"),'down')+button('latest',tr("回到最新"),'arrow-down'):'')
 log.scrollTop=0
 const hit=log.querySelector('.current-batch')
 if(hit)log.scrollTop=hit.offsetTop-log.firstElementChild.offsetTop
}
async function changeMonitorPage(direction){
 const el=$('#monitorInfo'),p=el?.historyPage
 if(!p)return
 const cursor=direction==='older'?{before:p.older}:direction==='newer'?{after:p.newer}:{}
 const page=await call('page',{monitor:modalId,...cursor})
 if(!el.isConnected)return
 el.focusEvent=null
 drawMonitorBatches(el,page)
}
function paintMonitor(){
 const card=db.monitors.find(m=>m.id===modalId),el=$('#monitorInfo')
 if(!card||!el)return
 const key=card.state+':'+card.events
 if(el.dataset.key===key)return
 el.dataset.key=key
 run(async()=>{
  const [m,page]=await Promise.all([call('monitor',{id:card.id}),call('page',{monitor:card.id})])
  if(!el.isConnected||el.dataset.key!==key)return
  el.periodic=m.interval>0
  const saved=el.historyPage?.newer?el.historyPage:null
  const owner=getRoom(m.room)
  const cmd=m.command[0]==='/bin/zsh'&&m.command[1]==='-c'?m.command[2]:m.command.map(s=>/\s/.test(s)?JSON.stringify(s):s).join(' ')
  el.innerHTML=`<div class="event-meta"><span class="live-label ${m.state==='running'?'listening':''}">${icon('pulse')} Monitor · ${monitorStatus(m)}</span>
   <span>${m.interval?tr("每 ")+m.interval/1000+tr(" 秒检查"):tr("持续监听")} · ${m.events} ${tr("条事件")}</span></div>
   <div class="watch-context">${esc(owner?.title)} · ${esc(owner?.source)}${identity(owner)}<div class="session-links">${sessionDisplay(m.id,tr("任务 ID"))}</div></div>
   <pre class="console-output">${esc(cmd)}</pre>
   <div class="watch-options"><span>${esc(formatPath(m.cwd))}</span>
    <span>${m.includeStderr?tr("标准输出和错误输出"):tr("仅标准输出")}${m.contains?tr(" · 包含 ")+esc(m.contains):''}${m.changesOnly?tr(" · 连续去重"):''}</span>
    <span>${dateTime(m.started)} ${tr("启动")}${m.deadline?' · '+dateTime(m.deadline)+tr(" 截止"):''}</span>
    ${m.prompt?`<span>${esc(m.prompt)}</span>`:''}</div>
   ${m.reason?`<p>${esc(m.reason)}</p>`:''}
   <div class="event-meta monitor-heading">${tr("监控记录")}<span>${m.batches} ${tr("次通知")}</span></div>
   <div class="monitor-history"></div><div class="monitor-nav"></div>
   ${m.state==='running'?`<div class="form-actions"><button class="sub-button warn" data-act="stop-monitor" data-id="${m.id}">${tr("停止监控")}</button></div>`:''}`
  drawMonitorBatches(el,saved||page)
 })
}
