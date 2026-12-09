import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {serveFirmware} from './firmware-http.js';

export function startFirmwareHttps(env=process.env){
 const port=Number(env.FIRMWARE_HTTPS_PORT??3443);
 if(port===0)return null;
 if(!Number.isInteger(port)||port<1||port>65535){
  console.error('Invalid FIRMWARE_HTTPS_PORT');return null;
 }
 let tls, dir;
 try{
  if(env.FIRMWARE_TLS_CERT||env.FIRMWARE_TLS_KEY){
   if(!env.FIRMWARE_TLS_CERT||!env.FIRMWARE_TLS_KEY)throw Error('Set both FIRMWARE_TLS_CERT and FIRMWARE_TLS_KEY');
   tls={cert:fs.readFileSync(env.FIRMWARE_TLS_CERT),key:fs.readFileSync(env.FIRMWARE_TLS_KEY)};
  }else{
   dir=fs.mkdtempSync(path.join(os.tmpdir(),'freepbxselect-tls-'));
   const cert=path.join(dir,'cert.pem'),key=path.join(dir,'key.pem');
   // Generated per container process, never ship a shared private key.
   execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','365','-subj','/CN=FreePBX Select Firmware','-keyout',key,'-out',cert],{stdio:'ignore',timeout:15000});
   tls={cert:fs.readFileSync(cert),key:fs.readFileSync(key)};
   console.log('Firmware HTTPS uses a locally generated self-signed certificate. A trusted HTTPS proxy avoids certificate warnings.');
  }
  const server=https.createServer(tls,(req,res)=>{
   const url=new URL(req.url,'https://localhost');
   if(req.method==='GET'&&url.pathname==='/'){res.writeHead(302,{Location:'/firmware/'});res.end();return}
   if(serveFirmware(req,res,url.pathname))return;
   res.writeHead(404,{'Content-Type':'text/plain'});res.end('Not found');
  });
  server.on('error',err=>console.error('Firmware HTTPS listener:',err.message));
  server.listen(port,()=>console.log('Firmware HTTPS listening on',port));
  return server;
 }catch(err){console.error('Firmware HTTPS unavailable:',err.message);return null}
 finally{if(dir)fs.rmSync(dir,{recursive:true,force:true})}
}
