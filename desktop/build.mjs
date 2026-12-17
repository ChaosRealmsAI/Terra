import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {Script} from 'node:vm'
import {buildSync} from 'esbuild'
process.chdir(fileURLToPath(new URL('../',import.meta.url)))
const read=f=>readFileSync(f,'utf8')
const dist=(f,data)=>writeFileSync('dist/'+f,data)
mkdirSync('dist',{recursive:true})
buildSync({entryPoints:['desktop/relay.js'],outfile:'dist/relay-entry.js',bundle:true,format:'iife',
  target:'safari16',minify:true,legalComments:'none'})
// Only the reusable view, icons, renderer and styles are shared with the HTML design study.
const shell=read('src/shell.html').split('<!-- include symbols.svg -->').at(-1).split('<script>')[0]
 .replaceAll('<header class="bar ', '<header data-tauri-drag-region class="bar ')
 .replace(/<div class="wordmark">.*?<\/div>/,'')
 .replace('<div class="room-id">','<div class="room-id" data-tauri-drag-region>')
 .replace('<h1 id="roomTitle"','<h1 data-tauri-drag-region id="roomTitle"')
 .replace('<div class="room-meta">','<div class="room-meta" data-tauri-drag-region>')
 .replace('<div class="dock">','<div class="dock"><div id="noticeBar" hidden></div><button id="jump" data-act="jump" aria-label="回到最新消息" hidden><i data-i="arrow-down"></i></button>')
 .replace('<span class="main-status" id="engine">','<button class="main-status" data-act="session" id="engine">')
 .replace('Codex 主线程</span>','Codex 主线程</button>')
 .replace('</aside>',read('desktop/library-footer.html')+'</aside>')
 .replace('<h2 id="taskHeading">后台任务</h2>', '<h2 id="taskHeading">后台任务</h2><span class="truncate" id="boardRoom"></span>')
 .replace('<button id="send"','<button class="icon-btn" id="halt" aria-label="停止本轮" title="停止本轮" data-act="stop" hidden><i data-i="stop"></i></button><button id="send"')
dist('index.html',`<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><title>Terra</title>
<link rel="stylesheet" href="terra.css">
</head><body>
${read('src/symbols.svg')}
${shell}
${read('desktop/relay.html')}
<div id="flash" hidden role="status"></div>
<script src="vendor.js"></script><script src="terra.js"></script>
<script src="relay-entry.js"></script>
</body></html>`)
dist('terra.css',['src/theme.css','src/markdown.css','src/rich.css','src/reviews.css','desktop/ui.css','desktop/relay.css'].map(read).join('\n'))
const locale = buildSync({entryPoints:['src/locale.mjs'],bundle:true,write:false,format:'iife',globalName:'TerraLocale',target:'safari16',charset:'utf8'}).outputFiles[0].text
dist('vendor.js',locale+'\n'+read('src/markdown-vendor.js')+'\n'+read('src/markdown-core.js'))
const js="'use strict';\n"+['desktop/language.js','desktop/core.js','src/wave.js','src/format.js','desktop/chat.js','desktop/inspector.js','desktop/media.js','desktop/conversations.js','desktop/actions.js'].map(read).join('\n;\n')
new Script(js,{filename:'terra.js'})
dist('terra.js',js)
console.log('Terra native UI built')
