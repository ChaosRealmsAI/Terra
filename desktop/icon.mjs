import { readFileSync,writeFileSync } from "node:fs";
const defs=readFileSync('src/symbols.svg','utf8');
const symbol=defs.slice(defs.indexOf('<linearGradient'),defs.indexOf('<symbol id="i-codex"'));
writeFileSync('desktop/icon.svg',`<svg width="1024" height="1024" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
<defs>${symbol}<linearGradient id="space" x2=".85" y2="1">
<stop stop-color="#28304A"/><stop offset=".65" stop-color="#141826"/><stop offset="1" stop-color="#101320"/></linearGradient>
<radialGradient id="light"><stop stop-color="#6776fa" stop-opacity=".34"/><stop offset="1" stop-color="#2941a5" stop-opacity="0"/></radialGradient></defs>
<rect x="98" y="103" rx="185" width="828" height="828" fill="#0d101e" opacity=".16"/>
<rect x="100" y="100" rx="184" width="824" height="824" fill="url(#space)" stroke="#414960" stroke-width="3"/>
<circle cx="515" cy="530" r="385" fill="url(#light)"/>
<use href="#terra" x="157" y="157" width="710" height="710"/>
</svg>`);
