import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function request(base, method, route, body, extra = {}) {
  const res = await fetch(base + route, { method, headers: { 'X-ClawChat': '1', 'content-type': 'application/json', ...extra }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const data = await res.json();
  return { status: res.status, data };
}
async function api(server, method, route, body) {
  const { status, data } = await request(server.base, method, route, body);
  assert.ok(status < 400, JSON.stringify({ route, status, data }));
  return data;
}
async function until(check) {
  for (let i = 0; i < 160; i++) { const value = await check(); if (value) return value; await pause(50); }
  throw Error('假实例状态未在限时内到达');
}
async function startFake(login) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-joint-lifecycle-'));
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const child = spawn('bash', ['scripts/run-fake.sh', String(port)], { cwd: ROOT, env: { ...process.env, CLAWCHAT_FAKE_HOME: home, CLAWCHAT_JOINT_TEST: '1', CLAWCHAT_JOINT_TEST_LOGIN: login, FAKE_SECS: '5' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (x) => { log = (log + x).slice(-5000); });
  const server = { home, port, login, child, base: `http://127.0.0.1:${port}` };
  server.close = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise((resolve) => child.once('close', resolve)), pause(3000)]);
      if (child.exitCode === null) { child.kill('SIGKILL'); await new Promise((resolve) => child.once('close', resolve)); }
    }
    fs.rmSync(home, { recursive: true, force: true });
  };
  try {
    await until(async () => {
      if (child.exitCode !== null) throw Error(log);
      const res = await fetch(server.base + '/api/state').then((r) => r.json()).catch(() => null);
      return res?.engines?.codex?.version && res;
    });
    const state = await api(server, 'GET', '/api/state');
    for (const id of ['claude', 'codex']) assert.ok(state.engines[id].path.includes('/scripts/fake/'), '必须命中假程序');
    return server;
  } catch (err) { await server.close(); throw err; }
}
async function join(a, b) {
  const { room } = await api(a, 'POST', '/api/joint/rooms', { name: '同步前', members: ['gpt'], ownerName: 'A' });
  const { code } = await api(a, 'POST', `/api/rooms/${room.id}/joint/invite`, {});
  const { pairId } = await api(b, 'POST', '/api/joint/join', { code, members: ['claude'], ownerName: 'B' });
  await api(a, 'POST', `/api/joint/pair/${pairId}/approve`, {});
  const { roomId } = await api(b, 'GET', `/api/joint/join/${pairId}`);
  await until(async () => (await api(b, 'GET', '/api/state')).rooms.find((r) => r.id === roomId && r.jointMembers?.length === 2));
  const host = (await api(a, 'GET', '/api/state')).rooms.find((r) => r.id === room.id);
  return { hostId: room.id, guestId: roomId, remote: host.jointMembers.find((m) => !m.mine).key };
}

test('真实 HTTP：主持方设置同步；删除加入方终止正在执行的假 AI、撤权且不再恢复连接', { skip: process.platform === 'win32', timeout: 30000 }, async () => {
  const a = await startFake('a@lifecycle.test'); let b;
  try {
    b = await startFake('b@lifecycle.test');
    const { hostId, guestId, remote } = await join(a, b);
    await api(a, 'PATCH', `/api/rooms/${hostId}`, { name: '同步后', members: ['gpt', 'claude', remote] });
    await until(async () => (await api(b, 'GET', '/api/state')).rooms.find((r) => r.id === guestId && r.name === '同步后' && r.jointMembers.length === 3));
    // 在真正的假进程已开始之后删除，验证关闭的不只是界面里的群。
    const logFile = path.join(b.home, 'fake-claude-runs.log');
    await api(a, 'POST', `/api/rooms/${hostId}/messages`, { text: '请假成员等待', mentions: [remote] });
    await until(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('cwd='));
    const jointDir = path.join(b.home, 'joint');
    const connection = fs.readdirSync(jointDir).filter((n) => /^[a-f0-9]{64}$/.test(n)).map((n) => path.join(jointDir, n, 'connection.json')).find((file) => fs.existsSync(file));
    assert.ok(connection);
    const saved = JSON.parse(fs.readFileSync(connection));
    await api(b, 'DELETE', `/api/rooms/${guestId}`);
    assert.equal((await api(b, 'GET', '/api/state')).rooms.some((r) => r.id === guestId), false);
    assert.equal(fs.existsSync(connection), false);
    const host = (await api(a, 'GET', '/api/state')).rooms.find((r) => r.id === hostId);
    assert.equal(host.jointMembers.some((m) => m.key === remote), false);
    const late = await request(a.base, 'GET', `/joint/v1/rooms/${hostId}/jobs?wait=0`, undefined, { authorization: `Bearer ${saved.token}`, 'x-clawchat-test-login': b.login });
    assert.equal(late.status, 404);
    assert.ok(!(await api(a, 'GET', `/api/rooms/${hostId}/messages`)).messages.some((m) => m.from === remote && m.text.includes('做完了')));
    // 主持方删除同样撤销令牌，加入方会停掉 worker 并记为退出。
    const again = await join(a, b);
    await api(a, 'DELETE', `/api/rooms/${again.hostId}`);
    await until(async () => (await api(b, 'GET', '/api/state')).rooms.find((r) => r.id === again.guestId)?.joint.left);
  } finally { await b?.close(); await a.close(); }
});
