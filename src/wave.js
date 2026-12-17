// A small procedural ink illustration. It only repaints on a resize or a status change.
const signal = (() => {
  const canvas = document.querySelector('#wave');
  const ctx = canvas.getContext('2d');
  let activity = 0, lastSize = '';
  function paint() {
    const {clientWidth:w,clientHeight:h} = canvas;
    const scale = Math.min(3, Math.max(2, window.devicePixelRatio));
    const key = [w,h,scale,activity].join('/');
    if (!w || !h || key===lastSize || !ctx) return;
    lastSize = key;
    canvas.width = Math.round(w*scale); canvas.height = Math.round(h*scale);
    ctx.scale(scale,scale);
    const amp = activity===0?.16:Math.min(1,.74+.13*activity);
    const tau = Math.PI*2, sin = Math.sin, cos = Math.cos, exp = Math.exp;
    const hill=(x,a,r)=>exp(-(((x-a)/r)**2));
    let seed=691;
    const rnd=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
    function haze(x,y,r,rgb,alpha){
      const gradient = ctx.createRadialGradient(x*w,y*h,0,x*w,y*h,r*w);
      gradient.addColorStop(0,'rgba('+rgb+','+alpha*amp+')');
      gradient.addColorStop(1,'rgba('+rgb+',0)');
      ctx.fillStyle=gradient;ctx.fillRect(0,0,w,h);
    }
    haze(.2,.59,.32,'39,91,223',.24);
    haze(.62,.52,.27,'53,80,242',.27);
    haze(.85,.56,.24,'117,71,230',.17);
    for(let i=0;i<380;i++){
      const x=rnd(),y=rnd(),d=rnd();
      ctx.beginPath();ctx.fillStyle='rgba(144,181,255,'+(.46*d*(1-Math.abs(y-.47)*1.9)*amp)+')';
      ctx.arc(w*x,h*y,rnd()*.64+.12,0,tau);ctx.fill();
    }
    const colors = [
      ['#4864da','#628aff','#7788f5','#905fee','#9c88ff'],
      ['#3978ff','#69c7ff','#3487ff','#4d6bff','#a888ff'],
      ['#658aff','#568dff','#7bbfff','#8e83ff','#bd91ff']
    ];
    function slope(x,t,kind){
      const a=hill(x,.19,.14),b=hill(x,.635,.148),c=hill(x,.845,.128);
      let y;
      if(kind===0) y=.56 + .16*cos(tau*(x*2.38+t*.21)) - .09*b + .14*sin(tau*x*1.23+t*1.45)+.11*t;
      if(kind===1) y=.63 - .28*a - .43*b + .068*sin(tau*(x*2.25+.06)) +
        t*(.05+.32*a+.42*b-.24*c-.18*hill(x,.41,.11)) + sin(t*Math.PI)*.062*cos(13*x);
      if(kind===2) y=.59-.17*hill(x,.26,.13)-.49*hill(x,.67,.115)+.13*sin(17*x-.1) +
        t*(.15+.27*b-.4*c-.12*a)+.08*sin(t*Math.PI)*sin(13*x+.5);
      return .52+amp*.79*(y-.50);
    }
    ctx.globalCompositeOperation='lighter';
    for(let k=0;k<3;k++){
      const grad=ctx.createLinearGradient(0,0,w,0);
      colors[k].forEach((color,i)=>grad.addColorStop(i*.25,color));
      ctx.strokeStyle=grad;
      const n=[23,39,32][k], step=1/Math.max(180,Math.round(w*.75));
      for(let j=0;j<=n;j++){
        const t=j/n;
        ctx.beginPath();
        for(let x=-.01;x<=1.016;x+=step){
          const u=x+.033*t*sin(x*9+1.25+k);
          ctx.lineTo(x*w,h*slope(u,t,k));
        }
        ctx.globalAlpha=(k===0?.095:.16+.16*cos(t*4.3)**4)*(.48+.52*amp);
        ctx.lineWidth=.52;ctx.stroke();
        if(j===0&&k>0){
          ctx.lineWidth=1;ctx.globalAlpha=.55*amp;ctx.stroke();
          ctx.lineWidth=5;ctx.globalAlpha=.052*amp;ctx.stroke();
        }
      }
    }
    for(let i=0;i<730;i++){
      const x=rnd(),k=rnd()>.55?1:2,t=rnd(),y=slope(x,t,k)+(rnd()-.5)*.32;
      ctx.globalAlpha=rnd()*.61*amp;ctx.fillStyle=x<.55?'#86c2ff':'#998dff';
      ctx.beginPath();ctx.arc(x*w,y*h,rnd()*.58+.12,0,tau);ctx.fill();
    }
    ctx.globalAlpha=1;ctx.globalCompositeOperation='source-over';
  }
  new ResizeObserver(paint).observe(canvas);
  return n=>{activity=n;paint()};
})();
