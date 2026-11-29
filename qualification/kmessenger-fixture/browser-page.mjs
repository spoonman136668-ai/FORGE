// Test-only instrumentation of the unchanged browser session factory.
import {createClient,MatrixEvent} from 'matrix-js-sdk';
import {Attachment,EncryptedAttachment} from '@matrix-org/matrix-sdk-crypto-wasm';
import {createAttachmentCodec,checkedJpegPreview} from './attachment-policy.mjs';
import {OnlySignedDevicesIsolationMode} from 'matrix-js-sdk/lib/crypto-api/index.js';
import {createBrowserSessionFactory} from './client-lifecycle.mjs';
import {VerificationPhase} from 'matrix-js-sdk/lib/crypto-api/verification.js';
import {mountConversation} from './conversation-view.mjs';
import {preparePartnerClient} from './matrix-entry.mjs';
let client,session,request,verifier,verification,view,mediaAudit,tamper;
let uploadCount=0,tamperHits=0,downloadAudit=null,tamperExpected=null;
let textAck=null,textSends=0;
const nativeFetch=fetch.bind(window);
let mediaReads=0;
const revoked=new Set();
const revoke=URL.revokeObjectURL.bind(URL);
URL.revokeObjectURL=url=>{if(revoked.size<32)revoked.add(url);return revoke(url);};
async function observedFetch(input,init){
 const u=new URL(input);
 if(u.origin!==location.origin)throw Error('fixture destination denied');
 if(u.pathname==='/_matrix/media/v3/upload'){
  if(init.method!=='POST'||u.search||init.headers['content-type']!=='application/octet-stream'||!(init.body instanceof Uint8Array))throw Error('unexpected upload');
  uploadCount++;const cipher=[...init.body];
  const response=await nativeFetch(input,init);
  if(response.status===200)mediaAudit={cipher,mxc:(await response.clone().json()).content_uri};
  return response;
 }
 const response=await nativeFetch(input,init);
 if(u.pathname.startsWith('/_matrix/client/v1/media/download/'))mediaReads++;
 if(!tamper&&u.pathname.startsWith('/_matrix/client/v1/media/download/')){
  const length=response.headers.get('content-length'),encoding=response.headers.get('content-encoding');
  const header=length===null?-1:/^\d{1,10}$/.test(length)?Number(length):-2;
  const status=response.status;
  const coding=encoding===null?'NONE':encoding==='gzip'?'GZIP':encoding==='br'?'BR':encoding==='deflate'?'DEFLATE':'OTHER';
  const clone=response.clone();
  // Observe only the bounded synthetic response; never modify the application
  // response or publish its bytes, descriptor, credentials or digest.
  downloadAudit=(async()=>{
   const bytes=new Uint8Array(await clone.arrayBuffer());
   if(bytes.length>65536)throw Error('fixture response bound');
   const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
   return {status,header,coding,size:bytes.length,digest};
  })().catch(()=>({status,header,coding,size:-1,digest:''}));
 }
 if(tamper&&u.pathname.startsWith('/_matrix/client/v1/media/download/')){
  if(response.status!==200)throw Error('missing tamper positive control');
  const bytes=new Uint8Array(await response.arrayBuffer());
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
  if(bytes.length!==tamperExpected?.size||digest!==tamperExpected.digest)throw Error('missing exact tamper positive control');
  tamperHits++;
  if(tamper==='flip'){bytes[0]^=1;return new Response(bytes);}
  if(tamper==='truncate')return new Response(bytes.slice(0,-1));
 }
 return response;
}
const make=()=>createBrowserSessionFactory({
 createClient:opts=>{client=createClient({...opts,verificationMethods:['m.sas.v1']});return client;},
 OnlySignedDevicesIsolationMode,attachmentCodec:createAttachmentCodec({Attachment,EncryptedAttachment}),
 environment:{origin:location.origin,secureContext:isSecureContext,locks:navigator.locks,indexedDB,fetchFn:observedFetch}
});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<300;i++){const r=await fn();if(r)return r;await delay(200);}throw Error('bounded wait');}
function argumentsFor(a){return {...a,storageKey:new Uint8Array(a.storageKey)};}
const open=async(a,bootstrap)=>{
 session=await make()(argumentsFor(a));
 await until(()=>session.state()==='SYNCING');
 const crypto=client.getCrypto();
 if(bootstrap){
  if(await crypto.userHasCrossSigningKeys(a.userId,true))throw Error('existing identity');
  await crypto.bootstrapCrossSigning({authUploadDeviceSigningKeys:makeRequest=>makeRequest().then(()=>undefined)});
 }
 await until(()=>crypto.isCrossSigningReady());
 await until(async()=>{const s=await crypto.getDeviceVerificationStatus(a.userId,a.deviceId);return s?.signedByOwner===true&&s.crossSigningVerified===true&&s.blocked===false;});
 const master=await crypto.getCrossSigningKeyId();
 if(!master)throw Error('missing master');
 const device=await crypto.getOwnDeviceKeys();
 const db=(await indexedDB.databases()).map(x=>x.name).filter(n=>n?.startsWith('k-messenger-v1')).sort();
 if(!db.length)throw Error('missing database');
 return {master,device,db};
};
window.km=Object.freeze({
 capabilities:()=>({secure:isSecureContext,https:location.protocol==='https:',locks:!!navigator.locks,idb:!!indexedDB}),
 open,
 async deny(a,expected){
   try{const s=await preparePartnerClient()(argumentsFor(a));s.close();return false;}
   catch(e){return e?.message===expected;}
 },
 async unverified(room){
  try{await session.sendText(room,'synthetic unverified denial');return false;}catch(e){return e?.message==='partner not verified';}
 },
 async plainDenied(room){
  try{await session.sendText(room,'synthetic plaintext denial');return false;}catch(e){return e?.message==='encryption required';}
 },
 async request(user,device){
  const c=client.getCrypto();await until(async()=>(await c.getUserDeviceInfo([user],true)).get(user)?.has(device));
  request=await c.requestDeviceVerification(user,device);
  if(request.otherUserId!==user)throw Error('peer mismatch');
  return request.transactionId;
 },
 async accept(user,tx){
  request=await until(()=>client.getCrypto().getVerificationRequestsToDeviceInProgress(user).find(r=>r.transactionId===tx&&r.otherUserId===user&&!r.initiatedByMe));
  await request.accept();return true;
 },
 async startSas(){await until(()=>request.phase===VerificationPhase.Ready);verifier=await request.startVerification('m.sas.v1');return true;},
 async prepareSas(){verifier=verifier??await until(()=>request.verifier);verification=verifier.verify();verification.catch(()=>{});return true;},
 async sas(){return (await until(()=>verifier.getShowSasCallbacks())).sas;},
 async confirmSas(){await verifier.getShowSasCallbacks().confirm();await verification;return true;},
 async trusted(user){await until(async()=>{const s=await client.getCrypto().getUserVerificationStatus(user);return s.isCrossSigningVerified()&&!s.needsUserApproval;});return true;},
 async history(room){return session.readTextHistory(room,50);},
 async mount(room){
  // Observe the unchanged application session's send result, not a guessed timeline ID.
  const observedSession={...session,async sendText(...args){textSends++;const response=await session.sendText(...args);textAck=response?.event_id;return response;}};
  view=mountConversation(document.body,{session:observedSession,rooms:[{roomId:room,label:'Synthetic partner'}]});
  const select=document.querySelector('.km-select');select.value=room;select.dispatchEvent(new Event('change'));
  await until(()=>document.querySelector('.km-primary')?.disabled===false);return true;
 },
 async uiSubmit(marker){
  const draft=document.querySelector('.km-draft'),send=document.querySelector('.km-primary');
  if(!draft||send?.disabled)throw Error('UI not ready');
  const before=textSends;textAck=null;
  draft.value=marker;send.click();
  await until(()=>document.querySelector('.km-status')?.textContent==='Submitted to server; delivery not confirmed');
  if(draft.value!=='')throw Error('draft not cleared');
  if(textSends!==before+1||typeof textAck!=='string'||!textAck.startsWith('$')||textAck.length>255)throw Error('single server acknowledgement missing');
  return textAck;
 },
 async uiHas(marker,sender){
  const refresh=[...document.querySelectorAll('.km-actions button')].find(b=>b.textContent==='Refresh');
  if(!refresh||refresh.disabled)return false;
  refresh.click();await until(()=>!refresh.disabled);
  if(document.querySelector('.km-timeline img'))throw Error('unsafe HTML rendering');
  return [...document.querySelectorAll('.km-message')].some(n=>n.querySelector('strong')?.textContent===sender&&n.querySelector('p')?.textContent===marker);
 },
 async closeUI(){
  const close=[...document.querySelectorAll('.km-actions button')].find(b=>b.textContent==='Close session');
  if(!close||close.disabled)throw Error('close unavailable');close.click();
  return session.state()==='CLOSED'&&document.querySelector('.km-draft').value===''&&!document.querySelector('.km-message');
 },
 async openUntrusted(a,room){
  session=await make()(argumentsFor(a));
  await until(()=>session.state()==='SYNCING');
  const c=client.getCrypto();
  await until(()=>client.getRoom(room)?.getMyMembership()==='join');
  await until(async()=>{const d=await c.getUserDeviceInfo([a.userId],true);return d.get(a.userId)?.has(a.deviceId);});
  if(!await c.userHasCrossSigningKeys(a.userId,true)||await c.isCrossSigningReady())throw Error('unexpected replacement trust state');
  const s=await c.getDeviceVerificationStatus(a.userId,a.deviceId);
  if(!s||s.signedByOwner!==false||s.crossSigningVerified!==false)throw Error('replacement was trusted');
  return c.getOwnDeviceKeys();
 },
 async ownUntrusted(room){
  let send=false,read=false;
  try{await session.sendText(room,'synthetic replacement denied');}catch(e){send=e?.message==='identity not ready'||e?.message==='device not verified';}
  try{await session.readTextHistory(room);}catch(e){read=e?.message==='identity not ready'||e?.message==='device not verified';}
  return send&&read;
 },
 async replacementUnsigned(user,device,oldDevice){
  const c=client.getCrypto();
  await until(async()=>{
   const d=(await c.getUserDeviceInfo([user],true)).get(user);
   return d?.has(device)&&!d.has(oldDevice);
  });
  const s=await c.getDeviceVerificationStatus(user,device);
  if(!s||s.signedByOwner!==false||s.crossSigningVerified!==false)throw Error('unexpected replacement trust');
  return true;
 },
 async cannotDecrypt(room,id,marker){
  const raw=await client.fetchRoomEvent(room,id);
  if(raw.type!=='m.room.encrypted')throw Error('expected encrypted event');
  const event=new MatrixEvent({...raw,room_id:room});
  await client.decryptEventIfNeeded(event);
  return event.isDecryptionFailure()===true&&!JSON.stringify(event.getContent()).includes(marker);
 },
 async membershipDenied(room,user){
  await until(()=>client.getRoom(room)?.getMember(user)?.membership==='leave');
  let send=false,read=false;
  try{await session.sendText(room,'synthetic roster denial');}catch(e){send=e?.message==='membership denied';}
  try{await session.readTextHistory(room);}catch(e){read=e?.message==='membership denied';}
  return send&&read;
 },
 async appDenied(room,expected){
  const before=uploadCount;
  try{await session.sendAttachment(room,'denied.bin',new Uint8Array([1]));return false;}
  catch(e){return e?.message===expected&&uploadCount===before;}
 },
 async uiFileSend(room,name,bytes){
  const input=document.querySelector('.km-file'),button=document.querySelector('.km-attach');
  if(!input||!button||input.disabled)throw Error('file UI unavailable');
  const before=uploadCount;
  const transfer=new DataTransfer();
  transfer.items.add(new File([Uint8Array.from(bytes)],name,{type:'application/octet-stream'}));
  input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
  if(button.disabled||uploadCount!==before)throw Error('file selection failed');
  mediaAudit=undefined;button.click();
  await until(()=>document.querySelector('.km-status')?.textContent==='Attachment submitted to server; delivery not confirmed');
  if(input.files.length||!mediaAudit||uploadCount!==before+1)throw Error('file submit outcome');
  const rows=await until(async()=>{const a=await session.readAttachmentHistory(room,50);return a.find(x=>x.name===name&&x.size===bytes.length);});
  const result={id:rows.id,uploads:uploadCount-before,...mediaAudit};mediaAudit=undefined;return result;
 },
 async uiFileRow(name,size,sender){
  const refresh=[...document.querySelectorAll('.km-actions button')].find(b=>b.textContent==='Refresh');
  if(!refresh||refresh.disabled)return false;
  refresh.click();await until(()=>!refresh.disabled);
  const row=[...document.querySelectorAll('.km-message')].find(n=>n.querySelector('strong')?.textContent===sender&&n.querySelector('.km-file-name')?.textContent===name+' ('+size+' bytes)');
  if(document.querySelector('.km-timeline img,.km-timeline video,.km-timeline iframe,.km-timeline a'))throw Error('unexpected inline attachment');
  return !!row?.querySelector('.km-download')&&!row.querySelector('.km-download').disabled;
 },
 async previewRow(name,size,sender){
  const before=mediaReads;
  const ok=await window.km.uiFileRow(name,size,sender);
  const row=[...document.querySelectorAll('.km-message')].find(n=>n.querySelector('strong')?.textContent===sender&&n.querySelector('.km-file-name')?.textContent===name+' ('+size+' bytes)');
  return ok&&!!row?.querySelector('.km-show-preview')&&!row.querySelector('.km-show-preview').disabled&&mediaReads===before&&!document.querySelector('.km-preview img')&&document.querySelector('.km-preview').hidden;
 },
 async jpegFixture(){
  // The browser encoder is used only to generate synthetic test input.
  const canvas=document.createElement('canvas');canvas.width=2;canvas.height=2;
  const ctx=canvas.getContext('2d');ctx.fillStyle='rgb(21,180,160)';ctx.fillRect(0,0,2,2);
  const uri=canvas.toDataURL('image/jpeg',1);
  if(!uri.startsWith('data:image/jpeg;base64,'))throw Error('JPEG fixture encoder unavailable');
  const bytes=Uint8Array.from(atob(uri.slice(23)),c=>c.charCodeAt(0));
  if(bytes.length>8192||bytes[0]!==255||bytes[1]!==216)throw Error('JPEG fixture invalid');
  const markers=[];
  for(let pos=2;pos+4<=bytes.length&&markers.length<128;){
   if(bytes[pos]!==255)break;
   const marker=bytes[pos+1],n=bytes[pos+2]*256+bytes[pos+3];
   if(n<2||pos+2+n>bytes.length)break;
   markers.push(marker);pos+=2+n;if(marker===218)break;
  }
  return {bytes:[...bytes],admitted:!!checkedJpegPreview('fixture.jpg',bytes),markers};
 },
 async previewClick(name,size,sender,valid){
  const row=[...document.querySelectorAll('.km-message')].find(n=>n.querySelector('strong')?.textContent===sender&&n.querySelector('.km-file-name')?.textContent===name+' ('+size+' bytes)');
  const button=row?.querySelector('.km-show-preview'),before=mediaReads;
  if(!button||button.disabled)throw Error('preview UI unavailable');
  button.click();
  const status=valid?'Image preview requested':'Preview unavailable for this file. Download it instead.';
  const terminal=await until(()=>{
   const s=document.querySelector('.km-status')?.textContent;
   return ['Image preview requested','Preview unavailable for this file. Download it instead.','Attachment unavailable or not verified. Refresh before trying again.'].includes(s)?s:null;
  });
  if(terminal!==status){
   const kind=terminal==='Image preview requested'?'UNEXPECTED_ADMISSION':terminal.startsWith('Preview unavailable')?'FORMAT_DENIED':'ATTACHMENT_DENIED';
   throw Error('preview outcome '+kind);
  }
  if(mediaReads!==before+1)throw Error('preview read count');
  if(!valid)return !document.querySelector('.km-preview img')&&document.querySelector('.km-preview').hidden&&!document.querySelector('.km-download').disabled;
  const image=await until(()=>{
   const i=document.querySelector('.km-preview img');if(document.querySelector('.km-preview')?.textContent==='Image could not be decoded.')throw Error('preview outcome DECODE_DENIED');return i?.complete&&i.naturalWidth>0?i:null;
  });
  if(!image.src.startsWith('blob:'+location.origin+'/')||image.alt!==name||image.naturalWidth!==2||image.naturalHeight!==2)throw Error('preview image mismatch');
  const canvas=document.createElement('canvas');canvas.width=2;canvas.height=2;
  const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
  const rgba=ctx.getImageData(0,0,2,2).data;
  const jpeg=/\.(?:jpg|jpeg)$/i.test(name);
  if(rgba.length!==16||!rgba.every((v,i)=>Math.abs(v-[21,180,160,255][i%4])<=(jpeg&&i%4!==3?5:0)))throw Error('preview pixel mismatch');
  return true;
 },
 async clearPreviewBy(action){
  const image=document.querySelector('.km-preview img'),url=image?.src;
  if(!url||revoked.has(url))return false;
  if(action==='dismiss'){
   const button=[...document.querySelectorAll('.km-preview button')].find(b=>b.textContent==='Close preview');
   if(!button)return false;button.click();
  }else if(action==='refresh'){
   const button=[...document.querySelectorAll('.km-actions button')].find(b=>b.textContent==='Refresh');
   if(!button||button.disabled)return false;button.click();await until(()=>!button.disabled);
  }else if(action==='close'){
   if(!await window.km.closeUI())return false;
  }else return false;
  return revoked.has(url)&&!document.querySelector('.km-preview img')&&document.querySelector('.km-preview').hidden;
 },
 async uiFileDownload(name,size,sender){
  const row=[...document.querySelectorAll('.km-message')].find(n=>n.querySelector('strong')?.textContent===sender&&n.querySelector('.km-file-name')?.textContent===name+' ('+size+' bytes)');
  const button=row?.querySelector('.km-download');
  if(!button||button.disabled)throw Error('download UI unavailable');
  button.click();
  await until(()=>document.querySelector('.km-status')?.textContent==='Download requested; check your browser');
  return true;
 },
 async appSend(room,name,bytes){
  const before=uploadCount;mediaAudit=undefined;
  const sent=await session.sendAttachment(room,name,Uint8Array.from(bytes));
  if(!mediaAudit||uploadCount!==before+1)throw Error('upload missing');
  const result={id:sent.event_id,uploads:uploadCount-before,...mediaAudit};mediaAudit=undefined;return result;
 },
 async waitMedia(room,id){
  await until(()=>{
   const e=client.getRoom(room)?.getLiveTimeline().getEvents().find(x=>x.getId()===id);
   return e?.getType()==='m.room.message'&&!e.isDecryptionFailure()&&!e.isBeingDecrypted();
  });return true;
 },
 async mediaRoutes(path){
  // Actual HTTPS fixture gateway. No credentials or remote media fetching.
  const status=async path=>(await nativeFetch(location.origin+path,{redirect:'error',cache:'no-store',credentials:'omit'})).status;
  return [await status('/_matrix/client/v1/media/download/'+path+'?allow_remote=false'),await status('/_matrix/media/v3/download/'+path),await status('/_matrix/client/v1/media/download/other.invalid/fake?allow_remote=false')];
 },
 async appTamper(room,id,mode,size,digest){
  tamper=mode;tamperExpected={size,digest};
  const before=tamperHits;
  try{await session.readAttachment(room,id);return false;}
  catch{return tamperHits===before+1;}
  finally{tamper=undefined;tamperExpected=null;}
 },
 // Bounded test-only saturation probe against the local authenticated
 // media endpoint, never retries or changes the actual session adapter.
 async rateProbe(path,token,expectedDigest){
  if(!/^km-fixture\.invalid\/[A-Za-z0-9_-]{1,128}$/.test(path))throw Error('fixture scope');
  const url=location.origin+'/_matrix/client/v1/media/download/'+path+'?allow_remote=false';
  async function one(){
   const r=await nativeFetch(url,{method:'GET',redirect:'error',cache:'no-store',credentials:'omit',headers:{authorization:'Bearer '+token}});
   const data=new Uint8Array(await r.arrayBuffer());
   if(data.length>65536)throw Error('fixture response bound');
   const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',data))].map(b=>b.toString(16).padStart(2,'0')).join('');
   if(r.status===200&&digest===expectedDigest)return 'EXACT';
   if(!r.headers.get('content-type')?.includes('application/json')||data.length>4096)return 'OTHER';
   let j;try{j=JSON.parse(new TextDecoder().decode(data));}catch{return 'OTHER';}
   const body=j.JSON??j.json??j,code=j.Code??j.code??r.status;
   if(body?.errcode==='M_LIMIT_EXCEEDED'&&code===429&&r.status===200)return 'MASKED_LIMIT';
   if(body?.errcode==='M_LIMIT_EXCEEDED'&&r.status===429)return 'LIMIT';
   return 'OTHER';
  }
  await delay(650);
  const warm=await one();
  if(warm!=='EXACT')throw Error('rate probe warm control failed');
  const burst=await Promise.all(Array.from({length:7},()=>one()));
  await delay(650);
  const recovery=await one();
  return {warm,exact:burst.filter(x=>x==='EXACT').length,masked:burst.filter(x=>x==='MASKED_LIMIT').length,limited:burst.filter(x=>x==='LIMIT').length,other:burst.filter(x=>x==='OTHER').length,recovery};
 },
 async appReceive(room,id,expectedDigest){
  downloadAudit=null;
  try{
   const result=await session.readAttachment(room,id);
   if(Object.keys(result).sort().join(',')!=='bytes,name')throw Error('key material exposed');
   const audit=downloadAudit?await downloadAudit:null;
   return {ok:true,name:result.name,bytes:[...result.bytes],wireMatch:audit?.digest===expectedDigest};
  }catch(error){
   const stack=String(error?.stack??'');
   const frames=[];
   for(const line of stack.split('\n')){
    const loc=line.match(/\/app\.js:(\d+):(\d+)\)?$/);
    if(loc&&frames.length<5)frames.push([Number(loc[1]),Number(loc[2])]);
   }
   const audit=downloadAudit?await downloadAudit:null;
   return {ok:false,kind:error?.message==='invalid attachment'?'ATTACHMENT':error?.message==='attachment changed'?'CHANGED':error?.message==='attachment download failed'?'DOWNLOAD':'OTHER',
    frames,status:audit?.status??0,header:audit?.header??-3,coding:audit?.coding??'NONE',size:audit?.size??-3,wireMatch:audit?.digest===expectedDigest};
  }
 },
 async close(){session.close();return session.state()==='CLOSED';}
});
