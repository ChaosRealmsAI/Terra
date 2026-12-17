const shortSize=n=>n>=1048576?(n/1048576).toFixed(1)+' MB':Math.max(1,Math.round(n/1024))+' KB'
const thumb=(f,alt='')=>`<img data-file="${f.id}" alt="${esc(alt)}" decoding="async">`
function fileButton(f){
 const picture=f.kind==='image'
 return `<button class="asset" data-act="preview" data-id="${f.id}" aria-label="${tr("预览")} ${esc(f.name)}" title="${esc(f.name)}">
 ${picture?`<span class="mini-img">${thumb(f)}</span>`:`<span class="tile t-orange">${icon('code')}</span>`}
 <span class="file-info"><b class="truncate">${esc(f.name)}</b><small>${picture?tr("图片"):'HTML'} · ${shortSize(f.size)}</small></span>${icon('expand','expand')}</button>`
}
function mediaBubble(f){
 const attr=`data-act="preview" data-id="${f.id}" aria-label="${tr("预览")} ${esc(f.name)}" title="${tr("预览")} ${esc(f.name)}"`
 if(f.kind==='image')return `<button class="bubble image-bubble" ${attr}>${thumb(f,f.name)}</button>`
 return `<button class="bubble web-bubble" ${attr}><span class="tile t-orange">${icon('code')}</span>
 <span class="file-info"><b class="truncate">${esc(f.name)}</b><small>HTML · ${shortSize(f.size)}</small></span>${icon('expand','expand')}</button>`
}
const loads=new Map()
function mediaData(id){
 if(!loads.has(id))loads.set(id,call('media',{id}).finally(()=>loads.delete(id)))
 return loads.get(id)
}
const observeMedia=new IntersectionObserver(entries=>{
 for(const entry of entries){
  const image=entry.target
  if(!entry.isIntersecting)continue
  observeMedia.unobserve(image)
  run(async()=>{
   const src=await mediaData(image.dataset.file)
   if(!image.isConnected)return
   const holder=image.closest('#childFeed,#chat'),pinned=holder&&atEnd(holder)
   image.onload=()=>{if(pinned&&holder?.isConnected)holder.scrollTop=holder.scrollHeight}
   image.src=src
  })
 }
},{rootMargin:'200px'})
function loadThumbs(){
 for(const img of $$('img[data-file]:not([data-loading])')){
  img.dataset.loading='1';observeMedia.observe(img)
 }
}
function displayDrafts(){
 const list=pendingFiles()
 $('#attachments').hidden=!list.length
 update($('#attachments'),list.map(f=>`<div class="draft-attachment">${fileButton(f)}${btn('remove-file',tr("移除附件"),'x',f.id)}</div>`).join(''))
 loadThumbs()
}
function dataURL(file){
 return new Promise((resolve,reject)=>{
  const reader=new FileReader()
  reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error(tr("附件读取失败")))
  reader.readAsDataURL(file)
 })
}
async function selectFiles(files){
 const room=db.selected
 preparing++
 try{
  for(const f of files){
   const html=/\.html?$/i.test(f.name)
   if(!html&&!/^image\/(png|jpeg|gif|webp)$/.test(f.type))throw Error(tr("请选择图片或 HTML 文件"))
   if(f.size>(html?1:24)*1024*1024)throw Error(html?tr("HTML 最大为 1 MB"):tr("图片最大为 24 MB"))
   if((drafts.get(room)||[]).length>=12)throw Error(tr("每次最多 12 个附件"))
   const item=await call('stage',{room,name:f.name,data:await dataURL(f)})
   drafts.set(room,[...(drafts.get(room)||[]),item])
   if(db.selected===room)displayDrafts()
  }
 }finally{preparing--}
 if(db.selected===room)box.focus()
}
function safeFrame(raw,title){
 const parsed=document.createElement('template')
 const bytes=Uint8Array.from(atob(raw.slice(raw.indexOf(',')+1)),c=>c.charCodeAt(0))
 parsed.innerHTML=new TextDecoder().decode(bytes)
 parsed.content.querySelectorAll('script,base,meta,iframe,object,embed,frame,link,portal,template,svg script,foreignObject').forEach(el=>el.remove())
 for(const el of parsed.content.querySelectorAll('*')){
  for(const a of [...el.attributes])if(/^(?:on|href|srcset|xlink:href|formaction|action|target|ping|download|autofocus)/i.test(a.name))el.removeAttribute(a.name)
 }
 const frame=document.createElement('iframe')
 frame.setAttribute('sandbox','');frame.referrerPolicy='no-referrer';frame.title=title
 frame.srcdoc=`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">`+parsed.innerHTML
 return frame
}
let viewing=null
function preview(id,compare=false){
 const msg=allMessages().find(m=>m.file?.id===id)
 const f=msg?.file||pendingFiles().find(a=>a.id===id)
 if(!f)return
 clearFlash()
 const isImage=f.kind==='image'
 const group=msg?allMessages().filter(m=>m.room===msg.room&&m.role===msg.role&&m.file?.kind==='image').map(m=>m.file):pendingFiles().filter(x=>x.kind==='image')
 const index=group.findIndex(x=>x.id===id),many=isImage&&group.length>1
 const pair=compare&&many
 const files=pair?(index===0?[f,group[1]]:[group[index-1],f]):[f]
 viewing={group,index,compare:pair}
 viewer.className='viewer '+(isImage?'image-view':'html-view')
 viewer.innerHTML=`<div class="dialog-header">${icon(isImage?'image':'code')}<h2 id="artTitle" class="truncate">${esc(f.name)}</h2>
 ${many?`<button class="view-swap" data-act="viewer-compare">${icon('compare')}${pair?tr("单张"):tr("对比")}</button>
 <button class="icon-btn prev" data-act="prev-image" aria-label="${tr("上一张")}" ${index?'':'disabled'}>${icon('right')}</button><small>${index+1} / ${group.length}</small>
 <button class="icon-btn" data-act="next-image" aria-label="${tr("下一张")}" ${index+1<group.length?'':'disabled'}>${icon('right')}</button>`:''}
 ${btn('close-view',tr("关闭预览"),'x')}</div><div class="preview-stage ${pair?'pair':''}"></div>`
 const stage=viewer.querySelector('.preview-stage')
 if(isImage){
  for(const file of files){
   const figure=document.createElement('figure')
   figure.innerHTML=thumb(file,file.name)+(pair?`<figcaption>${group.indexOf(file)+1} · ${esc(file.name)}</figcaption>`:'')
   stage.append(figure)
  }
 }else run(async()=>{
  const data=await mediaData(f.id)
  if(stage.isConnected)stage.append(safeFrame(data,f.name))
 })
 if(!viewer.open)viewer.showModal()
 loadThumbs()
}
function moveImage(delta=0){
 const item=viewing?.group[viewing.index+delta]
 if(item)preview(item.id,viewing.compare)
}
