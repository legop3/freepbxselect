import {startFirmwareHttps} from './firmware-https.js';
import {serveFirmware} from './firmware-http.js';
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';

const env=process.env;
const port=Number(env.PORT||3000),rtpPort=Number(env.RTP_PORT||40000);
const ariUrl=(env.ARI_URL||'').replace(/\/$/,'');
const app='freepbxselect';
const config=JSON.parse(env.CONTACTS_JSON || fs.readFileSync('/app/config.json','utf8'));
if(!config.contacts?.length)throw Error('config.json needs contacts');
if(!ariUrl||!env.ARI_USER||!env.ARI_PASSWORD||!env.RTP_HOST)throw Error('Set ARI_URL, ARI_USER, ARI_PASSWORD, and RTP_HOST');
for(const c of config.contacts)if(!c.name||!/^[0-9*#+-]+$/.test(c.extension))throw Error('Invalid contact');
if(!/^[a-zA-Z0-9_-]+$/.test(config.dialContext||'from-internal'))throw Error('Invalid dialContext');
const basic=Buffer.from(env.ARI_USER+':'+env.ARI_PASSWORD).toString('base64');
let index=0,phase='idle',intercom=null,contactChannel=null,mediaChannel=null,bridge=null,session=0,remote=null;
let audioJob=null,audioToken=0,ws=null,ready=false,incoming=null,reconnectTimer=null;
let lastButton=null,buttonPress=0,activeCall=null,shuttingDown=false;
const clients=new Set();const rtp=dgram.createSocket('udp4');let seq=0,timestamp=0,ssrc=Math.floor(Math.random()*0xffffffff);
// The selected contact is kept independently of the caller actually on the phone.
function state(){
 const buttons=phase==='connected'?['END','END','END']:
  phase==='preparing-call'||phase==='dialing'?['CANCEL','CANCEL','CANCEL']:
  phase==='incoming'?['','','']:['←','CALL','→'];
 return {
  name:activeCall?.name||config.contacts[index].name,
  selectedContact:config.contacts[index].name,
  call:activeCall, index, phase, connected:ready,
  contacts:config.contacts.length, buttons, lastButton, buttonPress
 };
}
// Use the caller ID on the actual incoming ARI channel, not the selected contact.
function incomingIdentity(channel){
 const caller=channel?.caller||{};
 const number=String(caller.number||'').trim();
 const suppliedName=String(caller.name||'').trim();
 const known=config.contacts.find(contact=>contact.extension===number);
 const validName=suppliedName&&!/^(unknown|anonymous|unavailable|restricted)$/i.test(suppliedName);
 return {direction:'incoming',name:known?.name||(validName?suppliedName:number||'Unknown caller'),number};
}
function notify(){const data='data: '+JSON.stringify(state())+'\n\n';for(const res of clients)res.write(data)}
function setPhase(p){phase=p;notify()}
async function ari(method,path,body){const res=await fetch(ariUrl+path,{method,headers:{Authorization:'Basic '+basic,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});if(!res.ok)throw Error('ARI '+method+' '+path+' '+res.status+' '+(await res.text()).slice(0,200));const raw=await res.text();return raw?JSON.parse(raw):null}
const q=x=>encodeURIComponent(x);
// Synthesize phrases once. Cached G.711 audio makes contact navigation immediate
// and prevents slow Piper model startup from delaying every button press.
const ttsLengthScale=Number(env.TTS_LENGTH_SCALE||'1.4');
if(!Number.isFinite(ttsLengthScale)||ttsLengthScale<=0)throw Error('Invalid TTS_LENGTH_SCALE');
const speechCache=new Map();
let speechQueue=Promise.resolve();
// One continuous RTP clock, independent of speech and call state.
let playToken=0,playResolve=null,currentAudio=null,currentOffset=0,ringback=false,ringStep=0;
function stopAudio(){
 playToken++;currentAudio=null;currentOffset=0;ringback=false;ringStep=0;
 if(playResolve){const done=playResolve;playResolve=null;done()}
}
function synthesizeNow(text){
 return new Promise((resolve,reject)=>{
  const synth=spawn('/opt/piper/bin/piper',['--model',env.PIPER_MODEL||'/opt/voices/en_US-amy-medium.onnx','--length-scale',String(ttsLengthScale),'--output-raw'],{stdio:['pipe','pipe','pipe']});
  const ff=spawn('ffmpeg',['-hide_banner','-loglevel','error','-f','s16le','-ar',env.PIPER_SAMPLE_RATE||'22050','-ac','1','-i','pipe:0','-f','mulaw','-ar','8000','-ac','1','pipe:1'],{stdio:['pipe','pipe','pipe']});
  const data=[];let completed=false;let stderr='';
  const timer=setTimeout(()=>finish(new Error('Speech synthesis timed out')),30000);
  function finish(err,buffer){if(completed)return;completed=true;clearTimeout(timer);if(err){synth.kill();ff.kill();reject(err)}else resolve(buffer)}
  synth.on('error',e=>finish(e));ff.on('error',e=>finish(e));
  synth.stderr.on('data',x=>{stderr+=x.toString().slice(0,1000)});
  ff.stderr.on('data',x=>{stderr+=x.toString().slice(0,1000)});
  synth.stdout.pipe(ff.stdin);
  synth.stdin.end(text+'\n');
  ff.stdout.on('data',x=>data.push(x));
  ff.on('close',code=>{if(code!==0)return finish(new Error('Piper/FFmpeg failed: '+stderr));const output=Buffer.concat(data);if(!output.length)return finish(new Error('Piper generated empty audio'));finish(null,output)});
 });
}
function synthesize(text){
 if(speechCache.has(text))return speechCache.get(text);
 // A single FIFO queue prevents requests during startup from competing with
 // the complete preload. Every startup phrase gets its promise immediately.
 const promise=speechQueue.then(()=>synthesizeNow(text));
 speechQueue=promise.catch(()=>{});
 speechCache.set(text,promise);
 promise.catch(e=>{if(speechCache.get(text)===promise)speechCache.delete(text);console.error('TTS:',text,e.message)});
 return promise;
}
async function preloadSpeech(){
 // Warm the speech cache in the background; never delay the intercom call.
 // Serial synthesis avoids launching many Piper processes at once.
 const phrases=[...config.contacts.map(x=>x.name),...config.contacts.map(x=>'Calling '+x.name+', press again to cancel.'),'3','2','1','Call ended','Cancelled','Call failed','Incoming call'];
 // Enqueue ALL speech immediately, without waiting for an individual phrase.
 // Menu requests share these exact promises; none start a second Piper process.
 const jobs=[...new Set(phrases)].map(phrase=>synthesize(phrase));
 const results=await Promise.allSettled(jobs);
 const failures=results.filter(result=>result.status==='rejected').length;
 console.log('Startup TTS preload complete:',jobs.length-failures,'ready,',failures,'failed');
}
// Synthesis runs in the background; failures are logged but don't block the phone.
void preloadSpeech().catch(e=>console.error('TTS preloading failed:',e));
function sendPacket(audio,offset){
 if(!remote)return;
 const packet=Buffer.alloc(172,0xff);packet[0]=0x80;packet[1]=0;
 packet.writeUInt16BE(seq++&65535,2);packet.writeUInt32BE(timestamp>>>0,4);
 packet.writeUInt32BE(ssrc>>>0,8);timestamp=(timestamp+160)>>>0;
 if(offset>=0)audio.copy(packet,12,offset,Math.min(offset+160,audio.length));
 rtp.send(packet,remote.port,remote.address);
}
// Standard G.711 mu-law conversion for the locally generated ringback tone.
function ulaw(sample){
 let pcm=Math.max(-32635,Math.min(32635,Math.round(sample)));
 const sign=pcm<0?0x80:0;
 pcm=Math.abs(pcm)+132;
 let exponent=7;
 for(let mask=0x4000;exponent>0&&!(pcm&mask);mask>>=1)exponent--;
 return (~(sign|(exponent<<4)|((pcm>>(exponent+3))&15)))&255;
}
// A phase-continuous, 20ms ringback frame (440 + 480 Hz).
const ringFrames=Array.from({length:100},(_,frame)=>{
 const pcm=Buffer.alloc(160);
 for(let i=0;i<160;i++){
  const t=(frame*160+i)/8000;
  pcm[i]=ulaw(2600*(Math.sin(2*Math.PI*440*t)+Math.sin(2*Math.PI*480*t)));
 }
 return pcm;
});
const silence=Buffer.alloc(160,0xff);
let nextRtpAt=Date.now()+20;
function rtpTick(){
 // The RTP stream never stops while the external-media channel is alive.
 // This keeps the phone jitter buffer warm, with no arbitrary speech padding.
 if(remote&&mediaChannel){
  let audio=silence,offset=0;
  if(currentAudio){
   audio=currentAudio;offset=currentOffset;currentOffset+=160;
   if(currentOffset>=currentAudio.length){
    currentAudio=null;currentOffset=0;
    if(playResolve){const done=playResolve;playResolve=null;done()}
   }
  }else if(ringback&&phase==='dialing'){
   if((ringStep%300)<100)audio=ringFrames[ringStep%300];
   ringStep++;
  }
  sendPacket(audio,offset);
 }
 nextRtpAt+=20;
 // Never flood the network to catch up if the JS event loop was stalled.
 if(nextRtpAt<Date.now())nextRtpAt=Date.now()+20;
 setTimeout(rtpTick,Math.max(1,nextRtpAt-Date.now()));
}
setTimeout(rtpTick,20);
async function say(text){
 stopAudio();
 const token=playToken;
 try{
  const audio=await synthesize(text);
  if(token!==playToken)return;
  return await new Promise(resolve=>{
   if(token!==playToken){resolve();return}
   playResolve=resolve;currentAudio=audio;currentOffset=0;
  });
 }catch(e){console.error('Cannot announce',text,e.message)}
}
function startRingback(stamp){
 if(stamp!==session||phase!=='dialing')return;
 stopAudio();ringback=true;ringStep=0;
}
function scheduleReconnect(){if(shuttingDown)return;if(reconnectTimer)clearTimeout(reconnectTimer);reconnectTimer=setTimeout(()=>{reconnectTimer=null;if(!shuttingDown&&ready&&phase==='idle')begin().catch(console.error)},2000)}
function clearSession(){stopAudio();remote=null;intercom=null;contactChannel=null;mediaChannel=null;bridge=null;incoming=null;activeCall=null;session++;setPhase('idle')}
async function hang(){const ids=[contactChannel,incoming,intercom,mediaChannel].filter(Boolean);const b=bridge;clearSession();await Promise.allSettled([...ids.map(id=>ari('DELETE','/channels/'+q(id))),...(b?[ari('DELETE','/bridges/'+q(b))]:[])])}
async function begin(){
 if(shuttingDown||phase!=='idle'||!ready)return;
 const stamp=++session,endpoint=env.INTERCOM_ENDPOINT||'PJSIP/777';
 setPhase('calling-intercom');
 try{
  const id=randomUUID();intercom=id;
  console.log('Originating intercom:',endpoint,'channel:',id);
  await ari('POST','/channels?'+new URLSearchParams({endpoint,app,appArgs:'intercom',channelId:id,timeout:'15',callerId:env.INTERCOM_CALLER_ID||'FreePBX Select <7000>'}),{variables:{'PJSIP_HEADER(add,Call-Info)':'<sip:freepbxselect@localhost>;answer-after=0','PJSIP_HEADER(add,Alert-Info)':'<http://www.notused.com>;info=alert-autoanswer'}});
  if(stamp!==session)return;
 }catch(e){console.error('Intercom originate failed for',endpoint,e);if(stamp===session){await hang();scheduleReconnect()}}
}
// Raise speech received FROM the remote party before Asterisk mixes it.
// This leaves Piper's separate RTP audio channel at its original volume.
const callRxGain=Number(env.CALL_RX_GAIN??'3');
if(!Number.isInteger(callRxGain)||callRxGain<0||callRxGain>20)throw Error('Invalid CALL_RX_GAIN');
async function boostCaller(id){
 if(!callRxGain)return;
 try{
  await ari('POST','/channels/'+q(id)+'/variable?'+new URLSearchParams({variable:'VOLUME(RX)',value:String(callRxGain)}));
 }catch(e){console.error('Could not apply call RX gain:',e.message)}
}
async function enterMenu(){if(phase!=='calling-intercom'||!intercom)return;const stamp=session;
 try{bridge=randomUUID();await ari('POST','/bridges/'+q(bridge)+'?type=mixing');await ari('POST','/bridges/'+q(bridge)+'/addChannel?channel='+q(intercom));
 mediaChannel=randomUUID();await ari('POST','/channels/externalMedia?'+new URLSearchParams({app,external_host:env.RTP_HOST+':'+rtpPort,format:'ulaw',channelId:mediaChannel,encapsulation:'rtp',transport:'udp',direction:'both'}));
 if(stamp!==session)return;await ari('POST','/bridges/'+q(bridge)+'/addChannel?channel='+q(mediaChannel));setPhase('menu');say(config.contacts[index].name)
 }catch(e){console.error('Menu setup failed',e);if(stamp===session){await hang();scheduleReconnect()}}}
async function returnToMenu(feedback=''){
 if(!bridge||!mediaChannel||!intercom)return;
 const old=contactChannel;contactChannel=null;incoming=null;activeCall=null;stopAudio();
 if(old)await ari('DELETE','/channels/'+q(old)).catch(()=>{});
 // The external media channel remains bridged throughout conversations.
 setPhase('menu');say(feedback||config.contacts[index].name);
}
async function choose(){
 if(phase==='idle')return begin();
 if(phase==='menu'){
  stopAudio();
  const stamp=session,selected=config.contacts[index];
  activeCall={direction:'outgoing',name:selected.name,number:selected.extension};
  setPhase('preparing-call');
  // Keep Select responsive while preserving the spoken warning and countdown.
  void (async()=>{
   const active=()=>stamp===session&&phase==='preparing-call';
   await say('Calling '+selected.name+', press again to cancel.');
   if(!active())return;
   for(const number of ['3','2','1']){
    const started=Date.now();
    await say(number);
    if(!active())return;
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,1000-(Date.now()-started))));
    if(!active())return;
   }
   if(!active())return;
   setPhase('dialing');
   const id=randomUUID();contactChannel=id;
   try{
    await ari('POST','/channels?'+new URLSearchParams({endpoint:'Local/'+selected.extension+'@'+(config.dialContext||'from-internal'),app,appArgs:'destination',channelId:id,timeout:'45',callerId:env.CONTACT_CALLER_ID||'FreePBX Select <7000>'}));
    if(stamp!==session||contactChannel!==id)
     await ari('DELETE','/channels/'+q(id)).catch(()=>{});
    else if(phase==='dialing')startRingback(stamp);
   }catch(e){
    console.error('Dial failed',e);
    if(stamp===session&&phase==='dialing')await returnToMenu('Call failed');
   }
  })().catch(e=>console.error('Pre-call sequence failed',e));
  return;
 }
 if(phase==='preparing-call'){
  stopAudio();activeCall=null;
  setPhase('menu');
  void say('Cancelled');
  return;
 }
 if(phase==='dialing'||phase==='connected'){
  const wasDialing=phase==='dialing';
  const id=incoming||contactChannel;
  // Clear visible call state before hanging up: ARI events can arrive mid-request.
  incoming=null;contactChannel=null;activeCall=null;stopAudio();
  setPhase('menu');
  if(id)await ari('DELETE','/channels/'+q(id)).catch(console.error);
  await returnToMenu(wasDialing?'Cancelled':'Call ended');return;
 }
}
async function navigation(direction){
 // Every physical/API button hangs up an established call.
 if(phase==='connected'||phase==='preparing-call'||phase==='dialing'){await choose();return}
 // Selection belongs to the controller, not the SIP call. Never freeze the UI
 // because an endpoint is ringing, busy, unavailable, or reconnecting.
 if(phase==='preparing-call'||phase==='dialing'||phase==='connected'||phase==='incoming')return;
 index=(index+direction+config.contacts.length)%config.contacts.length;
 notify();
 if(phase==='menu')say(config.contacts[index].name);
}
async function handleIncoming(id,channel){
 if(!bridge||!intercom||!mediaChannel||incoming||phase==='connected'||phase==='dialing'||phase==='preparing-call'){
  // Return to the dialplan fallback instead of leaving the caller stuck.
  await ari('POST','/channels/'+q(id)+'/continue?context=freepbxselect-fallback&extension=s&priority=1').catch(console.error);
  return;
 }
 incoming=id;activeCall=incomingIdentity(channel);stopAudio();setPhase('incoming');
 const stamp=session;
 try{
  // Announce to the intercom BEFORE answering or bridging the caller.
  // The existing RTP media channel is already bridged to the intercom.
  await say('Incoming call');
  if(stamp!==session||incoming!==id||phase!=='incoming')return;
  await ari('POST','/channels/'+q(id)+'/answer');
  if(stamp!==session||incoming!==id||phase!=='incoming')return;
  await boostCaller(id);
  await ari('POST','/bridges/'+q(bridge)+'/addChannel?channel='+q(id));
  setPhase('connected');
 }catch(e){
  console.error('Incoming bridge failed',e);incoming=null;
  await ari('POST','/channels/'+q(id)+'/continue?context=freepbxselect-fallback&extension=s&priority=1').catch(console.error);
  await returnToMenu();
 }
}
async function onEvent(ev){
 const id=ev.channel?.id;
 if(id===intercom&&(ev.type==='ChannelStateChange'||ev.type==='ChannelDestroyed'||ev.type==='StasisStart'||ev.type==='StasisEnd'))
  console.log('Intercom event:',ev.type,'state:',ev.channel?.state,'cause:',ev.cause,'cause_txt:',ev.cause_txt,'channel:',id);
 if(ev.type==='StasisStart'){
  if(ev.args?.[0]==='incoming'){await handleIncoming(id,ev.channel);return}
  if(id===intercom){await enterMenu();return}
  if(id===contactChannel&&bridge&&phase==='dialing'){
   await boostCaller(id);
   await ari('POST','/bridges/'+q(bridge)+'/addChannel?channel='+q(id));
   stopAudio();setPhase('connected');
  }
 }else if(ev.type==='ChannelCallerId'&&id===incoming&&activeCall?.direction==='incoming'){
  activeCall=incomingIdentity(ev.channel);notify();
 }else if(ev.type==='StasisEnd'||ev.type==='ChannelDestroyed'){
  if(id===intercom){await hang();scheduleReconnect()}
  else if(id===incoming){incoming=null;await returnToMenu('Call ended')}
  else if(id===contactChannel){contactChannel=null;if(phase==='connected'||phase==='dialing')await returnToMenu(phase==='dialing'?'Cancelled':'Call ended')}
  else if(id===mediaChannel&&phase!=='idle'){await hang();scheduleReconnect()}
 }
}
// Only reclaim previous FreePBX Select control legs on this configured endpoint.
// Never hang up unrelated calls to the extension.
async function recoverControlCall(){
 const endpoint=env.INTERCOM_ENDPOINT||'PJSIP/777';
 const identity=env.INTERCOM_CALLER_ID||'FreePBX Select <7000>';
 const callerNumber=identity.match(/<([^<>]+)>/)?.[1]||'';
 const callerName=identity.replace(/\s*<[^<>]+>\s*$/,'').trim();
 if(!endpoint.startsWith('PJSIP/')||!callerNumber)return;
 const channels=await ari('GET','/channels');
 for(const channel of channels){
  if(!channel.name?.startsWith(endpoint+'-'))continue;
  if(channel.caller?.number!==callerNumber||channel.caller?.name!==callerName)continue;
  console.log('Clearing previous FreePBX Select control call:',channel.id);
  await ari('DELETE','/channels/'+q(channel.id)).catch(e=>console.error('Stale control call cleanup:',e.message));
 }
}
async function shutdown(){
 if(shuttingDown)return;
 shuttingDown=true;
 if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null}
 console.log('Stopping FreePBX Select: releasing active Asterisk channels');
 try{await hang()}catch(e){console.error('Shutdown hangup:',e)}
 try{ws?.close()}catch{}
 firmwareHttps?.close();
 server.close();
 rtp.close();
}
process.on('SIGTERM',()=>{void shutdown()});
process.on('SIGINT',()=>{void shutdown()});
function connect(){const u=new URL(ariUrl);u.protocol=u.protocol==='https:'?'wss:':'ws:';u.pathname=u.pathname.replace(/\/$/,'')+'/events';u.search=new URLSearchParams({app,api_key:env.ARI_USER+':'+env.ARI_PASSWORD}).toString();ws=new WebSocket(u);ws.on('open',()=>{ready=true;notify();if(phase==='idle'&&!shuttingDown){void recoverControlCall().catch(e=>console.error('Control call recovery:',e.message)).finally(()=>{if(!shuttingDown&&ready)scheduleReconnect()})}});ws.on('message',raw=>{try{onEvent(JSON.parse(raw.toString())).catch(console.error)}catch(e){console.error(e)}});ws.on('close',()=>{ready=false;notify();if(shuttingDown)return;if(phase!=='idle')hang().catch(console.error);setTimeout(connect,3000)});ws.on('error',e=>console.error('ARI websocket',e.message))}
rtp.on('message',(_,rinfo)=>{if(mediaChannel&&!remote)remote={address:rinfo.address,port:rinfo.port}});rtp.bind(rtpPort);
const html=fs.readFileSync(new URL('./public/index.html',import.meta.url));
let queue=Promise.resolve();
const server=http.createServer((req,res)=>{const url=new URL(req.url,'http://localhost');const send=(code,obj)=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(obj))};
 if(serveFirmware(req,res,url.pathname))return;
 if(req.method==='GET'&&url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return}
 if(url.pathname==='/health'){send(200,{ok:true,ari:ready});return}
 if(req.method==='GET'&&url.pathname==='/api/state'){send(200,state());return}
 if(req.method==='GET'&&url.pathname==='/api/events'){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});res.write('data: '+JSON.stringify(state())+'\n\n');clients.add(res);req.on('close',()=>clients.delete(res));return}
 if(req.method==='POST'&&['/api/1','/api/2','/api/3'].includes(url.pathname)){const button=Number(url.pathname.slice(5));lastButton=button;buttonPress++;notify();queue=queue.catch(console.error).then(()=>button===1?navigation(-1):button===3?navigation(1):choose());queue.then(()=>send(200,state()),e=>{console.error(e);send(500,{error:'Operation failed'})});return}
 send(404,{error:'Not found'});
});
const firmwareHttps=startFirmwareHttps();
server.listen(port,()=>console.log('FreePBX Select listening on',port));connect();
