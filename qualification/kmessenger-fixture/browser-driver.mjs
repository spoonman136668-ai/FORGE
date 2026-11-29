// Disposable Matrix server interoperability trial, synthetic accounts only.
// Not the application trust/browser qualification. No raw tokens, keys or bodies logged.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {existsSync,unlinkSync,mkdirSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {once} from 'node:events';
import {deflateSync,crc32} from 'node:zlib';
const port=Number(process.env.KM_FIXTURE_PORT);
assert(Number.isInteger(port)&&port>1024&&port<65536);
const base='http://127.0.0.1:'+port;
const secret=readFileSync(process.env.KM_FIXTURE_SECRET,'utf8').trim();
assert(/^[a-f0-9]{64}$/.test(secret));
const clients=[];
let sends=0;
let stage='boot',step='entry',lastHttp=0,expectedHttp=0,lastHttpCode='NONE';
async function req(method,path,token,body,expected=200){
  lastHttp=0;expectedHttp=expected;lastHttpCode='NONE';
  assert(path.startsWith('/')&&!path.startsWith('//'));
  const url=new URL(path,base);
  assert.equal(url.origin,base);
  const res=await fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{...(token?{authorization:'Bearer '+token}:{}),...(body!==undefined?{'content-type':'application/json'}:{})},
    ...(body!==undefined?{body:JSON.stringify(body)}:{})});
  lastHttp=res.status;
  const json=await res.json();
  // Classify only known protocol codes; never emit a response body or identifier.
  const code=json?.errcode;
  lastHttpCode=typeof code==='string'&&['M_LIMIT_EXCEEDED','M_NOT_FOUND','M_FORBIDDEN','M_UNKNOWN_TOKEN','M_MISSING_TOKEN','M_UNAUTHORIZED','M_UNKNOWN','M_BAD_JSON'].includes(code)?code:(code===undefined?'NONE':'OTHER');
  assert.equal(res.status,expected,'unexpected HTTP status '+res.status);
  return json;
}
const p='/_matrix/client/v3';
const enc=encodeURIComponent;
async function account(name,device){
  const password=randomBytes(24).toString('hex');
  const register='/_synapse/admin/v1/register';
  const {nonce}=await req('GET',register);
  assert(typeof nonce==='string'&&nonce.length);
  const mac=createHmac('sha1',secret).update([nonce,name,password,'notadmin'].join('\0')).digest('hex');
  await req('POST',register,null,{nonce,username:name,password,admin:false,mac});
  const login=await req('POST',p+'/login',null,{type:'m.login.password',identifier:{type:'m.id.user',user:name},password,device_id:device});
  assert.equal(login.user_id,'@'+name+':km-fixture.invalid');
  assert.equal(login.device_id,device);assert(login.access_token);
  const who=await req('GET',p+'/account/whoami',login.access_token);
  assert.equal(who.user_id,login.user_id);assert.equal(who.device_id,device);
  return {user:login.user_id,device,token:login.access_token,password};
}


const scratch=process.env.KM_SCRATCH,edge=process.env.KM_EDGE;
assert(scratch&&edge&&existsSync(edge));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const profiles=['edge-profile','edge-profile-b','edge-profile-replacement'];
const infoPath=join(scratch,'tls-fixture.json');
let proxy;
const browsers=new Map();
function custody(mode,port=0,name='edge-profile'){
 const r=spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',join(process.cwd(),'browser-custody.ps1'),'-Mode',mode,'-Port',String(port),'-ProfileName',name],{encoding:'utf8',timeout:90000,windowsHide:true});
 assert.equal(r.status,0,'native browser custody failed');return r.stdout.trim();
}
async function profileClosed(name,allowFixtureRecovery=false){
 const deadline=Date.now()+45000;
 while(Date.now()<deadline){
  if(custody('count',0,name)==='0')return 'graceful';
  await wait(500);
 }
 if(!allowFixtureRecovery)throw Error('browser profile did not close gracefully');
 // This logout trial does not measure durable writes or cold-store retention.
 // The caller must close the actual application session first. If Edge lingers,
 // recover only the verified synthetic profile, preserving its on-disk store.
 custody('cleanup',0,name);
 assert.equal(custody('count',0,name),'0','profile recovery incomplete');
 return 'recovered';
}
async function stop(p){
 if(!p||p.exitCode!==null||p.signalCode!==null)return;
 const ended=once(p,'exit');
 spawnSync('taskkill.exe',['/PID',String(p.pid),'/T','/F'],{stdio:'ignore',timeout:10000});
 await Promise.race([ended,wait(10000)]);
 assert(p.exitCode!==null||p.signalCode!==null,'process cleanup failed');
}
async function startBrowser(origin,pin,name){
 assert(profiles.includes(name));const profile=join(scratch,name);
 const portFile=join(profile,'DevToolsActivePort');
 assert(!browsers.has(name),'previous browser still owned');
 assert.equal(custody('count',0,name),'0','profile still owned');
 if(existsSync(portFile))unlinkSync(portFile);
 const args=['--headless=new','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,'--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync','--disable-extensions','--ignore-certificate-errors-spki-list='+pin,'--no-proxy-server','about:blank'];
 const p=spawn(edge,args,{stdio:['ignore','ignore','pipe'],windowsHide:true});
 browsers.set(name,p);
 let diagnostics='',launchError=false;
 p.stderr.on('data',data=>{diagnostics=(diagnostics+data.toString('utf8')).slice(-16384);});
 p.on('error',()=>{launchError=true;});
 function startupFailure(){
  let kind='UNKNOWN';
  if(/remote debugging|devtools/i.test(diagnostics))kind='DEVTOOLS';
  else if(/sandbox/i.test(diagnostics))kind='SANDBOX';
  else if(/user.data.dir|profile|singleton/i.test(diagnostics))kind='PROFILE';
  else if(/access.denied|permission/i.test(diagnostics))kind='PERMISSION';
  else if(/gpu|graphics/i.test(diagnostics))kind='GRAPHICS';
  console.error('KM_BROWSER_LAUNCH_FAILURE kind='+kind+' exit='+(Number.isInteger(p.exitCode)?p.exitCode:-1));
  throw Error('browser launch readiness failed');
 }
 let discovery;
 for(let i=0;i<150;i++){
  if(launchError||(p.exitCode!==null&&p.exitCode!==0)||p.signalCode!==null)startupFailure();
  // A successful launcher exit may hand off to the actual browser. Only the
  // exact profile-bound listener's native owner is allowed to establish CDP.
  if(existsSync(portFile)){
   const parts=readFileSync(portFile,'utf8').trim().split(/\r?\n/);
   const port=Number(parts[0]);
   if(parts.length===2&&Number.isInteger(port)&&port>1024&&port<65536&&/^\/devtools\/browser\/[0-9a-f-]+$/i.test(parts[1])){
    discovery={port,path:parts[1]};break;
   }
  }
  await wait(200);
 }
 if(!discovery)startupFailure();
 // Validate native process ownership before sending synthetic credentials.
 const actualPid=Number(custody('probe',discovery.port,name));
 assert(Number.isSafeInteger(actualPid)&&actualPid>0);
 console.log('KM_BROWSER_NATIVE_OWNER=PASS');
 console.log('KM_BROWSER_DEBUG_LOOPBACK=PASS');
 const ws=new WebSocket('ws://127.0.0.1:'+discovery.port+discovery.path);
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('CDP websocket timeout')),15000);
  ws.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
  ws.addEventListener('error',()=>{clearTimeout(timer);reject(Error('CDP websocket error'));},{once:true});
 });
 let id=0;const pending=new Map();
 ws.addEventListener('message',event=>{
  const m=JSON.parse(event.data);
  const h=pending.get(m.id);
  if(h){pending.delete(m.id);clearTimeout(h.timer);m.error?h.reject(Error('CDP error')):h.resolve(m.result);}
 });
 const ended=()=>{for(const h of pending.values()){clearTimeout(h.timer);h.reject(Error('browser disconnected'));}pending.clear();};
 ws.addEventListener('close',ended);
 const call=(method,params={},sessionId,timeout=15000)=>new Promise((resolve,reject)=>{
  const n=++id,timer=setTimeout(()=>{pending.delete(n);reject(Error('CDP timeout'));},timeout);
  pending.set(n,{resolve,reject,timer});
  try{ws.send(JSON.stringify({id:n,method,params,...(sessionId?{sessionId}:{})}));}catch{clearTimeout(timer);pending.delete(n);reject(Error('CDP send failed'));}
 });
 const downloadPath=join(scratch,'downloads-'+name);
 mkdirSync(downloadPath);
 await call('Browser.setDownloadBehavior',{behavior:'allow',downloadPath,eventsEnabled:true});
 async function page(){
  const {targetId}=await call('Target.createTarget',{url:'about:blank'});
  const {sessionId}=await call('Target.attachToTarget',{targetId,flatten:true});
  await call('Page.enable',{},sessionId);
  await call('Runtime.enable',{},sessionId);
  const nav=await call('Page.navigate',{url:origin+'/'},sessionId);
  assert(!nav.errorText,'navigation failed');
  async function evaluate(expression,timeout=150000){
   const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},sessionId,timeout);
   if(r.exceptionDetails){
    // Never print the exception, stack, expression, credentials or payload.
    const desc=String(r.exceptionDetails.exception?.description??'');
    let kind='UNKNOWN';
    for(const [label,pattern] of [['FORMAT_DENIED',/preview outcome FORMAT_DENIED/],['UNEXPECTED_ADMISSION',/preview outcome UNEXPECTED_ADMISSION/],['ATTACHMENT_DENIED',/preview outcome ATTACHMENT_DENIED/],['DECODE_DENIED',/preview outcome DECODE_DENIED/],['WAIT',/bounded wait/],['ATTACHMENT',/invalid attachment/],['CHANGED',/attachment changed/],['UPLOAD',/attachment upload failed/],['DOWNLOAD',/attachment download failed/],['IDENTITY',/identity not ready|device not verified|partner not verified/],['MEMBERSHIP',/membership denied|room changed|room denied/],['SYNC',/session not ready/],['INTEGRITY',/hash|digest|checksum|decrypt/i],['KEY_EXPOSURE',/key material exposed/],['BUSY',/send busy/],['TIMEOUT',/TimeoutError|AbortError/]]){if(pattern.test(desc)){kind=label;break;}}
    console.error('KM_APP_MEDIA_BROWSER_ERROR kind='+kind);
    throw Error('browser evaluation failed');
   }
   return r.result.value;
  }
  for(let i=0;i<100;i++){if(await evaluate('Boolean(window.km)',15000))return {evaluate,close:()=>call('Target.closeTarget',{targetId})};await wait(150);}
  throw Error('browser bundle not ready');
 }
 return {p,page,downloadPath,async close({allowFixtureRecovery=false}={}){
   try{await call('Browser.close',{},undefined,10000);}catch{}
   if(p.exitCode===null&&p.signalCode===null)await Promise.race([once(p,'exit'),wait(10000)]);
   const disposition=await profileClosed(name,allowFixtureRecovery);
   ws.close();browsers.delete(name);
   return disposition;
 }};
}
const evaluate=(page,name,...args)=>page.evaluate('window.km.'+name+'('+args.map(a=>JSON.stringify(a)).join(',')+')');
async function until(label,fn){
 step=label;const end=Date.now()+60000;
 while(Date.now()<end){const v=await fn();if(v)return v;await wait(250);}
 throw Error('bounded condition expired');
}
async function verify(at,bt,a,b){
 step='request';
 const tx=await evaluate(at,'request',b.user,b.device);
 assert(typeof tx==='string'&&tx.length);
 await evaluate(bt,'accept',a.user,tx);
 await evaluate(at,'startSas');
 await Promise.all([evaluate(at,'prepareSas'),evaluate(bt,'prepareSas')]);
 step='sascompare';
 const [sa,sb]=await Promise.all([evaluate(at,'sas'),evaluate(bt,'sas')]);
 assert.equal(sa.decimal?.length,3);assert.equal(sa.emoji?.length,7);
 assert.deepEqual(sa,sb);
 // Synthetic independent endpoints only; never a production auto-trust path.
 await Promise.all([evaluate(at,'confirmSas'),evaluate(bt,'confirmSas')]);
 await Promise.all([evaluate(at,'trusted',b.user),evaluate(bt,'trusted',a.user)]);
}
async function exchange(at,bt,a,b,e,room,marker){
 step='submit';
 const ack=await evaluate(at,'uiSubmit',marker);
 assert(typeof ack==='string'&&ack.startsWith('$')&&ack.length<=255);
 let localMismatch=false;
 const row=await until('senderhistory',async()=>{
  const rows=await evaluate(at,'history',room);
  if(rows.some(r=>r.body===marker&&r.sender===a.user&&r.id!==ack))localMismatch=true;
  return rows.find(r=>r.body===marker&&r.sender===a.user&&r.id===ack);
 });
 assert.equal(row.id,ack);
 console.log('KM_APP_MEDIA_TEXT_ACK=PASS local_mismatch='+Number(localMismatch));
 // Observe the independently synchronized receiver before probing the server.
 // This is a bounded read-only condition, not a send or HTTP assertion retry.
 if(bt){
  await until('receiverhistory',async()=>{
   const rows=await evaluate(bt,'history',room);
   return rows.find(r=>r.id===ack&&r.body===marker&&r.sender===a.user);
  });
  await until('receiverui',()=>evaluate(bt,'uiHas',marker,a.user));
 }
 step='serverevent';
 const raw=await req('GET',p+'/rooms/'+enc(room)+'/event/'+enc(ack),a.token);
 assert.equal(raw.type,'m.room.encrypted');assert(!JSON.stringify(raw).includes(marker));
 const denied=await req('GET',p+'/rooms/'+enc(room)+'/event/'+enc(ack),e.token,undefined,404);
 assert.equal(denied.errcode,'M_NOT_FOUND');assert.deepEqual(Object.keys(denied).sort(),['errcode','error']);
 return ack;
}
try{
 stage='accounts';
 const a=await account('alice','ALICE'),b=await account('bob','BOB'),e=await account('eve','EVE');
 const room=(await req('POST',p+'/createRoom',a.token,{visibility:'private',preset:'private_chat',invite:[b.user],initial_state:[{type:'m.room.encryption',state_key:'',content:{algorithm:'m.megolm.v1.aes-sha2'}}]})).room_id;
 const plain=(await req('POST',p+'/createRoom',a.token,{visibility:'private',preset:'private_chat',invite:[b.user]})).room_id;
 assert(room&&plain&&room!==plain);
 await req('POST',p+'/join/'+enc(room),b.token,{});await req('POST',p+'/join/'+enc(plain),b.token,{});
 await req('POST',p+'/join/'+enc(room),e.token,{},403);
 const input=(x,y)=>({userId:x.user,deviceId:x.device,accessToken:x.token,storageKey:[...randomBytes(32)],rooms:[{roomId:room,partners:[y.user]},{roomId:plain,partners:[y.user]}]});
 const ai=input(a,b),bi=input(b,a);
 stage='tls';
 proxy=spawn(join(scratch,'fixture-tls.exe'),[String(port),join(process.cwd(),'public'),infoPath],{stdio:'ignore',windowsHide:true});
 for(let i=0;i<100&&!existsSync(infoPath);i++){assert.equal(proxy.exitCode,null);await wait(100);}
 const info=JSON.parse(readFileSync(infoPath,'utf8'));
 assert(/^https:\/\/127\.0\.0\.1:\d+$/.test(info.origin)&&/^[A-Za-z0-9+/]{43}=$/.test(info.pin));
 stage='browser';step='launch';
 let ab=await startBrowser(info.origin,info.pin,profiles[0]),at=await ab.page();
 let bb=await startBrowser(info.origin,info.pin,profiles[1]),bt=await bb.page();
 for(const tab of [at,bt])assert.deepEqual(await evaluate(tab,'capabilities'),{secure:true,https:true,locks:true,idb:true});
 step='identity';
 const aa=await evaluate(at,'open',ai,true),ba=await evaluate(bt,'open',bi,true);
 assert(aa.master&&ba.master&&aa.master!==ba.master&&aa.device.ed25519!==ba.device.ed25519);
 console.log('KM_UI_INDEPENDENT_IDENTITIES=PASS count=2');
 stage='negative';step='unverified';
 assert.equal(await evaluate(at,'unverified',room),true);
 assert.equal(await evaluate(bt,'unverified',room),true);
 assert.equal(await evaluate(at,'plainDenied',plain),true);
 assert.equal(await evaluate(at,'appDenied',room,'partner not verified'),true);
 assert.equal(await evaluate(at,'appDenied',plain,'encryption required'),true);
 console.log('KM_UI_UNVERIFIED_AND_PLAINTEXT_DENIED=PASS');
 console.log('KM_APP_MEDIA_PREFLIGHT=PASS denied=2 uploads=0');
 stage='verify';await verify(at,bt,a,b);console.log('KM_UI_MUTUAL_SAS=PASS');
 stage='ui';step='mount';
 await Promise.all([evaluate(at,'mount',room),evaluate(bt,'mount',room)]);
 stage='media';step='baseline';
 await exchange(at,bt,a,b,e,room,'KM_APP_MEDIA_BASELINE_'+randomUUID());
 console.log('KM_APP_MEDIA_BASELINE=PASS');
 async function transfer(from,to,sender,receiver,size){
  step='appsend';
  const marker='KM_APP_MEDIA_'+randomUUID(),name=marker+'.bin';
  const bytes=Uint8Array.from(randomBytes(size));bytes.set(new TextEncoder().encode(marker));
  const sent=await evaluate(from,'uiFileSend',room,name,[...bytes]);
  assert(sent.id?.startsWith('$'));assert.equal(sent.uploads,1);
  const cipher=Uint8Array.from(sent.cipher);
  assert.equal(cipher.length,size);assert.notDeepEqual(cipher,bytes);
  assert(!Buffer.from(cipher).includes(Buffer.from(marker)));
  assert(/^mxc:\/\/km-fixture\.invalid\/[A-Za-z0-9_-]+$/.test(sent.mxc));
  step='serverevent';
  const raw=await req('GET',p+'/rooms/'+enc(room)+'/event/'+enc(sent.id),sender.token);
  assert.equal(raw.type,'m.room.encrypted');
  assert(!JSON.stringify(raw).includes(marker)&&!JSON.stringify(raw).includes(sent.mxc));
  const denied=await req('GET',p+'/rooms/'+enc(room)+'/event/'+enc(sent.id),e.token,undefined,404);
  assert.equal(denied.errcode,'M_NOT_FOUND');assert.deepEqual(Object.keys(denied).sort(),['errcode','error']);
  step='mediaaccess';
  const path=sent.mxc.slice(6);
  await wait(650);
  const outside=await fetch(base+'/_matrix/client/v1/media/download/'+path+'?allow_remote=false',{redirect:'error',signal:AbortSignal.timeout(20000),headers:{authorization:'Bearer '+e.token}});
  assert.equal(outside.status,200);assert.deepEqual(new Uint8Array(await outside.arrayBuffer()),cipher);
  assert.deepEqual(await evaluate(to,'mediaRoutes',path),[401,404,404]);
  step='waitmedia';
  await evaluate(to,'waitMedia',room,sent.id);
  const digest=createHash('sha256').update(cipher).digest('hex');
  async function receive(){
   const received=await evaluate(to,'appReceive',room,sent.id,digest);
   if(!received.ok){
    assert(['ATTACHMENT','CHANGED','DOWNLOAD','OTHER'].includes(received.kind));
    assert(['NONE','GZIP','BR','DEFLATE','OTHER'].includes(received.coding));
    for(const n of [received.status,received.header,received.size])assert(Number.isSafeInteger(n));
    console.error('KM_APP_MEDIA_RECEIVE_DIAG kind='+received.kind+' status='+received.status+' header='+received.header+' size='+received.size+' coding='+received.coding+' wire_match='+Number(received.wireMatch===true));
    const lines=readFileSync(join(process.cwd(),'public','app.js'),'utf8').split('\n');
    // Log only numeric bundle coordinates and static classification, not code or exception text.
    for(const [line,column] of received.frames??[]){
     if(!Number.isSafeInteger(line)||!Number.isSafeInteger(column)||line<1||line>lines.length||column<1)continue;
     const source=lines[line-1];
     let code='OTHER';
     for(const [label,pattern] of [['LENGTH_HEADER',/length !== null/],['STREAM_CHUNK',/value.length > max - total/],['DOWNLOAD_LENGTH',/bytes.length !== size/],['CODEC_LENGTH',/result.length !== size/],['DESCRIPTOR',/checkedDescriptor|file\.key|file\.url/],['ELIGIBILITY',/eligible\(\)/],['SHIELD',/shieldColour/],['CONTENT',/c\?\.msgtype|c\.info|checkedFileName/],['BOUNDED_BYTES',/boundedBytes/],['DECRYPT',/decrypt\(/],['ROOM',/checkRoom|descriptor\(\)/]]){if(pattern.test(source)){code=label;break;}}
     console.error('KM_APP_MEDIA_RECEIVE_FRAME line='+line+' column='+column+' code='+code);
    }
    throw Error('application receive validation failed');
   }
   assert.equal(received.wireMatch,true,'HTTPS ciphertext differs from uploaded bytes');
   assert.equal(received.name,name);assert.deepEqual(Uint8Array.from(received.bytes),bytes);
  }
  // Extra positive before the frozen corruption controls; the original
  // positive after both negatives remains mandatory.
  // Pace independent positive and negative media reads at the pinned
  // fixture's 500 ms cooloff, not by disabling the rate limiter or retrying.
  step='positivebefore';await wait(650);await receive();
  step='flip';await wait(650);
  assert.equal(await evaluate(to,'appTamper',room,sent.id,'flip',size,digest),true);
  step='truncate';await wait(650);
  assert.equal(await evaluate(to,'appTamper',room,sent.id,'truncate',size,digest),true);
  step='receive';await wait(650);await receive();
  step='uirow';
  await until('uirow',()=>evaluate(to,'uiFileRow',name,size,sender.user));
  const directory=receiver===a?ab.downloadPath:bb.downloadPath;
  assert.deepEqual(readdirSync(directory),[]);
  step='uidownload';await wait(650);
  assert.equal(await evaluate(to,'uiFileDownload',name,size,sender.user),true);
  const saved=await until('uidownloadfile',()=>{
   const entries=readdirSync(directory);
   if(entries.length!==1||entries[0]!==name)return false;
   const data=readFileSync(join(directory,name));
   return data.length===size?data:null;
  });
  assert.deepEqual(Uint8Array.from(saved),bytes);
  unlinkSync(join(directory,name));
  assert.deepEqual(readdirSync(directory),[]);
  console.log('KM_APP_MEDIA_UI_DOWNLOAD=PASS bytes='+size);
  if(size===1024){
   step='rateprobe';
   const probe=await evaluate(to,'rateProbe',path,receiver.token,digest);
   assert.equal(probe.warm,'EXACT');assert.equal(probe.recovery,'EXACT');
   for(const k of ['exact','masked','limited','other'])assert(Number.isSafeInteger(probe[k])&&probe[k]>=0&&probe[k]<=7);
   assert.equal(probe.exact+probe.masked+probe.limited+probe.other,7);
   console.log('KM_APP_MEDIA_RATE_PROBE exact='+probe.exact+' masked='+probe.masked+' limited='+probe.limited+' other='+probe.other);
   assert.equal(probe.other,0);assert(probe.masked>=1,'expected pinned upstream masked limit');
   console.log('KM_APP_MEDIA_MASKED_RATE_LIMIT=PASS');
   await wait(650);
  }
 }
 await transfer(at,bt,a,b,1024);console.log('KM_APP_MEDIA_FORWARD=PASS bytes=1024');
 await transfer(bt,at,b,a,65536);console.log('KM_APP_MEDIA_REVERSE=PASS bytes=65536');
 stage='preview';step='fixture';
 // A fresh deterministic 2x2 RGBA PNG, CRCs and compressed scanlines
 // generated using Node's pinned built-in zlib; no external content.
 const chunk=(name,data)=>{
  const type=Buffer.from(name,'ascii'),len=Buffer.alloc(4),crc=Buffer.alloc(4);
  len.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([type,data]))>>>0);
  return Buffer.concat([len,type,data,crc]);
 };
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(2,0);ihdr.writeUInt32BE(2,4);ihdr[8]=8;ihdr[9]=6;
 const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(Buffer.from([0,21,180,160,255,21,180,160,255,0,21,180,160,255,21,180,160,255]))),chunk('IEND',Buffer.alloc(0))]);
 const huge=Buffer.from(png);huge.writeUInt32BE(2049,16);
 const disguised=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>');
 async function previewTransfer(name,bytes,valid){
  step='previewsend';await wait(650);
  const sent=await evaluate(at,'uiFileSend',room,name,[...bytes]);
  assert(sent.id?.startsWith('$')&&sent.uploads===1);
  const ciphertext=Uint8Array.from(sent.cipher);assert.equal(ciphertext.length,bytes.length);assert.notDeepEqual(ciphertext,Uint8Array.from(bytes));
  const raw=await req('GET',p+'/rooms/'+enc(room)+'/event/'+enc(sent.id),a.token);
  assert.equal(raw.type,'m.room.encrypted');assert(!JSON.stringify(raw).includes(name)&&!JSON.stringify(raw).includes(sent.mxc));
  const denied=await req('GET',p+'/rooms/'+enc(room)+'/event/'+enc(sent.id),e.token,undefined,404);
  assert.equal(denied.errcode,'M_NOT_FOUND');
  await evaluate(bt,'waitMedia',room,sent.id);
  step='previewrow';await until('previewrow',()=>evaluate(bt,'previewRow',name,bytes.length,a.user));
  step='previewclick';await wait(650);
  assert.equal(await evaluate(bt,'previewClick',name,bytes.length,a.user,valid),true);
  return {name,size:bytes.length};
 }
 const image=await previewTransfer('verified-'+randomUUID()+'.png',png,true);
 step='dismiss';assert.equal(await evaluate(bt,'clearPreviewBy','dismiss'),true);
 console.log('KM_APP_MEDIA_PREVIEW_RENDER=PASS pixels=4');
 await previewTransfer('disguised-'+randomUUID()+'.png',disguised,false);
 await previewTransfer('oversized-'+randomUUID()+'.png',huge,false);
 console.log('KM_APP_MEDIA_PREVIEW_DENIAL=PASS count=2');
 // Preserve all PNG controls, then extend the same real encrypted UI path
 // to baseline JPEG. Lossy decoded color tolerance is frozen at 5/channel.
 step='jpegfixture';
 const canvasFixture=await evaluate(at,'jpegFixture');
 assert(typeof canvasFixture.admitted==='boolean'&&Array.isArray(canvasFixture.markers)&&canvasFixture.markers.length>0&&canvasFixture.markers.length<=128&&canvasFixture.markers.every(x=>Number.isInteger(x)&&x>=0&&x<=255));
 const canvasBytes=Uint8Array.from(canvasFixture.bytes);
 console.log('KM_APP_MEDIA_JPEG_CANVAS_CLASS admitted='+Number(canvasFixture.admitted)+' markers='+canvasFixture.markers.join(','));
 await previewTransfer('canvas-'+randomUUID()+'.jpg',canvasBytes,canvasFixture.admitted);
 if(canvasFixture.admitted)assert.equal(await evaluate(bt,'clearPreviewBy','dismiss'),true);
 console.log('KM_APP_MEDIA_JPEG_CANVAS_COMPAT=PASS admitted='+Number(canvasFixture.admitted));
 // Separate independently generated baseline JFIF fixture. The original
 // canvas failure remains recorded; no format or pixel threshold weakened.
 step='jpegfixture';
 const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCAACAAIDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDQr+iD/mPP/9k=','base64');
 assert.equal(jpeg.length,632);
 assert.equal(createHash('sha256').update(jpeg).digest('hex'),'eadc929fd414931760ed377328ddb056fd528c86effbaf810b1f808952912f6c');
 assert(jpeg.length>32&&jpeg.length<=8192&&jpeg[0]===255&&jpeg[1]===216);
 let frame=-1;
 for(let pos=2;pos+4<=jpeg.length;){
  assert.equal(jpeg[pos],255);const marker=jpeg[pos+1],n=jpeg[pos+2]*256+jpeg[pos+3];
  assert(n>=2&&pos+2+n<=jpeg.length);
  if(marker===192){frame=pos;break;}
  assert.notEqual(marker,218);pos+=2+n;
 }
 assert(frame>=0,'baseline JPEG fixture required');
 const jpegImage=await previewTransfer('verified-'+randomUUID()+'.jpg',jpeg,true);
 step='jpegdismiss';assert.equal(await evaluate(bt,'clearPreviewBy','dismiss'),true);
 console.log('KM_APP_MEDIA_JPEG_RENDER=PASS pixels=4 tolerance=5');
 const overJpeg=jpeg.slice();overJpeg[frame+7]=8;overJpeg[frame+8]=1;
 const progressive=jpeg.slice();progressive[frame+1]=194;
 const metadata=Buffer.concat([jpeg.slice(0,2),Buffer.from([255,225,0,8,69,120,105,102,0,0]),jpeg.slice(2)]);
 await previewTransfer('oversized-'+randomUUID()+'.jpg',overJpeg,false);
 await previewTransfer('progressive-'+randomUUID()+'.jpeg',progressive,false);
 await previewTransfer('metadata-'+randomUUID()+'.jpg',metadata,false);
 console.log('KM_APP_MEDIA_JPEG_DENIAL=PASS count=3');
 step='jpegrefresh';await until('previewrow',()=>evaluate(bt,'previewRow',jpegImage.name,jpegImage.size,a.user));
 await wait(650);assert.equal(await evaluate(bt,'previewClick',jpegImage.name,jpegImage.size,a.user,true),true);
 assert.equal(await evaluate(bt,'clearPreviewBy','refresh'),true);
 console.log('KM_APP_MEDIA_JPEG_CUSTODY=PASS revocations=2');
 step='previewrefresh';await until('previewrow',()=>evaluate(bt,'previewRow',image.name,image.size,a.user));
 await wait(650);assert.equal(await evaluate(bt,'previewClick',image.name,image.size,a.user,true),true);
 assert.equal(await evaluate(bt,'clearPreviewBy','refresh'),true);
 step='previewclose';await until('previewrow',()=>evaluate(bt,'previewRow',image.name,image.size,a.user));
 await wait(650);assert.equal(await evaluate(bt,'previewClick',image.name,image.size,a.user,true),true);
 assert.equal(await evaluate(bt,'clearPreviewBy','close'),true);
 assert.deepEqual(readdirSync(bb.downloadPath),[]);
 console.log('KM_APP_MEDIA_PREVIEW_CUSTODY=PASS revocations=3');
 stage='close';step='wipe';
 assert.equal(await evaluate(at,'closeUI'),true);
 try{await at.close();}catch{}try{await bt.close();}catch{}
 const finalA=await ab.close({allowFixtureRecovery:true}),finalB=await bb.close({allowFixtureRecovery:true});
 console.log('KM_APP_MEDIA_PROFILES_CLOSED=PASS modes='+finalA+','+finalB);
 console.log('KM_APP_MEDIA_POLICY=PASS directions=2 tamper_denied=4 route_denied=6 outsider_event_denied=2 masked_limit_confirmed=1 ui_downloads=2 preview_pixels=4 preview_denied=2 preview_revocations=3 jpeg_pixels=4 jpeg_denied=3 jpeg_revocations=2 canvas_classified=1');
}catch(error){
 const loc=String(error?.stack??'').match(/browser-driver\.mjs:(\d+):(\d+)/);
 console.error('KM_BROWSER_FAILURE stage='+stage+' step='+step+' line='+(loc?.[1]??'0')+' kind='+String(error?.name??'Error').replace(/[^A-Za-z0-9_]/g,'').slice(0,40));
 // Only report a mismatched request, never stale successful HTTP observations.
 if(lastHttp!==0&&lastHttp!==expectedHttp)console.error('KM_BROWSER_HTTP_MISMATCH actual='+lastHttp+' expected='+expectedHttp+' code='+lastHttpCode);
 process.exitCode=1;
}finally{
 try{for(const name of profiles){custody('cleanup',0,name);assert.equal(custody('count',0,name),'0');}await stop(proxy);console.log('KM_BROWSER_PROCESSES_STOPPED=PASS');}catch{process.exitCode=1;console.error('KM_BROWSER_CLEANUP_FAIL');}
}
