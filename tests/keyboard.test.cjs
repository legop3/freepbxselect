const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
test('keyboard contact selection and repeat suppression',()=>{
 const html=fs.readFileSync('src/public/index.html','utf8');
 const source=html.slice(html.indexOf('function keyboardAction('),html.indexOf("document.addEventListener('keydown',keyboardAction)"));
 const actions=[];const ctx=vm.createContext({action:k=>actions.push(k)});
 vm.runInContext(source,ctx);
 for(const [key,expected,extra] of [['a',1],['B',2],['c',3],['ArrowLeft',1],['Enter',2],['ArrowRight',3],[' ',2],['b',null,{repeat:true}],['a',null,{ctrlKey:true}],['x',null]]){
  let prevented=false;const count=actions.length;
  ctx.keyboardAction({key,preventDefault:()=>{prevented=true},...extra});
  assert.equal(prevented,expected!==null);
  assert.deepEqual(actions.slice(count),expected===null?[]:[expected]);
 }
});
test('keyboard manifest references the separate build',()=>{
 const manifest=JSON.parse(fs.readFileSync('firmware/web/manifest-keyboard.json','utf8'));
 assert.deepEqual(manifest.builds[0].parts.map(p=>[p.path,p.offset]),[['keyboard-bootloader.bin',4096],['keyboard-partition-table.bin',32768],['freepbxselect_keyboard.bin',65536]]);
});
