// 在 Windows CI 的真实已安装外壳上验证，不把发送通知等同于用户看见了通知。
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const cdp = require('./cdp.cjs');
const pid = process.env.TAURI_SMOKE_PID;
if (!/^\d+$/.test(pid || '')) throw Error('缺少本次启动的进程编号');
const base = 'http://127.0.0.1:7317';
const evidence = 'ci-evidence';
fs.mkdirSync(evidence, { recursive: true });
const ps = (script) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
async function until(check, timeout = 60000) { const end = Date.now()+timeout; while (Date.now()<end) { try { const v=await check(); if(v)return v; }catch{} await new Promise(r=>setTimeout(r,250)); } throw Error('Windows 客户端检查超时'); }
const processExists = (id) => ps(`$p=Get-Process -Id ${id} -ErrorAction SilentlyContinue; if ($null -ne $p) { 'yes' } else { 'no' }`) === 'yes';
const exists = () => processExists(pid);
const backendPid = () => ps("Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq 7317 | Select-Object -ExpandProperty OwningProcess -Unique");
const user32 = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class TraySmoke { [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l); }';`;
let page;
(async () => {
  const homeTarget = t => {
    try { const url=new URL(t.url); return ['page','webview','other'].includes(t.type)&&url.origin===base&&url.pathname==='/'&&t.webSocketDebuggerUrl; }
    catch { return false; }
  };
  const target = await until(async () => (await cdp.targets()).find(homeTarget));
  console.log('已连接原生窗口页面：', JSON.stringify(target));
  page = await cdp.connect(target);
  await until(()=>page.evaluate(()=>document.readyState === 'complete' && !!document.querySelector('#input')));
  assert.equal(await page.evaluate(()=>typeof window.webkit?.messageHandlers?.clawchat?.postMessage),'function');
  const report = { nativeWindowLoaded: true, fixture: 'GitHub Windows runner, no AI message sent' };
  // 在 WebView2 阻断本机头像请求并重载，走真实的加载失败和离线回退流程。
  await page.evaluate(() => { window.__beforeAvatarTest = true; });
  await page.reloadWithoutAvatar();
  await until(() => page.evaluate(() => !window.__beforeAvatarTest && document.readyState === 'complete'
    && !!document.querySelector('#input') && !!document.querySelector('.av-gpt')));
  const fallback = await page.evaluate(async () => {
    const blocked = await fetch('/icons/gpt.png').then(() => false, () => true);
    const hasIcon = document.documentElement.classList.contains('icon-gpt');
    const avatar = document.querySelector('.av-gpt');
    const background = getComputedStyle(avatar).backgroundImage;
    const data = background.match(/data:image\/png;base64,[A-Za-z0-9+/=]+/);
    if (!blocked || hasIcon || !data) {
      const css = document.getElementById('clawchat-gpt-avatar')?.textContent;
      return { blocked, hasIcon, cssLength: css?.length, background: background.slice(0, 90), classes: avatar.className };
    }
    const img = new Image();
    img.src = data[0];
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  });
  assert.deepEqual(fallback, [200, 200]);
  report.offlineAvatar = true;
  const path = require('node:path');
  const app = await (await fetch(base+'/api/app')).json();
  const health = await (await fetch(base+'/api/health')).json();
  assert.equal(health.commit, process.env.GITHUB_SHA);
  assert.equal(app.branch, 'main');
  assert.equal(app.repo, 'https://github.com/Lenka0605/ClawChat');
  assert.equal(app.dirty, false);
  assert.equal(app.shell, 'tauri');
  const runtime = path.join(path.dirname(process.env.TAURI_SMOKE_EXE), 'runtime');
  const actualNode = ps(`(Get-Process -Id ${backendPid()}).Path`);
  assert.equal(actualNode.toLowerCase(), path.join(runtime, 'node.exe').toLowerCase());
  const root = path.join(process.env.LOCALAPPDATA, 'com.clawchat.desktop', 'program');
  const upstream = execFileSync(path.join(runtime, 'git', 'cmd', 'git.exe'), ['rev-parse','--abbrev-ref','@{u}'], {cwd:root, encoding:'utf8'}).trim();
  assert.equal(upstream, 'origin/main');
  report.bundled = { commit:health.commit, upstream, node:actualNode, version:app.version };
  const notification = await page.evaluate(async () => {
    await window.__TAURI__.core.invoke('native_message', { message: { type: 'notify', title: 'ClawChat', body: 'CI 原生通知通道检查' } });
    return true;
  });
  report.nativeNotificationDispatched = notification;
  // 聊天网页不能重新选择可执行程序或启动其他后台。
  report.bootstrapCommandError = await page.evaluate(async () => {
    try { await window.__TAURI__.core.invoke('connect_backend'); return ''; } catch (error) { return String(error); }
  });
  assert.match(report.bootstrapCommandError, /not allowed|not permitted|Only the launcher|forbidden/i);
  report.bootstrapCommandDenied = true;
  const hwnd = await until(() => { const h=ps(`(Get-Process -Id ${pid}).MainWindowHandle.ToInt64()`); return /^\d+$/.test(h)&&h!=='0'?h:false; });
  const visible = () => ps(user32+`[TraySmoke]::IsWindowVisible([IntPtr]${hwnd})`) === 'True';
  ps(user32+`[TraySmoke]::PostMessageW([IntPtr]${hwnd},16,[IntPtr]::Zero,[IntPtr]::Zero)`);
  await until(() => !visible(), 10000);
  assert.ok(exists()); assert.equal((await (await fetch(base+'/api/health')).json()).ok,true);
  report.closeHidesAndKeepsBackend = true;
  const again = spawn(process.env.TAURI_SMOKE_EXE, [], { stdio: 'ignore', windowsHide: true });
  const secondExit = new Promise(r=>again.once('exit', r));
  await until(visible,10000); assert.equal(await Promise.race([secondExit, new Promise((_,reject)=>setTimeout(()=>reject(Error('第二个实例未退出')),10000))]),0); assert.ok(exists());
  report.singleInstanceRestoresWindow = true;
  // 重启走原有 Windows 升级启动器，外壳本身必须保持。
  const oldBackend = backendPid();
  assert.match(oldBackend,/^\d+$/);
  const request = await fetch(base+'/api/app/restart',{method:'POST',headers:{'X-ClawChat':'1','Content-Type':'application/json'},body:'{}'});
  assert.equal(request.status,200);
  const newBackend = await until(()=>{ const current=backendPid(); return /^\d+$/.test(current)&&current!==oldBackend&&!processExists(oldBackend)?current:false; });
  await until(async()=>{const r=await fetch(base+'/api/health',{signal:AbortSignal.timeout(1000)});return r.ok&&(await r.json()).ok});
  assert.ok(exists());
  await until(()=>page.evaluate(()=>location.origin==='http://127.0.0.1:7317'&&!!document.querySelector('#input')));
  report.backendRestartKeepsShell = true;
  await page.screenshot(evidence+'/native-window.png');
  await fetch(base+'/api/app/quit',{method:'POST',headers:{'X-ClawChat':'1'}});
  await until(()=>!exists()&&!processExists(newBackend)&&backendPid()==='',30000);
  report.quitClosesShellAndBackend = true;
  fs.writeFileSync(evidence+'/native-smoke.json',JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
})().catch(async error=>{
  let targets = [];
  let cdpError = '';
  try { targets = await cdp.targets(); } catch (e) { cdpError = String(e && e.stack || e); }
  fs.writeFileSync(evidence+'/targets.json',JSON.stringify(targets,null,2));
  let diag = { error: String(error && error.stack || error), cdpError, shellRunning: false, ports: '', processes: '' };
  try { diag.shellRunning = exists(); } catch {}
  try { diag.ports = ps("Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 7317,9944 } | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress"); } catch {}
  try { diag.processes = ps("Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match 'clawchat|msedgewebview2|node' } | Select-Object Id,ProcessName,MainWindowHandle | ConvertTo-Json -Compress"); } catch {}
  fs.writeFileSync(evidence+'/diag.json',JSON.stringify(diag,null,2));
  if(!page&&targets[0]?.webSocketDebuggerUrl) page=await cdp.connect(targets[0]).catch(()=>undefined);
  if(page) { await page.screenshot(evidence+'/failure.png').catch(()=>{}); fs.writeFileSync(evidence+'/page-error.txt',String(await page.evaluate(()=>document.body?.innerText).catch(()=>''))); }
  console.error(error); process.exitCode=1;
}).finally(()=>{ page?.close(); });
