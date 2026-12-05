import { tr } from './i18n.js';

// 只读官方发行信息：不运行 CLI、不登录，也不触发任何安装或自动更新。
// 来源按官方安装脚本核对（2026-12-06）；脚本仅当文本读取，绝不执行。
const TTL = 5 * 60 * 1000;
const FAILURE_TTL = 30 * 1000;
const MAX_BYTES = 256 * 1024;
const SOURCES = {
  claude: { url: 'https://downloads.claude.ai/claude-code-releases/latest', type: 'text' },
  codex: { url: 'https://registry.npmjs.org/@openai/codex/latest', type: 'npm', name: '@openai/codex' },
  gemini: { url: 'https://registry.npmjs.org/@google/gemini-cli/latest', type: 'npm', name: '@google/gemini-cli' },
  grok: { url: 'https://x.ai/cli/stable', type: 'text' },
  cursor: { url: 'https://cursor.com/install', type: 'cursor' },
};

export function normalizeVersion(raw) {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  const text = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
  const match = /^(?:(?:claude(?: code)?|codex(?:-cli)?|grok(?: build)?|agy|antigravity(?: cli)?|gemini(?:-cli)?|cursor(?:-agent| cli)?)\s+(?:version\s+)?)?v?(\d+\.\d+\.\d+(?:-[a-z\d]+(?:[.-][a-z\d]+)*)?)(?:\+[a-z\d.-]+)?(?:\s+\([^\r\n]*\))?$/i.exec(text);
  return match?.[1] || null;
}

// 返回 -1/0/1；Cursor 同一天不同构建没有可靠先后顺序，返回 null。
export function compareVersions(current, latest, cli) {
  if (cli === 'cursor') {
    const date = /^(\d{4})\.(\d{2})\.(\d{2})-([a-f\d]+)$/i;
    const a = date.exec(current || ''), b = date.exec(latest || '');
    if (!a || !b) return null;
    const dayA = a.slice(1, 4).join(''), dayB = b.slice(1, 4).join('');
    return dayA < dayB ? -1 : dayA > dayB ? 1 : a[4].toLowerCase() === b[4].toLowerCase() ? 0 : null;
  }
  const a = normalizeVersion(current), b = normalizeVersion(latest);
  if (!a || !b) return null;
  const split = (v) => { const i = v.indexOf('-'); return [v.slice(0, i < 0 ? v.length : i).split('.'), i < 0 ? [] : v.slice(i + 1).split('.')]; };
  const [coreA, preA] = split(a), [coreB, preB] = split(b);
  for (let i = 0; i < 3; i++) {
    const x = BigInt(coreA[i]), y = BigInt(coreB[i]);
    if (x !== y) return x < y ? -1 : 1;
  }
  if (!preA.length || !preB.length) return preA.length ? -1 : preB.length ? 1 : 0;
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    if (preA[i] === undefined) return -1;
    if (preB[i] === undefined) return 1;
    const x = preA[i], y = preB[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function sourceFor(cli, platform, arch) {
  if (cli === 'agy') {
    const os = { darwin: 'darwin', win32: 'windows', linux: 'linux' }[platform];
    const cpu = { x64: 'amd64', arm64: 'arm64' }[arch];
    if (!os || !cpu) return null;
    return { url: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${cpu}.json`, type: 'manifest' };
  }
  if (cli === 'cursor' && platform === 'win32') return { ...SOURCES.cursor, url: 'https://cursor.com/install?win32=true' };
  return SOURCES[cli] || null;
}

function parseLatest(text, spec) {
  if (spec.type === 'cursor') {
    // 只认官方脚本的固定下载前缀，不运行、不跟随其中的下载链接。
    const match = /https:\/\/downloads\.cursor\.com\/lab\/(\d{4}\.\d{2}\.\d{2}-[a-f\d]+)\//i.exec(text);
    if (!match) throw new Error('invalid-metadata');
    return match[1];
  }
  let value = text.trim();
  if (spec.type === 'npm' || spec.type === 'manifest') {
    const json = JSON.parse(text);
    if (spec.type === 'npm' && json.name !== spec.name) throw new Error('invalid-metadata');
    value = json.version;
  }
  // 这些端点均指向正式发行版；预览版或异常格式不能冒充最新正式版。
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) throw new Error('invalid-metadata');
  return value;
}

function reasonText(code) {
  switch (code) {
    case 'not-detected': return tr('程序信息尚未就绪，请稍后重试');
    case 'not-installed': return tr('尚未安装这个程序');
    case 'unsupported-source': return tr('当前程序没有可用的官方版本来源');
    case 'unknown-current-version': return tr('无法识别当前程序版本，请刷新程序列表后重试');
    case 'incomparable-version': return tr('当前构建与官方版本无法可靠比较');
    case 'timeout': return tr('检查官方版本超时，请稍后重试');
    case 'invalid-metadata': return tr('官方版本信息格式无法识别，请稍后重试');
    case 'network': return tr('暂时无法连接官方版本服务，请稍后重试');
    default: return '';
  }
}

export function createEngineUpdateChecker({ fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000, ttlMs = TTL, failureTtlMs = FAILURE_TTL, platform = process.platform, arch = process.arch } = {}) {
  const cache = new Map(), pending = new Map();
  async function metadata(spec, force) {
    const key = spec.url;
    const saved = cache.get(key);
    if (saved && saved.expires > now() && (!force || now() - saved.value.checkedAt < 15000)) return saved.value;
    if (pending.has(key)) return pending.get(key);
    const job = (async () => {
      const controller = new AbortController();
      let timer, timedOut = false;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error('timeout')); }, timeoutMs);
      });
      let value;
      try {
        const latestVersion = await Promise.race([deadline, (async () => {
          const response = await fetchImpl(key, { signal: controller.signal, redirect: 'error', headers: { accept: spec.type === 'npm' || spec.type === 'manifest' ? 'application/json' : 'text/plain', 'user-agent': 'ClawChat-version-check' } });
          if (!response.ok) throw new Error('network');
          if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('invalid-metadata');
          const chunks = [];
          let size = 0;
          for await (const chunk of response.body) {
            const buf = Buffer.from(chunk);
            size += buf.length;
            if (size > MAX_BYTES) { controller.abort(); throw new Error('invalid-metadata'); }
            chunks.push(buf);
          }
          return parseLatest(Buffer.concat(chunks).toString('utf8'), spec);
        })()]);
        value = { latestVersion, checkedAt: now(), reason: null };
      } catch (err) {
        value = { latestVersion: null, checkedAt: now(), reason: timedOut ? 'timeout' : err?.message === 'invalid-metadata' || err instanceof SyntaxError ? 'invalid-metadata' : 'network' };
      } finally { clearTimeout(timer); controller.abort(); }
      cache.set(key, { value, expires: now() + (value.reason ? failureTtlMs : ttlMs) });
      return value;
    })().finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  }
  return async function checkEngineUpdates(engines = {}, { force = false } = {}) {
    const updates = {};
    await Promise.all(['claude', 'codex', 'gemini', 'grok', 'cursor'].map(async (engine) => {
      const info = engines[engine] || {};
      const cli = engine === 'gemini' ? info.cli : engine;
      const current = normalizeVersion(info.version);
      const item = { engine, cli: cli || null, status: 'unavailable', current, latest: null, checkedAt: null, source: null, reason: '', reasonCode: null };
      updates[engine] = item;
      if (!engines[engine]) { item.reasonCode = 'not-detected'; return; }
      if (!info.path) { item.status = 'not_installed'; item.reasonCode = 'not-installed'; return; }
      const spec = sourceFor(cli, platform, arch);
      if (!spec) { item.reasonCode = 'unsupported-source'; return; }
      item.source = spec.url;
      const result = await metadata(spec, force);
      item.latest = result.latestVersion;
      item.checkedAt = result.checkedAt;
      item.reasonCode = result.reason;
      if (item.reasonCode) { item.status = 'error'; return; }
      const order = compareVersions(current, item.latest, cli);
      if (order === null) { item.reasonCode = current ? 'incomparable-version' : 'unknown-current-version'; return; }
      item.status = order < 0 ? 'update' : 'latest';
    }));
    for (const item of Object.values(updates)) item.reason = reasonText(item.reasonCode);
    for (const id of ['deepseek', 'glm', 'api']) updates[id] = { ...updates.claude, sharedFrom: 'claude' };
    return { checkedAt: now(), updates };
  };
}

export const checkEngineUpdates = createEngineUpdateChecker();
