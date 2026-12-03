import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeAgentFromRoom, removeAgentFromAllRooms, familyMembersInRoom } from '../lib/remove-agent.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMockEnv(initialRooms, extraClones = []) {
  const agents = {
    claude: { id: 'claude', name: 'Claude' },
    gpt: { id: 'gpt', name: 'ChatGPT' },
    deepseek: { id: 'deepseek', name: 'DeepSeek' },
    glm: { id: 'glm', name: 'GLM' },
    gemini: { id: 'gemini', name: 'Gemini' },
    grok: { id: 'grok', name: 'Grok' },
    cursor: { id: 'cursor', name: 'Cursor' },
    api: { id: 'api', name: 'API' },
  };
  for (const c of extraClones) {
    agents[c.id] = { id: c.id, base: c.base, n: c.n, name: `${agents[c.base].name}${c.n}` };
  }
  const rooms = new Map(initialRooms.map((r) => [r.id, { ...r, members: [...r.members] }]));
  const stopped = [];
  const pushedJoint = [];
  let emitted = 0;
  let pruned = 0;

  const store = {
    listRooms: () => [...rooms.values()],
    getRoom: (id) => rooms.get(id) || null,
    updateRoom: (id, patch) => {
      const r = rooms.get(id);
      Object.assign(r, patch);
      return r;
    },
  };
  const hub = {
    stop: (roomId, agent) => stopped.push([roomId, agent]),
    emitRooms: () => { emitted += 1; },
  };
  const isGuest = (room) => room?.joint?.role === 'guest';
  const pushJointRoom = (roomId) => pushedJoint.push(roomId);
  const pruneExtraMembers = () => { pruned += 1; };

  return { agents, rooms, store, hub, isGuest, pushJointRoom, pruneExtraMembers, stopped, pushedJoint, stats: () => ({ emitted, pruned }) };
}

test('单群一键移除：连同 2 号、3 号一并移除，停止任务并重置 defaultTarget', () => {
  const env = makeMockEnv(
    [{ id: 'r1', name: '测试群', members: ['claude', 'gpt', 'gpt2', 'gpt3', 'gemini'], defaultTarget: 'gpt2' }],
    [{ id: 'gpt2', base: 'gpt', n: 2 }, { id: 'gpt3', base: 'gpt', n: 3 }],
  );
  const res = removeAgentFromRoom({
    room: env.store.getRoom('r1'),
    family: 'gpt',
    ...env,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.removed, ['gpt', 'gpt2', 'gpt3']);
  assert.deepEqual(res.room.members, ['claude', 'gemini']);
  assert.equal(res.room.defaultTarget, 'last');
  assert.deepEqual(env.stopped, [['r1', 'gpt'], ['r1', 'gpt2'], ['r1', 'gpt3']]);
  assert.equal(env.stats().emitted, 1);
  assert.equal(env.stats().pruned, 1);
});

test('单群一键移除：只有该模型（哪怕有多开）或加入方联合群时拒绝移除', () => {
  const env = makeMockEnv(
    [
      { id: 'solo', name: '纯 ChatGPT 群', members: ['gpt', 'gpt2'] },
      { id: 'guest', name: '加入方联合群', members: ['claude', 'gpt'], joint: { role: 'guest' } },
      { id: 'no-gpt', name: '无 ChatGPT 群', members: ['claude', 'gemini'] },
    ],
    [{ id: 'gpt2', base: 'gpt', n: 2 }],
  );
  assert.throws(
    () => removeAgentFromRoom({ room: env.store.getRoom('solo'), family: 'gpt', ...env }),
    (err) => err.status === 400 && /至少要保留一位成员/.test(err.message),
  );
  assert.throws(
    () => removeAgentFromRoom({ room: env.store.getRoom('guest'), family: 'gpt', ...env }),
    (err) => err.status === 400 && /联合群/.test(err.message),
  );
  assert.throws(
    () => removeAgentFromRoom({ room: env.store.getRoom('no-gpt'), family: 'gpt', ...env }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => removeAgentFromRoom({ room: env.store.getRoom('solo'), family: 'gpt2', ...env }),
    (err) => err.status === 400,
  );
});

test('主持方联合群：只移除本机目标模型，保留远程成员并同步给对方', () => {
  const env = makeMockEnv([
    { id: 'host1', name: '主持联合群', members: ['claude', 'gpt', 'peer1:gpt'], joint: { role: 'host' } },
    { id: 'host-solo', name: '主持单本地', members: ['gpt', 'peer1:claude'], joint: { role: 'host' } },
  ]);
  env.agents['peer1:gpt'] = { id: 'peer1:gpt', name: '对方ChatGPT', remote: true };
  env.agents['peer1:claude'] = { id: 'peer1:claude', name: '对方Claude', remote: true };

  assert.deepEqual(familyMembersInRoom(env.store.getRoom('host1'), 'gpt', env.agents), ['gpt']);
  const res = removeAgentFromRoom({ room: env.store.getRoom('host1'), family: 'gpt', ...env });
  assert.deepEqual(res.room.members, ['claude', 'peer1:gpt']);
  assert.deepEqual(env.pushedJoint, ['host1']);

  assert.throws(
    () => removeAgentFromRoom({ room: env.store.getRoom('host-solo'), family: 'gpt', ...env }),
    (err) => err.status === 400,
  );
});

test('全局一键移除：跨多群清理本体与多开，安全跳过单聊和加入方联合群', () => {
  const env = makeMockEnv(
    [
      { id: 'r1', name: '开发群', members: ['claude', 'gpt', 'gpt2'], defaultTarget: 'gpt' },
      { id: 'r2', name: '设计群', members: ['gemini', 'gpt', 'gpt3'], defaultTarget: 'gemini' },
      { id: 'r3', name: 'ChatGPT 单聊', members: ['gpt'] },
      { id: 'r4', name: '双 ChatGPT 群', members: ['gpt', 'gpt2'] },
      { id: 'r5', name: '加入方联合群', members: ['claude', 'gpt'], joint: { role: 'guest' } },
      { id: 'r6', name: '无 ChatGPT 群', members: ['claude', 'gemini'] },
    ],
    [{ id: 'gpt2', base: 'gpt', n: 2 }, { id: 'gpt3', base: 'gpt', n: 3 }],
  );

  const res = removeAgentFromAllRooms({ family: 'gpt', ...env });
  assert.equal(res.ok, true);
  assert.equal(res.updatedRooms, 2);
  assert.equal(res.removedCount, 4);
  assert.equal(res.skippedSolo, 2);
  assert.equal(res.skippedJoint, 1);
  assert.deepEqual(res.updatedRoomIds, ['r1', 'r2']);

  assert.deepEqual(env.store.getRoom('r1').members, ['claude']);
  assert.equal(env.store.getRoom('r1').defaultTarget, 'last');
  assert.deepEqual(env.store.getRoom('r2').members, ['gemini']);
  assert.equal(env.store.getRoom('r2').defaultTarget, 'gemini');
  assert.deepEqual(env.store.getRoom('r3').members, ['gpt']);
  assert.deepEqual(env.store.getRoom('r4').members, ['gpt', 'gpt2']);
  assert.deepEqual(env.store.getRoom('r5').members, ['claude', 'gpt']);
  assert.deepEqual(env.store.getRoom('r6').members, ['claude', 'gemini']);
  assert.equal(env.stats().pruned, 1);
  assert.equal(env.stats().emitted, 1);
});

async function waitReady(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/state`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('server startup timeout');
}

test('HTTP 端到端接口：单群移除、全局移除、多开自动清理与 X-ClawChat 鉴权', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-remove-test-'));
  const port = 17390 + Math.floor(Math.random() * 800);
  const baseUrl = `http://127.0.0.1:${port}`;
  const fakeDir = path.join(ROOT, 'scripts', 'fake');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PATH: `${fakeDir}:${process.env.PATH || ''}`,
      CLAWCHAT_HOME: tmpHome,
      CLAWCHAT_PORT: String(port),
      CLAWCHAT_DEEPSEEK_API: 'http://127.0.0.1:1',
      CLAWCHAT_GLM_API: 'http://127.0.0.1:1',
      DEEPSEEK_API_KEY: '',
      GLM_API_KEY: '',
      ZHIPU_API_KEY: '',
    },
    stdio: 'ignore',
  });

  const post = (p, body = {}, headers = { 'X-ClawChat': '1' }) =>
    fetch(`${baseUrl}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, data: await r.json() }));

  try {
    await waitReady(baseUrl);

    // 1) 创建 3 个聊天：群A(claude+gpt+gpt2+gpt3)、群B(gemini+gpt+gpt2)、单聊C(gpt)
    const rA = await post('/api/rooms', { name: '群A', members: ['claude', 'gpt', 'gpt2', 'gpt3'] });
    assert.equal(rA.status, 201);
    const rB = await post('/api/rooms', { name: '群B', members: ['gemini', 'gpt', 'gpt2'] });
    assert.equal(rB.status, 201);
    const rC = await post('/api/rooms', { name: 'ChatGPT单聊', members: ['gpt'] });
    assert.equal(rC.status, 201);

    // 缺 X-ClawChat 请求头一律 403
    const unauth = await post(`/api/rooms/${rA.data.room.id}/remove-agent`, { agent: 'gpt' }, {});
    assert.equal(unauth.status, 403);

    // 2) 单群移除群A里的全部 ChatGPT：gpt3 不再被任何群使用应自动清理，gpt2 仍在群B里应保留
    const remA = await post(`/api/rooms/${rA.data.room.id}/remove-agent`, { agent: 'gpt' });
    assert.equal(remA.status, 200);
    assert.deepEqual(remA.data.removed, ['gpt', 'gpt2', 'gpt3']);
    assert.deepEqual(remA.data.room.members, ['claude']);

    const stateAfterA = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal('gpt3' in stateAfterA.agents, false, '未再使用的 gpt3 应被清理');
    assert.equal('gpt2' in stateAfterA.agents, true, '群B 仍在使用的 gpt2 应保留');

    // 3) 单聊C里尝试单群移除 ChatGPT 应返回 400
    const remC = await post(`/api/rooms/${rC.data.room.id}/remove-agent`, { agent: 'gpt' });
    assert.equal(remC.status, 400);

    // 4) 全局移除全部 ChatGPT：群B 里的 gpt+gpt2 被移除，单聊C 保留，gpt2 彻底清理
    const remAll = await post('/api/agents/gpt/remove-all');
    assert.equal(remAll.status, 200);
    assert.equal(remAll.data.updatedRooms, 1);
    assert.equal(remAll.data.removedCount, 2);
    assert.equal(remAll.data.skippedSolo, 1);
    assert.equal(remAll.data.skippedJoint, 0);

    const stateFinal = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal('gpt2' in stateFinal.agents, false, '所有群都移除后 gpt2 应彻底清理');
    const roomB = stateFinal.rooms.find((r) => r.id === rB.data.room.id);
    const roomC = stateFinal.rooms.find((r) => r.id === rC.data.room.id);
    assert.deepEqual(roomB.members, ['gemini']);
    assert.deepEqual(roomC.members, ['gpt']);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
