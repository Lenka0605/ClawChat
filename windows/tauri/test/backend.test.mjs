import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBackend, samePath, validateRoot } from '../runtime/backend.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const fixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-tauri-'));
  fs.mkdirSync(path.join(root, 'lib')); fs.mkdirSync(path.join(root, 'windows'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'clawchat', type: 'module' }));
  fs.copyFileSync(path.join(repo, 'windows/restart.js'), path.join(root, 'windows/restart.js'));
  fs.copyFileSync(path.join(repo, 'lib/processes.js'), path.join(root, 'lib/processes.js'));
  fs.writeFileSync(path.join(root, 'lib/i18n.js'), 'export const tr=(s,v={})=>s.replace(/\\{(\\w+)\\}/g,(_,k)=>v[k]??k);');
  fs.writeFileSync(path.join(root, 'server.js'), `import http from 'node:http';import fs from 'node:fs';import path from 'node:path';
const streams=new Set();const server=http.createServer((req,res)=>{
if(req.url==='/api/events'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: {"type":"ready"}\\n\\n');streams.add(res);req.on('close',()=>streams.delete(res));return}
if(req.url==='/api/health')return res.end(JSON.stringify({ok:true,commit:'a'.repeat(40)}));
if(req.url==='/api/app')return res.end(JSON.stringify({version:'0.7.98',dataDir:process.env.CLAWCHAT_HOME,shell:process.env.CLAWCHAT_SHELL||''}));
if(req.url==='/api/app/quit' && req.headers['x-clawchat']==='1'){fs.writeFileSync(path.join(process.env.CLAWCHAT_HOME,'saved'),'yes');res.end('{"ok":true}');for(const s of streams)s.end();server.close(()=>process.exit(0));return}
res.writeHead(404);res.end('{}');});server.listen(Number(process.env.CLAWCHAT_PORT),'127.0.0.1');`);
  return root;
};
async function port() { const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p; }
async function until(check) { const end=Date.now()+12000;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,50));}throw Error('等待测试服务超时'); }

test('启动自己的后台、复用已运行服务；退出先保存数据，重复退出不重复清理', async()=>{
  const root=fixture(),dataDir=path.join(root,'data'),p=await port();let backend;
  try {
    backend=await createBackend({root,dataDir,port:p});assert.equal(await backend.alive(),true);
    const appRes=await (await fetch(`http://127.0.0.1:${p}/api/app`)).json();assert.equal(appRes.shell,'tauri');
    const attached=await createBackend({root,dataDir,port:p});assert.equal(await attached.alive(),true);
    const a=backend.stop(),b=backend.stop();assert.strictEqual(a,b);assert.equal(await a,true);assert.equal(fs.readFileSync(path.join(dataDir,'saved'),'utf8'),'yes');
    await attached.stop();
  }finally{await backend?.stop();fs.rmSync(root,{recursive:true,force:true});}
});
test('其他服务占着端口时拒绝启动，不停止或替换那个服务',async()=>{
  const root=fixture(),dataDir=path.join(root,'data');const s=http.createServer((q,r)=>r.end('{"ok":true,"commit":null}'));await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;
  try {await assert.rejects(createBackend({root,dataDir,port:p}),/occupied/);assert.equal((await fetch(`http://127.0.0.1:${p}`)).status,200)}
  finally{await new Promise(r=>s.close(r));fs.rmSync(root,{recursive:true,force:true});}
});
test('错误的程序目录不执行代码；Windows 路径比较不区分大小写',()=>{
  const root=fixture();try {fs.writeFileSync(path.join(root,'package.json'),'{"name":"other"}');assert.throws(()=>validateRoot(root),/ClawChat/);assert.equal(samePath('/tmp/ABC','/tmp/abc','win32'),true);}finally{fs.rmSync(root,{recursive:true,force:true})}
});
test('外壳断开标准输入时，后台管家仍先让服务保存再退出',async()=>{
  const root=fixture(),dataDir=path.join(root,'data'),p=await port();
  const runtime=fileURLToPath(new URL('../runtime/backend.mjs',import.meta.url));
  // 测试可配置临时端口；发布外壳固定使用7317。
  const child=spawn(process.execPath,[runtime,root],{env:{...process.env,CLAWCHAT_HOME:dataDir,CLAWCHAT_PORT:String(p)},stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
  const ended=new Promise(r=>child.once('exit',r));
  try {await until(()=>out.includes('"type":"ready"'));child.stdin.end();const code=await Promise.race([ended,new Promise((_,reject)=>setTimeout(()=>reject(Error(err||out)),12000).unref())]);assert.equal(code,0);assert.ok(fs.existsSync(path.join(dataDir,'saved')))}
  finally{if(child.exitCode===null){child.kill();await ended}fs.rmSync(root,{recursive:true,force:true})}
});

test('端口关闭但进程树清理失败时，不得声称安全退出',async()=>{
  const root=fixture(),dataDir=path.join(root,'data'),p=await port();let backend,fail=true;
  const {processGuard}=await import(pathToFileURL(path.join(root,'lib/processes.js')).href);
  try {
    backend=await createBackend({root,dataDir,port:p,guardFactory:()=>{const real=processGuard();return{env:real.env,attach:c=>real.attach(c),kill:async()=>{const ok=await real.kill();return fail?false:ok}}}});
    assert.equal(await backend.stop(),false);
    // 恢复的是测试故障，真实 guard 自己的失败缓存仍遵守原有语义。
    fail=false;assert.equal(await backend.stop(),true);
  }finally{fail=false;await backend?.stop();fs.rmSync(root,{recursive:true,force:true})}
});

test('启动只做了一半就报错时，清理已启动的服务进程',async()=>{
  const root=fixture(),dataDir=path.join(root,'data'),p=await port();
  try {
    await assert.rejects(createBackend({root,dataDir,port:p,restart:async({startServer,alive})=>{startServer();await until(alive);return{ok:false,error:'测试中的启动失败'}}}),/启动失败/);
    await assert.rejects(fetch(`http://127.0.0.1:${p}/api/health`,{signal:AbortSignal.timeout(1000)}));
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

async function boot(root, dataDir, p) {
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, [path.join(root, 'server.js')], { env: { ...process.env, CLAWCHAT_HOME: dataDir, CLAWCHAT_PORT: String(p) }, stdio: 'ignore' });
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${p}/api/health`)).ok; } catch { return false; } });
  return child;
}

test('已运行服务的提交不是升级目标时拒绝接管，回退记录还在', async () => {
  const root = fixture(), dataDir = path.join(root, 'data'), p = await port();
  fs.mkdirSync(dataDir);
  const from = 'c'.repeat(40), to = 'b'.repeat(40);
  fs.writeFileSync(path.join(dataDir, 'update-prev.json'), JSON.stringify({ from, to }));
  const child = await boot(root, dataDir, p);
  try {
    let restarted = false;
    await assert.rejects(createBackend({ root, dataDir, port: p, restart() { restarted = true; return { ok: true }; } }), /occupied/);
    assert.equal(restarted, false);
    assert.equal(fs.existsSync(path.join(dataDir, 'update-prev.json')), true);
    assert.equal((await fetch(`http://127.0.0.1:${p}/api/health`)).status, 200);
  } finally { child.kill(); await new Promise((r) => child.once('exit', r)); fs.rmSync(root, { recursive: true, force: true }); }
});

test('已运行服务就是升级目标时直接接管，不再重启', async () => {
  const root = fixture(), dataDir = path.join(root, 'data'), p = await port();
  fs.mkdirSync(dataDir);
  const from = 'c'.repeat(40), to = 'a'.repeat(40);
  fs.writeFileSync(path.join(dataDir, 'update-prev.json'), JSON.stringify({ from, to }));
  const child = await boot(root, dataDir, p);
  let backend;
  try {
    let restarted = false;
    backend = await createBackend({ root, dataDir, port: p, restart() { restarted = true; return { ok: true }; } });
    assert.equal(restarted, false);
    assert.equal(await backend.alive(), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'update-prev.json')), false);
  } finally { await backend?.stop(); if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});
