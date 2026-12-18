import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';

async function until(check) {
  for (let i = 0; i < 240; i++) {
    const result = await check();
    if (result) return result;
    await pause(50);
  }
  assert.fail('等待假实例超时');
}

test('多开速度：群设置、私聊、模型切换和每轮实际速度各自独立', { skip: process.platform === 'win32', timeout: 45000 }, async (t) => {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-member-speed-'));
  const log = path.join(home, 'rpc.jsonl');
  const grokHome = path.join(home, 'grok-test');
  fs.mkdirSync(grokHome);
  fs.writeFileSync(path.join(grokHome, 'auth.json'), JSON.stringify({ 'https://auth.x.ai::fake': { key: 'fake-oauth', auth_mode: 'oidc' } }));
  fs.mkdirSync(path.join(home, 'codex'));
  fs.writeFileSync(path.join(home, 'codex/config.toml'), 'model = "gpt-6.3-astra"\nservice_tier = "priority"\n');
  // 旧版本一键移除后，磁盘上可能还留着已离群成员的快速设置。
  fs.writeFileSync(path.join(home, 'rooms.json'), JSON.stringify([{
    id: 'legacy', name: '旧群', members: ['claude'], cwd: home, fast: { gpt: true },
    dmSettings: { gpt: { fast: true, model: 'gpt-6.1-sol' } },
  }, {
    id: 'retired', name: '旧型号', members: ['claude', 'grok'], cwd: home,
    models: { grok: 'grok-4.7-build-fast', api: 'old-api-model' }, efforts: { grok: 'high' },
  }]));
  const child = spawn('bash', ['scripts/run-fake.sh', String(port)], {
    cwd: new URL('../', import.meta.url), stdio: 'ignore',
    env: { ...process.env, CLAWCHAT_FAKE_HOME: home, FAKE_CODEX_RPC_SCENARIO: 'speed', FAKE_CODEX_RPC_LOG: log, FAKE_CODEX_SECS: '0.05', FAKE_GROK_SECS: '0.05', GROK_HOME: grokHome },
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  async function api(method, route, body, status = 200) {
    const res = await fetch('http://127.0.0.1:' + port + '/api/' + route, {
      method, headers: { 'X-ClawChat': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data.error));
    return data;
  }
  const state = await until(async () => {
    const s = await api('GET', 'state').catch(() => null);
    return s?.engines?.codex?.version && s;
  });
  for (const name of ['codex', 'claude', 'grok']) assert.ok(state.engines[name].path.endsWith('/scripts/fake/' + name));
  assert.equal(state.engines.codex.models.length, 3);
  await t.test('建群和编辑只校验勾选成员，忽略旧页面提交的隐藏模型和思考强度', async () => {
    const members = ['claude', 'gpt'];
    const stale = { models: { grok: 'grok-4.7-build-fast', cursor: '旧型号' }, efforts: { grok: '无效档位' } };
    const { room } = await api('POST', 'rooms', { name: '未勾选', members, ...stale }, 201);
    assert.equal(room.models.grok, '');
    assert.equal(room.models.cursor, '');
    assert.equal(room.efforts.grok, '');
    const route = 'rooms/' + room.id;
    const withGrok = [...members, 'grok'];
    const bad = await api('PATCH', route, { members: withGrok, models: stale.models }, 400);
    assert.match(bad.error, /grok-4\.7-build-fast/);
    const valid = { members: withGrok, models: { grok: 'grok-4.6' } };
    await api('PATCH', route, { ...valid, efforts: stale.efforts }, 400);
    await api('PATCH', route, { ...valid, efforts: { grok: 'high' } });
    const removed = (await api('PATCH', route, { members, ...stale })).room;
    assert.equal(removed.models.grok, 'grok-4.6');
    assert.equal(removed.efforts.grok, 'high');
    const edited = (await api('PATCH', route, { models: { gpt: 'gpt-6.1-sol' }, efforts: stale.efforts })).room;
    assert.equal(edited.models.gpt, 'gpt-6.1-sol');
    assert.equal(edited.models.grok, 'grok-4.6');
    assert.equal(edited.efforts.grok, 'high');
  });
  await t.test('重新加入时检查离群前的型号，保留可用强度和试用成功的自定义型号', async () => {
    const patch = (body, status) => api('PATCH', 'rooms/retired', body, status);
    const members = ['claude', 'grok'];
    const retired = { grok: 'grok-4.7-build-fast' };
    await patch({ name: '仍在群里', models: retired });
    await patch({ members: ['claude'] });
    await patch({ members, models: retired, efforts: { grok: '' } }, 400);
    await patch({ members }, 400);
    await patch({ members, models: retired, custom: ['grok'] }, 400);
    const saved = (await api('GET', 'state')).rooms.find((r) => r.id === 'retired');
    assert.deepEqual(saved.members, ['claude']);
    assert.equal(saved.efforts.grok, 'high');
    // 假实例没有配置 API，目录为空时也不能直接启用旧型号。显式选默认可以加入。
    const noList = await patch({ members: ['claude', 'api'] }, 400);
    assert.match(noList.error, /old-api-model/);
    await patch({ members: ['claude', 'api'], models: { api: '' } });
    const valid = (await patch({ members, models: { grok: 'grok-4.6' } })).room;
    assert.equal(valid.efforts.grok, 'high');
    const id = 'grok-custom';
    const check = await api('POST', 'models/check', { agent: 'grok', id });
    assert.ok(check.ok, check.error);
    await patch({ models: { grok: id }, custom: ['grok'] });
    await patch({ members: ['claude'] });
    const back = (await patch({ members, models: { grok: id } })).room;
    assert.equal(back.models.grok, id);
    assert.equal(back.efforts.grok, 'high');
    await patch({ models: { grok: 'grok-4.6' } });
    await patch({ members: ['claude'] });
    await patch({ members, models: { grok: id } }, 400);
  });
  const legacy = (await api('PATCH', 'rooms/legacy', { members: ['claude', 'gpt'] })).room;
  assert.equal(legacy.fast.gpt, false);
  assert.deepEqual(legacy.dmSettings.gpt, { model: 'gpt-6.1-sol' });
  const models = { gpt2: 'gpt-6.1-sol', gpt3: 'gpt-6.3-astra' };
  const { room } = await api('POST', 'rooms', {
    name: '独立速度', members: ['gpt', 'gpt2', 'gpt3'], models, fast: { gpt: true },
  }, 201);
  const route = 'rooms/' + room.id;
  const patch = async (body) => (await api('PATCH', route, body)).room;
  const messages = async () => (await api('GET', route + '/messages')).messages;
  assert.deepEqual(room.fast, { gpt: true, gpt2: false, gpt3: false });

  // 等每轮真正完成再读假 Codex 的协议记录，避免插话或分身影响结果。
  async function turn(name, expected, dm) {
    const before = (await messages()).length;
    const agent = name.replace('ChatGPT', 'gpt');
    await api('POST', route + '/messages', { text: '@' + name + ' 请回复', dm });
    await until(async () => (await messages()).slice(before).some((m) => m.from === agent && (m.dm || undefined) === dm));
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls.filter((m) => m.method === 'turn/start').at(-1).params.serviceTierForTurn, expected);
    assert.equal(calls.filter((m) => ['thread/start', 'thread/resume'].includes(m.method)).at(-1).params.config['features.fast_mode'], expected === 'fast');
  }
  await turn('ChatGPT', 'fast');
  await turn('ChatGPT2', 'default');
  await turn('ChatGPT3', 'default');
  const changed = await patch({ fast: { gpt2: true } });
  assert.deepEqual(changed.fast, { gpt: true, gpt2: true, gpt3: false });
  assert.match((await messages()).at(-1).text, /ChatGPT2/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'rooms.json'))).find((r) => r.id === room.id).fast, changed.fast);
  await turn('ChatGPT2', 'fast');
  await patch({ dmSettings: { gpt2: { fast: false }, gpt3: { fast: true } } });
  await turn('ChatGPT2', 'default', 'gpt2');
  await turn('ChatGPT3', 'fast', 'gpt3');
  await turn('ChatGPT3', 'default');
  await patch({ dmSettings: { gpt2: null } });
  await turn('ChatGPT2', 'fast', 'gpt2');
  await patch({ dmSettings: { gpt2: { model: 'gpt-standard' } } });
  await turn('ChatGPT2', 'default', 'gpt2');
  await turn('ChatGPT2', 'fast');
  const switched = await patch({ models: { ...models, gpt2: 'gpt-standard' } });
  assert.deepEqual(switched.fast, { gpt: true, gpt2: false, gpt3: false });
  await api('PATCH', route, { fast: { gpt2: true } }, 400);
  await api('PATCH', route, { dmSettings: { gpt2: { fast: true } } }, 400);
  await turn('ChatGPT2', 'default');

  // 只有多开成员的群也能单独开快速，取消勾选再加回时不沿用之前的群快速档。
  const only = await patch({ members: ['gpt2', 'gpt3'], fast: { gpt3: true } });
  assert.deepEqual(only.fast, { gpt: false, gpt2: false, gpt3: true });
  await turn('ChatGPT3', 'fast');
  const restored = await patch({ members: ['gpt', 'gpt2', 'gpt3'] });
  assert.deepEqual(restored.fast, only.fast);
  await turn('ChatGPT', 'default');

  // 另一群保留 2 号，确保清理不依赖回收多开成员。
  const { room: other } = await api('POST', 'rooms', {
    name: '保留多开', members: ['gpt', 'gpt2'], models, fast: { gpt2: true },
  }, 201);
  const members = ['claude', 'gpt', 'gpt2'];
  const enable = {
    members, models, fast: { gpt: true, gpt2: true },
    dmSettings: { gpt: { fast: true }, gpt2: { model: 'gpt-6.1-sol', fast: true } },
  };
  for (const mode of ['普通移除', '一键移除', '全局移除']) {
    await patch(enable);
    if (mode === '普通移除') await patch({ members: ['claude'] });
    if (mode === '一键移除') await api('POST', route + '/remove-agent', { agent: 'gpt' });
    if (mode === '全局移除') await api('POST', 'agents/gpt/remove-all', {});
    const current = (await api('GET', 'state')).rooms;
    assert.equal(current.find((r) => r.id === other.id).fast.gpt2, true, mode);
    const removed = current.find((r) => r.id === room.id);
    assert.deepEqual(removed.members, ['claude'], mode);
    assert.ok(!removed.fast.gpt && !removed.fast.gpt2, mode);
    const back = await patch({ members });
    assert.deepEqual(back.fast, { gpt: false, gpt2: false }, mode);
    assert.equal(back.dmSettings.gpt, undefined, mode);
    assert.deepEqual(back.dmSettings.gpt2, { model: 'gpt-6.1-sol' }, mode);
  }
  await turn('ChatGPT2', 'default', 'gpt2');

  // 联合群统一用标准速度，直接提交群设置或私聊覆盖也不能打开快速模式。
  const { room: joint } = await api('POST', 'joint/rooms', { name: '标准速度', members: ['gpt', 'gpt2'] });
  const { room: saved } = await api('PATCH', 'rooms/' + joint.id, {
    fast: { gpt: true, gpt2: true }, dmSettings: { gpt2: { fast: true } },
  });
  assert.ok(!saved.fast.gpt && !saved.fast.gpt2);
  assert.ok(!saved.dmSettings?.gpt2?.fast);
});
