import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-capacity-retry-'));
process.env.CLAWCHAT_HOME = home;
process.env.CODEX_HOME = path.join(home, 'codex');
const { Store } = await import('../lib/store.js');
const { Hub } = await import('../lib/hub.js');
const { AGENTS } = await import('../lib/agents.js');
const { removeAgentFromRoom } = await import('../lib/remove-agent.js');
after(() => fs.rmSync(home, { recursive: true, force: true }));
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const held = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const capacity = { ok: false, error: '假的模型拥堵', errorType: 'model_capacity', retryable: true, session: 'saved-session', steps: [] };
const success = { ok: true, text: '[PASS]', session: 'saved-session', steps: [] };
class Clock {
  time = 1_000_000; nextId = 0; timers = new Map();
  now = () => this.time;
  setTimeout = (fn, delay) => { const id = ++this.nextId; this.timers.set(id, { fn, at: this.time + delay }); return id; };
  clearTimeout = (id) => { this.timers.delete(id); };
  async advance(ms) {
    this.time += ms;
    for (const [id, timer] of [...this.timers]) if (timer.at <= this.time) { this.timers.delete(id); timer.fn(); }
    await flush();
  }
}
function makeHub(store, clock, plan, calls = []) {
  return new Hub(store, { retryClock: clock, imageBytes: async () => 0, usage: async () => null,
    run: (agent, opts) => {
      calls.push({ agent, opts });
      const result = typeof plan === 'function' ? plan(agent, opts, calls.length) : plan.shift() || success;
      const wait = held();
      Promise.resolve(result).then(wait.resolve, wait.reject);
      return { done: wait.promise, kill() { wait.resolve({ ok: false, error: '假的已停止', steps: [] }); }, steer: async () => true };
    },
  });
}
function setup(plan = [capacity, success], message = {}) {
  const store = new Store(), clock = new Clock(), calls = [];
  const room = store.createRoom({ name: '拥堵回归', members: ['grok', 'claude'], cwd: home, collab: false, defaultTarget: 'grok' });
  store.getState(room.id).sessions.grok = 'saved-session';
  store.appendMessage(room.id, { from: 'user', text: '原任务不要从头重做', to: ['grok'], ...message });
  const hub = makeHub(store, clock, plan, calls);
  return { store, room, clock, calls, hub, start: () => hub.startTurn(room.id, 'grok', []), dispose() { if (store.getRoom(room.id)) { hub.stop(room.id); store.deleteRoom(room.id); } hub.shutdown(); } };
}
const waiting = (s) => s.store.getState(s.room.id).capacityRetries?.grok;

test('仅明确可重试的模型拥堵进入循环，原因不明429、额度耗尽和登录失效不重试', async () => {
  for (const res of [{ ...capacity, retryable: false }, { ...capacity, errorType: 'rate_limited' }, { ...capacity, errorType: 'quota_exhausted' }, { ...capacity, errorType: 'unauthorized' }, { ...capacity, errorType: undefined }]) {
    const s = setup([res]);
    try { await s.start(); assert.equal(waiting(s), undefined); await s.clock.advance(3_600_000); assert.equal(s.calls.length, 1); }
    finally { s.dispose(); }
  }
});

test('退避严格按1、2、5、10分钟，随后每10分钟；重复定时回调不会双重触发', async () => {
  const s = setup(() => capacity);
  try {
    await s.start();
    for (const [index, delay] of [60_000, 120_000, 300_000, 600_000, 600_000].entries()) {
      const item = waiting(s);
      assert.equal(item.attempt, index + 1); assert.equal(item.nextAt - s.clock.now(), delay);
      assert.deepEqual(s.hub.status()[0].retry, { reason: 'model_capacity', attempt: index + 1, nextAt: item.nextAt });
      await s.clock.advance(delay - 1); assert.equal(s.calls.length, index + 1);
      const duplicate = [...s.clock.timers.values()][0].fn;
      await s.clock.advance(1); duplicate(); await flush(); assert.equal(s.calls.length, index + 2);
    }
  } finally { s.dispose(); }
});

test('沿用已保存会话，续跑提示只接进度，不重新发送原任务或重放工具；首次失败的新编号不保存', async () => {
  let tools = 0;
  const s = setup((_agent, opts, n) => {
    if (n === 1) { tools++; opts.onStep({ kind: 'tool', text: '已经写好 output.txt，命令退出0' }); return capacity; }
    assert.equal(opts.session, 'saved-session'); assert.equal(opts.messages.length, 0);
    assert.match(opts.prompt, /不要从头重做/); assert.match(opts.prompt, /已经写好 output.txt/); assert.doesNotMatch(opts.prompt, /原任务不要从头重做/);
    return success;
  });
  try { await s.start(); assert.equal(s.store.getState(s.room.id).sessions.grok, 'saved-session'); await s.clock.advance(60_000); assert.equal(tools, 1); assert.equal(waiting(s), undefined); }
  finally { s.dispose(); }
  const fresh = setup([{ ...capacity, session: 'failed-first-id' }, { ...success, session: 'successful-new-id' }]);
  try {
    delete fresh.store.getState(fresh.room.id).sessions.grok;
    await fresh.start(); assert.equal(fresh.store.getState(fresh.room.id).sessions.grok, undefined);
    await fresh.clock.advance(60_000); assert.equal(fresh.calls[1].opts.session, null);
    assert.equal(fresh.store.getState(fresh.room.id).sessions.grok, 'successful-new-id');
  } finally { fresh.dispose(); }
});

test('等待期间新消息不启本体或分身；续跑固定原场合，成功后再处理等待中的私聊消息', async () => {
  const resumed = held(), s = setup([capacity, resumed.promise, success]);
  try {
    await s.start(); s.hub.postUserMessage(s.room.id, '只在私聊处理的新消息', [], 'grok'); await flush();
    assert.equal(s.calls.length, 1); assert.equal(s.hub.sideRuns.size, 0); assert.equal(waiting(s).queued, true);
    assert.equal(s.hub.queued()[0].group, false); assert.equal(s.hub.queued()[0].dm, true);
    await s.clock.advance(60_000); assert.equal(s.calls.length, 2);
    assert.equal(s.hub.status()[0].dm, false); assert.doesNotMatch(s.calls[1].opts.prompt, /只在私聊/);
    // 实际续跑时收到的更多消息也不能通过 steer 越过本轮的读取边界。
    s.hub.postUserMessage(s.room.id, '私聊里的第二条', [], 'grok'); await flush(); assert.equal(s.calls.length, 2);
    resumed.resolve(success); await flush(); assert.equal(s.calls.length, 3);
    assert.match(s.calls[2].opts.prompt, /只在私聊处理的新消息/); assert.match(s.calls[2].opts.prompt, /私聊里的第二条/);
    assert.equal(s.store.getState(s.room.id).cursors.grok, s.store.getMessages(s.room.id).length - 1);
  } finally { s.dispose(); }
});

test('老板私聊及AI私下找来的拥堵续跑保持dm/peer/pmIn场合，不跳回群里', async () => {
  for (const message of [{ dm: 'grok', to: undefined }, { from: 'claude', pm: 'grok', pmIn: 'claude', to: undefined }]) {
    const s = setup([capacity, { ...success, text: '恢复后的回复' }], message);
    try {
      await s.start(); const before = s.hub.status()[0];
      s.hub.postUserMessage(s.room.id, '群里后来交代的事', [], null, null, null, ['grok']); await flush();
      await s.clock.advance(60_000);
      const reply = s.store.getMessages(s.room.id).find((m) => m.text === '恢复后的回复');
      assert.ok(reply);
      if (message.dm) { assert.equal(before.dm, true); assert.equal(reply.dm, 'grok'); }
      else { assert.equal(before.peer, 'claude'); assert.equal(before.pmIn, 'claude'); assert.equal(reply.pm, 'claude'); assert.equal(reply.pmIn, 'claude'); }
    } finally { s.dispose(); }
  }
});

test('停止、删群、清空、移除成员、换目录和新会话都取消等待且不会在重启后复活', async () => {
  const operations = {
    stop: (s) => s.hub.stop(s.room.id, 'grok'),
    delete: (s) => { s.hub.stop(s.room.id); s.store.deleteRoom(s.room.id); },
    clear: (s) => s.hub.clearRoom(s.room.id, false),
    forget: (s) => s.hub.clearRoom(s.room.id, true),
    remove: (s) => removeAgentFromRoom({ room: s.room, family: 'grok', agents: AGENTS, store: s.store, hub: s.hub, isGuest: () => false }),
    cwd: (s) => { s.store.updateRoom(s.room.id, { cwd: path.join(home, 'new-folder') }); s.hub.resetSessions(s.room.id); },
    session: (s) => s.hub.resetAgent(s.room.id, 'grok', 'boss'),
  };
  for (const [name, operation] of Object.entries(operations)) {
    const s = setup();
    try {
      await s.start(); const oldCallback = [...s.clock.timers.values()][0].fn; operation(s); oldCallback(); assert.equal(s.hub.runs.size, 0, name);
      if (s.store.getRoom(s.room.id)) assert.equal(waiting(s), undefined, name);
      s.hub.noticeInterrupted(); await s.clock.advance(600_000); assert.equal(s.calls.length, 1, name);
    } finally { s.dispose(); }
  }
});

test('停止等待与停止正在续跑都不重做；下次显式叫它时带上被停止的进度', async () => {
  const s = setup([capacity, success]);
  try {
    await s.start(); s.hub.stop(s.room.id, 'grok');
    assert.equal(s.store.getState(s.room.id).cursors.grok, 0);
    s.hub.postUserMessage(s.room.id, '老板现在另有安排', [], null, null, null, ['grok']); await flush();
    assert.match(s.calls[1].opts.prompt, /被老板按了「停止」/); assert.match(s.calls[1].opts.prompt, /先别自动接着做/);
  } finally { s.dispose(); }
  const pending = held(), active = setup([capacity, pending.promise]);
  try {
    await active.start(); await active.clock.advance(60_000); active.hub.stop(active.room.id, 'grok'); await flush();
    await active.clock.advance(600_000); assert.equal(active.calls.length, 2); assert.equal(waiting(active), undefined);
  } finally { active.dispose(); }
});

test('重启恢复原到期时间及新消息队列；重复恢复、过期回调都只启动一次', async () => {
  const s = setup([capacity]); let next;
  try {
    await s.start(); s.hub.postUserMessage(s.room.id, '重启前排队的新消息', [], 'grok'); await flush();
    const nextAt = waiting(s).nextAt; await s.clock.advance(25_000); s.hub.restarting = true; s.hub.shutdown();
    const store = new Store(), calls = [], clock = new Clock(); clock.time = s.clock.now();
    next = makeHub(store, clock, [success, success], calls);
    next.noticeInterrupted(); next.noticeInterrupted(); assert.equal(clock.timers.size, 1); assert.equal(next.status()[0].retry.nextAt, nextAt);
    await clock.advance(nextAt - clock.now()); assert.equal(calls.length, 2); // 一次续跑，再处理原来排队的私聊。
    assert.doesNotMatch(calls[0].opts.prompt, /重启前排队/); assert.match(calls[1].opts.prompt, /重启前排队/);
    await clock.advance(600_000); assert.equal(calls.length, 2); assert.equal(store.getState(s.room.id).capacityRetries.grok, undefined);
  } finally { next?.stop(s.room.id); next?.shutdown(); s.dispose(); }
});

test('续跑过程中服务重启，恢复后不重复领取；损坏或已退出群的等待记录直接清理', async () => {
  const pending = held(), s = setup([capacity, pending.promise]); let next;
  try {
    await s.start(); await s.clock.advance(60_000); assert.equal(waiting(s).phase, 'running');
    s.hub.noticeInterrupted(); assert.equal(s.clock.timers.size, 0);
    s.hub.shutdown(); await flush();
    const store = new Store(), calls = [], clock = new Clock(); clock.time = s.clock.now();
    next = makeHub(store, clock, [success], calls); next.noticeInterrupted(); await clock.advance(0); await clock.advance(0);
    assert.equal(calls.length, 1); assert.equal(calls[0].opts.session, 'saved-session');
  } finally { next?.stop(s.room.id); next?.shutdown(); s.dispose(); }
  const broken = setup();
  try {
    await broken.start(); broken.store.updateRoom(broken.room.id, { joint: { role: 'host', left: true } });
    await broken.clock.advance(60_000); assert.equal(broken.hub.runs.size, 0); assert.equal(waiting(broken), undefined);
  } finally { broken.dispose(); }
});


test('续跑异常抛错或持久化记录损坏时退出自动循环，不留下虚假的等待卡片', async () => {
  const brokenRun = setup((_agent, _opts, n) => n === 1 ? capacity : Promise.reject(new Error('假的运行异常')));
  try {
    await brokenRun.start(); await brokenRun.clock.advance(60_000);
    assert.equal(waiting(brokenRun), undefined); assert.equal(brokenRun.hub.runs.size, 0);
    await brokenRun.clock.advance(600_000); assert.equal(brokenRun.calls.length, 2);
  } finally { brokenRun.dispose(); }
  const badRecord = setup();
  try {
    await badRecord.start(); waiting(badRecord).attempt = '损坏的次数';
    await badRecord.clock.advance(60_000);
    assert.equal(waiting(badRecord), undefined); assert.equal(badRecord.hub.runs.size, 0);
  } finally { badRecord.dispose(); }
});


test('依次回答在恢复成功后接力；只停止等待成员继续下一位，全部停止不接力', async () => {
  for (const mode of ['success', 'one-stop', 'all-stop']) {
    const s = setup([capacity, success, success]);
    try {
      await s.hub.startTurn(s.room.id, 'grok', ['claude']);
      assert.equal(s.calls.length, 1);
      if (mode === 'success') await s.clock.advance(60_000);
      else { s.hub.stop(s.room.id, mode === 'one-stop' ? 'grok' : undefined); await flush(); }
      assert.deepEqual(s.calls.map((x) => x.agent), mode === 'success' ? ['grok', 'grok', 'claude'] : mode === 'one-stop' ? ['grok', 'claude'] : ['grok']);
    } finally { s.dispose(); }
  }
});
