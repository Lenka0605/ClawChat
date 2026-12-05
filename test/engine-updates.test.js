import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createEngineUpdateChecker, normalizeVersion, compareVersions } from '../lib/engine-updates.js';
import { setLang, getLang } from '../lib/i18n.js';

const installed = (version, extra = {}) => ({ path: '/fake/bin', version, ...extra });
const response = (text, status = 200) => new Response(text, { status });
const json = (body) => response(JSON.stringify(body));
const engines = {
  claude: installed('2.1.330 (Claude Code)'), codex: installed('codex-cli 0.171.0'),
  gemini: installed('1.5.25', { cli: 'agy' }), grok: installed('grok 1.0.88 (2fe3608f7398)'), cursor: installed('2026.11.13-eacade1'),
};
function officialReply(url) {
  if (url.includes('claude-code-releases')) return response('2.1.337\n');
  if (url.includes('@openai/codex')) return json({ name: '@openai/codex', version: '0.174.0' });
  if (url.includes('@google/gemini-cli')) return json({ name: '@google/gemini-cli', version: '0.34.0' });
  if (url.includes('/manifests/')) return json({ version: '1.5.25', url: 'https://unused.invalid/not-downloaded' });
  if (url.includes('x.ai')) return response('1.0.104');
  if (url.includes('cursor.com')) return response('DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.12.04-3564be9/${OS}/${ARCH}/agent-cli-package.tar.gz"');
  throw new Error(`意外来源：${url}`);
}

test('版本比较按数字、预览标识和 Cursor 日期处理，拒绝未知输出及同日不同构建', () => {
  for (const [raw, want] of [['2.1.330 (Claude Code)', '2.1.330'], ['codex-cli 0.171.0', '0.171.0'], ['grok 1.0.88 (abc123)', '1.0.88'], ['2026.11.13-eacade1', '2026.11.13-eacade1'], ['错误：请升级至 9.9.9', null]]) assert.equal(normalizeVersion(raw), want);
  assert.equal(compareVersions('1.9.99', '1.10.0'), -1);
  assert.equal(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
  assert.equal(compareVersions('1.1.0', '1.0.0'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('2026.11.13-eacade1', '2026.12.04-3564be9', 'cursor'), -1);
  assert.equal(compareVersions('2026.12.04-abcd', '2026.12.04-3564be9', 'cursor'), null);
  assert.equal(compareVersions('2026.12.04-abcd', '2026.12.04-abcd', 'cursor'), 0);
});

test('只查询官方元数据，八个结果正确，共用 Claude 结果，不下载或运行程序', async () => {
  const urls = [];
  const check = createEngineUpdateChecker({ platform: 'darwin', arch: 'arm64', now: () => 1765000000000, fetchImpl: async (url, options) => {
    urls.push(url); assert.equal(options.redirect, 'error'); assert.equal(options.method, undefined); return officialReply(url);
  } });
  const result = await check(engines);
  assert.equal(result.checkedAt, 1765000000000);
  assert.equal(urls.length, 5);
  assert.equal(result.updates.claude.status, 'update');
  assert.equal(result.updates.codex.current, '0.171.0');
  assert.equal(result.updates.codex.latest, '0.174.0');
  assert.equal(result.updates.gemini.status, 'latest');
  assert.equal(result.updates.gemini.cli, 'agy');
  assert.match(result.updates.gemini.source, /darwin_arm64\.json$/);
  assert.equal(result.updates.cursor.status, 'update');
  for (const id of ['deepseek', 'glm', 'api']) assert.deepEqual(result.updates[id], { ...result.updates.claude, sharedFrom: 'claude' });
});

test('Gemini 按当前实际命令选择来源，Windows 使用对应的清单及官方安装脚本', async () => {
  const urls = [];
  const check = createEngineUpdateChecker({ platform: 'win32', arch: 'x64', fetchImpl: async (url) => { urls.push(url); return officialReply(url); } });
  const first = await check({ gemini: installed('0.33.0', { cli: 'gemini' }) });
  assert.equal(first.updates.gemini.status, 'update');
  assert.match(first.updates.gemini.source, /@google\/gemini-cli\/latest$/);
  const second = await check({ gemini: installed('1.5.25', { cli: 'agy' }), cursor: engines.cursor });
  assert.match(second.updates.gemini.source, /windows_amd64\.json$/);
  assert.match(second.updates.cursor.source, /install\?win32=true$/);
  assert.equal(urls.length, 3);
});

test('未装、尚未探测及未知来源不发请求，未知当前版本或同日不同构建不误报最新', async () => {
  let count = 0;
  const check = createEngineUpdateChecker({ fetchImpl: async (url) => { count++; return officialReply(url); } });
  const first = await check({ claude: { path: null }, gemini: installed('1.0.0', { cli: 'other' }) });
  assert.equal(count, 0);
  assert.equal(first.updates.claude.status, 'not_installed');
  assert.equal(first.updates.codex.reasonCode, 'not-detected');
  assert.equal(first.updates.gemini.reasonCode, 'unsupported-source');
  const second = await check({ claude: installed('无法获得版本'), cursor: installed('2026.12.04-aaaa') });
  assert.equal(second.updates.claude.status, 'unavailable');
  assert.equal(second.updates.claude.reasonCode, 'unknown-current-version');
  assert.equal(second.updates.cursor.status, 'unavailable');
  assert.equal(second.updates.cursor.reasonCode, 'incomparable-version');
});

test('并发合并、五分钟缓存、强制检查限流；本机版本改变时立即重新比较', async () => {
  let count = 0, clock = 1765000000000;
  const check = createEngineUpdateChecker({ now: () => clock, fetchImpl: async (url) => { count++; await new Promise((r) => setTimeout(r, 5)); return officialReply(url); } });
  const info = { claude: engines.claude };
  await Promise.all(Array.from({ length: 12 }, () => check(info, { force: true })));
  assert.equal(count, 1);
  await check(info, { force: true }); assert.equal(count, 1);
  clock += 16000;
  await check(info); assert.equal(count, 1);
  await Promise.all([check(info, { force: true }), check(info, { force: true })]); assert.equal(count, 2);
  const updated = await check({ claude: installed('2.1.337') });
  assert.equal(updated.updates.claude.status, 'latest'); assert.equal(count, 2);
  clock += 300001;
  await check(info); assert.equal(count, 3);
});

test('网络失败、错误 JSON、假包名及不稳定版本失败关闭，失败短缓存后可恢复', async () => {
  for (const reply of [() => response('no', 503), () => json({ name: 'fake', version: '9.0.0' }), () => response('{invalid'), () => json({ name: '@openai/codex', version: '9.0.0-beta.1' }), () => { throw new Error('SECRET 不应暴露'); }]) {
    const check = createEngineUpdateChecker({ fetchImpl: reply });
    const { updates } = await check({ codex: engines.codex });
    assert.equal(updates.codex.status, 'error'); assert.equal(updates.codex.latest, null);
    assert.ok(updates.codex.reason); assert.doesNotMatch(updates.codex.reason, /SECRET/);
  }
  let clock = 1765000000000, count = 0;
  const check = createEngineUpdateChecker({ now: () => clock, fetchImpl: async (url) => ++count === 1 ? response('oops', 503) : officialReply(url) });
  await check({ claude: engines.claude });
  await check({ claude: engines.claude }); assert.equal(count, 1);
  clock += 30001;
  assert.equal((await check({ claude: engines.claude })).updates.claude.status, 'update');
  assert.equal(count, 2);
});

test('请求及正文读取都有超时，异常大正文也不会当成最新', async () => {
  for (const fetchImpl of [() => new Promise(() => {}), async () => ({ ok: true, headers: new Headers(), body: { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } } })]) {
    const check = createEngineUpdateChecker({ timeoutMs: 15, fetchImpl });
    const { updates } = await check({ claude: engines.claude });
    assert.equal(updates.claude.status, 'error'); assert.equal(updates.claude.reasonCode, 'timeout');
  }
  const check = createEngineUpdateChecker({ fetchImpl: async () => response('1'.repeat(256 * 1024 + 1)) });
  const { updates } = await check({ claude: engines.claude });
  assert.equal(updates.claude.reasonCode, 'invalid-metadata');
});

test('失败提示支持中英文，新增后端的所有中文提示都有译文', async () => {
  const original = getLang();
  try {
    const check = createEngineUpdateChecker({ fetchImpl: async () => { throw new Error('network'); } });
    setLang('zh'); assert.match((await check({ claude: engines.claude })).updates.claude.reason, /官方/);
    setLang('en'); assert.match((await check({ claude: engines.claude })).updates.claude.reason, /official/);
    const dict = JSON.parse(fs.readFileSync(new URL('../public/locales/en/engine-update-server.json', import.meta.url), 'utf8'));
    const source = fs.readFileSync(new URL('../lib/engine-updates.js', import.meta.url), 'utf8');
    for (const [, key] of source.matchAll(/tr\('([^']+)'\)/g)) assert.ok(dict[key], `缺少译文：${key}`);
  } finally { setLang(original); }
});
