import * as vscode from 'vscode';

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) {
    s += chars[Math.floor(Math.random() * chars.length)];
  }
  return s;
}

const CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
  margin: 0; padding: 16px;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  color: var(--vscode-foreground);
  background: var(--vscode-editor-background);
}
h1 { font-size: 1.15rem; font-weight: 600; margin: 0 0 4px; }
.sub { color: var(--vscode-descriptionForeground); font-size: .8rem; margin-bottom: 10px; }
.badge {
  font-size: .7rem; letter-spacing: .04em; padding: 1px 8px; border-radius: 10px;
  border: 1px solid var(--vscode-panel-border); margin-right: 6px; white-space: nowrap;
}
.badge.container { border-color: var(--vscode-charts-purple, #a374ff); color: var(--vscode-charts-purple, #a374ff); }
.badge.host { opacity: .75; }
.toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 14px; }
.toolbar .hint { font-size: .72rem; color: var(--vscode-descriptionForeground); margin-left: auto; }
.chip {
  cursor: pointer; user-select: none; font-size: .74rem; line-height: 1.6;
  padding: 1px 9px; border-radius: 11px; border: 1px solid var(--vscode-panel-border);
  background: var(--vscode-editor-inactiveSelectionBackground); color: var(--vscode-foreground);
}
.chip.off { opacity: .45; text-decoration: line-through; }
.chip.reset { cursor: pointer; border-style: dashed; }
.section { margin: 0 0 6px; font-size: .7rem; letter-spacing: .08em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; margin-bottom: 14px; align-items: start; }
.accels { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 14px; margin-bottom: 14px; align-items: start; }
.accel table { font-size: .8rem; }
.accel .empty { padding: 6px 0; }
.card {
  position: relative;
  border: 1px solid var(--vscode-panel-border);
  border-radius: 8px; padding: 14px 14px 18px;
  background: var(--vscode-editor-inactiveSelectionBackground);
}
.card > h2 {
  margin: 0 0 10px; font-size: .78rem; letter-spacing: .06em; text-transform: uppercase;
  color: var(--vscode-descriptionForeground); display: flex; justify-content: space-between; gap: 8px;
}
.card > h2 .t { display: flex; gap: 6px; align-items: baseline; min-width: 0; }
.card .tag { font-size: .66rem; letter-spacing: 0; text-transform: none; opacity: .8; }
.card.dragging { opacity: .4; }
.card.drop-before { box-shadow: inset 3px 0 0 var(--vscode-focusBorder); }
.card[data-level="warn"] { border-color: var(--vscode-charts-orange); }
.card[data-level="crit"] { border-color: var(--vscode-charts-red); }
.grip { cursor: grab; opacity: .5; }
.grip:hover { opacity: 1; }
.big { font-size: 1.7rem; font-weight: 600; line-height: 1; }
.row { display: flex; justify-content: space-between; align-items: baseline; margin: 6px 0; }
.k { color: var(--vscode-descriptionForeground); }
.bar { height: 8px; border-radius: 4px; background: var(--vscode-progressBar-background, #444); position: relative; overflow: hidden; margin: 4px 0; }
.bar > i { position: absolute; inset: 0 auto 0 0; display: block; border-radius: 4px; }
.ok { color: var(--vscode-charts-green); } .warn { color: var(--vscode-charts-orange); } .crit { color: var(--vscode-charts-red); }
.cores { display: grid; grid-template-columns: repeat(auto-fill, minmax(22px, 1fr)); gap: 3px; margin-top: 8px; }
.core { height: 34px; border-radius: 2px; background: var(--vscode-input-background); position: relative; overflow: hidden; }
.core > i { position: absolute; left: 0; right: 0; bottom: 0; display: block; }
table { width: 100%; border-collapse: collapse; font-size: .82rem; }
th, td { text-align: left; padding: 3px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
th { color: var(--vscode-descriptionForeground); font-weight: 500; }
th.sortable { cursor: pointer; user-select: none; }
th.sortable:hover { color: var(--vscode-foreground); }
th.active { color: var(--vscode-charts-blue); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
.name { max-width: 15ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
svg.spark { width: 100%; height: 42px; display: block; margin-top: 8px; }
.rz {
  position: absolute; left: 0; right: 0; bottom: 0; height: 11px;
  cursor: ns-resize; display: flex; align-items: center; justify-content: center;
  border-radius: 0 0 8px 8px; touch-action: none;
}
.rz > i { width: 36px; height: 3px; border-radius: 2px; background: var(--vscode-descriptionForeground); opacity: .3; }
.rz:hover > i, .rz.on > i { opacity: .95; background: var(--vscode-charts-blue); }
.muted { color: var(--vscode-descriptionForeground); font-style: italic; }
.axis { font-size: .68rem; color: var(--vscode-descriptionForeground); margin-top: 2px; }
.pill { font-size: .72rem; padding: 1px 7px; border-radius: 10px; border: 1px solid var(--vscode-panel-border); }
.empty { padding: 8px 0; }
`;

const JS = `
(function () {
  const vscode = acquireVsCodeApi();
  const UNITS = ['B','KB','MB','GB','TB','PB'];
  var last = null;            // last payload, so a local re-render needs no round trip
  var procSort = 'cpu';       // frontend-only view state
  var dragging = null;        // card id being dragged; suppresses re-render mid-drag
  var sizing = null;          // card id being stretched vertically
  var pending = null;         // payload that arrived while a gesture held the DOM

  function bytes(n, d){ if(!(n>0)) return '0 B'; let i=0,v=n; while(v>=1024&&i<UNITS.length-1){v/=1024;i++;} return v.toFixed(i===0?0:(d==null?1:d))+' '+UNITS[i]; }
  // Adaptive precision: at multi-GB scale one decimal is a 100 MB step, which
  // makes a live value look frozen. Keep ~3 significant digits instead.
  function bytesSmart(n){
    if(!(n>0)) return '0 B';
    const T=1024**4, G=1024**3, M=1024**2, K=1024;
    if(n>=T) return (n/T).toFixed(2)+' TB';
    if(n>=G) return (n/G).toFixed(2)+' GB';
    if(n>=M) return (n/M).toFixed(1)+' MB';
    if(n>=K) return (n/K).toFixed(0)+' KB';
    return Math.round(n)+' B';
  }
  function rate(n){ return n==null ? '\\u2014' : bytes(n,1)+'/s'; }
  function pct(n){ return (Number.isFinite(n)?Math.round(n):0)+'%'; }
  function pct1(n){ return (Number.isFinite(n)?n.toFixed(1):'0.0')+'%'; }
  function one(n,d){ return Number.isFinite(n)?n.toFixed(d==null?1:d):'0'; }
  function cores(n){ return Number.isFinite(n) ? (n<10 ? (Math.round(n*100)/100).toString() : String(Math.round(n))) : '?'; }
  function level(v){ return v>=92?'crit':(v>=80?'warn':'ok'); }
  function fillColor(v){ return v>=92?'var(--vscode-charts-red)':(v>=80?'var(--vscode-charts-orange)':'var(--vscode-charts-green)'); }

  function spark(values, max, min){
    if(!values || values.length<2) return '';
    const w=200,h=100,n=values.length;   // h is a viewBox unit; CSS height scales it
    const lo = (min==null || !Number.isFinite(min)) ? 0 : min;
    let hi=max;
    if(hi==null||hi<=lo){ hi=Math.max.apply(null,values); if(hi<=lo) hi=lo+1; }
    const span=Math.max(hi-lo, 1e-9);
    let pts='';
    for(let i=0;i<n;i++){
      const x=(i/(n-1))*w;
      const v=Math.min(Math.max(values[i],lo),hi);
      const y=h-((v-lo)/span)*h;
      pts+=(i?' ':'')+x.toFixed(1)+','+y.toFixed(2);
    }
    return '<svg class="spark" viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none">'
      + '<polyline fill="none" stroke="var(--vscode-charts-blue)" stroke-width="1.5" vector-effect="non-scaling-stroke" points="'+pts+'"/></svg>';
  }

  // Fill the drawable height with the observed band: pinning the axis to a
  // total turns slow drift into a dead flat line. The caller prints the band it
  // used, because an auto-scaled axis without a label lies.
  function trend(values, padFrac, floor){
    const v=(values||[]).filter(function(x){return typeof x==='number' && x>=0;});
    if(v.length<2) return null;
    let lo=Math.min.apply(null,v), hi=Math.max.apply(null,v);
    let span=hi-lo;
    if(span < (floor||0)) { const c=(hi+lo)/2; lo=Math.max(0,c-(floor||0)/2); hi=c+(floor||0)/2; span=hi-lo; }
    const pad=Math.max(span*(padFrac==null?0.15:padFrac), 1);
    const y0=Math.max(0, lo-pad), y1=hi+pad;
    return { svg: spark(v, y1, y0), from: lo, to: hi };
  }

  function band(t, fmt){
    if(!t) return '';
    return '<div class="axis">trend \\u00b7 '+fmt(t.from)+' \\u2013 '+fmt(t.to)+' \\u00b7 auto scale</div>';
  }

  function renderAccelCard(a, utilSeries){
    var isNpu=a.kind==='npu';
    var cols='<th>Dev</th><th>Name</th>'+(isNpu?'<th>Health</th>':'')+'<th>Util</th><th>Memory</th><th>Temp</th><th>Power</th>';
    var rows='';
    for(const c of a.cards){
      const health=(c.health||'').toLowerCase();
      const hc=health==='ok'?'ok':(health==='warning'?'warn':(health==='critical'?'crit':''));
      rows+='<tr><td>'+escapeHtml(a.kind)+c.id+'</td><td>'+escapeHtml(c.name||'')+'</td>';
      if(isNpu){ rows+='<td class="'+hc+'">'+escapeHtml(c.health||'\\u2014')+'</td>'; }
      rows+='<td>'+(c.utilPct!=null?pct(c.utilPct):'\\u2014')+'</td>'
        +'<td>'+(c.memUsed!=null?bytesSmart(c.memUsed)+' / '+bytesSmart(c.memTotal):'\\u2014')+'</td>'
        +'<td>'+(c.tempC!=null?c.tempC+'\\u00b0C':'\\u2014')+'</td>'
        +'<td>'+(c.powerW!=null?c.powerW+'W':'\\u2014')+'</td></tr>';
    }
    var curve='';
    if(utilSeries && utilSeries.length>1){
      curve='<div class="k" style="margin-top:8px">Util over time</div>'+spark(utilSeries,100);
    }
    return '<table><thead><tr>'+cols+'</tr></thead><tbody>'+rows+'</tbody></table>'+curve;
  }

  function accelSeries(h, kind){
    return (h||[]).map(function(x){return x[kind];}).filter(function(v){return typeof v==='number' && v>=0;});
  }

  // CPU: inside a cgroup the percentage is of the container's own budget, so
  // say what that budget is instead of letting the reader guess.
  function renderCpu(s, sc){
    const c=s.cpu;
    const confined=sc && sc.confined;
    const ids=c.perCoreIds||[];
    const cores=(c.perCore||[]);
    let cells='';
    for(let i=0;i<cores.length;i++){
      const v=cores[i], label=confined&&ids.length?('cpu'+ids[i]):('core '+i);
      cells+='<div class="core" title="'+label+' '+pct(v)+'"><i style="height:'+Math.min(100,v)+'%;background:'+fillColor(v)+'"></i></div>';
    }
    let html='<div class="row"><span class="big">'+pct1(c.usage)+'</span><span class="k">of '+coresOf(sc)+' cores</span></div>';
    if(confined){
      const th=sc.throttlePct;
      const budget=sc.cpuQuota!=null ? cores(sc.cpuQuota)+' quota'
        : (sc.cpuSet ? 'cpuset '+sc.cpuSet.length+' cores' : cores(sc.cores)+' cores');
      html+='<div class="row"><span class="k">cpu budget</span><span>'+escapeHtml(budget)+'</span></div>';
      if(th && th>0.5){ html+='<div class="row"><span class="k">throttled</span><span class="warn">'+pct1(th)+'</span></div>'; }
    }
    html+='<div class="row"><span class="k">load '+(confined?'(host)':'')+'</span><span>'+c.load.map(x=>one(x,2)).join(' / ')+'</span></div>';
    if(confined && sc.host){ html+='<div class="row"><span class="k">whole host</span><span class="muted">'+pct1(sc.host.cpuUsage)+' of '+sc.hostCores+' cpus</span></div>'; }
    if(cells){ html+='<div class="cores">'+cells+'</div>'; }
    else if(confined && !c.perCore.length){ html+='<div class="k" style="margin-top:6px">a CPU quota is not pinned to cores, so there is no per-core strip</div>'; }
    return html;
  }

  function coresOf(sc){ return sc ? cores(sc.cores) : '?'; }

  function renderMem(s, sc){
    const m=s.memory;
    const confined=sc && sc.confined && m.origin==='cgroup';
    const p = m.total>0 ? (m.used/m.total*100) : 0;
    let html='<div class="row"><span class="big">'+pct1(p)+'</span><span class="k">of '+bytesSmart(m.total)+(confined?' (cgroup)':'')+'</span></div>'
      + '<div class="bar"><i style="width:'+Math.min(100,Math.max(0,p))+'%;background:'+fillColor(p)+'"></i></div>'
      + '<div class="row"><span class="k">used</span><span>'+bytesSmart(m.used)+'</span></div>'
      + '<div class="row"><span class="k">cache</span><span>'+bytesSmart(m.cache)+'</span></div>';
    if(!confined){ html+='<div class="row"><span class="k">buffers</span><span>'+bytesSmart(m.buffers)+'</span></div>'; }
    html+='<div class="row"><span class="k">free</span><span>'+bytesSmart(m.free)+'</span></div>'
      + '<div class="row"><span class="k">swap</span><span>'+bytesSmart(m.swapUsed)+' / '+bytesSmart(m.swapTotal)+'</span></div>';
    if(confined && sc.host){
      const hp = sc.host.memTotal>0 ? sc.host.memUsed/sc.host.memTotal*100 : 0;
      html+='<div class="row"><span class="k">whole host</span><span class="muted">'+pct1(hp)+' \\u00b7 '+bytesSmart(sc.host.memUsed)+' / '+bytesSmart(sc.host.memTotal)+'</span></div>';
    }
    return html;
  }

  // Top processes: the backend sends the union of the top-N by CPU and by
  // memory; which one to display and how deep is decided here, per window.
  function renderProcs(s, limit, sc){
    const all=(s.processes||[]).slice();
    if(!all.length){
      return '<div class="muted empty">Process list disabled (npuMonitor.processes.top = 0)</div>';
    }
    const key = procSort==='mem' ? function(p){return p.rss;} : function(p){return p.cpuPct||0;};
    all.sort(function(a,b){ return key(b)-key(a) || (b.cpuPct||0)-(a.cpuPct||0); });
    const rows=all.slice(0, Math.max(1, limit||10));
    var cpuCls='sortable'+(procSort==='cpu'?' active':''), memCls='sortable'+(procSort==='mem'?' active':'');
    var html='<table><thead><tr><th>PID</th><th>User</th><th>Name</th>'
      +'<th class="num '+cpuCls+'" data-sort="cpu">CPU'+(procSort==='cpu'?' \\u2193':'')+'</th>'
      +'<th class="num '+memCls+'" data-sort="mem">MEM'+(procSort==='mem'?' \\u2193':'')+'</th>'
      +'<th class="num">RSS</th></tr></thead><tbody>';
    for(const p of rows){
      html+='<tr><td>'+p.pid+'</td><td>'+escapeHtml(p.user||'')+'</td>'
        +'<td class="name" title="'+escapeHtml(p.name)+'">'+escapeHtml(p.name)+'</td>'
        +'<td class="num">'+one(p.cpuPct||0,1)+'%</td>'
        +'<td class="num">'+one(p.memPct||0,1)+'%</td>'
        +'<td class="num">'+bytesSmart(p.rss)+'</td></tr>';
    }
    html+='</tbody></table>';
    const src=sc&&sc.confined ? ('cgroup'+(sc.procs!=null?' \\u00b7 '+sc.procs+' procs':'')) : 'whole host';
    html+='<div class="axis">'+rows.length+' shown \\u00b7 ranked over '+escapeHtml(src)
      +' \\u00b7 cpu% of one core \\u00b7 mem% of '+bytesSmart(s.memory.total)+'</div>';
    return html;
  }

  function renderIo(s,h,sc){
    const nrx=(h&&h.netRx)||[], ntx=(h&&h.netTx)||[], dr=(h&&h.diskRead)||[], dw=(h&&h.diskWrite)||[];
    // A confined cgroup without io accounting gets no disk figures at all:
    // /proc/diskstats is the whole machine, and trend() already drops the -1
    // placeholders, so nothing is plotted rather than somebody else's traffic.
    const unknown = s.disk.readRate===null || s.disk.writeRate===null;
    const diskTag = sc&&sc.confined ? (unknown?'not accounted':'cgroup') : 'host';
    function chart(values, floor, fmt){
      const t=trend(values, 0.15, floor);
      return t ? t.svg+band(t,fmt) : '';
    }
    return '<div class="row"><span class="k">net \\u2193</span><span>'+rate(s.net.rxRate)+'</span></div>'
      + chart(nrx, 32*1024, function(v){return rate(v);})
      + '<div class="row"><span class="k">net \\u2191</span><span>'+rate(s.net.txRate)+'</span></div>'
      + chart(ntx, 32*1024, function(v){return rate(v);})
      + '<div class="row"><span class="k">disk r \\u00b7 '+diskTag+'</span><span>'+rate(s.disk.readRate)+'</span></div>'
      + (unknown?'':chart(dr, 32*1024, function(v){return rate(v);}))
      + '<div class="row"><span class="k">disk w</span><span>'+rate(s.disk.writeRate)+'</span></div>'
      + (unknown?'':chart(dw, 32*1024, function(v){return rate(v);}))
      + (unknown?'<div class="axis">this cgroup has no io accounting \\u00b7 the host\\u2019s diskstats are not ours to show</div>':'');
  }

  function escapeHtml(x){ return String(x==null?'':x).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }

  // Every card is addressable by id so a window can hide, reorder or stretch it
  // without affecting the shared backend or any other window.
  function buildCards(data){
    const s=data.snapshot, h=data.history, sc=s.scope;
    const memP = s.memory.total?(s.memory.used/s.memory.total*100):0;
    const cards=[];
    const accels=(s.accelerators||[]).filter(function(a){return a.available && a.cards && a.cards.length;});
    for(const a of accels){
      const tag=sc&&sc.confined?'visible devices only':'';
      cards.push({ id:'acc:'+a.kind, group:'Accelerators', title:a.label, tag:tag, wide:true,
                   body:renderAccelCard(a, accelSeries(h,a.kind)) });
    }
    cards.push({ id:'cpu', group:'System', title:'CPU', tag:sc&&sc.confined?'container':'host',
                 body:renderCpu(s,sc), extra:spark(h.map(x=>x.cpu),100) });
    cards.push({ id:'mem', group:'System', title:'Memory', tag:sc&&sc.confined?(s.memory.origin==='cgroup'?'cgroup':'container'):'host',
                 body:renderMem(s,sc), level:level(memP),
                 extra:memChart(h.map(x=>x.memory), s, data.memoryScale) });
    cards.push({ id:'procs', group:'Processes', title:'Top Processes', tag:sc&&sc.confined&&sc.procs!=null?sc.procs+' procs':'',
                 body:renderProcs(s, data.processRows, sc) });
    cards.push({ id:'io', group:'System', title:'Network &amp; Disk', tag:sc&&sc.confined?(s.disk.readRate===null?'net \\u00b7 no io acct':'cgroup'):'host', body:renderIo(s,{
      netRx:h.map(x=>x.netRx), netTx:h.map(x=>x.netTx), diskRead:h.map(x=>x.diskRead), diskWrite:h.map(x=>x.diskWrite) }, sc) });
    return cards;
  }

  // Memory has a real sense of scale problem: usage can sit at 2.58 GB of
  // 15.4 GB for hours, so an axis pinned to total renders a dead-flat line.
  function memChart(values, s, scale){
    if(scale==='total'){
      return spark(values, s.memory.total, 0)
        + '<div class="axis">trend \\u00b7 0 \\u2013 '+bytesSmart(s.memory.total)+' \\u00b7 full scale</div>';
    }
    const t=trend(values, 0.15, 4*1024*1024);
    return t ? t.svg+band(t, bytesSmart) : '';
  }

  function applyOrder(cards, order){
    const rank=new Map((order||[]).map(function(id,i){return [id,i];}));
    return cards.map(function(c,i){ return { c:c, k: rank.has(c.id)?rank.get(c.id):1000+i }; })
      .sort(function(a,b){ return a.k-b.k; })
      .map(function(x){ return x.c; });
  }

  function chartH(data, id){
    const c=(data.charts||{})[id];
    const n=Number(c);
    return Number.isFinite(n)&&n>=24 ? Math.min(600, Math.round(n)) : (data.chartHeight||72);
  }

  // Stretch every sparkline of one card; the viewBox is unitless and the stroke
  // uses vector-effect, so height changes amplitude without distorting weight.
  function setChartHeight(cardEl, px){
    if(!cardEl) return;
    cardEl.querySelectorAll('svg.spark').forEach(function(svg){ svg.style.height=px+'px'; });
  }

  function cardEl(card, data){
    const el=document.createElement('div');
    el.className='card'+(card.wide?' accel':'');
    el.dataset.id=card.id;
    el.draggable=true;
    if(card.level){ el.setAttribute('data-level', card.level); }
    var head=document.createElement('h2');
    head.innerHTML='<span class="t"><span>'+escapeHtml(card.title)+'</span>'
      +(card.tag?'<span class="tag">'+escapeHtml(card.tag)+'</span>':'')+'</span>'
      +'<span class="grip" title="drag to reorder">\\u22ee\\u22ee</span>';
    el.appendChild(head);
    const body=document.createElement('div');
    body.innerHTML=card.body;
    el.appendChild(body);
    if(card.extra){
      const x=document.createElement('div');
      x.className='chartbox';
      x.innerHTML=card.extra;
      el.appendChild(x);
    }
    const rz=document.createElement('div');
    rz.className='rz';
    rz.dataset.rz=card.id;
    rz.title='drag to stretch this card\\u2019s charts \\u00b7 double-click to reset';
    rz.innerHTML='<i></i>';
    el.appendChild(rz);
    setChartHeight(el, chartH(data, card.id));
    return el;
  }

  function gridEl(cards, data){
    const g=document.createElement('div');
    g.className = cards.some(function(c){return c.wide;}) ? 'accels' : 'grid';
    for(const c of cards){ g.appendChild(cardEl(c, data)); }
    return g;
  }

  function renderToolbar(cards, hidden){
    const t=document.getElementById('toolbar');
    t.innerHTML='';
    for(const c of cards){
      const chip=document.createElement('span');
      chip.className='chip'+(hidden.indexOf(c.id)>=0?' off':'');
      chip.textContent=(hidden.indexOf(c.id)>=0?'\\u25cb ':'\\u25cf ')+c.title.replace(/&amp;/g,'&');
      chip.title='Toggle this card (this window only)';
      chip.onclick=function(){ vscode.postMessage({ type:'toggleCard', id:c.id }); };
      t.appendChild(chip);
    }
    const reset=document.createElement('span');
    reset.className='chip reset';
    reset.textContent='reset layout';
    reset.title='Show every card, restore the default order and chart heights';
    reset.onclick=function(){ vscode.postMessage({ type:'resetLayout' }); };
    t.appendChild(reset);
    const hint=document.createElement('span');
    hint.className='hint';
    hint.textContent='drag a header to reorder \\u00b7 drag the bottom strip to stretch the curve \\u00b7 per window';
    t.appendChild(hint);
  }

  function renderScope(sc){
    const box=document.getElementById('scope');
    if(!sc){ box.innerHTML=''; return; }
    const cls=sc.confined?'badge container':'badge host';
    box.innerHTML='<span class="'+cls+'">'+escapeHtml(sc.kind==='container'?'container':'host')+'</span>'
      +'<span>'+escapeHtml(sc.detail)+'</span>';
  }

  function wireSorters(root){
    root.querySelectorAll('th[data-sort]').forEach(function(th){
      th.onclick=function(){ procSort=th.dataset.sort; if(last){ render(last); } };
    });
  }

  /**
   * Paint again once a gesture is over, preferring whatever snapshot arrived
   * meanwhile so the panel does not show figures from before the gesture.
   */
  function repaint(){ const d = pending || last; if(d){ render(d); } }

  // Mirror a layout change into the cached payload straight away: the extension
  // only answers with the persisted layout on the next snapshot, and until then
  // a re-render would snap the curve back to its previous amplitude.
  function rememberChart(id, px){
    if(!last) return;
    if(!last.charts) last.charts = {};
    if(px > 0) last.charts[id] = px; else delete last.charts[id];
  }

  function wireResize(root, data){
    root.querySelectorAll('.rz').forEach(function(handle){
      const id=handle.dataset.rz;
      handle.addEventListener('pointerdown', function(e){
        e.preventDefault();
        e.stopPropagation();
        const card=handle.closest('.card');
        if(!card){ return; }
        sizing=id;
        handle.classList.add('on');
        try{ handle.setPointerCapture(e.pointerId); }catch(_){}
        const startY=e.clientY, startH=(data.charts||{})[id]||chartH(data,id);
        let h=startH;
        function move(ev){
          h=Math.max(24, Math.min(600, Math.round(startH + (ev.clientY-startY))));
          setChartHeight(card, h);
        }
        function up(){
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
          handle.classList.remove('on');
          try{ handle.releasePointerCapture(e.pointerId); }catch(_){}
          sizing=null;
          vscode.postMessage({ type:'resizeChart', id:id, px:h });
          rememberChart(id, h);
          repaint();
        }
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
      // Header drags start on the card itself; keep the strip out of their way.
      handle.addEventListener('dragstart', function(e){ e.preventDefault(); e.stopPropagation(); });
      handle.addEventListener('dblclick', function(e){
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type:'resizeChart', id:id, px:0 });
        rememberChart(id, 0);
        repaint();
      });
    });
  }

  function wireDnd(root, data){
    root.querySelectorAll('.card[draggable]').forEach(function(el){
      el.addEventListener('dragstart', function(e){
        if(sizing){ return; }
        dragging=el.dataset.id;
        el.classList.add('dragging');
        e.dataTransfer.effectAllowed='move';
        try{ e.dataTransfer.setData('text/plain', el.dataset.id); }catch(_){}
      });
      el.addEventListener('dragend', function(){
        dragging=null;
        root.querySelectorAll('.dragging,.drop-before').forEach(function(n){ n.classList.remove('dragging','drop-before'); });
        repaint();
      });
      el.addEventListener('dragover', function(e){
        if(!dragging || dragging===el.dataset.id){ return; }
        e.preventDefault();
        e.dataTransfer.dropEffect='move';
        el.classList.add('drop-before');
      });
      el.addEventListener('dragleave', function(){ el.classList.remove('drop-before'); });
      el.addEventListener('drop', function(e){
        e.preventDefault();
        const from=dragging, to=el.dataset.id;
        el.classList.remove('drop-before');
        dragging=null;
        if(!from || from===to){ return; }
        const ids=currentIds(data).filter(function(id){ return id!==from; });
        const at=ids.indexOf(to);
        ids.splice(at<0?ids.length:at, 0, from);
        if(last){ last.order=ids; }   // keep the new order until the backend confirms it
        vscode.postMessage({ type:'orderCards', ids:ids });
      });
    });
  }

  function currentIds(data){
    return (data.allIds||[]).slice();
  }

  function render(data){
    if(dragging || sizing){ pending=data; return; }   // do not yank the DOM out from under an in-flight gesture
    last=data;
    pending=null;
    const hidden=data.hidden||[];
    const sc=data.snapshot.scope;
    const cards=applyOrder(buildCards(data), data.order);
    const shown=cards.filter(function(c){ return hidden.indexOf(c.id)<0; });
    data.allIds=cards.map(function(c){ return c.id; });

    renderToolbar(cards, hidden);
    renderScope(sc);

    const root=document.getElementById('cards');
    root.innerHTML='';
    if(!shown.length){
      const none=document.createElement('div');
      none.className='card';
      none.innerHTML='<div class="muted empty">All cards hidden \\u2014 pick one above.</div>';
      root.appendChild(none);
    } else {
      // Accelerator cards keep their own full-width row; the rest share the grid.
      const groups={};
      const seq=[];
      for(const c of shown){
        const g=c.group;
        if(!groups[g]){ groups[g]=[]; seq.push(g); }
        groups[g].push(c);
      }
      for(const g of seq){
        const label=document.createElement('div');
        label.className='section';
        label.textContent=g;
        root.appendChild(label);
        root.appendChild(gridEl(groups[g], data));
      }
    }
    document.getElementById('stamp').textContent='updated '+new Date(data.snapshot.ts).toLocaleTimeString()
      + (data.role ? ' \\u00b7 '+data.role : '');
    wireSorters(root);
    wireResize(root, data);
    wireDnd(root, data);
  }

  window.addEventListener('message', function(e){ const m=e.data; if(m&&m.type==='snapshot'){ render(m.data); } });
  vscode.postMessage({ type:'ready' });
})();
`;

export interface PanelViewState {
  hidden: string[];
  order: string[];
  /** Chart height per card id, in pixels; what the drag strips write. */
  charts: Record<string, number>;
  chartHeight: number;
  role?: string;
  processRows: number;
  memoryScale: 'auto' | 'total';
}

export function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri, cspSource: string): string {
  const n = nonce();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${n}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Host Monitor</title>
<style>${CSS}</style>
</head>
<body>
  <h1>Host Monitor</h1>
  <div class="sub"><span id="scope"></span></div>
  <div class="toolbar" id="toolbar"></div>
  <div id="cards"></div>
  <div class="sub" id="stamp"></div>
  <script nonce="${n}">${JS}</script>
</body>
</html>`;
}
