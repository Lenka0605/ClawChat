import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// 业务入口全部使用临时存储和内存运行器，不调用本机 AI。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-backend-audit-'));
process.env.CLAWCHAT_HOME = home;
process.env.CODEX_HOME = path.join(home, 'codex');
const { Receiver } = await import('../lib/joint-files.js');
const { sweepJointFiles } = await import('../lib/joint-files-routes.js');
const { Store } = await import('../lib/store.js');
const { Hub } = await import('../lib/hub.js');
const { setupJoint } = await import('../lib/joint-server.js');
after(() => fs.rmSync(home, { recursive: true, force: true }));
const held = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const content = Buffer.from('回归测试假文件');
const meta = { name: 'fake.txt', size: content.length, hash: crypto.createHash('sha256').update(content).digest('hex'), fromNode: 'fake-node' };

test('同一传输并发登记只接受一个，返回的句柄可完整收尾且没有孤立 partial', async () => {
  const receiver = new Receiver(path.join(home, 'concurrent-receiver'));
  const results = await Promise.allSettled([receiver.begin('room1', 'same-transfer', meta), receiver.begin('room1', 'same-transfer', meta)]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(results.find((x) => x.status === 'rejected').reason.code, 'EJOINT_DUP_TRANSFER');
  const handle = results.find((x) => x.status === 'fulfilled').value;
  await receiver.chunk('room1', 'same-transfer', handle, content);
  const { stored } = await receiver.finish('room1', 'same-transfer');
  assert.deepEqual(fs.readFileSync(stored), content);
  assert.equal(fs.readdirSync(handle.dir).filter((name) => name.endsWith('.partial')).length, 0);
});

test('初始化失败释放编号；初始化期间取消排在落盘后，且跨群取消不能删除其他传输', async () => {
  const root = path.join(home, 'initializing-receiver');
  fs.writeFileSync(root, '故意占用目录路径');
  const receiver = new Receiver(root);
  await assert.rejects(receiver.begin('room1', 'retry-transfer', meta));
  assert.equal(receiver.transfers.size, 0);
  fs.rmSync(root);
  const beginning = receiver.begin('room1', 'retry-transfer', meta);
  const cancel = receiver.cancel('room1', 'retry-transfer');
  const { dir } = await beginning;
  await cancel;
  assert.equal(fs.existsSync(dir), false);
  assert.equal(receiver.transfers.size, 0);
  const handle = await receiver.begin('room1', 'retry-transfer', meta);
  await assert.rejects(receiver.cancel('other-room', 'retry-transfer'), { code: 'EJOINT_BAD_ID' });
  await receiver.chunk('room1', 'retry-transfer', handle, content);
  await receiver.finish('room1', 'retry-transfer');
});

test('清扫移除过期未完成收件及内存登记，保留已完成文件和未过期传输', async () => {
  const root = path.join(home, 'joint-inbox');
  const inbox = new Receiver(root);
  const expired = await inbox.begin('room1', 'expired-transfer', meta);
  await inbox.chunk('room1', 'expired-transfer', expired, content);
  const pending = await inbox.begin('room1', 'recent-transfer', meta);
  const old = Date.now() - 25 * 60 * 60 * 1000;
  const editMeta = (dir, patch) => { const file = path.join(dir, 'meta.json'); fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), ...patch })); };
  editMeta(expired.dir, { at: old });
  const done = await inbox.begin('room1', 'done-transfer', meta);
  await inbox.chunk('room1', 'done-transfer', done, content);
  const { stored } = await inbox.finish('room1', 'done-transfer');
  editMeta(done.dir, { at: old, done: true, stored: path.basename(stored) });
  const outbound = path.join(home, 'joint-transfer', 'room1', 'expired-outbound');
  fs.mkdirSync(outbound, { recursive: true }); fs.writeFileSync(path.join(outbound, 'meta.json'), JSON.stringify({ at: old }));
  const ready = new Map([['expired-outbound', {}]]);
  await sweepJointFiles({ inbox, ready });
  assert.equal(fs.existsSync(expired.dir), false);
  assert.equal(inbox.transfers.has('expired-transfer'), false);
  assert.equal(fs.existsSync(outbound), false);
  assert.equal(ready.size, 0);
  assert.equal(fs.existsSync(pending.dir), true);
  assert.deepEqual(fs.readFileSync(stored), content);
  // 清掉后允许同编号重试，不会被旧的内存状态永久锁住。
  await inbox.begin('room1', 'expired-transfer', meta);
});

test('联合群运行入口对删群、退出及已移除成员拒绝执行，正常成员仍能运行', async () => {
  const store = new Store();
  const hub = new Hub(store, { run: () => { throw Error('不应通过 Hub 启动'); } });
  let calls = 0;
  const joint = setupJoint({ store, hub, runAgent: () => { calls++; return { done: Promise.resolve({ ok: true }), kill() {} }; }, port: 0, appVersion: 'fake', publicHost: () => null });
  try {
    const room = store.createRoom({ name: '权限检查', members: ['claude'], cwd: home, joint: { role: 'host' } });
    assert.equal((await joint.guarded(room.id, 'claude', { room }, []).done).ok, true);
    assert.equal((await joint.guarded(room.id, 'gpt', { room }, []).done).ok, false);
    store.updateRoom(room.id, { joint: { ...room.joint, left: true } });
    assert.equal((await joint.guarded(room.id, 'claude', { room }, []).done).ok, false);
    store.deleteRoom(room.id);
    assert.equal((await joint.guarded(room.id, 'claude', { room }, []).done).ok, false);
    assert.equal(calls, 1);
  } finally { joint.close(); hub.shutdown(); }
});

test('删除主持方群时作废未使用邀请和待确认配对', async () => {
  const store = new Store(), hub = new Hub(store, { run: () => { throw Error('不运行 AI'); } });
  const joint = setupJoint({ store, hub, runAgent: () => { throw Error('不运行 AI'); }, port: 0, appVersion: 'fake', publicHost: () => null });
  try {
    const room = joint.host.createRoom({ name: '待删主持群', members: ['claude'], cwd: home });
    const { code } = joint.host.invite(room.id, 'https://fake.ts.net');
    const { secret } = JSON.parse(Buffer.from(code.slice(14), 'base64url'));
    const { pairId } = joint.host.pairRequest('fake@audit.test', { secret, nodeId: 'abcdef123456', agents: [{ id: 'claude', name: 'Claude' }], protocol: 1 });
    joint.host.invite(room.id, 'https://fake.ts.net');
    await joint.removeRoom(room);
    assert.equal(joint.host.pairs.has(pairId), false);
    assert.equal(Object.values(joint.host.data.invites).some((x) => x.roomId === room.id), false);
  } finally { joint.close(); hub.shutdown(); }
});

function runningRoom(name) {
  const store = new Store(), pending = [];
  let killed = 0;
  const hub = new Hub(store, { run: () => { const turn = held(); pending.push(turn); return { done: turn.promise, kill() { killed++; } }; }, usage: async () => null, imageBytes: async () => 0 });
  const room = store.createRoom({ name, members: ['gpt'], cwd: home, collab: false });
  store.getState(room.id).sessions.gpt = 'old-session';
  store.appendMessage(room.id, { from: 'user', text: '旧目录任务' });
  const first = hub.startTurn(room.id, 'gpt', []);
  return { store, hub, room, pending, first, get killed() { return killed; } };
}

test('切换目录后旧回合成功晚到，不恢复旧会话、不覆盖新回合状态、不发旧回复', async () => {
  const s = runningRoom('目录切换');
  try {
    s.store.updateRoom(s.room.id, { cwd: path.join(home, 'new-project') });
    s.hub.resetSessions(s.room.id);
    assert.equal(s.killed, 1);
    assert.equal(s.hub.runs.size, 0);
    s.store.appendMessage(s.room.id, { from: 'user', text: '新目录任务' });
    const next = s.hub.startTurn(s.room.id, 'gpt', []);
    const active = s.hub.runs.get(s.hub.key(s.room.id, 'gpt'));
    s.pending[0].resolve({ ok: true, text: '旧回复不应出现', session: 'late-old-session', steps: [] }); await s.first;
    assert.equal(s.hub.runs.get(s.hub.key(s.room.id, 'gpt')), active);
    assert.ok(Object.hasOwn(s.store.getState(s.room.id).running, 'gpt'));
    assert.equal(s.store.getState(s.room.id).sessions.gpt, undefined);
    s.pending[1].resolve({ ok: true, text: '新回复', session: 'new-session', steps: [] }); await next;
    assert.equal(s.store.getState(s.room.id).sessions.gpt, 'new-session');
    assert.ok(!s.store.getMessages(s.room.id).some((m) => m.text === '旧回复不应出现'));
  } finally { s.hub.shutdown(); }
});

test('清空记录后旧回合成功晚到，不恢复会话和旧记录；保留记忆选项保持原会话', async () => {
  for (const forget of [true, false]) {
    const s = runningRoom('清空记录');
    try {
      s.hub.clearRoom(s.room.id, forget);
      s.pending[0].resolve({ ok: true, text: '旧回复不应出现', session: 'late-old-session', steps: [] }); await s.first;
      assert.equal(s.store.getState(s.room.id).sessions.gpt || null, forget ? null : 'old-session');
      assert.ok(!s.store.getMessages(s.room.id).some((m) => m.text === '旧回复不应出现'));
    } finally { s.hub.shutdown(); }
  }
});
