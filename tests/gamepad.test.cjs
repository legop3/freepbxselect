const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync('src/public/index.html','utf8');
const source=html.slice(html.indexOf('let previousDpad='),html.indexOf('setInterval(pollGamepads'));
test('standard and dedicated controller mapping, release, hold, unrelated controller and diagonal',()=>{
 const actions=[]; let pads=[];
 const ctx=vm.createContext({navigator:{getGamepads:()=>pads},action:k=>actions.push(k)});
 vm.runInContext(source,ctx);
 function press(indices,id='FreePBX Select Gamepad',mapping=''){
  pads=[null,{id,mapping,connected:true,buttons:Array.from({length:16},(_,i)=>({pressed:indices.includes(i)}))}];
  vm.runInContext('pollGamepads()',ctx);
 }
 press([0]);press([0]);press([]);press([1]);press([]);press([2]);press([]);
 press([0,1]);press([]);press([0],'Unrelated');press([]);
 press([14],'Standard','standard');press([]);press([12],'Standard','standard');press([]);press([15],'Standard','standard');
 assert.deepEqual(actions,[1,2,3,1,2,3]);
});
