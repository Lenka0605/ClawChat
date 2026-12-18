// Windows 客户端的后台管家：启动内置程序或用户指定的旧安装，复用原有更新回退和进程树清理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { prepareProgram, validateRoot } from './program.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function samePath(a, b, platform = process.platform) {
  const normalize = (p) => { const s = path.resolve(p); return platform === 'win32' ? s.toLowerCase() : s; };
  return normalize(a) === normalize(b);
}
export { validateRoot };
export async function createBackend({ root, dataDir = process.env.CLAWCHAT_HOME || path.join(os.homedir(), '.clawchat'), port = 7317, emit = () => {}, restart, guardFactory, timeout = 90000 }) {
  root = validateRoot(root);
  dataDir = path.resolve(dataDir);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('端口无效 / Invalid port');
  const base = `http://127.0.0.1:${port}`;
  const get = async (url) => {
    try { const r = await fetch(base + url, { signal: AbortSignal.timeout(1200) }); return r.ok ? await r.json() : null; } catch { return null; }
  };
  const pendingCommit = () => {
    try {
      const prev = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-prev.json'), 'utf8'));
      const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
      if (hash.test(prev.from || '') && hash.test(prev.to || '') && prev.from !== prev.to) return prev.to;
    } catch {}
    return '';
  };
  const alive = async (_timeout, expect) => {
    const h = await get('/api/health');
    if (h?.ok !== true || !Object.hasOwn(h, 'commit')) return false;
    if (expect?.commit && h.commit !== expect.commit) return false;
    const app = await get('/api/app');
    return !!app && /^\d+\.\d+\.\d+/.test(app.version || '') && typeof app.dataDir === 'string' && samePath(app.dataDir, dataDir);
  };
  const isStopped = () => new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (v) => { socket.destroy(); resolve(v); };
    socket.once('connect', () => finish(false));
    socket.once('error', (e) => finish(e.code === 'ECONNREFUSED'));
    socket.setTimeout(1200, () => finish(false));
  });
  const makeGuard = guardFactory || (await import(pathToFileURL(path.join(root, 'lib/processes.js')).href)).processGuard;
  const guards = [];
  const startServer = () => {
    fs.mkdirSync(dataDir, { recursive: true });
    const log = fs.openSync(path.join(dataDir, 'server.log'), 'a');
    const guard = makeGuard(); guards.push(guard);
    const env = { ...process.env, ...guard.env, CLAWCHAT_HOME: dataDir, CLAWCHAT_PORT: String(port), CLAWCHAT_SHELL: 'tauri' };
    // 不能让 Windows 外壳误走 Mac 的重新打包脚本。
    delete env.CLAWCHAT_APP;
    let child;
    try { child = spawn(process.execPath, [path.join(root, 'server.js')], { cwd: root, env, detached: true, windowsHide: true, stdio: ['ignore', log, log] }); }
    finally { fs.closeSync(log); }
    guard.attach(child);
    const attempt = { failed: false, error: '' };
    child.once('error', (e) => { attempt.failed = true; attempt.error = e.message; });
    child.once('exit', (code) => { attempt.failed = true; attempt.error ||= `后台服务退出 / Backend exited: ${code}`; });
    child.unref();
    attempt.stop = () => guard.kill();
    return attempt;
  };
  let closing = false, terminal = false, stopping;
  const command = async (action) => {
    if (action !== 'quit') throw Error('不支持的操作 / Unsupported action');
    if (closing) return;
    closing = true;
    // 先让原来的 hub 保存被打断的活，只有确实属于本次启动的进程才允许兜底清理。
    if (await alive()) {
      try { await fetch(base + '/api/app/quit', { method: 'POST', headers: { 'X-ClawChat': '1', 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(2000) }); } catch {}
    }
    for (let i = 0; i < 40 && !(await isStopped()); i++) await sleep(150);
    let cleaned = true;
    for (const guard of guards) if (!(await guard.kill())) cleaned = false;
    const stopped = (await isStopped()) && cleaned;
    emit(stopped ? { type: 'stopped' } : { type: 'error', message: '后台仍未退出，请查看 server.log / Backend did not stop; check server.log' });
    return stopped;
  };
  const expectTo = pendingCommit();
  if (!(await alive(undefined, expectTo ? { commit: expectTo } : undefined))) {
    if (!(await isStopped())) throw Error('7317 端口已被其他服务占用，未结束任何进程 / Port 7317 is occupied; no process was stopped');
    const launch = restart || (await import(pathToFileURL(path.join(root, 'windows/restart.js')).href)).restartServer;
    let error = '';
    try {
      const result = await launch({ root, dataDir, alive, isStopped, startServer, healthTimeout: timeout, showError: (s) => { error = s; } });
      if (!result.ok) throw Error(error || result.error || '后台启动失败 / Backend failed to start');
    } catch (err) {
      const cleanup = async () => { let safe = true; for (const guard of guards) if (!(await guard.kill())) safe = false; return safe; };
      // 启动只做了一半也不能丢掉子进程的归属；清理失败则由管家保留状态、报告错误。
      if (!(await cleanup())) err.cleanup = cleanup;
      throw err;
    }
  } else if (expectTo && pendingCommit() === expectTo) {
    // 已运行的服务已通过目标提交核验，与 restartServer 启动成功使用同一清理规则。
    fs.rmSync(path.join(dataDir, 'update-prev.json'), { force: true });
  }
  emit({ type: 'ready', url: base, root, dataDir });
  // 服务自己发出“退出”：同步关外壳；升级导致的断线不当成退出。
  let stream;
  const listen = async () => {
    while (!closing && !terminal) {
      stream = new AbortController();
      try {
        const response = await fetch(base + '/api/events', { signal: stream.signal });
        if (!response.ok || !response.body) throw Error('events');
        let buffer = '';
        for await (const chunk of response.body) {
          buffer += Buffer.from(chunk).toString('utf8');
          if (buffer.length > 1024 * 1024) buffer = buffer.slice(-65536);
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              let event; try { event = JSON.parse(line.slice(6)); } catch { continue; }
              if (event.type === 'quitting') { terminal = true; emit({ type: 'quitting' }); }
            }
          }
          if (closing || terminal) break;
        }
      } catch {}
      if (!closing && !terminal) await sleep(800);
    }
  };
  listen().catch(() => {});
  return { base, root, dataDir, alive, stop() {
    if (stopping) return stopping;
    stream?.abort();
    stopping = command('quit').then((ok) => { if (!ok) { closing = false; stopping = null; } return ok; });
    return stopping;
  } };
}

// Rust 只通过标准输入发固定 quit 命令，不接受网页传来的可执行文件、参数或任意路径。
async function main() {
  const runtime = path.dirname(fileURLToPath(import.meta.url));
  const managed = process.argv[3] === '--bundled';
  const root = managed ? prepareProgram({ runtime, root: process.argv[2] }) : process.argv[2];
  if (process.platform === 'win32') {
    const gitBin = path.join(runtime, 'git', 'cmd');
    process.env.PATH = [path.dirname(process.execPath), gitBin, process.env.PATH].filter(Boolean).join(path.delimiter);
  }
  if (!root || Number(process.versions.node.split('.')[0]) < 22) throw Error('需要已安装的 ClawChat 和 Node.js 22+ / ClawChat and Node.js 22+ are required');
  const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
  let backend, eof = false;
  const input = readline.createInterface({ input: process.stdin });
  const stop = async () => { eof = true; if (backend) { const ok = await backend.stop(); if (ok) process.exit(0); else process.exitCode = 1; } };
  input.on('line', (line) => { if (line.trim() === 'quit') stop().catch(() => process.exit(1)); });
  input.on('close', () => stop().catch(() => process.exit(1)));
  process.once('SIGTERM', () => stop().catch(() => process.exit(1)));
  try { backend = await createBackend({ root, emit, port: Number(process.env.CLAWCHAT_PORT) || 7317 }); }
  catch (err) {
    if (!err.cleanup) throw err;
    emit({ type: 'error', message: err.message + '；子进程未确认清理 / Child cleanup was not confirmed' });
    backend = { stop: err.cleanup };
  }
  if (eof) await stop();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { process.stdout.write(JSON.stringify({ type: 'error', message: e.message }) + '\n', () => process.exit(1)); });
