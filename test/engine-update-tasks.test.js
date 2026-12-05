import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngineUpdateTasks, UPDATE_ENGINES } from '../lib/engine-update-tasks.js';
import { fakeEngineFixture, fakeEngineUpdateServer } from './helpers/fake-engine-updates.mjs';
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const held = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const installed = (version, cli) => ({ path: '/fake', version, ...(cli ? { cli } : {}) });
function setup({ versions = {}, statuses = {}, targets = {}, isBusy = () => false, updateImpl, refreshImpl, checkImpl } = {}) {
  let engines = Object.fromEntries(UPDATE_ENGINES.map((engine) => [engine, installed(versions[engine] || (engine === 'cursor' ? '2026.11.13-aaaa' : '1.0.0'), engine === 'gemini' ? 'agy' : null)]));
  const calls = [], events = [];
  let checks = 0;
  const getEngines = () => engines;
  const checkUpdates = async () => {
    checks++;
    if (checkImpl) return checkImpl();
    const updates = Object.fromEntries(UPDATE_ENGINES.map((engine) => [engine, { status: statuses[engine] || 'update', current: engines[engine].version, latest: targets[engine] || (engine === 'cursor' ? '2026.12.04-bbbb' : '2.0.0') }]));
    for (const alias of ['deepseek', 'glm', 'api']) updates[alias] = updates.claude;
    return {updates};
  };
  const manager = createEngineUpdateTasks({ getEngines, checkUpdates, isBusy,
    update: async (engine, opts) => { calls.push({engine,...opts}); if (updateImpl) return updateImpl(engine, opts, engines); engines[engine].version=targets[engine] || (engine === 'cursor' ? '2026.12.04-bbbb' : '2.0.0'); return {ok:true}; },
    refreshVersion: async (engine, cli) => refreshImpl ? refreshImpl(engine, cli, engines) : {...engines[engine]},
    onChange: (job) => events.push(job),
  });
  return {manager,calls,events,engines,get checks(){return checks;},setEngines:(next)=>{engines=next;}};
}
async function done(manager) {
  for(let i=0;i<300;i++){const job=manager.snapshot();if(job?.status==='done')return job;await wait(5);}
  throw new Error('假更新任务没有完成');
}

test('共享 Claude 去重、只更新有新版且已安装的程序，批量严格串行并保留可恢复结果', async () => {
  let concurrent=0,max=0;
  const s=setup({statuses:{cursor:'not_installed',grok:'latest'},updateImpl:async(engine,opts,engines)=>{concurrent++;max=Math.max(max,concurrent);await wait(5);engines[engine].version=engine==='cursor'?'2026.12.04-bbbb':'2.0.0';concurrent--;return{ok:true};}});
  const start=await s.manager.startBatch();assert.equal(start.job.total,3);
  const job=await done(s.manager);
  assert.deepEqual(s.calls.map((x)=>x.engine),['claude','codex','gemini']);assert.equal(max,1);
  assert.deepEqual(job.summary,{updated:3,skippedBusy:0,failed:0});assert.equal(job.completed,3);
  assert.ok(job.items.every((x)=>x.verified));assert.equal(job.current,null);assert.ok(job.finishedAt);
  const copy=s.manager.snapshot();copy.items[0].status='failed';assert.equal(s.manager.snapshot().items[0].status,'updated');
});

test('更新命令失败、抛异常及退出成功但版本没变，均标记失败并继续后面的项', async () => {
  const s=setup({updateImpl:async(engine,opts,engines)=>{
    if(engine==='claude')return{ok:false,output:'假的失败'};
    if(engine==='codex')throw new Error('假的异常');
    if(engine!=='gemini')engines[engine].version=engine==='cursor'?'2026.12.04-bbbb':'2.0.0';
    return{ok:true};
  }});
  await s.manager.startBatch();const job=await done(s.manager);
  assert.deepEqual(job.items.map((x)=>x.status),['failed','failed','failed','updated','updated']);
  assert.equal(job.summary.failed,3);assert.equal(job.summary.updated,2);
  assert.equal(job.items[2].verified,false);assert.match(job.items[2].message,/版本/);
});

test('忙碌在每项执行前检查，包括共享 Claude 的多开/分身，并不调用它的更新命令', async () => {
  let grokBusy=false;
  const s=setup({isBusy:(engine)=>engine==='grok'&&grokBusy,updateImpl:async(engine,opts,engines)=>{grokBusy=true;engines[engine].version=engine==='cursor'?'2026.12.04-bbbb':'2.0.0';return{ok:true};}});
  const running=held();const handle=s.manager.guardRun('deepseek',()=>({done:running.promise,kill(){throw new Error('不能停止已有任务');}}));
  await s.manager.startBatch();const job=await done(s.manager);
  assert.equal(job.items[0].status,'skipped_busy');assert.equal(job.items[3].status,'skipped_busy');
  assert.deepEqual(s.calls.map((x)=>x.engine),['codex','gemini','cursor']);
  running.resolve({ok:true});await handle.done;
});

test('多窗口同时启动共用一个任务；批量与单项互斥；单项同程序请求合并', async () => {
  const gate=held();const s=setup({updateImpl:async(engine,opts,engines)=>{await gate.promise;engines[engine].version=engine==='cursor'?'2026.12.04-bbbb':'2.0.0';return{ok:true};}});
  const [a,b]=await Promise.all([s.manager.startBatch(),s.manager.startBatch()]);
  assert.equal(a.job.id,b.job.id);assert.equal(b.alreadyRunning,true);assert.equal(s.checks,1);
  assert.throws(()=>s.manager.updateOne('codex'),{status:409});
  await wait(5);assert.equal((await s.manager.startBatch()).alreadyRunning,true);
  gate.resolve();await done(s.manager);
  const anotherGate=held();const one=setup({updateImpl:async(engine,opts,engines)=>{await anotherGate.promise;engines[engine].version=engine==='cursor'?'2026.12.04-bbbb':'2.0.0';return{ok:true};}});
  const x=one.manager.updateOne('claude'),y=one.manager.updateOne('deepseek');assert.equal(x,y);
  assert.throws(()=>one.manager.startBatch(),{status:409});anotherGate.resolve();await x;assert.equal(one.calls.length,1);
});

test('批量仍在检查元数据时也拒绝单项更新，空结果不会留住锁', async () => {
  const checking=held();const s=setup({checkImpl:()=>checking.promise});
  const start=s.manager.startBatch();assert.throws(()=>s.manager.updateOne('claude'),{status:409});
  checking.resolve({updates:Object.fromEntries(UPDATE_ENGINES.map((key)=>[key,{status:'latest'}]))});
  assert.equal((await start).empty,true);assert.equal(s.manager.snapshot(),null);
  assert.equal((await s.manager.updateOne('claude')).ok,true);
});

test('更新过程中开始的新回合等待锁；等待时停止不会在更新完成后偷偷启动', async () => {
  const gate=held();const s=setup({updateImpl:async(engine,opts,engines)=>{await gate.promise;engines[engine].version=engine==='cursor'?'2026.12.04-bbbb':'2.0.0';return{ok:true};}});
  const updating=s.manager.updateOne('codex');await wait();
  let called=0;
  const pending=s.manager.guardRun('codex',()=>{called++;return{done:Promise.resolve({ok:true})};});
  const stopped=s.manager.guardRun('codex',()=>{called++;return{done:Promise.resolve({ok:true})};});
  assert.equal(pending.steer('插话'),false);stopped.kill();
  assert.equal((await stopped.done).ok,false);assert.equal(called,0);
  gate.resolve();await updating;assert.equal((await pending.done).ok,true);assert.equal(called,1);
});

test('执行前已达到目标不重复更新；中途切换 Gemini CLI 或无法读取新版本都不算成功', async () => {
  const s=setup({refreshImpl:async(engine,cli,engines)=>engine==='claude'?installed('2.0.0'):engine==='gemini'?installed('0.34.0','gemini'):{...engines[engine]}});
  await s.manager.startBatch();const job=await done(s.manager);
  assert.equal(job.items[0].status,'updated');assert.ok(!s.calls.some((x)=>x.engine==='claude'));
  assert.equal(job.items[2].status,'failed');assert.ok(!s.calls.some((x)=>x.engine==='gemini'));
  let read=0;const broken=setup({refreshImpl:async(engine,cli,engines)=>++read===1?{...engines[engine]}:installed(null)});
  const result=await broken.manager.updateOne('claude');assert.equal(result.ok,false);assert.equal(result.verified,false);
});

test('无法确定可更新项时明确失败，不能把检查失败当成全部最新；后续可以重试', async () => {
  const s=setup({statuses:Object.fromEntries(UPDATE_ENGINES.map((key)=>[key,'error']))});
  await assert.rejects(s.manager.startBatch(),{status:503});assert.equal(s.manager.snapshot(),null);
  assert.equal(s.calls.length,0);await assert.rejects(s.manager.startBatch(),{status:503});
});

test('新增批量更新提示均有英文译文', () => {
  const root=new URL('../',import.meta.url);const dir=fileURLToPath(new URL('public/locales/en/',root));
  const dict=Object.assign({},...fs.readdirSync(dir).filter((f)=>f.endsWith('.json')).map((f)=>JSON.parse(fs.readFileSync(path.join(dir,f),'utf8'))));
  const src=fs.readFileSync(new URL('lib/engine-update-tasks.js',root),'utf8');
  for(const [,key] of src.matchAll(/tr\('([^']+)'/g))assert.ok(dict[key],`缺少译文：${key}`);
});

const ROOT=fileURLToPath(new URL('../',import.meta.url));
const exec=(file,args,options)=>new Promise((resolve,reject)=>execFile(file,args,options,(err,stdout,stderr)=>err?reject(Object.assign(err,{stdout,stderr})):resolve(stdout)));
test('真实命令入口只运行当前 Gemini CLI，版本核验只调 --version，CLI 切换时拒绝旧命令', {skip:process.platform==='win32'}, async () => {
  const f=fakeEngineFixture();
  try {
    const code=`import {updateEngine,readEngineVersion,which} from './lib/agents.js';import {saveConfig} from './lib/store.js';for(const name of ['agy','gemini','npm'])if(!which(name)?.startsWith(${JSON.stringify(f.bin)}))throw new Error('没有命中假程序');const a=await updateEngine('gemini',{cli:'agy'});saveConfig({geminiKey:'fake-test'});const b=await updateEngine('gemini',{cli:'gemini'});const c=await updateEngine('gemini',{cli:'agy'});console.log(JSON.stringify({a,b,c,version:await readEngineVersion('gemini','gemini')}));`;
    const stdout=await exec(process.execPath,['--input-type=module','-e',code],{cwd:ROOT,env:f.env,timeout:10000});
    const result=JSON.parse(stdout.trim());assert.equal(result.a.ok,true);assert.equal(result.b.ok,true);assert.equal(result.c.ok,false);
    assert.equal(result.version.version,'0.34.0');assert.equal(result.version.cli,'gemini');
    assert.deepEqual(f.commands().map((x)=>x.command),['agy','npm']);
    assert.deepEqual(f.commands()[1].args,['install','-g','@google/gemini-cli@latest']);
  } finally { f.cleanup(); }
});

test('真实 HTTP：写接口防护、并发任务合并、单项互斥、关闭后状态恢复，全部使用假元数据和假更新命令', {skip:process.platform==='win32'}, async () => {
  const server=await fakeEngineUpdateServer();
  const request=async(method,route,body,headers=true)=>{const res=await fetch(server.base+route,{method,headers:headers?{'content-type':'application/json','X-ClawChat':'1'}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return{status:res.status,body:await res.json()};};
  try {
    assert.equal((await request('POST','/api/engines/update-all',{},false)).status,403);
    assert.equal((await request('GET','/api/engines/update-all')).body.job,null);
    const [a,b]=await Promise.all([request('POST','/api/engines/update-all',{engines:['malicious'],command:'不能运行'}),request('POST','/api/engines/update-all',{})]);
    assert.equal(a.status,200);assert.equal(a.body.job.id,b.body.job.id);assert.equal(a.body.job.total,5);
    assert.equal((await request('POST','/api/engines/update',{engine:'claude'})).status,409);
    let result;
    for(let i=0;i<200;i++){result=(await request('GET','/api/engines/update-all')).body;if(result.job.status==='done')break;await wait(30);}
    assert.equal(result.job.status,'done');assert.deepEqual(result.job.summary,{updated:5,skippedBusy:0,failed:0});
    assert.ok(result.job.items.every((item)=>item.verified));
    assert.deepEqual(server.commands().map((x)=>x.command),['claude','codex','agy','grok','cursor-agent']);
    const updates=(await request('GET','/api/engines/updates')).body.updates;
    assert.ok(Object.values(updates).every((item)=>item.status==='latest'));
    assert.equal((await request('POST','/api/engines/update-all',{})).body.empty,true);
    assert.equal((await request('GET','/api/engines/update-all')).body.job.id,result.job.id);
  } finally { await server.close(); }
});


test('真实 HTTP：正在聊天的 Claude 保持运行并跳过，Grok 更新失败后继续更新 Cursor', {skip:process.platform==='win32'}, async () => {
  const server=await fakeEngineUpdateServer();
  const request=async(method,route,body)=>{const res=await fetch(server.base+route,{method,headers:{'content-type':'application/json','X-ClawChat':'1'},body:body===undefined?undefined:JSON.stringify(body)});assert.ok(res.ok,await res.clone().text());return res.json();};
  try {
    fs.writeFileSync(path.join(server.home,'plan.json'),JSON.stringify({grok:'fail',aiDelayMs:30000}));
    const {room}=await request('POST','/api/rooms',{name:'批量更新忙碌验证',members:['claude','gpt']});
    await request('POST',`/api/rooms/${room.id}/messages`,{text:'@Claude 假任务等待测试',mentions:['claude']});
    assert.ok((await request('GET','/api/state')).runs.some((run)=>run.agent==='claude'));
    await request('POST','/api/engines/update-all',{});
    let result;
    for(let i=0;i<200;i++){result=await request('GET','/api/engines/update-all');if(result.job.status==='done')break;await wait(30);}
    assert.equal(result.job.status,'done');assert.deepEqual(result.job.summary,{updated:3,skippedBusy:1,failed:1});
    assert.equal(result.job.items.find((x)=>x.engine==='claude').status,'skipped_busy');
    assert.equal(result.job.items.find((x)=>x.engine==='grok').status,'failed');
    assert.equal(result.job.items.find((x)=>x.engine==='cursor').status,'updated');
    assert.ok((await request('GET','/api/state')).runs.some((run)=>run.agent==='claude'));
    assert.ok(!server.commands().some((x)=>x.command==='claude'));
    await request('POST',`/api/rooms/${room.id}/stop`,{agent:'claude'});
  } finally {await server.close();}
});
