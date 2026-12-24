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
.sub { color: var(--vscode-descriptionForeground); font-size: .8rem; margin-bottom: 16px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
.accels { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 14px; margin-bottom: 14px; }
.accel table { font-size: .8rem; }
.accel .empty { padding: 6px 0; }
.card {
  border: 1px solid var(--vscode-panel-border);
  border-radius: 8px; padding: 14px;
  background: var(--vscode-editor-inactiveSelectionBackground);
}
.card > h2 {
  margin: 0 0 10px; font-size: .78rem; letter-spacing: .06em; text-transform: uppercase;
  color: var(--vscode-descriptionForeground); display: flex; justify-content: space-between;
}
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
svg.spark { width: 100%; height: 42px; display: block; margin-top: 8px; }
.muted { color: var(--vscode-descriptionForeground); font-style: italic; }
.pill { font-size: .72rem; padding: 1px 7px; border-radius: 10px; border: 1px solid var(--vscode-panel-border); }
.empty { padding: 8px 0; }
`;

const JS = `
(function () {
  const vscode = acquireVsCodeApi();
  const UNITS = ['B','KB','MB','GB','TB','PB'];
  function bytes(n, d){ if(!(n>0)) return '0 B'; let i=0,v=n; while(v>=1024&&i<UNITS.length-1){v/=1024;i++;} return v.toFixed(i===0?0:(d==null?1:d))+' '+UNITS[i]; }
  function rate(n){ return bytes(n,1)+'/s'; }
  function pct(n){ return (Number.isFinite(n)?Math.round(n):0)+'%'; }
  function level(v){ return v>=92?'crit':(v>=80?'warn':'ok'); }
  function fillColor(v){ return v>=92?'var(--vscode-charts-red)':(v>=80?'var(--vscode-charts-orange)':'var(--vscode-charts-green)'); }

  function spark(values, max){
    if(!values || values.length<2) return '';
    const w=200,h=42,n=values.length;
    let mx=max;
    if(mx==null||mx<=0){ mx=Math.max.apply(null,values); if(mx<=0) mx=1; }
    let pts='';
    for(let i=0;i<n;i++){ const x=(i/(n-1))*w; const y=h-(Math.min(values[i],mx)/mx)*h; pts+=(i?' ':'')+x.toFixed(1)+','+y.toFixed(1); }
    return '<svg class="spark" viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none">'
      + '<polyline fill="none" stroke="var(--vscode-charts-blue)" stroke-width="1.5" points="'+pts+'"/></svg>';
  }

  function bar(p){ return '<div class="bar"><i style="width:'+Math.min(100,Math.max(0,p))+'%;background:'+fillColor(p)+'"></i></div>'; }

  function renderAccelCard(a, utilSeries){
    var head='<h2>'+escapeHtml(a.label)+'</h2>';
    if(!a.available || !a.cards || !a.cards.length){
      return '<div class="card accel"><div class="muted empty">'+escapeHtml(a.reason||('No '+a.label))+'</div></div>';
    }
    var isNpu=a.kind==='npu';
    var cols='<th>Dev</th><th>Name</th>'+(isNpu?'<th>Health</th>':'')+'<th>Util</th><th>Memory</th><th>Temp</th><th>Power</th>';
    var rows='';
    for(const c of a.cards){
      const health=(c.health||'').toLowerCase();
      const hc=health==='ok'?'ok':(health==='warning'?'warn':(health==='critical'?'crit':''));
      rows+='<tr><td>'+escapeHtml(a.kind)+c.id+'</td><td>'+escapeHtml(c.name||'')+'</td>';
      if(isNpu){ rows+='<td class="'+hc+'">'+escapeHtml(c.health||'—')+'</td>'; }
      rows+='<td>'+(c.utilPct!=null?pct(c.utilPct):'—')+'</td>'
        +'<td>'+(c.memUsed!=null?bytes(c.memUsed)+' / '+bytes(c.memTotal):'—')+'</td>'
        +'<td>'+(c.tempC!=null?c.tempC+'°C':'—')+'</td>'
        +'<td>'+(c.powerW!=null?c.powerW+'W':'—')+'</td></tr>';
    }
    var curve=(utilSeries&&utilSeries.length>1)
      ? '<div class="k" style="margin-top:8px">Util over time</div>'+spark(utilSeries,100)
      : '';
    return '<div class="card accel">'+head+'<table><thead><tr>'+cols+'</tr></thead><tbody>'+rows+'</tbody></table>'+curve+'</div>';
  }

  function accelSeries(h, kind){
    return (h||[]).map(function(x){return x[kind];}).filter(function(v){return typeof v==='number' && v>=0;});
  }

  function renderCpu(s){
    const c=s.cpu;
    const cores=(c.perCore||[]);
    let cells='';
    for(let i=0;i<cores.length;i++){ const v=cores[i]; cells+='<div class="core" title="core '+i+' '+pct(v)+'"><i style="height:'+Math.min(100,v)+'%;background:'+fillColor(v)+'"></i></div>'; }
    return '<div class="row"><span class="big">'+pct(c.usage)+'</span><span class="k">load '+c.load.map(x=>x.toFixed(2)).join(' / ')+'</span></div>'
      + (cells? '<div class="cores">'+cells+'</div>':'');
  }

  function renderMem(s){
    const m=s.memory;
    return '<div class="row"><span class="big">'+bytes(m.used)+'</span><span class="k">of '+bytes(m.total)+'</span></div>'
      + '<div class="row"><span class="k">cache</span><span>'+bytes(m.cache)+'</span></div>'
      + '<div class="row"><span class="k">buffers</span><span>'+bytes(m.buffers)+'</span></div>'
      + '<div class="row"><span class="k">free</span><span>'+bytes(m.free)+'</span></div>'
      + '<div class="row"><span class="k">swap</span><span>'+bytes(m.swapUsed)+' / '+bytes(m.swapTotal)+'</span></div>';
  }

  function renderIo(s,h){
    const nrx=(h&&h.netRx)||[], ntx=(h&&h.netTx)||[], dr=(h&&h.diskRead)||[], dw=(h&&h.diskWrite)||[];
    return '<div class="row"><span class="k">net ↓</span><span>'+rate(s.net.rxRate)+'</span></div>'
      + spark(nrx)
      + '<div class="row"><span class="k">net ↑</span><span>'+rate(s.net.txRate)+'</span></div>'
      + spark(ntx)
      + '<div class="row"><span class="k">disk r</span><span>'+rate(s.disk.readRate)+'</span></div>'
      + spark(dr)
      + '<div class="row"><span class="k">disk w</span><span>'+rate(s.disk.writeRate)+'</span></div>'
      + spark(dw);
  }

  function escapeHtml(x){ return String(x==null?'':x).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }

  function render(data){
    const s=data.snapshot, h=data.history;
    const memP = s.memory.total?(s.memory.used/s.memory.total*100):0;
    const accels=s.accelerators||[];
    document.getElementById('accels').innerHTML=accels.length
      ? accels.map(function(a){return renderAccelCard(a, accelSeries(h,a.kind));}).join('')
      : '<div class="card accel"><div class="muted empty">No accelerator providers enabled</div></div>';
    document.getElementById('cpu').innerHTML=renderCpu(s);
    document.getElementById('cpuSpark').innerHTML=spark(h.map(x=>x.cpu),100);
    document.getElementById('mem').innerHTML=renderMem(s);
    document.getElementById('memSpark').innerHTML=spark(h.map(x=>x.memory), s.memory.total);
    document.getElementById('memCard').setAttribute('data-level', level(memP));
    document.getElementById('io').innerHTML=renderIo(s,{netRx:h.map(x=>x.netRx),netTx:h.map(x=>x.netTx),diskRead:h.map(x=>x.diskRead),diskWrite:h.map(x=>x.diskWrite)});
    document.getElementById('stamp').textContent='updated '+new Date(s.ts).toLocaleTimeString();
  }

  window.addEventListener('message', function(e){ const m=e.data; if(m&&m.type==='snapshot'){ render(m.data); } });
  vscode.postMessage({ type:'ready' });
})();
`;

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
  <div class="sub">Reading /proc and /sys on the host this VS Code window runs on. <span id="stamp"></span></div>
  <div class="accels" id="accels"></div>
  <div class="grid">
    <div class="card"><h2>CPU</h2><div id="cpu"></div><div id="cpuSpark"></div></div>
    <div class="card" id="memCard"><h2>Memory</h2><div id="mem"></div><div id="memSpark"></div></div>
    <div class="card"><h2>Network &amp; Disk</h2><div id="io"></div></div>
  </div>
  <script nonce="${n}">${JS}</script>
</body>
</html>`;
}
