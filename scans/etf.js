const E='SPY QQQ IWM DIA XLF XLE XLK XLV XLI XLY XLP XLU XLB XLRE SMH XBI GLD TLT'.split(' ');
const sma=(a,p)=>{const o=Array(a.length).fill(NaN);let s=0;for(let i=0;i<a.length;i++){s+=a[i];if(i>=p)s-=a[i-p];if(i>=p-1)o[i]=s/p}return o};
const rsi=(C,p)=>{const o=Array(C.length).fill(50);let g=0,l=0;for(let i=1;i<=p;i++){const d=C[i]-C[i-1];d>0?g+=d:l-=d}g/=p;l/=p;for(let i=p+1;i<C.length;i++){const d=C[i]-C[i-1];g=(g*(p-1)+Math.max(d,0))/p;l=(l*(p-1)+Math.max(-d,0))/p;o[i]=100-100/(1+g/(l||1e-9))}return o};
async function get(t){try{const j=await(await fetch(`/v8/finance/chart/${t}?range=2y&interval=1d`)).json(),q=j.chart.result[0],u=q.indicators.quote[0],m=q.meta,off=m.gmtoffset,d={D:[],O:[],C:[]};
 const z=q.timestamp.length-1,day=s=>new Date((s+off)*1e3).toISOString().slice(0,10);
 if(z>=0&&day(q.timestamp[z])===day(m.regularMarketTime)){if(u.close[z]==null)u.close[z]=m.regularMarketPrice;if(u.open[z]==null)u.open[z]=u.close[z-1]}
 q.timestamp.forEach((ts,i)=>{if(u.open[i]==null||u.close[i]==null)return;d.D.push(day(ts));d.O.push(u.open[i]);d.C.push(u.close[i])});return d}catch(e){return null}}
const r2f=x=>+x.toFixed(2);
const rows=[],closed=[];let last='',ok=0;
const data=await Promise.all(E.map(get));
data.forEach((d,k)=>{if(!d||d.C.length<260)return;ok++;const t=E[k],n=d.C.length;last=d.D[n-1]>last?d.D[n-1]:last;
 const s200=sma(d.C,200),s5=sma(d.C,5),R=rsi(d.C,2);
 let st=null;
 let status='none',info={};
 for(let i=n-80;i<n;i++){
  if(st&&st.exitAt===i){closed.push({ticker:t,entry_date:d.D[st.e],entry:r2f(st.ep),exit_date:d.D[i],exit:r2f(d.O[i]),ret_pct:r2f((d.O[i]/st.ep-1)*100),days:i-st.e});st=null}
  if(st&&st.e===undefined){st.e=i;st.ep=d.O[i]}
  if(!st){if(d.C[i]>s200[i]&&R[i]<10){if(i===n-1){status='buy'}else st={sig:i}}}
  else if(st.e!==undefined&&i>=st.e&&(d.C[i]>s5[i]||i-st.e>=10)){if(i===n-1){status='sell';info={reason:d.C[i]>s5[i]?'closed above 5-day average':'10-day time limit'}}else st.exitAt=i+1}
 }
 if(st&&st.e!==undefined&&status!=='sell')status='hold';
 if(st&&st.e!==undefined){info.entry_date=d.D[st.e];info.entry=r2f(st.ep);info.days_held=n-1-st.e;info.pnl_pct=r2f((d.C[n-1]/st.ep-1)*100)}
 const near=status==='none'&&d.C[n-1]>s200[n-1]&&R[n-1]<25;
 rows.push({ticker:t,status:near?'watch':status,...info,rsi2:r2f(R[n-1]),close:r2f(d.C[n-1]),sma5:r2f(s5[n-1]),sma200:r2f(s200[n-1]),uptrend:d.C[n-1]>s200[n-1],
  spark:(near||status!=='none')?{D:d.D.slice(-30),C:d.C.slice(-30).map(r2f),S5:s5.slice(-30).map(r2f)}:undefined});
});
const order={buy:0,sell:1,hold:2,watch:3,none:4};
rows.sort((a,b)=>order[a.status]-order[b.status]||a.rsi2-b.rsi2);
const buys=rows.filter(r=>r.status==='buy');buys.forEach((r,i)=>r.rank=i+1);
window.__etfDoc={date:last,scanned:ok,generatedAt:new Date().toISOString(),strategy:'etf rsi2 dip v1',rows,recent_closed:closed.sort((a,b)=>b.exit_date.localeCompare(a.exit_date)).slice(0,15)};
JSON.stringify(window.__etfDoc)
