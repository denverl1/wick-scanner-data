const E='SPY QQQ IWM DIA XLF XLE XLK XLV XLI XLY XLP XLU XLB XLRE SMH XBI GLD TLT ARKK SLV'.split(' ');
const ema=(a,p)=>{const k=2/(p+1),o=[a[0]];for(let i=1;i<a.length;i++)o.push(a[i]*k+o[i-1]*(1-k));return o};
const rsiF=(C,p=14)=>{const o=Array(C.length).fill(50);let g=0,l=0;for(let i=1;i<=p;i++){const d=C[i]-C[i-1];d>0?g+=d:l-=d}g/=p;l/=p;for(let i=p+1;i<C.length;i++){const d=C[i]-C[i-1];g=(g*(p-1)+Math.max(d,0))/p;l=(l*(p-1)+Math.max(-d,0))/p;o[i]=100-100/(1+g/(l||1e-12))}return o};
async function get(t){try{const j=await(await fetch(`/v8/finance/chart/${t}?range=2y&interval=1d`)).json(),q=j.chart.result[0],u=q.indicators.quote[0],m=q.meta,off=m.gmtoffset,d={D:[],O:[],H:[],L:[],C:[]};
 const z=q.timestamp.length-1,day=s=>new Date((s+off)*1e3).toISOString().slice(0,10);
 if(z>=0&&day(q.timestamp[z])===day(m.regularMarketTime)){if(u.close[z]==null)u.close[z]=m.regularMarketPrice;if(u.high[z]==null)u.high[z]=m.regularMarketDayHigh;if(u.low[z]==null)u.low[z]=m.regularMarketDayLow;if(u.open[z]==null)u.open[z]=u.close[z-1]}
 q.timestamp.forEach((ts,i)=>{if([u.open[i],u.high[i],u.low[i],u.close[i]].some(x=>x==null))return;d.D.push(day(ts));d.O.push(u.open[i]);d.H.push(u.high[i]);d.L.push(u.low[i]);d.C.push(u.close[i])});return d}catch(e){return null}}
const r2=x=>+x.toFixed(2);
const rows=[],closed=[];let last='',ok=0;
const data=await Promise.all(E.map(get));
data.forEach((d,k)=>{if(!d||d.C.length<260)return;ok++;const t=E[k],n=d.C.length;last=d.D[n-1]>last?d.D[n-1]:last;
 const R=rsiF(d.C),e12=ema(d.C,12),e26=ema(d.C,26),mac=e12.map((x,i)=>x-e26[i]),sig=ema(mac,9);
 let osStart=-1,osLast=-1,pos=null,status='none',info={};
 for(let i=n-160;i<n;i++){
  if(R[i]<30){if(osLast<0||osLast<i-10)osStart=i;osLast=i}
  if(pos&&pos.e===undefined){pos.e=i;pos.ep=d.O[i];if(pos.ep<=pos.stop){closed.push({ticker:t,entry_date:d.D[i],entry:r2(pos.ep),exit_date:d.D[i],exit:r2(pos.ep),ret_pct:0,days:0,how:'gapped below stop, skipped'});pos=null}}
  if(pos&&pos.exitNext){const x=d.O[i];closed.push({ticker:t,entry_date:d.D[pos.e],entry:r2(pos.ep),exit_date:d.D[i],exit:r2(x),ret_pct:r2((x/pos.ep-1)*100),days:i-pos.e,how:pos.exitNext});pos=null}
  if(pos){const o=d.O[i];if(i>pos.e&&o<=pos.stop||d.L[i]<=pos.stop){const x=i>pos.e&&o<=pos.stop?o:pos.stop;closed.push({ticker:t,entry_date:d.D[pos.e],entry:r2(pos.ep),exit_date:d.D[i],exit:r2(x),ret_pct:r2((x/pos.ep-1)*100),days:i-pos.e,how:'stop hit'});pos=null;continue}
   if(R[i]>=70){if(i===n-1){status='sell';info={reason:'RSI closed at or above 70'}}else pos.exitNext='RSI reached 70'}
   else if(i-pos.e+1>=60){if(i===n-1){status='sell';info={reason:'60-day time limit'}}else pos.exitNext='60-day time limit'}}
  if(!pos&&mac[i-1]<=sig[i-1]&&mac[i]>sig[i]&&osLast>=0&&osLast>=i-10&&R[i]<50){let lo=Infinity;for(let x=osStart;x<=i;x++)lo=Math.min(lo,d.L[x]);
   if(i===n-1){status='buy';info={stop:r2(lo),risk_pct:r2((d.C[i]-lo)/d.C[i]*100)}}else pos={stop:lo}}}
 if(pos&&pos.e!==undefined&&status!=='sell')status='hold';
 if(pos&&pos.e!==undefined){Object.assign(info,{entry_date:d.D[pos.e],entry:r2(pos.ep),stop:r2(pos.stop),days_held:n-1-pos.e,pnl_pct:r2((d.C[n-1]/pos.ep-1)*100)})}
 // setting up: oversold in last 10 days, MACD still below signal
 const setting=status==='none'&&osLast>=n-10&&mac[n-1]<=sig[n-1];
 rows.push({ticker:t,status:setting?'watch':status,...info,rsi:r2(R[n-1]),close:r2(d.C[n-1]),macd_above:mac[n-1]>sig[n-1],oversold_days_ago:osLast>=0?n-1-osLast:null,
  spark:(setting||status!=='none')?{D:d.D.slice(-40),C:d.C.slice(-40).map(r2),R:R.slice(-40).map(r2)}:undefined});
});
const order={buy:0,sell:1,hold:2,watch:3,none:4};
rows.sort((a,b)=>order[a.status]-order[b.status]||a.rsi-b.rsi);
window.__sidDoc={date:last,scanned:ok,generatedAt:new Date().toISOString(),strategy:'sid etf v1 (rsi70 exit)',rows,recent_closed:closed.sort((a,b)=>b.exit_date.localeCompare(a.exit_date)).slice(0,15)};
JSON.stringify(window.__sidDoc)
