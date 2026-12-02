import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.CLAWCHAT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-winshell-'));
const { installWindowsShell, isAllowedGithubUrl, parseSha256Sums } = await import('../lib/updater.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function streamOf(buf) {
  return (async function* () {
    const mid = Math.max(1, Math.floor(buf.length / 2));
    yield buf.subarray(0, mid);
    if (mid < buf.length) yield buf.subarray(mid);
  })();
}

function fakeResponse({ status = 200, json, text, body, headers = {} }) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => map.get(String(k).toLowerCase()) ?? null },
    async json() { return json; },
    async text() { return text ?? ''; },
    body,
  };
}

test('isAllowedGithubUrl 只放行 GitHub 官方 HTTPS 域名，parseSha256Sums 兼容 BOM 和 CRLF', () => {
  assert.equal(isAllowedGithubUrl('https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/ClawChat_1.0.0_x64-setup.exe'), true);
  assert.equal(isAllowedGithubUrl('https://objects.githubusercontent.com/github-production-release-asset/foo.exe'), true);
  assert.equal(isAllowedGithubUrl('https://release-assets.githubusercontent.com/bar.exe'), true);
  assert.equal(isAllowedGithubUrl('http://github.com/Lenka0605/ClawChat/a.exe'), false);
  assert.equal(isAllowedGithubUrl('https://evil-github.com/a.exe'), false);
  assert.equal(isAllowedGithubUrl('https://github.com.evil.example/a.exe'), false);
  assert.equal(isAllowedGithubUrl('https://user:pass@github.com/a.exe'), false);

  const h = 'a'.repeat(64);
  assert.equal(parseSha256Sums(`\uFEFF${h}  ClawChat_1.0.0_x64-setup.exe\r\n`, 'ClawChat_1.0.0_x64-setup.exe'), h);
  assert.equal(parseSha256Sums(`${h}  other.exe\n`, 'ClawChat_1.0.0_x64-setup.exe'), '');
});

test('非 Windows 平台或已经是原生窗口时直接拒绝，不发起网络请求', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched++; throw new Error('不应发网络请求'); };

  const mac = await installWindowsShell({ platform: 'darwin', shell: '', fetchImpl });
  assert.equal(mac.ok, false);
  assert.equal(mac.status, 400);
  assert.match(mac.error, /Windows/);

  const already = await installWindowsShell({ platform: 'win32', shell: 'tauri', fetchImpl });
  assert.equal(already.ok, false);
  assert.equal(already.status, 400);
  assert.match(already.error, /已经在使用/);
  assert.equal(fetched, 0);
});

test('找不到 win-v* Release（404、空列表或只有草稿/非 win-v 标签）时返回明确提示', async () => {
  const r404 = await installWindowsShell({
    platform: 'win32',
    shell: '',
    fetchImpl: async () => fakeResponse({ status: 404 }),
  });
  assert.equal(r404.ok, false);
  assert.equal(r404.status, 404);
  assert.match(r404.error, /还没有发布过/);

  const rEmpty = await installWindowsShell({
    platform: 'win32',
    shell: '',
    fetchImpl: async () => fakeResponse({
      status: 200,
      json: [
        { tag_name: 'win-v1.0.0', draft: true, prerelease: false, assets: [] },
        { tag_name: 'v0.7.99', draft: false, prerelease: false, assets: [] },
      ],
    }),
  });
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.status, 404);
  assert.match(rEmpty.error, /还没有发布过/);

  // 只认标准命名 ClawChat_*_x64-setup.exe，不兜底乱下其他 .exe
  const rWrongExe = await installWindowsShell({
    platform: 'win32',
    shell: '',
    fetchImpl: async () => fakeResponse({
      status: 200,
      json: [{
        tag_name: 'win-v1.0.0',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'other-tool.exe', browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/other-tool.exe' },
          { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/SHA256SUMS.txt' },
        ],
      }],
    }),
  });
  assert.equal(rWrongExe.ok, false);
  assert.equal(rWrongExe.status, 502);
  assert.match(rWrongExe.error, /缺少安装包/);
});

test('非 GitHub 域名（或 302 重定向跳出白名单）时拒绝下载', async () => {
  const badAsset = await installWindowsShell({
    platform: 'win32',
    shell: '',
    fetchImpl: async () => fakeResponse({
      status: 200,
      json: [{
        tag_name: 'win-v1.0.0',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'ClawChat_1.0.0_x64-setup.exe', browser_download_url: 'https://evil.example/ClawChat_1.0.0_x64-setup.exe' },
          { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/SHA256SUMS.txt' },
        ],
      }],
    }),
  });
  assert.equal(badAsset.ok, false);
  assert.equal(badAsset.status, 400);
  assert.match(badAsset.error, /GitHub 官方域名/);

  const badRedirect = await installWindowsShell({
    platform: 'win32',
    shell: '',
    fetchImpl: async (url) => {
      if (url.includes('/releases?')) {
        return fakeResponse({
          status: 200,
          json: [{
            tag_name: 'win-v1.0.0',
            draft: false,
            prerelease: false,
            assets: [
              { name: 'ClawChat_1.0.0_x64-setup.exe', browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/ClawChat_1.0.0_x64-setup.exe' },
              { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/SHA256SUMS.txt' },
            ],
          }],
        });
      }
      return fakeResponse({ status: 302, headers: { location: 'https://evil.example/hijack.txt' } });
    },
  });
  assert.equal(badRedirect.ok, false);
  assert.equal(badRedirect.status, 400);
  assert.match(badRedirect.error, /GitHub 官方域名/);
});

test('SHA256 校验不对时立刻删除临时文件且不启动安装程序', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-win-badhash-'));
  const payload = Buffer.from('corrupted-installer-bytes');
  let launched = false;
  try {
    const res = await installWindowsShell({
      platform: 'win32',
      shell: '',
      tempDir,
      launchInstaller: async () => { launched = true; },
      fetchImpl: async (url) => {
        if (url.includes('/releases?')) {
          return fakeResponse({
            status: 200,
            json: [{
              tag_name: 'win-v1.0.0',
              draft: false,
              prerelease: false,
              assets: [
                { name: 'ClawChat_1.0.0_x64-setup.exe', size: payload.length, browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/ClawChat_1.0.0_x64-setup.exe' },
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/SHA256SUMS.txt' },
              ],
            }],
          });
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return fakeResponse({ status: 200, text: `${'0'.repeat(64)}  ClawChat_1.0.0_x64-setup.exe\n` });
        }
        return fakeResponse({ status: 200, headers: { 'content-length': payload.length }, body: streamOf(payload) });
      },
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /校验未通过/);
    assert.equal(launched, false);
    // 确认没有残留 .part 或 .exe 文件
    const files = fs.readdirSync(tempDir, { recursive: true }).filter((f) => /\.(part|exe)$/i.test(String(f)));
    assert.deepEqual(files, []);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('合法 Release 经 GitHub 重定向下载、校验通过并启动临时目录里的安装程序', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-win-ok-'));
  const payload = Buffer.from('valid-nsis-installer-content-for-test');
  const expected = crypto.createHash('sha256').update(payload).digest('hex');
  const phases = [];
  let launchedPath = '';
  try {
    const res = await installWindowsShell({
      platform: 'win32',
      shell: '',
      tempDir,
      onProgress: (p) => phases.push(p.phase),
      launchInstaller: async (p) => { launchedPath = p; },
      fetchImpl: async (url) => {
        if (url.includes('/releases?')) {
          return fakeResponse({
            status: 200,
            json: [{
              tag_name: 'win-v1.0.0',
              draft: false,
              prerelease: false,
              assets: [
                { name: 'ClawChat_1.0.0_x64-setup.exe', size: payload.length, browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/ClawChat_1.0.0_x64-setup.exe' },
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/Lenka0605/ClawChat/releases/download/win-v1.0.0/SHA256SUMS.txt' },
              ],
            }],
          });
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return fakeResponse({ status: 200, text: `${expected}  ClawChat_1.0.0_x64-setup.exe\n` });
        }
        if (url.startsWith('https://github.com/')) {
          return fakeResponse({ status: 302, headers: { location: 'https://objects.githubusercontent.com/assets/ClawChat_1.0.0_x64-setup.exe' } });
        }
        return fakeResponse({ status: 200, headers: { 'content-length': payload.length }, body: streamOf(payload) });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.version, '1.0.0');
    assert.ok(launchedPath.startsWith(tempDir));
    assert.ok(launchedPath.endsWith('ClawChat_1.0.0_x64-setup.exe'));
    assert.equal(fs.readFileSync(launchedPath).equals(payload), true);
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('verifying'));
    assert.ok(phases.includes('done'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

function rawReq(port, method, urlPath, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('HTTP 路由：缺 X-ClawChat 返回 403，远程手机访问返回 403，外壳环境变量由 /api/state 与 /api/app 透传', async () => {
  const port = await freePort();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-winshell-srv-'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ remote: { enabled: true, host: 'mac.tailnet.ts.net', login: 'boss@example.com' } }));
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, CLAWCHAT_HOME: home, CLAWCHAT_PORT: String(port), CLAWCHAT_SHELL: 'tauri', PATH: process.env.PATH },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ok = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok) { ok = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ok, true, '测试服务未能启动');

    // /api/state 和 /api/app 透传 shell=tauri 和 remote=false
    const st = await (await fetch(`${base}/api/state`)).json();
    assert.equal(st.shell, 'tauri');
    assert.equal(st.remote, false);
    const app = await (await fetch(`${base}/api/app`)).json();
    assert.equal(app.shell, 'tauri');
    assert.equal(app.remote, false);

    // 缺少 X-ClawChat 请求头 -> 403
    const noCsrf = await fetch(`${base}/api/app/install-win-shell`, { method: 'POST', body: '{}' });
    assert.equal(noCsrf.status, 403);

    // 经 Tailscale 代理头模拟已认证的手机远程访问 -> /api/state 标明 remote=true，安装接口返回 403
    const remoteHeaders = {
      'X-ClawChat': '1',
      Host: 'mac.tailnet.ts.net',
      'X-Forwarded-For': '100.64.0.2',
      'Tailscale-User-Login': 'boss@example.com',
    };
    const remoteStateRes = await rawReq(port, 'GET', '/api/state', remoteHeaders);
    assert.equal(remoteStateRes.status, 200);
    assert.equal(remoteStateRes.json().remote, true);
    const remotePost = await rawReq(port, 'POST', '/api/app/install-win-shell', { ...remoteHeaders, 'Content-Type': 'application/json' }, '{}');
    assert.equal(remotePost.status, 403);
    assert.match(remotePost.json().error, /本机|手机/);

    // 本机调用（当前是 CLAWCHAT_SHELL=tauri 或非 Windows）-> 400 明确提示
    const localPost = await fetch(`${base}/api/app/install-win-shell`, { method: 'POST', headers: { 'X-ClawChat': '1' }, body: '{}' });
    assert.equal(localPost.status, 400);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
