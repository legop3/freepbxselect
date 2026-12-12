import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import http from 'node:http';
import {serveFirmware} from '../src/firmware-http.js';

test('installer and firmware are served by allowlisted paths, with redirect, HEAD and missing asset handling',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'selector-firmware-'));
 const base=pathToFileURL(dir+path.sep);
 fs.mkdirSync(path.join(dir,'vendor'));
 fs.writeFileSync(path.join(dir,'vendor','install-button.js'),'import("./install-dialog-abc.js")');
 fs.writeFileSync(path.join(dir,'vendor','install-dialog-abc.js'),'export const ready=true;');
 fs.writeFileSync(path.join(dir,'index.html'),'<h1>Installer</h1>');
 fs.writeFileSync(path.join(dir,'manifest.json'),'{"builds":[]}');
 fs.writeFileSync(path.join(dir,'manifest-keyboard.json'),'{"name":"Keyboard"}');
 fs.writeFileSync(path.join(dir,'manifest-keepalive.json'),'{"name":"Keepalive"}');
 for(const file of ['freepbxselect-keyboard-keepalive.bin','keepalive-bootloader.bin','keepalive-partition-table.bin','freepbxselect_keyboard_keepalive.bin'])
  fs.writeFileSync(path.join(dir,file),Buffer.from([4,5,6]));
 for(const file of ['freepbxselect-keyboard.bin','keyboard-bootloader.bin','keyboard-partition-table.bin','freepbxselect_keyboard.bin'])
  fs.writeFileSync(path.join(dir,file),Buffer.from([1,2,3]));
 fs.writeFileSync(path.join(dir,'freepbxselect-gamepad.bin'),Buffer.from([0,1,2,255]));
 const server=http.createServer((req,res)=>{
  if(!serveFirmware(req,res,new URL(req.url,'http://localhost').pathname,base)){res.writeHead(404);res.end()}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 try{
  const redirect=await fetch(origin+'/firmware',{redirect:'manual'});
  assert.equal(redirect.status,308);assert.equal(redirect.headers.get('location'),'/firmware/');
  const page=await fetch(origin+'/firmware/');assert.equal(page.status,200);assert.match(await page.text(),/Installer/);
  const entry=await fetch(origin+'/firmware/vendor/install-button.js');assert.equal(entry.status,200);assert.match(entry.headers.get('content-type'),/javascript/);
  const chunk=await fetch(origin+'/firmware/vendor/install-dialog-abc.js');assert.equal(chunk.status,200);assert.match(await chunk.text(),/ready=true/);
  assert.equal((await fetch(origin+'/firmware/vendor/subdir/secret.js')).status,404);
  assert.equal((await fetch(origin+'/firmware/vendor/secret.json')).status,404);
  const manifest=await fetch(origin+'/firmware/manifest.json');assert.deepEqual(await manifest.json(),{builds:[]});
  const keyboardManifest=await fetch(origin+'/firmware/manifest-keyboard.json');
  assert.equal(keyboardManifest.status,200);assert.deepEqual(await keyboardManifest.json(),{name:'Keyboard'});
  for(const file of ['freepbxselect-keyboard.bin','keyboard-bootloader.bin','keyboard-partition-table.bin','freepbxselect_keyboard.bin']){
   const response=await fetch(origin+'/firmware/'+file);
   assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'application/octet-stream');
  }
  const keepaliveManifest=await fetch(origin+'/firmware/manifest-keepalive.json');
  assert.equal(keepaliveManifest.status,200);assert.deepEqual(await keepaliveManifest.json(),{name:'Keepalive'});
  for(const file of ['freepbxselect-keyboard-keepalive.bin','keepalive-bootloader.bin','keepalive-partition-table.bin','freepbxselect_keyboard_keepalive.bin']){
   const response=await fetch(origin+'/firmware/'+file);
   assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'application/octet-stream');
   assert.deepEqual(Buffer.from(await response.arrayBuffer()),Buffer.from([4,5,6]));
  }
  const binary=await fetch(origin+'/firmware/freepbxselect-gamepad.bin');assert.equal(binary.headers.get('content-type'),'application/octet-stream');assert.deepEqual(Buffer.from(await binary.arrayBuffer()),Buffer.from([0,1,2,255]));
  const head=await fetch(origin+'/firmware/freepbxselect-gamepad.bin',{method:'HEAD'});assert.equal(head.headers.get('content-length'),'4');assert.equal(await head.text(),'');
  assert.equal((await fetch(origin+'/firmware/bootloader.bin')).status,503);
  assert.equal((await fetch(origin+'/firmware/not-allowed')).status,404);
  assert.equal((await fetch(origin+'/firmware/manifest.json',{method:'POST'})).status,404);
 }finally{await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true})}
});
