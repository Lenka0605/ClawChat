// 批量更新专用假程序：只读写临时版本文件，禁止调用真实安装器或 AI。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function fakeEngineFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-fake-engine-updates-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const versions = { claude: '2.1.330', codex: '0.171.0', agy: '1.5.20', gemini: '0.33.0', grok: '1.0.88', 'cursor-agent': '2026.11.13-eacade1' };
  const targets = { claude: '2.1.337', codex: '0.174.0', agy: '1.5.25', gemini: '0.34.0', grok: '1.0.104', 'cursor-agent': '2026.12.04-3564be9' };
  fs.writeFileSync(path.join(home, 'versions.json'), JSON.stringify(versions));
  fs.writeFileSync(path.join(home, 'targets.json'), JSON.stringify(targets));
  const script = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const home = ${JSON.stringify(home)};
const command = path.basename(process.argv[1]), args = process.argv.slice(2);
const read = (name) => JSON.parse(fs.readFileSync(path.join(home, name + '.json'), 'utf8'));
if (args[0] === '--version') { const v=read('versions')[command]; console.log(command === 'codex' ? 'codex-cli ' + v : command === 'grok' ? 'grok ' + v : command === 'claude' ? v + ' (Claude Code)' : v); process.exit(0); }
if (args[0] === 'update' || command === 'npm' && args[0] === 'install') {
 fs.appendFileSync(path.join(home, 'commands.jsonl'), JSON.stringify({command,args}) + '\\n');
 setTimeout(() => {
  const plan=fs.existsSync(path.join(home,'plan.json')) ? read('plan') : {};
  const key=command === 'npm' ? 'gemini' : command;
  if (plan[key] === 'fail') { console.error('假的更新失败'); process.exit(1); }
  if (plan[key] !== 'unchanged') { const versions=read('versions'); versions[key]=read('targets')[key]; fs.writeFileSync(path.join(home,'versions.json'),JSON.stringify(versions)); }
  console.log('假的更新已完成');
 }, 80);
} else if (command === 'claude' && args.includes('-p')) {
 const plan=fs.existsSync(path.join(home,'plan.json')) ? read('plan') : {};
 const session=require('node:crypto').randomUUID();
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:session}));
 setTimeout(()=>console.log(JSON.stringify({type:'result',subtype:'success',session_id:session,is_error:false,result:'假的 Claude 做完了'})), Number(plan.aiDelayMs)||10000);
} else if (args[0] === 'auth') console.log(JSON.stringify({loggedIn:true}));
else if (args[0] === 'login') console.log('Logged in');
else if (args[0] === 'status') console.log(JSON.stringify({isAuthenticated:true}));
else console.log('{}');
`;
  for (const name of ['claude', 'codex', 'agy', 'gemini', 'npm', 'grok', 'cursor-agent']) fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  const shell = path.join(bin, 'fakeshell');
  fs.writeFileSync(shell, '#!/bin/sh\nprintf "%s" "$PATH"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SHELL: shell, CLAWCHAT_HOME: home, CODEX_HOME: path.join(home, 'codex'), GROK_HOME: path.join(home, 'grok'), GROK_AUTH_PATH: path.join(home, 'grok', 'auth.json'), CURSOR_CONFIG_DIR: path.join(home, 'cursor'), CURSOR_DATA_DIR: path.join(home, 'cursor-data'), GEMINI_CLI_HOME: path.join(home, 'gemini') };
  for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY', 'CLAWCHAT_API_KEY', 'CLAWCHAT_API_BASE', 'DEEPSEEK_API_KEY', 'GLM_API_KEY']) delete env[key];
  return { home, bin, env, versions, targets, commands: () => fs.existsSync(path.join(home, 'commands.jsonl')) ? fs.readFileSync(path.join(home, 'commands.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [], cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

export async function fakeEngineUpdateServer({ port } = {}) {
  const fixture = fakeEngineFixture();
  if (!port) {
    const socket = net.createServer();
    await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
    port = socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
  }
  const preload = path.join(fixture.home, 'metadata.mjs');
  fs.writeFileSync(preload, `const targets = ${JSON.stringify(fixture.targets)};
globalThis.fetch = async (url) => {
 const value=String(url);
 if(value.includes('claude-code-releases/latest')) return new Response(targets.claude);
 if(value.includes('@openai/codex/latest')) return Response.json({name:'@openai/codex', version:targets.codex});
 if(value.includes('@google/gemini-cli/latest')) return Response.json({name:'@google/gemini-cli', version:targets.gemini});
 if(value.includes('/manifests/')) return Response.json({version:targets.agy});
 if(value === 'https://x.ai/cli/stable') return new Response(targets.grok);
 if(value.startsWith('https://cursor.com/install')) return new Response('https://downloads.cursor.com/lab/' + targets['cursor-agent'] + '/');
 throw new Error('假实例禁止访问其他外部服务');
};`);
  const child = spawn(process.execPath, ['--import', preload, path.join(ROOT, 'server.js')], { cwd: ROOT, env: { ...fixture.env, CLAWCHAT_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (chunk) => { log = (log + chunk).slice(-5000); });
  child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-5000); });
  const base = `http://127.0.0.1:${port}`;
  const close = async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((resolve) => { child.once('close', resolve); setTimeout(resolve, 3000).unref(); }); }
    fixture.cleanup();
  };
  try {
    let state;
    for (let i = 0; i < 160; i++) {
      if (child.exitCode !== null) throw new Error(log);
      state = await fetch(base + '/api/state').then((r) => r.json()).catch(() => null);
      if (state?.engines?.cursor?.version) break;
      await pause(50);
    }
    if (!state?.engines?.cursor?.version) throw new Error('假程序探测超时：' + log);
    for (const id of ['claude', 'codex', 'gemini', 'grok', 'cursor']) if (!state.engines[id]?.path?.startsWith(fixture.bin)) throw new Error('没有使用假程序，拒绝测试');
    return { ...fixture, base, port, child, close };
  } catch (err) { await close(); throw err; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await fakeEngineUpdateServer({ port: Number(process.argv[2]) || 7443 });
  console.log(`批量更新假实例：http://127.0.0.1:${server.port}\n数据目录：${server.home}\n全部版本源和更新命令均为假的。`);
  process.on('SIGINT', async () => { await server.close(); process.exit(0); });
  process.on('SIGTERM', async () => { await server.close(); process.exit(0); });
}
