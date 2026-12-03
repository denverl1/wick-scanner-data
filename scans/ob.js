window.__obDoc=null;window.__obProg={fetched:0,failed:0,stage:'fetch'};
// Order-block scanner core. obScan(S, opts) -> rows. S = {TICKER:{D,O,H,L,C,V}} daily bars (2y), adjusted.
function obScan(S,opts){
const o=Object.assign({lookD:120,lookW:104,pivot:3,dispATR:1.5,near:1.0,topN:40,minScore:4,minPrice:10,minDollarVol:2e7},opts||{});
const ETF=new Set('SPY QQQ IWM DIA XLF XLE XLK XLV XLI XLY XLP XLU XLB XLRE SMH XBI ARKK GLD SLV TLT'.split(' '));
const r2=x=>x==null?null:+x.toFixed(2);
const ema=(a,p)=>{const k=2/(p+1),out=[];let v=null;for(const x of a){v=v==null?x:x*k+v*(1-k);out.push(v)}return out};
const atrF=(H,L,C,p=14)=>{const out=Array(C.length).fill(null);let a=null;for(let i=1;i<C.length;i++){const tr=Math.max(H[i]-L[i],Math.abs(H[i]-C[i-1]),Math.abs(L[i]-C[i-1]));a=a==null?tr:i<=p?(a*(i-1)+tr)/i:(a*(p-1)+tr)/p;out[i]=i>=p?a:null}return out};
const wkKey=s=>{const t=new Date(s+'T12:00:00Z'),w=(t.getUTCDay()+6)%7;return new Date(t.getTime()-w*864e5).toISOString().slice(0,10)};
function weekly(d){const W={D:[],O:[],H:[],L:[],C:[],V:[]};let k=null;d.D.forEach((x,i)=>{const kk=wkKey(x);if(kk!==k){k=kk;W.D.push(kk);W.O.push(d.O[i]);W.H.push(d.H[i]);W.L.push(d.L[i]);W.C.push(d.C[i]);W.V.push(d.V[i])}else{const n=W.D.length-1;W.H[n]=Math.max(W.H[n],d.H[i]);W.L[n]=Math.min(W.L[n],d.L[i]);W.C[n]=d.C[i];W.V[n]+=d.V[i]}});return W}
// find order blocks on a bar series. bullish OB = last down candle before a displacement up that breaks the latest confirmed swing high.
function findOB(b,look){const n=b.C.length,A=atrF(b.H,b.L,b.C),P=o.pivot,out=[];
 const isPH=i=>{for(let j=i-P;j<=i+P;j++){if(j<0||j>=n||j===i)continue;if(b.H[j]>=b.H[i])return false}return true};
 const isPL=i=>{for(let j=i-P;j<=i+P;j++){if(j<0||j>=n||j===i)continue;if(b.L[j]<=b.L[i])return false}return true};
 const start=Math.max(30,n-look);
 for(let i=start;i<n-1;i++){if(A[i]==null)continue;
  // last confirmed swing high/low as of bar i (pivot confirmed P bars later, so only pivots <= i-P)
  let sh=null,sl=null;for(let j=i-P;j>=Math.max(0,i-60);j--){if(sh==null&&isPH(j))sh=b.H[j];if(sl==null&&isPL(j))sl=b.L[j];if(sh!=null&&sl!=null)break}
  for(const dir of [1,-1]){
   const opp=dir>0?b.C[i]<b.O[i]:b.C[i]>b.O[i];if(!opp)continue;
   // displacement within next 3 bars
   let ok=false,j2=-1;for(let j=i+1;j<=Math.min(n-1,i+3);j++){const disp=dir>0?b.C[j]-b.L[i]:b.H[i]-b.C[j];const brk=dir>0?(b.C[j]>b.H[i]&&sh!=null&&b.C[j]>sh):(b.C[j]<b.L[i]&&sl!=null&&b.C[j]<sl);if(brk&&disp>=o.dispATR*A[i]){ok=true;j2=j;break}}
   if(!ok)continue;
   // the OB must be the LAST opposite candle before the move: no opposite candle between i and j2
   let last=true;for(let j=i+1;j<j2;j++){if(dir>0?b.C[j]<b.O[j]:b.C[j]>b.O[j]){last=false;break}}if(!last)continue;
   const lo=b.L[i],hi=b.H[i];
   // validity & touches after formation
   let valid=true,touches=0,inTouch=false;for(let j=j2+1;j<n;j++){if(dir>0?b.C[j]<lo:b.C[j]>hi){valid=false;break}const t=dir>0?b.L[j]<=hi:b.H[j]>=lo;if(t&&!inTouch)touches++;inTouch=t}
   if(valid)out.push({dir,i,lo,hi,formed:b.D[i],touches,atr:A[n-1],brokeLevel:dir>0?sh:sl})}}
 return out}
const rows=[];let scanned=0,last='';
for(const t in S){const d=S[t];if(!d||d.C.length<260)continue;scanned++;const n=d.C.length;last=d.D[n-1]>last?d.D[n-1]:last;const c=d.C[n-1];
 const av=d.V.slice(-20).reduce((a,b)=>a+b,0)/20;if(!ETF.has(t)&&(c<o.minPrice||av*c<o.minDollarVol))continue;
 const W=weekly(d);const e200=ema(d.C,200)[n-1],e50=ema(d.C,50)[n-1];const trend=c>e200?(c>e50?'up':'mixed'):(c<e50?'down':'mixed');
 const D_OB=findOB(d,o.lookD).map(x=>({...x,tf:'daily'})),W_OB=findOB(W,o.lookW).map(x=>({...x,tf:'weekly'}));
 const all=[...D_OB,...W_OB];const dA=atrF(d.H,d.L,d.C)[n-1];
 for(const z of all){const atr=dA;if(!atr)continue;
  // status relative to the zone: inside, or approaching within `near` ATR on the correct side
  let status=null,dist=0;
  if(c>=z.lo&&c<=z.hi)status='inside';
  else if(z.dir>0&&c>z.hi&&(c-z.hi)<=o.near*atr){status='approaching';dist=(c-z.hi)}
  else if(z.dir<0&&c<z.lo&&(z.lo-c)<=o.near*atr){status='approaching';dist=(z.lo-c)}
  if(!status)continue;
  // stacked = a zone on the other timeframe, same direction, overlapping this one
  const other=(z.tf==='daily'?W_OB:D_OB).filter(y=>y.dir===z.dir&&y.lo<=z.hi&&y.hi>=z.lo);
  const withTrend=(z.dir>0&&trend==='up')||(z.dir<0&&trend==='down');
  const score=(z.tf==='weekly'?2:1)+(other.length?2:0)+(z.touches===0?1:0)+(withTrend?1:0)+(status==='inside'?0:0);
  const bars=z.tf==='weekly'?W:d;const k=Math.max(0,bars.C.length-60);
  rows.push({ticker:t,side:z.dir>0?'demand':'supply',tf:z.tf,zone_lo:r2(z.lo),zone_hi:r2(z.hi),mid:r2((z.lo+z.hi)/2),formed:z.formed,touches:z.touches,status,
   dist_pct:r2(dist/c*100),dist_atr:r2(dist/atr),zone_pct:r2((z.hi-z.lo)/c*100),trend,with_trend:withTrend,stacked:other.length>0,score,close:r2(c),
   bars:{tf:z.tf,D:bars.D.slice(k),O:bars.O.slice(k).map(r2),H:bars.H.slice(k).map(r2),L:bars.L.slice(k).map(r2),C:bars.C.slice(k).map(r2)}})}}
// keep the best zone per ticker+side (highest score, then nearest)
const best={};for(const r of rows){const k=r.ticker+'|'+r.side;const b=best[k];if(!b||r.score>b.score||(r.score===b.score&&r.dist_atr<b.dist_atr))best[k]=r}
const allNear=Object.values(best).length;const out=Object.values(best).filter(r=>r.score>=o.minScore).sort((a,b)=>b.score-a.score||a.dist_atr-b.dist_atr);out.forEach((r,i)=>{if(i>=o.topN)delete r.bars});
return{date:last,scanned,generatedAt:new Date().toISOString(),strategy:'order blocks v1 (daily+weekly, displacement 1.5 ATR + break of structure)',all_near:allNear,min_score:o.minScore,rows:out}}

(async()=>{try{
const T=(`MMM AOS ABT ABBV ACN ADBE AMD AES AFL A APD ABNB AKAM ALB ARE ALGN ALLE LNT ALL GOOGL GOOG MO AMZN AMCR AEE AEP AXP AIG AMT AWK AMP AME AMGN APH ADI AON APA APO AAPL AMAT APP APTV ACGL ADM ARES ANET AJG AIZ T ATO ADSK ADP AZO AVY AXON BKR BALL BAC BAX BDX BRK-B BBY TECH BIIB BLK BX XYZ BE BNY BA BKNG BSX BMY AVGO BR BRO BF-B BG BXP CHRW CDNS CPT COF CAH CCL CARR CVNA CASY CAT CBOE CBRE CDW COR CNC CNP CF CRL SCHW CHTR CVX CMG CB CHD CIEN CI CINF CTAS CSCO C CFG CLX CME CMS KO CTSH COHR COIN CL CMCSA FIX COP ED STZ CEG COO CPRT GLW CPAY CTVA CSGP COST CRH CRWD CCI CSX CMI CVS DHR DRI DDOG DVA DECK DE DELL DAL DVN DXCM FANG DLR DG DLTR D DPZ DASH DOV DOW DHI DTE DUK DD ETN EBAY ECHO ECL EIX EW ELV EME EMR ETR EOG EQT EFX EQIX ERIE ESS EL EG EVRG P ES EXC EXE EXPE EXPD EXR XOM FFIV FDS FICO FAST FRT FDX FDXF FERG FIS FITB FSLR FE FISV FLEX F FTNT FTV FOXA FOX BEN FCX GRMN IT GE GEHC GEV GEN GNRC GD GIS GM GPC GILD GPN GL GDDY GS HAL HIG HAS HCA DOC HSIC HSY HPE HLT HD HONA HON HRL HST HWM HPQ HUBB HUM HBAN HII IBM IEX IDXX ITW ILMN INCY IR PODD INTC IBKR ICE IFF IP INTU ISRG IVZ INVH IQV IRM JBHT JBL JKHY J JNJ JCI JPM KVUE KDP KEY KEYS KMB KIM KMI KKR KLAC KHC KR LHX LH LRCX LVS LDOS LEN LII LLY LIN LYV LMT L LOW LULU LITE LYB MTB MPC MAR MRSH MLM MRVL MAS MA MKC MCD MCK MDT MRK META MET MTD MGM MCHP MU MSFT MAA MRNA MDLZ MPWR MNST MCO MS MOS MSI MSCI NDAQ NTAP NFLX NEM NWSA NWS NEE NKE NI NDSN NSC NTRS NOC NCLH NRG NUE NVDA NVR NXPI ORLY OXY ODFL OMC ON OKE ORCL OTIS PCAR PKG PLTR PANW PSKY PH PAYX PYPL PNR PEP PFE PCG PM PSX PNW PNC PPG PPL PFG PG PGR PLD PRU PEG PTC PSA PHM PWR QCOM DGX Q RL RJF RDDT RTX O REG REGN RF RSG RMD RVTY HOOD ROK ROL ROP ROST RCL SPGI CRM SNDK SBAC SLB STX SRE NOW SHW SPG SWKS SJM SW SNA SOLV SO LUV SWK SBUX STT STLD STE SYK SMCI SYF SNPS SYY TMUS TROW TTWO TPR TRGP TGT TEL TDY TER TSLA TXN TPL TXT TMO TJX TKO TSCO TT TDG TRV TRMB TFC TYL TSN USB UBER UDR ULTA UNP UAL UPS URI UNH UHS VLO VEEV VTR VLTO VRSN VRSK VZ VRTX VRT VTRS VICI V VST VMRK VMC WRB GWW WAB WMT DIS WBD WM WAT WEC WFC WELL WST WDC WY WSM WMB WTW WDAY WYNN XEL XYL YUM ZBRA ZBH ZTS AA AAL AAON ACI ACM ADC AEIS AFG AGCO AHR AIT ALGM ALK ALLY ALSN ALV AM AMG AMH AMKR AN ANF APG APPF AR ARMK ARW ARWR ASB ASH ATI ATR AVAV AVNT AVT AVTR AXTA AYI BAH BBWI BC BCO BDC BHF BILL BIO BJ BKH BMRN BRKR BROS BRX BSY BTSG BURL BWA BWXT BYD CACI CAR CART CAVA CBSH CBT CCK CDE CDP CELH CFR CG CGNX CHDN CHE CHH CHRD CHWY CLF CLH CMC CNH CNM CNO CNX COKE COLB COLM CPRI CR CRBG CROX CRS CRUS CSL CTRE CUBE CUZ CVLT CW CXT CYTK DAR DBX DCI DINO DKS DLB DOCN DOCS DOCU DT DTM DUOL DY EEFT EGP EHC ELAN ELF ELS ENS ENSG ENTG EPR EQH ESAB ESNT EVR EWBC EXEL EXLS EXP EXPO FAF FBIN FCFS FCN FFIN FHI FHN FIVE FLG FLR FLS FN FNB FND FNF FOUR FR FTI G GAP GATX GBCI GEF GGG GHC GLPI GME GMED GNTX GPK GWRE GXO H HAE HALO HGV HIMS HL HLI HLNE HOG HOMB HQY HR HRB HWC HXL IBOC IDA IDCC IESC INGR IPGP IRT ITT JAZZ JEF JLL KBH KBR KD KEX KNF KNSL KNX KRC KRG KRYS KTOS LAD LAMR LEA LECO LFUS LIVN LNTH LOPE LPX LSCC LSTR M MANH MAT MEDP MIDD MKSI MLI MMS MOG-A MOH MORN MP MSA MSM MTDR MTG MTN MTSI MTZ MUR MUSA MZTI NBIX NEU NFG NJR NLY NNN NOV NOVT NTNX NVST NVT NWE NXST NXT NYT OC OGE OGS OHI OKTA OLED OLLI OLN ONB ONTO OPCH ORA ORI OSK OVV OZK PAG PATH PB PBF PCTY PEGA PEN PFGC PII PINS PK PLNT PNFP POR POST PPC PR PRI PSN PVH QLYS R RBA RBC REXR RGA RGEN RGLD RH RLI RMBS RNR ROIV ROKU RPM RRC RRX RS RYAN RYN SAIA SAIC SAM SANM SARO SBRA SCI SEIC SF SFM SGI SHC SIGI SIRI SITM SLAB SLGN SLM SMG SMTC SN SNX SOLS SON SPXC SR SSB SSD ST STAG STRL STWD SUI SWX SYNA TCBI TEX THC THG THO TKR TLN TNL TOL TOST TREX TRU TTC TTEK TTMI TWLO TXNM TXRH UBSI UFPI UGI ULS UMBF UNM USFD UTHR VAL VC VFC VIAV VICR VLY VMI VNO VNOM VNT VOYA VVV WAL WCC WEX WFRD WH WHR WING WLK WMG WMS WPC WSO WTFC WTRG WTS WWD XPO XRAY YETI ZION ALNY ARM ASML ALAB CCEP CRWV EA FER MELI MSTR NBIS PDD RKLB SHOP TRI MMC FI BK HES SNOW RBLX TTD ZS NET MDB TEAM ENPH CTRA DKNG ETSY W SQ AFRM SOFI RIVN LCID NIO BABA JD SPY QQQ IWM DIA XLF XLE XLK XLV XLI XLY XLP XLU XLB XLRE SMH XBI ARKK GLD SLV TLT`).split(/\s+/).filter(Boolean);if(!T.includes('SPY'))T.push('SPY');
const ETF=new Set('SPY QQQ IWM DIA XLF XLE XLK XLV XLI XLY XLP XLU XLB XLRE SMH XBI ARKK GLD SLV TLT EFA EEM IEF SHY DBC VNQ MDY'.split(' '));
const ny=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hour12:false}).formatToParts(new Date());const g=k=>ny.find(p=>p.type===k).value;
const today=`${g('year')}-${g('month')}-${g('day')}`,hourNY=+g('hour');
async function get(t){for(let a=0;a<2;a++){try{const j=await(await fetch(`/v8/finance/chart/${t}?range=2y&interval=1d&events=div%7Csplit`)).json(),q=j.chart.result[0],u=q.indicators.quote[0],ac=(q.indicators.adjclose||[{}])[0].adjclose,off=q.meta.gmtoffset;
 const d={D:[],O:[],H:[],L:[],C:[],V:[]};q.timestamp.forEach((ts,i)=>{const c=u.close[i];if([u.open[i],u.high[i],u.low[i],c].some(x=>x==null||x<=0))return;const f=ac&&ac[i]?ac[i]/c:1;
 d.D.push(new Date((ts+off)*1e3).toISOString().slice(0,10));d.O.push(u.open[i]*f);d.H.push(u.high[i]*f);d.L.push(u.low[i]*f);d.C.push(c*f);d.V.push(u.volume[i]||0)});
 if(d.D.length&&d.D[d.D.length-1]===today&&hourNY<16){for(const k in d)d[k].pop()}
 return d}catch(e){await new Promise(r=>setTimeout(r,400))}}return null}
const S={};for(let k=0;k<T.length;k+=16){const b=T.slice(k,k+16);const r=await Promise.all(b.map(get));r.forEach((d,i)=>{if(d&&d.C.length>300){S[b[i]]=d;window.__obProg.fetched++}else window.__obProg.failed++})}
window.__obProg.stage='compute';
window.__obDoc=obScan(S);
}catch(e){window.__obDoc={error:String(e)}}})();
'started'
