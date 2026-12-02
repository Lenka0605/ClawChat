import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
const source=fs.readFileSync(new URL('../ui/bridge.js',import.meta.url),'utf8');
function load(href,frame=false){const calls=[];const window={__TAURI__:{core:{invoke:(name,arg)=>{calls.push({name,arg});return Promise.resolve()}}}};window.top=frame?{}:window;vm.runInNewContext(source,{window,location:{href,origin:new URL(href).origin,pathname:new URL(href).pathname},fetch:()=>Promise.reject(Error('不应请求文件'))});return{window,calls}}
test('只有聊天首页的顶层窗口有桥接；其他地址和子框架不挂载',()=>{for(const [url,frame] of [['https://example.com',false],['http://127.0.0.1:7317/site/x',false],['http://127.0.0.1:7317/',true]]){const w=load(url,frame).window;assert.equal(w.webkit,undefined);assert.equal(w.__clawchatShell,undefined);}});
test('通知只发固定命令；不执行通知正文里的代码，不开放其他原生功能',()=>{const{window,calls}=load('http://127.0.0.1:7317/');assert.equal(window.__clawchatShell,'tauri');const post=window.webkit.messageHandlers.clawchat.postMessage;post({type:'notify',title:'ClawChat',body:'";throw new Error("x")'});post({type:'run',command:'bad'});assert.equal(calls.length,1);assert.equal(calls[0].name,'native_message');assert.equal(calls[0].arg.message.body,'";throw new Error("x")')});

test('首页的聊天 hash 不影响桥接',()=>assert.ok(load('http://127.0.0.1:7317/#g%3Aabc').window.webkit));
