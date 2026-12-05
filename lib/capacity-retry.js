// 仅保存已确认的模型拥堵等待；使用可替换时钟，测试不需要真的等待十分钟。
const DELAYS = [60_000, 120_000, 300_000, 600_000];
export class CapacityRetries {
  constructor({ store, clock = {}, eligible, onWait, onDue, onClear }) {
    this.store = store;
    this.now = clock.now || Date.now;
    this.setTimer = clock.setTimeout || setTimeout;
    this.clearTimer = clock.clearTimeout || clearTimeout;
    this.eligible = eligible;
    this.onWait = onWait;
    this.onDue = onDue;
    this.onClear = onClear || (() => {});
    this.timers = new Map();
    this.claimed = new Map();
  }
  key(roomId, agent) { return `${roomId}:${agent}`; }
  get(roomId, agent) { return this.store.getRoom(roomId) && this.store.getState(roomId).capacityRetries?.[agent]; }
  save(roomId, agent, item) {
    if (!this.store.getRoom(roomId)) return;
    const state = this.store.getState(roomId);
    state.capacityRetries ||= {};
    state.capacityRetries[agent] = item;
    this.store.saveState(roomId);
  }
  valid(room, agent, item) {
    return this.eligible(room, agent) && item?.reason === 'model_capacity' &&
      Number.isSafeInteger(item.attempt) && item.attempt > 0 && Number.isFinite(item.nextAt) &&
      Number.isInteger(item.readTo) && Number.isInteger(item.prevCursor) && item.readTo >= item.prevCursor &&
      typeof item.dmMode === 'boolean' && Array.isArray(item.then) && Array.isArray(item.steps) && Array.isArray(item.peers) &&
      ['waiting', 'running'].includes(item.phase) &&
      (item.session || null) === (this.store.getState(room.id).sessions[agent] || null);
  }
  schedule(roomId, agent, details, attempt) {
    const key = this.key(roomId, agent);
    if (this.timers.has(key)) this.clearTimer(this.timers.get(key));
    this.timers.delete(key);
    this.claimed.delete(key);
    const item = { ...details, reason: 'model_capacity', attempt, phase: 'waiting', nextAt: this.now() + DELAYS[Math.min(attempt - 1, DELAYS.length - 1)] };
    this.save(roomId, agent, item);
    this.arm(roomId, agent, item);
    return item;
  }
  arm(roomId, agent, item) {
    const key = this.key(roomId, agent);
    if (this.timers.has(key)) return;
    this.onWait(roomId, agent, item);
    const timer = this.setTimer(() => {
      if (this.timers.get(key) !== timer) return;
      this.timers.delete(key);
      const current = this.get(roomId, agent), room = this.store.getRoom(roomId);
      if (current !== item || !this.valid(room, agent, current)) { this.clear(roomId, agent); return; }
      if (this.now() < item.nextAt) { this.arm(roomId, agent, item); return; }
      // 先落盘为已领取，再启动；相同定时回调重入也不会重复调度。
      item.phase = 'running';
      this.claimed.set(key, item);
      this.save(roomId, agent, item);
      this.onDue(roomId, agent, item);
    }, Math.max(0, item.nextAt - this.now()));
    timer?.unref?.();
    this.timers.set(key, timer);
  }
  clear(roomId, agent) {
    const key = this.key(roomId, agent), timer = this.timers.get(key);
    if (timer !== undefined) this.clearTimer(timer);
    this.timers.delete(key);
    this.claimed.delete(key);
    this.onClear(roomId, agent);
    if (!this.store.getRoom(roomId)) return;
    const state = this.store.getState(roomId);
    if (state.capacityRetries && agent in state.capacityRetries) {
      delete state.capacityRetries[agent];
      this.store.saveState(roomId);
    }
  }
  restore() {
    for (const room of this.store.listRooms()) {
      for (const [agent, item] of Object.entries(this.store.getState(room.id).capacityRetries || {})) {
        if (!this.valid(room, agent, item)) { this.clear(room.id, agent); continue; }
        if (this.timers.has(this.key(room.id, agent)) || this.claimed.get(this.key(room.id, agent)) === item) continue;
        item.phase = 'waiting';
        this.save(room.id, agent, item);
        this.arm(room.id, agent, item);
      }
    }
  }
  pause() {
    for (const timer of this.timers.values()) this.clearTimer(timer);
    this.timers.clear();
  }
}
