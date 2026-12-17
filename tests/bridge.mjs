import {spawn} from 'node:child_process'
import {mkdtempSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
import {setTimeout as delay} from 'node:timers/promises'
import {once} from 'node:events'

export function scratch(){
 const dir=mkdtempSync(join(tmpdir(),'terra-test-'))
 writeFileSync(join(dir,'.terra-test'),'')
 mkdirSync(join(dir,'work'))
 return dir
}
export function bridge(dir,{race=false,onEvent=()=>{}}={}){
 const env={...process.env}
 delete env.TERRA_TEST_CLI
 if(env.TERRA_TEST_NO_FEED==='1'||race)env.TERRA_TEST_CLI=fileURLToPath(new URL("delay-rpc.mjs",import.meta.url))
 const proc=spawn(fileURLToPath(new URL('../src-tauri/target/release/examples/bridge',import.meta.url)),[dir],{env,stdio:['pipe','pipe','inherit']})
 const pending=new Map()
 const ended=once(proc,'exit')
 proc.on('exit',()=>{for(const {reject} of pending.values())reject(Error('Bridge closed'));pending.clear()})
 createInterface({input:proc.stdout}).on('line',line=>{
  const v=JSON.parse(line)
  if(v.event){onEvent(v.event);return}
  const q=pending.get(v.id)
  if(q){pending.delete(v.id);if(v.error)q.reject(Error(v.error));else q.resolve(v.result)}
 })
 let seq=0
 const call=(type,args={})=>new Promise((resolve,reject)=>{
  const id=++seq
  if(proc.exitCode!==null)throw Error('Bridge not running')
  pending.set(id,{resolve,reject})
  proc.stdin.write(JSON.stringify({id,action:typeof type==='object'?type:{type,...args}})+'\n')
 })
 async function wait(fn,{child='',timeout=90000,interval=200,trace=false,title='expected state'}={}){
  let snapshot,prev='',until=Date.now()+timeout
  do{
   snapshot=await call('snapshot',{child,limit:240})
   if(trace){
    const line=JSON.stringify([snapshot.rooms.map(r=>[r.source,r.state,r.turnCount]),snapshot.messages.slice(-2).map(m=>[m.role,m.kind,m.status,m.text.slice(0,90),m.kind==='error'?m.detail.slice(0,500):''])])
    if(prev!==line){console.log(new Date().toISOString().slice(11,19),line);prev=line}
   }
   if(fn(snapshot))return snapshot
   if(snapshot.profiles.codex?.mode==='error')throw Error(snapshot.profiles.codex.detail)
   await delay(interval)
  }while(Date.now()<until)
  throw Error('Timed out waiting for '+title+': '+JSON.stringify(snapshot?.rooms.map(r=>[r.source,r.state,r.turnCount])))
 }
 return {dir,work:join(dir,'work'),call,wait,close:async()=>{proc.stdin.end();await ended}}
}
export const current=s=>s.rooms.find(r=>r.id===s.selected)
export const children=s=>s.rooms.filter(r=>r.parent)
export const replies=s=>s.messages.filter(m=>m.role==='ai'&&m.kind!=='commentary'&&m.text)
export const settled=s=>['done','failed','interrupted'].includes(current(s).state)
export const final=s=>replies(s).at(-1)?.text||''
export const events=s=>s.messages.filter(m=>m.role==='event')
