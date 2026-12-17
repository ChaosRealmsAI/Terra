// Exercises the shipped DOM and Rust actor over the JSON-lines test adapter.
// Set TERRA_PLAYWRIGHT to an existing Playwright package, or install it in tests.
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {bridge,scratch} from './bridge.mjs'
const require=createRequire(import.meta.url)
export async function desktop({dir=scratch(),width=1380,height=865}={}){
 const {chromium}=require(process.env.TERRA_PLAYWRIGHT||'playwright')
 const browser=await chromium.launch({channel:'chrome',headless:true})
 const page=await browser.newPage({viewport:{width,height},locale:'zh-CN',colorScheme:'dark'})
 const errors=[]
 page.on('pageerror',e=>{errors.push(e.message);console.error(e)})
 page.on('console',m=>{if(m.type()==='error')console.error(m.text())})
 page.setDefaultTimeout(7000)
 const b=bridge(dir,{onEvent:event=>page.evaluate(payload=>window.terraListener?.({payload}),event).catch(()=>{})})
 await page.exposeFunction('testInvoke',(name,args)=>name==='dispatch'?b.call(args.action):name==='choose_folder'?b.work:null)
 await page.addInitScript(()=>{
  // Do not write to the user's actual pasteboard while testing copy buttons.
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.copiedValue=t}},configurable:true})
  // The chat and the companion view both subscribe to the native event.
  const listeners=new Set()
  window.terraListener=event=>{for(const handler of listeners)handler(event)}
  window.__TAURI__={core:{invoke:window.testInvoke},event:{listen:async(name,fn)=>{
   if(name==='terra')listeners.add(fn)
   return ()=>listeners.delete(fn)
  }}}
 })
 // Serve exactly the packaged static files in memory, so native ES modules
 // resolve under the same origin and no test requires an open network port.
 await page.route('**/*',async route=>{
  const u=new URL(route.request().url())
  if(u.origin!=='https://terra.test'||!/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:css|html|js)$/i.test(u.pathname))return route.abort()
  const contentType=u.pathname.endsWith('.css')?'text/css':u.pathname.endsWith('.js')?'text/javascript':'text/html'
  const body=readFileSync(new URL('../dist'+u.pathname,import.meta.url))
  await route.fulfill({contentType:contentType+'; charset=utf-8',body})
 })
 await page.goto('https://terra.test/index.html')
 await page.locator('#roomTitle:not(:empty)').waitFor()

 const checkTimes=async (selector='#timeline')=>{
  const rows=await page.locator(selector+' .post').evaluateAll(posts=>posts.map(post=>{
   const rect=sel=>post.querySelector(sel).getBoundingClientRect()
   const body=rect('.bubble'),meta=rect('.stamp')
   const outgoing=post.classList.contains('out')
   return {outside:!post.querySelector('.bubble .stamp'),count:post.querySelectorAll('.stamp time').length,
    gap:meta.top-body.bottom,indent:outgoing?body.right-meta.right:meta.left-body.left,
    delivered:!outgoing||!!post.querySelector('.stamp .icon')}
  }))
  if(!rows.length||rows.some(r=>!r.outside||r.count!==1||r.gap<1||r.gap>9||r.indent<0||r.indent>9||!r.delivered)){
   throw Error('Time must sit below the correct bubble, with outgoing status intact. '+JSON.stringify(rows))
  }
 }
 const shot=async name=>{
  if(process.env.TERRA_SCREENSHOTS)await page.screenshot({path:process.env.TERRA_SCREENSHOTS+'/'+name+'.png'})
 }
 return {page,shot,checkTimes,b,errors,close:async()=>{await browser.close();await b.close()}}
}

// Debug fixtures move as newer samples are preserved. Navigate the same small
// page controls that a developer uses, without assuming a fixed seed order.
export async function selectDebug(page,title){
 const match=page.locator('#recordThreads .thread-main').filter({hasText:title})
 if(!await match.count()){
  const previous=page.locator('#recordPager [aria-label=上一页]:enabled')
  const next=page.locator('#recordPager [aria-label=下一页]:enabled')
  while(await previous.count())await previous.click()
  while(!await match.count()&&await next.count())await next.click()
 }
 await match.click()
 await page.waitForFunction(t=>document.querySelector('#roomTitle')?.textContent===t,title)
}
