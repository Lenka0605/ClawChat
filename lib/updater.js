import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './store.js';
import { tr } from './i18n.js';

const IS_WIN = process.platform === 'win32';
const WIN_SHELL_REPO = 'Lenka0605/ClawChat';
const WIN_SHELL_MAX_BYTES = 200 * 1024 * 1024; // 防止异常响应撑满临时目录
const WIN_SHELL_ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

// 在线升级：ClawChat 直接从这个代码目录运行，升级就是从 GitHub 拉最新代码、重新打包、重启。
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function git(args, timeout = 60000) {
  return new Promise((resolve) =>
    execFile('git', args, { cwd: ROOT, encoding: 'utf8', timeout, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || err?.message || '').trim() }),
    ),
  );
}

// 服务启动时跑的是哪个提交：磁盘上的代码比它新，就说明「已经下载了新版本，重启后生效」
export const bootCommit = git(['rev-parse', 'HEAD']).then((r) => r.out);

// 升级退回的约定（Mac 的 restart-app.sh / restart-server.sh、Windows 的 launch.js 都按这个来）：
// 拉新代码前写 update-prev.json { from, to, fromVersion, toVersion, at }；重启的那一方等新版本的 /api/health
// （commit 要等于 to），等不到就 git reset --hard 回 from、用旧版本重新启动，并把这个文件改名成 update-rollback.json；
// 等到了就删掉 update-prev.json。服务启动时看到 update-rollback.json，告诉界面一次再删掉
const PREV_FILE = path.join(DATA_DIR, 'update-prev.json');
const ROLLBACK_FILE = path.join(DATA_DIR, 'update-rollback.json');

export function takeRollback() {
  try {
    const info = JSON.parse(fs.readFileSync(ROLLBACK_FILE, 'utf8'));
    fs.rmSync(ROLLBACK_FILE, { force: true });
    return info;
  } catch {
    return null;
  }
}

async function needsRestart() {
  const [boot, now] = await Promise.all([bootCommit, git(['rev-parse', 'HEAD'])]);
  return !!boot && now.ok && now.out !== boot;
}

function version() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return '';
  }
}

// 本地改过还没提交的文件（升级前要求是干净的，免得把你的改动冲掉）
async function dirtyFiles() {
  const { out } = await git(['status', '--porcelain', '--untracked-files=no']);
  return out ? out.split('\n').map((l) => l.replace(/^\s*\S+\s+/, '')) : [];
}

export async function appInfo() {
  const [commit, branch, remote, dirty] = await Promise.all([
    git(['rev-parse', '--short', 'HEAD']),
    git(['rev-parse', '--abbrev-ref', 'HEAD']),
    git(['remote', 'get-url', 'origin']),
    dirtyFiles(),
  ]);
  const url = remote.ok ? remote.out.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '') : '';
  return {
    version: version(),
    commit: commit.ok ? commit.out : '',
    branch: branch.ok ? branch.out : '',
    repo: url,
    dirty: dirty.length > 0,
    inApp: process.env.CLAWCHAT_APP === '1',
    shell: process.env.CLAWCHAT_SHELL || '',
    platform: process.platform,
    needsRestart: await needsRestart(),
  };
}

export async function checkUpdate() {
  const upstream = await git(['rev-parse', '--abbrev-ref', '@{u}']);
  if (!upstream.ok) {
    // Windows 上直接下载压缩包解压的，没有 git 记录；运行一次安装脚本就会接上
    return {
      ok: false,
      error: IS_WIN
        ? tr('这份代码还没有关联 GitHub 仓库，没法检查更新：双击 ClawChat 文件夹里的 Install-Windows.cmd 运行一次就能接上')
        : tr('这份代码还没有关联 GitHub 仓库，没法检查更新'),
    };
  }
  const fetched = await git(['fetch', '--quiet', 'origin'], 90000);
  if (!fetched.ok) return { ok: false, error: tr('连不上 GitHub：{error}', { error: fetched.err.split('\n').pop() }) };
  const behind = Number((await git(['rev-list', '--count', 'HEAD..@{u}'])).out || 0);
  // 时间给标准格式（%cI），界面按当前语言显示成「4 分钟前」；git 的 %cr 只有英文
  const log = await git(['log', '--format=%h%x09%s%x09%cI', '-20', 'HEAD..@{u}']);
  const changes = log.out ? log.out.split('\n').map((l) => {
    const [hash, subject, at] = l.split('\t');
    return { hash, subject, at };
  }) : [];
  let latest = version();
  const pkg = await git(['show', '@{u}:package.json']);
  try {
    latest = JSON.parse(pkg.out).version || latest;
  } catch {}
  return { ok: true, current: version(), latest, behind, changes, dirty: (await dirtyFiles()).length > 0, needsRestart: await needsRestart() };
}

// 拉最新代码；成功后由调用方安排重启
export async function pullUpdate() {
  const dirty = await dirtyFiles();
  if (dirty.length) return { ok: false, error: tr('本地有没提交的改动，先处理掉再升级：{files}', { files: dirty.slice(0, 5).join(tr('、')) }) };
  const before = (await git(['rev-parse', 'HEAD'])).out;
  const pulled = await git(['pull', '--ff-only', '--quiet'], 180000);
  if (!pulled.ok) return { ok: false, error: tr('拉取失败：{error}', { error: pulled.err.split('\n').pop() }) };
  const after = (await git(['rev-parse', 'HEAD'])).out;
  if (before !== after) {
    // 一行写完，重启脚本用 sed 就能取出来
    const fromVersion = (await git(['show', `${before}:package.json`])).out.match(/"version":\s*"([^"]+)"/)?.[1] || '';
    fs.writeFileSync(PREV_FILE, JSON.stringify({ from: before, to: after, fromVersion, toVersion: version(), at: Date.now() }) + '\n');
  }
  return { ok: true, updated: before !== after, version: version() };
}

// 重启：在 ClawChat.app 里运行时，交给一个独立的脚本去退出应用、重新打包、再打开；
// Windows 上交给启动器：等旧服务退出后起一个新的（窗口里的页面会自己刷新）；
// 用 npm start 跑的，就自己重新起一个服务进程。stop：正常退出当前服务（会把正在干的活记成「被打断」）
export function scheduleRestart(stop) {
  const log = fs.openSync(path.join(DATA_DIR, 'update.log'), 'a');
  const env = { ...process.env, CLAWCHAT_NODE: process.execPath, CLAWCHAT_DATA: DATA_DIR };
  if (process.env.CLAWCHAT_APP === '1') {
    spawn('bash', [path.join(ROOT, 'scripts', 'restart-app.sh')], { cwd: ROOT, env, detached: true, stdio: ['ignore', log, log] }).unref();
    return;
  }
  if (IS_WIN) {
    spawn(process.execPath, [path.join(ROOT, 'windows', 'launch.js'), '--restart'], { cwd: ROOT, env, detached: true, windowsHide: true, stdio: ['ignore', log, log] }).unref();
  } else {
    spawn('bash', [path.join(ROOT, 'scripts', 'restart-server.sh')], { cwd: ROOT, env, detached: true, stdio: ['ignore', log, log] }).unref();
  }
  setTimeout(stop, 300);
}

// 校验安装包和校验值下载地址：只放行 GitHub 官方 HTTPS 域名，绝不接受外部传入的地址
export function isAllowedGithubUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    return WIN_SHELL_ALLOWED_HOSTS.has(host) || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

// 解析 SHA256SUMS.txt，兼容 UTF-8 BOM 与 CRLF / LF，按文件名精准匹配
export function parseSha256Sums(text, fileName) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (m && m[2].trim() === fileName) return m[1].toLowerCase();
  }
  return '';
}

async function fetchGithubSafe(url, { fetchImpl = fetch, headers = {}, maxRedirects = 5 } = {}) {
  let current = url;
  for (let i = 0; i <= maxRedirects; i++) {
    if (!isAllowedGithubUrl(current)) {
      const err = new Error(tr('安装包下载地址不在 GitHub 官方域名下，已取消下载'));
      err.status = 400;
      throw err;
    }
    const res = await fetchImpl(current, {
      redirect: 'manual',
      headers: { 'User-Agent': 'ClawChat', ...headers },
      signal: AbortSignal.timeout(120000),
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers?.get?.('location');
      if (!loc) {
        const err = new Error(tr('下载跳转地址无效，请稍后再试'));
        err.status = 502;
        throw err;
      }
      current = new URL(loc, current).href;
      continue;
    }
    return res;
  }
  const err = new Error(tr('下载跳转次数过多，已取消下载'));
  err.status = 502;
  throw err;
}

function defaultLaunchInstaller(exePath) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(exePath, [], { detached: true, stdio: 'ignore' });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    }, 150);
  });
}

let winShellBusy = false;

// Windows 老用户一键下载、校验并启动原生窗口安装程序（仅限本机 Windows 非原生窗口调用）
export async function installWindowsShell({
  platform = process.platform,
  shell = process.env.CLAWCHAT_SHELL || '',
  fetchImpl = fetch,
  tempDir = path.join(os.tmpdir(), 'clawchat-win-installer'),
  launchInstaller = defaultLaunchInstaller,
  onProgress = () => {},
} = {}) {
  if (platform !== 'win32') {
    return { ok: false, status: 400, error: tr('原生窗口安装包仅适用于 Windows 电脑') };
  }
  if (shell === 'tauri') {
    return { ok: false, status: 400, error: tr('当前已经在使用 Windows 原生窗口，无需重复安装') };
  }
  if (winShellBusy) {
    return { ok: false, status: 409, error: tr('正在下载原生窗口安装包，请稍候') };
  }
  winShellBusy = true;
  let partFile = '';
  try {
    onProgress({ phase: 'checking' });
    const listUrl = `https://api.github.com/repos/${WIN_SHELL_REPO}/releases?per_page=30`;
    const listRes = await fetchGithubSafe(listUrl, {
      fetchImpl,
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (listRes.status === 404) {
      return { ok: false, status: 404, error: tr('还没有发布过 Windows 原生窗口安装包，请稍后再试') };
    }
    if (!listRes.ok) {
      return { ok: false, status: 502, error: tr('暂时连不上 GitHub（HTTP {code}），请稍后再试', { code: listRes.status }) };
    }
    const releases = await listRes.json();
    const release = Array.isArray(releases)
      ? releases.find((r) => r && !r.draft && !r.prerelease && /^win-v\d/.test(String(r.tag_name || '')))
      : null;
    if (!release) {
      return { ok: false, status: 404, error: tr('还没有发布过 Windows 原生窗口安装包，请稍后再试') };
    }
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const safeExeName = (name) => typeof name === 'string' && /^ClawChat_[\w.-]+_x64-setup\.exe$/i.test(name) && !/[\\/:*?"<>|]/.test(name);
    const exeAsset = assets.find((a) => safeExeName(a?.name))
      || assets.find((a) => typeof a?.name === 'string' && /\.exe$/i.test(a.name) && !a.name.startsWith('.') && !/[\\/:*?"<>|]/.test(a.name));
    const sumsAsset = assets.find((a) => a?.name === 'SHA256SUMS.txt');
    if (!exeAsset?.browser_download_url || !sumsAsset?.browser_download_url) {
      return { ok: false, status: 502, error: tr('最新版本缺少安装包或校验文件，请稍后再试') };
    }
    if (!isAllowedGithubUrl(exeAsset.browser_download_url) || !isAllowedGithubUrl(sumsAsset.browser_download_url)) {
      return { ok: false, status: 400, error: tr('安装包下载地址不在 GitHub 官方域名下，已取消下载') };
    }

    const versionStr = String(release.tag_name).replace(/^win-v/, '');
    onProgress({ phase: 'verifying-meta', version: versionStr });
    const sumsRes = await fetchGithubSafe(sumsAsset.browser_download_url, { fetchImpl });
    if (!sumsRes.ok) {
      return { ok: false, status: 502, error: tr('下载校验文件失败（HTTP {code}），请稍后再试', { code: sumsRes.status }) };
    }
    const expectedHash = parseSha256Sums(await sumsRes.text(), exeAsset.name);
    if (!expectedHash) {
      return { ok: false, status: 502, error: tr('校验文件里找不到对应安装包的校验值，已取消下载') };
    }

    const exeRes = await fetchGithubSafe(exeAsset.browser_download_url, { fetchImpl });
    if (!exeRes.ok || !exeRes.body) {
      return { ok: false, status: 502, error: tr('下载安装包失败（HTTP {code}），请稍后再试', { code: exeRes.status }) };
    }
    const total = Number(exeRes.headers?.get?.('content-length')) || Number(exeAsset.size) || 0;
    if (total > WIN_SHELL_MAX_BYTES) {
      return { ok: false, status: 502, error: tr('安装包体积异常，已取消下载') };
    }

    const runDir = path.join(tempDir, `${release.tag_name.replace(/[^\w.-]/g, '_')}-${Date.now()}`);
    fs.mkdirSync(runDir, { recursive: true });
    partFile = path.join(runDir, `${exeAsset.name}.part`);
    const finalFile = path.join(runDir, exeAsset.name);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(partFile, { mode: 0o600 });
    let loaded = 0;
    let lastEmit = 0;
    onProgress({ phase: 'downloading', version: versionStr, loaded: 0, total, percent: 0 });
    try {
      for await (const chunk of exeRes.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        loaded += buf.length;
        if (loaded > WIN_SHELL_MAX_BYTES) {
          throw Object.assign(new Error(tr('安装包体积异常，已取消下载')), { status: 502 });
        }
        hash.update(buf);
        if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
        const now = Date.now();
        if (now - lastEmit >= 120 || (total > 0 && loaded >= total)) {
          lastEmit = now;
          const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
          onProgress({ phase: 'downloading', version: versionStr, loaded, total, percent });
        }
      }
      await new Promise((resolve, reject) => {
        out.once('error', reject);
        out.end(resolve);
      });
    } catch (err) {
      out.destroy();
      try { fs.rmSync(partFile, { force: true }); } catch {}
      partFile = '';
      throw err;
    }

    onProgress({ phase: 'verifying', version: versionStr, loaded, total, percent: 100 });
    const actualHash = hash.digest('hex');
    if (actualHash !== expectedHash) {
      try { fs.rmSync(partFile, { force: true }); } catch {}
      partFile = '';
      return { ok: false, status: 502, error: tr('安装包校验未通过，已删除损坏的文件，请重试') };
    }

    fs.renameSync(partFile, finalFile);
    partFile = '';
    onProgress({ phase: 'launching', version: versionStr });
    try {
      await launchInstaller(finalFile);
    } catch (err) {
      return { ok: false, status: 500, error: tr('安装包已下载好，但无法自动打开：{error}', { error: err?.message || String(err) }) };
    }
    onProgress({ phase: 'done', version: versionStr });
    return { ok: true, version: versionStr, tag: release.tag_name, file: finalFile };
  } catch (err) {
    if (partFile) {
      try { fs.rmSync(partFile, { force: true }); } catch {}
    }
    return { ok: false, status: err?.status || 502, error: err?.status ? err.message : tr('下载安装包失败：{error}', { error: err?.message || String(err) }) };
  } finally {
    winShellBusy = false;
  }
}
