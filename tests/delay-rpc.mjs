#!/usr/bin/env node
// Fault-injection transport. Forwards actual JSON-RPC, delays one request, never generates replies.
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {appendFileSync} from 'node:fs'
const name=process.argv[2]
const remote=['codex@terra-windows','wcodex@terra-windows','rcodex@terra-windows','teamcodex@terra-windows'].includes(name)
if(!remote&&!['codex','wcodex'].includes(name))throw Error('Invalid source')
const child=spawn(remote?'/usr/bin/ssh':name,remote?process.argv.slice(3):[...(name==='codex'?['--no-daemon']:[]),'app-server','--listen','stdio://'],{stdio:['pipe','pipe','inherit']})
const input=createInterface({input:process.stdin})
const noFeed=process.env.TERRA_TEST_NO_FEED==='1'
let gate=null,held=-1
const log=text=>appendFileSync('race.log',text+'\n')
input.on('line',line=>{
 const req=JSON.parse(line)
 if(!noFeed&&req.method==='turn/steer'&&held===-1){
  held=req.id;gate=req
  log('delayed steer')
  return
 }
 if(noFeed&&['thread/start','thread/resume','turn/start','turn/steer','thread/turns/list'].includes(req.method))log(name+' request '+req.method)
 if(!noFeed&&req.method==='turn/start')log('start')
 child.stdin.write(line+'\n')
})
input.on('close',()=>child.stdin.end())
createInterface({input:child.stdout}).on('line',line=>{
 let msg
 try{msg=JSON.parse(line)}catch{return}
 if(noFeed&&msg.method&&!('id' in msg)&&!/^(command\/exec\/|account\/)/.test(msg.method)){
  if(!msg.method.includes('delta'))log(name+' dropped '+msg.method)
  return
 }
 process.stdout.write(line+'\n')
 if(gate&&msg.method==='turn/completed'&&msg.params.turn.id===gate.params.expectedTurnId){
  log('turn completed')
  child.stdin.write(JSON.stringify(gate)+'\n')
  gate=null
 }
 if(msg.id===held&&msg.error)log(msg.error.message)
})
child.on('exit',code=>process.exit(code??1))
