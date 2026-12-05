import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

// 隔离所有本地目录与配置，不碰老板真实登录和配置
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-audit-fixes-'));
process.env.CLAWCHAT_HOME = path.join(root, 'data');
process.env.CODEX_HOME = path.join(root, 'codex-home');
process.env.GEMINI_CLI_HOME = path.join(root, 'gemini-home');
delete process.env.GEMINI_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.CLAWCHAT_API_BASE;
delete process.env.CLAWCHAT_API_KEY;

const { saveConfig } = await import('../lib/store.js');
const { runCursor } = await import('../lib/cursor.js');
const { runAntigravity, agyState } = await import('../lib/antigravity.js');
const { runGeminiApi } = await import('../lib/gemini.js');
const { runCodexServer } = await import('../lib/codex.js');
const { startApiBridge, stopApiBridge, apiBridgeToken } = await import('../lib/api-bridge.js');
const { PROVIDERS, fetchProviderModels, providerModels } = await import('../lib/providers.js');
const { sessionUsage, probeModel, runAgent } = await import('../lib/agents.js');

const project = path.join(root, 'project');
fs.mkdirSync(project, { recursive: true });
const room = { id: 'room-audit', cwd: project, permission: 'project', models: {} };

after(() => {
  stopApiBridge();
  fs.rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.GOOGLE_API_KEY;
});

function makeFakeBin(dir, name, code) {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(script, code);
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(script).href)});\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"%~dp0\\${name}.mjs" %*\r\n`);
  return process.platform === 'win32' ? path.join(dir, `${name}.cmd`) : bin;
}

// ---------- 第 1 项 + 第 8 项：Cursor onStderr Node Warning 与 -- 分隔符 ----------

test('BUG-1 & BUG-8：Cursor stderr 只有 Node Warning 不误杀进程，真 429 仍提前中止，且用 -- 隔离提示词', async () => {
  const sid = '11111111-1111-4111-8111-111111111111';
  let capturedArgs = null;
  let killed = false;
  const h1 = runCursor({ room, prompt: '--unknown-flag-style-prompt' }, {
    which: () => '/fake/cursor-agent',
    spawnJsonl(_bin, args, { onStderr, onEvent }) {
      capturedArgs = args;
      return {
        kill() { killed = true; },
        done: Promise.resolve().then(() => {
          onStderr('(node:12345) ExperimentalWarning: SQLite is an experimental feature\n(Use `node --trace-warnings ...` to show where the warning was created)\n');
          onEvent({ type: 'system', subtype: 'init', session_id: sid, model: 'auto' });
          onEvent({ type: 'result', subtype: 'success', is_error: false, result: '正常完成', session_id: sid });
          return { code: 0, signal: null, stderr: '' };
        }),
      };
    },
  });
  const r1 = await h1.done;
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r1.text, '正常完成');
  assert.equal(killed, false);
  assert.deepEqual(capturedArgs.slice(-2), ['--', '--unknown-flag-style-prompt']);

  // Warning 后面夹着真正的 429 报错：仍应提前中止并映射到中文额度提示
  let killed2 = false;
  const h2 = runCursor({ room, prompt: '继续' }, {
    which: () => '/fake/cursor-agent',
    spawnJsonl(_bin, _args, { onStderr }) {
      return {
        kill() { killed2 = true; },
        done: Promise.resolve().then(async () => {
          onStderr('(node:1) MaxListenersExceededWarning: leak\nError: You have exceeded your usage limit (429)\n');
          await Promise.resolve();
          return { code: 1, signal: null, stderr: '' };
        }),
      };
    },
  });
  const r2 = await h2.done;
  assert.equal(r2.ok, false);
  assert.match(r2.error, /额度/);
  assert.equal(killed2, true);
});

// ---------- 第 2 项：Antigravity 启动竞态（agyState.version === null） ----------

test('BUG-2：detectGemini 未完成前 agyState.version 为 null 时按需探测版本，新版放行、旧版拦下', async () => {
  const prev = agyState.version;
  const okBin = makeFakeBin(path.join(root, 'agy-ok'), 'agy', `if (process.argv.includes('--version')) { console.log('1.5.0-fake'); process.exit(0); }`);
  const oldBin = makeFakeBin(path.join(root, 'agy-old'), 'agy', `if (process.argv.includes('--version')) { console.log('1.0.16'); process.exit(0); }`);
  try {
    agyState.version = null;
    const rOk = await runAntigravity({ room, prompt: '开机首轮' }, {
      which: () => okBin,
      spawnJsonl(_bin, _args, { onEvent }) {
        return {
          kill() {}, end() {},
          done: Promise.resolve().then(() => {
            onEvent({ event: 'init', conversation_id: 'boot-ok', init: { model: 'gemini-3.8-flash-medium' } });
            onEvent({ event: 'result', result: { conversation_id: 'boot-ok', status: 'SUCCESS', response: '已放行' } });
            return { code: 0, stderr: '' };
          }),
        };
      },
    }).done;
    assert.equal(rOk.ok, true, rOk.error);
    assert.equal(rOk.text, '已放行');
    assert.equal(agyState.version, '1.5.0-fake');

    agyState.version = null;
    const rOld = await runAntigravity({ room, prompt: '旧版测试' }, {
      which: () => oldBin,
      spawnJsonl() { throw new Error('旧版不应启动正式进程'); },
    }).done;
    assert.equal(rOld.ok, false);
    assert.match(rOld.error, /1\.0\.16/);
    assert.match(rOld.error, /agy update/);

    // 异步不阻塞主线程：假 CLI 延迟 300ms 时，runAntigravity 必须立即返回且不阻塞 20ms 定时器
    const slowBin = makeFakeBin(path.join(root, 'agy-slow'), 'agy', `if (process.argv.includes('--version')) { setTimeout(() => { console.log('1.5.0-slow'); process.exit(0); }, 300); }`);
    agyState.version = null;
    let heartbeat = false;
    const hb = setTimeout(() => { heartbeat = true; }, 20);
    const t0 = performance.now();
    const hSlow = runAntigravity({ room, prompt: '异步探测' }, {
      which: () => slowBin,
      spawnJsonl(_bin, _args, { onEvent }) {
        return {
          kill() {}, end() {},
          done: Promise.resolve().then(() => {
            onEvent({ event: 'init', conversation_id: 'boot-slow', init: { model: 'gemini-3.8-flash-medium' } });
            onEvent({ event: 'result', result: { conversation_id: 'boot-slow', status: 'SUCCESS', response: '异步放行' } });
            return { code: 0, stderr: '' };
          }),
        };
      },
    });
    const syncMs = performance.now() - t0;
    assert.ok(syncMs < 150, `版本探测不得阻塞主线程（实际耗时 ${Math.round(syncMs)}ms）`);
    assert.equal(hSlow.steer('探测期插话'), false, '探测未完成时插话返回 false 由 hub 排队');
    const rSlow = await hSlow.done;
    clearTimeout(hb);
    assert.equal(heartbeat, true, '等待版本探测期间事件循环定时器必须能正常执行');
    assert.equal(rSlow.ok, true, rSlow.error);
    assert.equal(rSlow.text, '异步放行');

    // 等待探测期间被停止：立刻中止探测、不启动正式进程，返回已停止
    agyState.version = null;
    let spawnedFormal = false;
    const hStop = runAntigravity({ room, prompt: '探测中被停' }, {
      which: () => slowBin,
      spawnJsonl() { spawnedFormal = true; throw new Error('探测期间已停止，不应启动正式进程'); },
    });
    await new Promise((r) => setTimeout(r, 30));
    hStop.kill();
    const rStop = await hStop.done;
    assert.equal(rStop.ok, false);
    assert.match(rStop.error, /已停止/);
    assert.equal(spawnedFormal, false);
  } finally {
    agyState.version = prev;
  }
});

// ---------- 第 3 项 + 第 4 项：api-bridge 工具名分片拼接、空工具名、重复 index 冲突严格拒绝 ----------

test('BUG-3 & BUG-4：转接器拼接分片工具名、拒绝空工具名，并在重复 index 无 id 分片时严格拒绝不猜归属', async () => {
  let script = null;
  let upstreamAborted = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.on('close', () => { if (!res.writableFinished) upstreamAborted += 1; });
      script(req, res);
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${upstream.address().port}/v1`;
  const bridge = await startApiBridge(() => ({ base, key: 'k', model: () => ({ vision: false, maxOutput: 1000, thinking: false }) }), { dataDir: path.join(root, 'bridge-data') });
  const delta = (d, finish = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
  const sse = (res, chunks) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  };
  const call = async (body = {}) => {
    const res = await fetch(`${bridge.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiBridgeToken('room-audit:api')}` },
      body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'BashTool', input_schema: { type: 'object' } }], ...body }),
    });
    const text = await res.text();
    const events = text.split('\n\n').filter((b) => b.includes('data:')).map((b) => JSON.parse(b.split('\n').find((l) => l.startsWith('data:')).slice(5)));
    return { status: res.status, text, events };
  };
  try {
    // 1) 工具名分三片下发：完整拼接
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ index: 0, id: 'call_split', function: { name: 'Ba', arguments: '{"cmd":' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: 'sh', arguments: '"ls' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: 'Tool', arguments: '"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const r1 = await call();
    assert.equal(r1.status, 200);
    assert.ok(!r1.events.some((e) => e.type === 'error'));
    const block = r1.events.find((e) => e.content_block?.type === 'tool_use')?.content_block;
    assert.equal(block?.name, 'BashTool');
    assert.deepEqual(JSON.parse(r1.events.find((e) => e.delta?.type === 'input_json_delta').delta.partial_json), { cmd: 'ls' });

    // 2) 空工具名：在收尾校验阶段发出 error 事件拒绝执行，不发 tool_use 或 message_stop
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ index: 0, id: 'call_empty', function: { name: '   ', arguments: '{}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const rEmpty = await call();
    assert.ok(rEmpty.events.some((e) => e.type === 'error' && /缺少工具名/.test(e.error?.message || '')));
    assert.ok(!rEmpty.events.some((e) => e.type === 'message_stop'));
    assert.ok(!rEmpty.events.some((e) => e.content_block?.type === 'tool_use'));

    // 3) 重复 index: 0 碰撞后出现不带 id 的分片：严格拒绝，绝不猜归属，且中止上游
    const beforeAbort = upstreamAborted;
    script = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(delta({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Bash', arguments: '{"cmd":"ls' } }] }))}\n\n`);
      res.write(`data: ${JSON.stringify(delta({ tool_calls: [{ index: 0, id: 'call_2', function: { name: 'Read', arguments: '{"path":"/a' } }] }))}\n\n`);
      res.write(`data: ${JSON.stringify(delta({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] }))}\n\n`);
      // 不主动 end，验证转接器会主动中止上游请求
    };
    const rAmbiguous = await call();
    assert.equal(rAmbiguous.status, 502);
    assert.match(rAmbiguous.text, /序号冲突/);
    assert.ok(!rAmbiguous.events.some((e) => e.content_block?.type === 'tool_use'));
    for (let i = 0; i < 40 && upstreamAborted === beforeAbort; i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(upstreamAborted, beforeAbort + 1);

    // 4) 对照：同 index: 0 但后续每个分片都明确带 id 时无歧义，正常拼接通过
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Bash', arguments: '{"cmd":' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'call_2', function: { name: 'Read', arguments: '{"path":' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'call_1', function: { arguments: '"ls"}' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'call_2', function: { arguments: '"/a"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const rExplicit = await call();
    assert.equal(rExplicit.status, 200);
    assert.ok(!rExplicit.events.some((e) => e.type === 'error'));
    assert.deepEqual(rExplicit.events.filter((e) => e.delta?.type === 'input_json_delta').map((e) => JSON.parse(e.delta.partial_json)), [{ cmd: 'ls' }, { path: '/a' }]);

    // 5) 上游索引与内部槽号隔离：b 因重复 index:0 新开条目，随后 c 使用上游 index:1，c 的无 id 分片绝不能串写进 b
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'Read', arguments: '{}' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'b', function: { name: 'Bash', arguments: '{"command":' } }] }),
      delta({ tool_calls: [{ index: 1, id: 'c', function: { name: 'Read', arguments: '{"file_path":' } }] }),
      delta({ tool_calls: [{ index: 1, function: { arguments: '"/tmp/from-c"}' } }] }),
      delta({ tool_calls: [{ index: 1, id: 'c', function: { arguments: '"/tmp/explicit-c"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const rCross = await call({ stream: false });
    assert.equal(rCross.status, 502, 'b 未闭合且 c 参数损坏，整轮必须拒绝而不能串写给 b');
    assert.ok(!rCross.text.includes('"tool_use"'));

    // 6) 上游索引独立映射：b 因重复 index:0 独立建槽且自身完整，c(index:1) 的无 id 后续分片精确归属 c
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'Read', arguments: '{}' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'b', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] }),
      delta({ tool_calls: [{ index: 1, id: 'c', function: { name: 'Read', arguments: '{"file_path":' } }] }),
      delta({ tool_calls: [{ index: 1, function: { arguments: '"/tmp/from-c"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const rIsolated = await call();
    assert.equal(rIsolated.status, 200);
    assert.ok(!rIsolated.events.some((e) => e.type === 'error'));
    assert.deepEqual(
      rIsolated.events.filter((e) => e.delta?.type === 'input_json_delta').map((e) => JSON.parse(e.delta.partial_json)),
      [{}, { command: 'ls' }, { file_path: '/tmp/from-c' }],
    );

    // 7) 已有 index 冲突后出现既无 id 也无 index 的分片：直接拒绝
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'Read', arguments: '{}' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'b', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] }),
      delta({ tool_calls: [{ function: { arguments: ' ' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const rNoIdNoIdx = await call();
    assert.equal(rNoIdNoIdx.status, 502);
    assert.match(rNoIdNoIdx.text, /序号冲突/);

    // 8) 两个不带 index 的不同 id 调用后出现既无 id 也无 index 的分片：多候选不能猜归属，直接拒绝
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ id: 'a', function: { name: 'Bash', arguments: '{"command":"/tmp/explicit-a"}' } }] }),
      delta({ tool_calls: [{ id: 'b', function: { name: 'Read', arguments: '{"file_path":' } }] }),
      delta({ tool_calls: [{ function: { arguments: '"/tmp/unlabelled"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const rMultiNoIdx = await call({ stream: false });
    assert.equal(rMultiNoIdx.status, 502);
    assert.match(rMultiNoIdx.text, /序号冲突/);
    assert.ok(!rMultiNoIdx.text.includes('"tool_use"'));

    // 9) 对照：单个不带 index 的调用，后续无 id 无 index 分片只有唯一候选，正常拼接通过
    script = (_req, res) => sse(res, [
      delta({ tool_calls: [{ id: 'only_one', function: { name: 'Read', arguments: '{"file_path":' } }] }),
      delta({ tool_calls: [{ function: { arguments: '"/tmp/solo"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    const rSoloNoIdx = await call();
    assert.equal(rSoloNoIdx.status, 200);
    assert.ok(!rSoloNoIdx.events.some((e) => e.type === 'error'));
    assert.deepEqual(rSoloNoIdx.events.filter((e) => e.delta?.type === 'input_json_delta').map((e) => JSON.parse(e.delta.partial_json)), [{ file_path: '/tmp/solo' }]);
  } finally {
    stopApiBridge();
    upstream.close();
  }
});

// ---------- 第 5 项：providers.js 按地址隔离在线模型目录缓存 ----------

test('BUG-5：fetchProviderModels 校验未保存新地址不污染旧地址缓存，保存切换后直接命中新地址缓存', async () => {
  const serve = (models) => new Promise((resolve) => {
    const s = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: models }));
    });
    s.listen(0, '127.0.0.1', () => resolve({ server: s, base: `http://127.0.0.1:${s.address().port}/v1` }));
  });
  const a = await serve([{ id: 'model-a', name: 'Model A', context_window: 128000 }]);
  const b = await serve([{ id: 'model-b', name: 'Model B', context_window: 256000 }]);
  try {
    saveConfig({ apiBase: a.base, apiKey: 'key-a' });
    const resA = await fetchProviderModels(PROVIDERS.api, 'key-a');
    assert.deepEqual(resA.models.map((m) => m.id), ['model-a']);
    assert.deepEqual(providerModels(PROVIDERS.api).map((m) => m.id), ['model-a']);

    // 校验未保存的新地址 b（带末尾斜杠也应正确规范化）
    const resB = await fetchProviderModels(PROVIDERS.api, 'key-b', `${b.base}/`);
    assert.deepEqual(resB.models.map((m) => m.id), ['model-b']);
    // 还没保存：当前运行中的平台缓存仍是 model-a，未被污染
    assert.deepEqual(providerModels(PROVIDERS.api).map((m) => m.id), ['model-a']);

    // 保存切换到 b：立刻命中新地址 b 的缓存
    saveConfig({ apiBase: b.base, apiKey: 'key-b' });
    assert.deepEqual(providerModels(PROVIDERS.api).map((m) => m.id), ['model-b']);
  } finally {
    saveConfig({ apiBase: '', apiKey: '' });
    a.server.close();
    b.server.close();
  }
});

// ---------- 第 6 项：codexSessionFile 不永久缓存 null ----------

test('BUG-6：Codex 会话文件延迟落盘时，先查返回 null 不会永久锁死缓存，落盘后能读出图片用量', async () => {
  const sid = 'delayed-codex-session-001';
  assert.equal(await sessionUsage('gpt', sid), null);
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '06');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-12-06-${sid}.jsonl`), `${JSON.stringify({ type: 'response_item', payload: { image_url: 'data:image/png;base64,ABCDEFGH' } })}\n`);
  const usage = await sessionUsage('gpt', sid);
  assert.equal(usage?.images, 8);
});

// ---------- 第 7 项：Cursor / Antigravity / Gemini API 续聊会话编号漂移校验 ----------

test('BUG-7：Cursor、Antigravity、Gemini API 续聊遇到会话编号漂移均返回 sessionMismatch 并中止进程', async () => {
  // 1) Cursor 续聊漂移
  const curOld = '22222222-2222-4222-8222-222222222222';
  const curNew = '33333333-3333-4333-8333-333333333333';
  let curKilled = false;
  const curRes = await runCursor({ room, session: curOld, prompt: '续聊' }, {
    which: () => '/fake/cursor-agent',
    spawnJsonl(_bin, _args, { onEvent }) {
      return {
        kill() { curKilled = true; },
        done: Promise.resolve().then(async () => {
          onEvent({ type: 'system', subtype: 'init', session_id: curNew, model: 'auto' });
          onEvent({ type: 'result', subtype: 'success', is_error: false, result: '跑偏了', session_id: curNew, usage: { inputTokens: 10 } });
          await Promise.resolve();
          return { code: 0, signal: null, stderr: '' };
        }),
      };
    },
  }).done;
  assert.equal(curRes.ok, false);
  assert.equal(curRes.sessionMismatch, true);
  assert.equal(curRes.session, curOld);
  assert.equal(curKilled, true);
  assert.equal(fs.existsSync(path.join(process.env.CLAWCHAT_HOME, 'cursor', 'usage', `${curNew}.json`)), false);

  // 2) Antigravity 续聊漂移
  const prevVer = agyState.version;
  agyState.version = '1.5.0-fake';
  let agyKilled = false;
  try {
    const agyRes = await runAntigravity({ room, session: 'agy:conv-old', prompt: '续聊' }, {
      which: () => '/fake/agy',
      spawnJsonl(_bin, _args, { onEvent }) {
        return {
          kill() { agyKilled = true; }, end() {},
          done: Promise.resolve().then(async () => {
            onEvent({ event: 'init', conversation_id: 'conv-new', init: { model: 'gemini-3.8-flash-medium' } });
            onEvent({ event: 'result', result: { conversation_id: 'conv-new', status: 'SUCCESS', response: '跑偏了' } });
            await Promise.resolve();
            return { code: 0, stderr: '' };
          }),
        };
      },
    }).done;
    assert.equal(agyRes.ok, false);
    assert.equal(agyRes.sessionMismatch, true);
    assert.equal(agyRes.session, 'agy:conv-old');
    assert.equal(agyKilled, true);
    assert.equal(fs.existsSync(path.join(process.env.CLAWCHAT_HOME, 'gemini', 'antigravity', 'conv-new.json')), false);
  } finally {
    agyState.version = prevVer;
  }

  // 3) Gemini API 续聊漂移
  const archiveDir = path.join(process.env.CLAWCHAT_HOME, 'gemini', 'sessions');
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, 'gem-old.json'), JSON.stringify({ sessionId: 'gem-old', messages: [] }));
  let gemKilled = false;
  const gemRes = await runGeminiApi({ room, session: 'gem-old', prompt: '续聊' }, {
    which: () => '/fake/gemini',
    spawnJsonl(_bin, _args, { onEvent }) {
      return {
        kill() { gemKilled = true; },
        done: Promise.resolve().then(async () => {
          onEvent({ type: 'init', session_id: 'gem-new', model: 'gemini-2.5-pro' });
          onEvent({ type: 'message', role: 'assistant', content: '跑偏了', delta: false });
          onEvent({ type: 'result', status: 'success' });
          await Promise.resolve();
          return { code: 0, stderr: '' };
        }),
      };
    },
  }).done;
  assert.equal(gemRes.ok, false);
  assert.equal(gemRes.sessionMismatch, true);
  assert.equal(gemRes.session, 'gem-old');
  assert.equal(gemKilled, true);
  assert.equal(fs.existsSync(path.join(archiveDir, 'gem-new.json')), false);
});

// ---------- 第 9 项：Codex writerFork 失败/停止清理新 sid 用量且不泄漏新 sid ----------

test('BUG-9：Codex 写锁分叉后本轮失败或被停止，清理新分叉的用量文件并保留原会话与用量', async () => {
  const usageFile = (id) => path.join(process.env.CLAWCHAT_HOME, 'codex-usage', `${id}.json`);
  fs.mkdirSync(path.dirname(usageFile('x')), { recursive: true });
  const origSid = 'orig-locked-thread';
  fs.writeFileSync(usageFile(origSid), JSON.stringify({ images: 10, used: 100, window: 65536 }));

  for (const mode of ['fail', 'stop']) {
    const forkedSid = `forked-${mode}-thread`;
    const handle = runCodexServer({ room, session: origSid, prompt: '继续', onStep() {} }, {
      bin: '假 codex', args: [], unwrapShell: (x) => x,
      spawnJsonl(_bin, _args, { onEvent }) {
        let finish;
        const done = new Promise((r) => { finish = r; });
        return {
          done,
          kill() { finish({ code: 0, stderr: '' }); },
          end() { finish({ code: 0, stderr: '' }); },
          write(line) {
            const m = JSON.parse(line);
            queueMicrotask(() => {
              if (m.method === 'initialize') onEvent({ id: m.id, result: {} });
              else if (m.method === 'thread/resume') onEvent({ id: m.id, error: { message: 'failed to acquire session writer lock' } });
              else if (m.method === 'thread/read') onEvent({ id: m.id, result: { thread: { id: origSid, model: 'gpt-5', reasoningEffort: 'high' } } });
              else if (m.method === 'thread/fork') onEvent({ id: m.id, result: { thread: { id: forkedSid, forkedFromId: origSid }, model: 'gpt-5', reasoningEffort: 'high' } });
              else if (m.method === 'turn/start') {
                onEvent({ id: m.id, result: { turn: { id: 'turn-1' } } });
                onEvent({ method: 'thread/tokenUsage/updated', params: { threadId: forkedSid, tokenUsage: { last: { totalTokens: 500 }, modelContextWindow: 65536 } } });
                if (mode === 'fail') {
                  onEvent({ method: 'turn/completed', params: { threadId: forkedSid, turn: { id: 'turn-1', status: 'failed', error: { message: 'boom' } } } });
                } else {
                  setTimeout(() => handle.kill(), 20);
                }
              }
            });
            return true;
          },
        };
      },
    });
    const res = await handle.done;
    assert.equal(res.ok, false);
    assert.equal(res.session, origSid, `${mode} 场景不应把未落库的新分叉编号返回给调用方`);
    assert.equal(fs.existsSync(usageFile(forkedSid)), false, `${mode} 场景必须清掉新分叉的用量文件`);
    assert.equal(fs.existsSync(usageFile(origSid)), true, `${mode} 场景不得破坏原会话用量`);
  }
});

// ---------- 第 10 项：Antigravity 围栏代码块里的 [PASS] 不误删 ----------

test('BUG-10：Antigravity 过滤代码块外多余 [PASS]，但完整保留围栏代码块内部的 [PASS]', async () => {
  const prevVer = agyState.version;
  agyState.version = '1.5.0-fake';
  const reply = [
    '[PASS]',
    '规则说明如下：',
    '```text',
    '第一行',
    '[PASS]',
    '第三行',
    '```',
    '~~~md',
    '  [PASS]  ',
    '~~~',
    '  [PASS]  ',
    '结束。',
  ].join('\n');
  try {
    const res = await runAntigravity({ room, prompt: '解释 PASS 标记' }, {
      which: () => '/fake/agy',
      spawnJsonl(_bin, _args, { onEvent }) {
        return {
          kill() {}, end() {},
          done: Promise.resolve().then(() => {
            onEvent({ event: 'init', conversation_id: 'pass-fence', init: { model: 'gemini-3.8-flash-medium' } });
            onEvent({ event: 'result', result: { conversation_id: 'pass-fence', status: 'SUCCESS', response: reply } });
            return { code: 0, stderr: '' };
          }),
        };
      },
    }).done;
    assert.equal(res.ok, true);
    assert.equal(res.text, [
      '规则说明如下：',
      '```text',
      '第一行',
      '[PASS]',
      '第三行',
      '```',
      '~~~md',
      '  [PASS]  ',
      '~~~',
      '结束。',
    ].join('\n'));
  } finally {
    agyState.version = prevVer;
  }
});

// ---------- 疑点 B：probeModel 对 api 前置检查 & DeepSeek 1M 传 providerModelArg ----------

test('疑点 B：probeModel 对 api 未填地址直接拦截不启子进程；DeepSeek 1M 模型传 [1m] 参数', async () => {
  const binDir = path.join(root, 'probe-claude-bin');
  const logFile = path.join(root, 'probe-claude.jsonl');
  makeFakeBin(binDir, 'claude', `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), base: process.env.ANTHROPIC_BASE_URL }) + '\\n');
    console.log(JSON.stringify({ type: 'system', subtype: 'init', model: process.argv[process.argv.indexOf('--model') + 1] }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }));
  `);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
  try {
    saveConfig({ apiKey: 'k-api', apiBase: '', deepseekKey: 'k-ds' });
    const noBase = await probeModel('api', 'some-model');
    assert.equal(noBase.ok, false);
    assert.match(noBase.error, /API 平台的地址/);
    assert.equal(fs.existsSync(logFile), false, '未填 API 地址前不得启动 claude 子进程');

    const ds = await probeModel('deepseek', 'deepseek-flash');
    assert.equal(ds.ok, true, ds.error);
    assert.equal(ds.model, 'deepseek-flash');
    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].argv[calls[0].argv.indexOf('--model') + 1], 'deepseek-flash[1m]');
  } finally {
    process.env.PATH = oldPath;
    saveConfig({ apiKey: '', apiBase: '', deepseekKey: '' });
  }
});

// ---------- 疑点 C：runClaude 插话触发新回合后允许继续二次插话 ----------

test('疑点 C：runClaude 插话触发第二轮后恢复接收插话，支持二次插话并合并两轮回复', async () => {
  const binDir = path.join(root, 'steer-claude-bin');
  const seenFile = path.join(root, 'steer-inputs.jsonl');
  makeFakeBin(binDir, 'claude', `
    import fs from 'node:fs';
    import readline from 'node:readline';
    const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const sid = 'claude-steer-sid';
    const rl = readline.createInterface({ input: process.stdin });
    let count = 0;
    let secondTimer = null;
    send({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6' });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      count += 1;
      const msg = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ count, content: msg.message?.content }) + '\\n');
      if (count === 1) {
        setTimeout(() => {
          send({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: '第一轮答复' }] } });
          send({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: '第一轮答复' });
        }, 120);
      } else if (count === 2) {
        // 模拟插话触发第二轮（赶在第一轮 result 后 80ms 开始），等待二次插话
        setTimeout(() => {
          send({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: '开始处理第一条插话' }] } });
          secondTimer = setTimeout(() => {
            send({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: '第二轮超时结束' });
          }, 800);
        }, 200);
      } else if (count === 3) {
        clearTimeout(secondTimer);
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: '收到第二条插话并完成' });
      }
    });
    rl.on('close', () => process.exit(0));
  `);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
  try {
    const steps = [];
    const handle = runAgent('claude', { room, prompt: '第一条任务', onStep: (s) => steps.push(s) });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(handle.steer('第一条插话'), true);
    // 等第二轮开始（出现「开始处理第一条插话」步骤）
    const deadline = Date.now() + 5000;
    while (!steps.some((s) => s.text === '开始处理第一条插话')) {
      assert.ok(Date.now() < deadline, '等待第二轮开始超时');
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(handle.steer('第二条插话'), true, '第二轮开始后应恢复允许再次插话');
    const res = await handle.done;
    assert.equal(res.ok, true, res.error);
    assert.match(res.text, /第一轮答复/);
    assert.match(res.text, /收到第二条插话并完成/);
    const inputs = fs.readFileSync(seenFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(inputs.length, 3);
  } finally {
    process.env.PATH = oldPath;
  }
});
