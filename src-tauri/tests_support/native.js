(async()=>{
 const find=s=>document.querySelector(s)
 const wait=async(fn,description)=>{
  for(let i=0;i<180;i++){
   if(fn())return
   await new Promise(r=>setTimeout(r,60))
  }
  throw Error(description+' '+(find('#flash')?.textContent||''))
 }
 const click=async selector=>{await wait(()=>find(selector)&&!find(selector).disabled,selector);find(selector).click()}
 const {dir}=window.testOptions
 await click('#quotaTab')
 await wait(()=>document.querySelectorAll('.quota-card').length===2,'read both profiles')
 await click('#chatTab')
 await click('#newChat')
 await click('#setup [value=wcodex]')
 await wait(()=>find('#setup select').options.length>2,'wcodex list')
 await click('#setup [value=codex]')
 await wait(()=>find('#setup select').options.length>2&&find('#setup select').dataset.src==='codex','codex list')
 const model=find('#setup select').options[1].value
 find('#dir').value=dir
 find('#setup select').value=model
 await click('#setup button[type=submit]')
 await wait(()=>find('#roomPath').title.endsWith(dir.slice(dir.lastIndexOf('terra-native-'))),'new native directory')
 await click('#model')
 await wait(()=>find('#popover [data-key=model][aria-checked=false]'),'second model')
 const select=find('#popover [data-key=model][aria-checked=false]').dataset.id
 await click('#popover [data-key=model][aria-checked=false]')
 await wait(()=>find('#model').textContent.includes(select),'changed model')
 await click('#effort')
 await click('#popover [data-key=effort][data-id=low]')
 await wait(()=>find('#effort').title.endsWith('low'),'effort')
 await click('#fast')
 await wait(()=>find('#fast').getAttribute('aria-checked')==='true','fast')
 window.runDelivery=()=>{
  find('#message').value='Use terra_run_background exactly once. Set title NativeJob and argv ["/bin/sh","-c","sleep 10; /usr/bin/uuidgen"]. End this turn by saying QUEUED immediately. When Terra sends the completion, reply with its exact UUID. No other tools, never poll or repeat.'
  find('#message').dispatchEvent(new Event('input'))
  find('#send').click()
 }
 window.testState='configured'
})().catch(e=>window.testState='ERROR '+String(e))
