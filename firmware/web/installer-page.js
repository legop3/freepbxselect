const status=document.getElementById('status');
const installer=document.getElementById('installer');
const variant=document.getElementById('firmware-type');
function selectFirmware(){
 const keepalive=variant.value==='keepalive';
 const keyboard=keepalive||variant.value==='keyboard';
 installer.setAttribute('manifest',keepalive?'manifest-keepalive.json':keyboard?'manifest-keyboard.json':'manifest.json');
 document.getElementById('device-name').textContent=keyboard?'FreePBX Select Keyboard':'FreePBX Select Gamepad';
 document.getElementById('firmware-description').textContent=keepalive?'Same keyboard and pairing; deliberately uses extra CPU power for 2 seconds every 5 seconds. No Wi-Fi. Experimental: test with your power bank.':keyboard?'Keyboard: A, B and C; works with the focused FreePBX Select page or accessibility switch setup.':'Gamepad: for browser Gamepad API input.';
 document.getElementById('firmware-download').href=keepalive?'freepbxselect-keyboard-keepalive.bin':keyboard?'freepbxselect-keyboard.bin':'freepbxselect-gamepad.bin';
}
variant.addEventListener('change',selectFirmware);
selectFirmware();
const httpsLink=document.getElementById('https-link');
const httpHelp=document.getElementById('http-help');
if(!window.isSecureContext){
 status.textContent='Chrome cannot access USB serial over this HTTP connection. Open the HTTPS installer.';
 document.getElementById('origin').textContent=location.origin;
 httpHelp.hidden=false;
 try{
  const response=await fetch('./manifest.json',{method:'HEAD',cache:'no-store'});
  const port=Number(response.headers.get('X-Firmware-Https-Port'));
  if(Number.isInteger(port)&&port>0&&port<=65535){
   const url=new URL(location.href);url.protocol='https:';url.port=String(port);
   httpsLink.href=url.href;httpsLink.hidden=false;
   document.getElementById('https-help').hidden=false;
  }else status.textContent='USB serial requires HTTPS or localhost. Use your trusted HTTPS reverse proxy or the local-origin option below.';
 }catch(error){status.textContent='Cannot check the HTTPS installer: '+error.message}
}else if(!('serial' in navigator)){
 status.textContent='This browser does not expose Web Serial. Open this page in desktop Chrome or Chromium and check that serial access is allowed.';
}else{
 try{
  await import('./vendor/install-button.js');
  if(!customElements.get('esp-web-install-button'))throw Error('Flashing component did not register');
  if(installer.hasAttribute('install-unsupported'))throw Error('Web Serial is not supported or allowed');
  installer.hidden=false;
  status.textContent='Ready. Click Connect and flash ESP32, select the USB serial port, then choose Install.';
 }catch(error){
  status.textContent='Failed to load the locally hosted flasher: '+error.message+'. Check that the Docker image is up to date.';
 }
}
