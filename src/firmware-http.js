import fs from 'node:fs';

// Explicit allowlist: never resolve arbitrary user-provided paths on disk.
const assets=new Map([
 ['/firmware/',['index.html','text/html; charset=utf-8']],
 ['/firmware/installer-page.js',['installer-page.js','text/javascript; charset=utf-8']],
 ['/firmware/manifest.json',['manifest.json','application/json; charset=utf-8']],
 ['/firmware/manifest-keyboard.json',['manifest-keyboard.json','application/json; charset=utf-8']],
 ['/firmware/manifest-keepalive.json',['manifest-keepalive.json','application/json; charset=utf-8']],
 ...['freepbxselect-keyboard-keepalive.bin','keepalive-bootloader.bin','keepalive-partition-table.bin','freepbxselect_keyboard_keepalive.bin','freepbxselect-keyboard.bin','keyboard-bootloader.bin','keyboard-partition-table.bin','freepbxselect_keyboard.bin','freepbxselect-gamepad.bin','bootloader.bin','partition-table.bin','freepbxselect_gamepad.bin'].map(name=>['/firmware/'+name,[name,'application/octet-stream']])
]);
export function serveFirmware(req,res,pathname,base=new URL('./public/firmware/',import.meta.url)){
 if(req.method!=='GET'&&req.method!=='HEAD')return false;
 if(pathname==='/firmware'){
  res.writeHead(308,{Location:'/firmware/','Cache-Control':'no-store'});res.end();return true;
 }
 // The upstream browser bundle imports sibling hashed JS chunks dynamically.
 // Only flat JavaScript filenames within the dedicated vendor directory are served.
 const vendor=/^\/firmware\/vendor\/([A-Za-z0-9_-]+\.js)$/.exec(pathname);
 const asset=assets.get(pathname)||(vendor?[`vendor/${vendor[1]}`,'text/javascript; charset=utf-8']:null);
 if(!asset)return false;
 let body;
 try{body=fs.readFileSync(new URL(asset[0],base))}
 catch(error){
  console.error('Firmware asset unavailable:',asset[0],error.code);
  res.writeHead(503,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});
  res.end(req.method==='HEAD'?undefined:'Firmware is not bundled in this installation. Use the published Docker image.');return true;
 }
 res.writeHead(200,{'Content-Type':asset[1],'Content-Length':body.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Firmware-Https-Port':String(process.env.FIRMWARE_HTTPS_PORT??3443)});
 res.end(req.method==='HEAD'?undefined:body);return true;
}
