import crypto from 'node:crypto';
import { normalizeVersion, compareVersions } from './engine-updates.js';
import { tr } from './i18n.js';

export const UPDATE_ENGINES = ['claude', 'codex', 'gemini', 'grok', 'cursor'];
const NAMES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', grok: 'Grok Build', cursor: 'Cursor CLI' };
export function updateEngineKey(engine) {
  return ['deepseek', 'glm', 'api'].includes(engine) ? 'claude' : engine;
}
const fail = (status, message) => Object.assign(new Error(message), { status });

// 单项、批量共用执行锁；所有依赖都可以替换成假程序，测试不会运行真实更新。
export function createEngineUpdateTasks({ getEngines, checkUpdates, update, refreshVersion, isBusy = () => false, onChange = () => {}, now = Date.now }) {
  const locks = new Map(), active = new Map();
  let job = null, starting = null, batchRunning = false;
  const snapshot = () => job ? structuredClone(job) : null;
  const notify = () => { try { onChange(snapshot()); } catch {} };
  const busy = (engine) => !!active.get(engine) || isBusy(engine);
  const busyMessage = () => tr('程序正在被聊天任务使用，本次跳过，不会打断聊天');
  const lockedMessage = () => tr('已有程序正在更新，请等当前更新完成后再试');

  function track(engine, factory) {
    active.set(engine, (active.get(engine) || 0) + 1);
    const release = () => { const count = (active.get(engine) || 1) - 1; count ? active.set(engine, count) : active.delete(engine); };
    try {
      const handle = factory();
      return { ...handle, done: Promise.resolve(handle.done).finally(release) };
    } catch (err) { release(); throw err; }
  }
  async function waitFree(engine) {
    while (locks.has(engine)) await locks.get(engine).catch(() => {});
  }
  // 更新已经开始时，新回合等它释放锁；停止仍能立即生效，不会在老板停止后偷偷启动。
  function guardRun(engine, factory) {
    engine = updateEngineKey(engine);
    if (!locks.has(engine)) return track(engine, factory);
    let child, stopped = false, cancel;
    const cancelled = new Promise((resolve) => { cancel = resolve; });
    const done = Promise.race([waitFree(engine), cancelled]).then(() => {
      if (stopped) return { ok: false, error: tr('已停止') };
      child = track(engine, factory);
      return child.done;
    });
    return { done, kill() { stopped = true; cancel(); return child?.kill?.(); }, steer: (...args) => child?.steer?.(...args) ?? false };
  }

  function execute(engine, { target = null, cli = null } = {}) {
    if (locks.has(engine)) return locks.get(engine);
    // 检查和占锁之间没有 await，避免新回合恰好挤进来。
    if (busy(engine)) return Promise.resolve({ ok: false, busy: true, verified: false, output: busyMessage() });
    const work = Promise.resolve().then(async () => {
      const before = await refreshVersion(engine, cli);
      const current = normalizeVersion(before?.version);
      const actualCli = engine === 'gemini' ? before?.cli : engine;
      if (!before?.path || !current || (cli && cli !== actualCli)) return { ok: false, verified: false, from: current, to: current, output: tr('程序版本或使用方式已改变，无法核验，请刷新程序列表后重试') };
      if (!target) {
        const checked = await checkUpdates(getEngines());
        target = checked.updates?.[engine]?.latest || null;
      }
      const order = target && compareVersions(current, target, actualCli);
      if (target && order !== null && order >= 0) return { ok: true, verified: true, from: current, to: current, output: tr('当前版本已达到目标，无需重复更新') };
      const result = await update(engine, { cli: actualCli });
      const after = await refreshVersion(engine, actualCli);
      const to = normalizeVersion(after?.version);
      const sameCli = engine !== 'gemini' || after?.cli === actualCli;
      const compared = target && to ? compareVersions(to, target, actualCli) : null;
      const verified = !!after?.path && !!to && sameCli && (target ? compared !== null && compared >= 0 : true);
      const ok = !!result?.ok && verified;
      return { ok, verified: !!result?.ok && verified, from: current, to, output: !result?.ok ? String(result?.output || tr('更新命令执行失败')).slice(-1600) : !verified ? tr('更新命令已完成，但版本尚未达到目标或无法核验，请稍后重试') : tr('更新完成，版本核验通过') };
    }).catch(() => ({ ok: false, verified: false, output: tr('更新或版本核验失败，请稍后重试') })).finally(() => { if (locks.get(engine) === work) locks.delete(engine); });
    locks.set(engine, work);
    return work;
  }

  function updateOne(engine) {
    engine = updateEngineKey(engine);
    if (!UPDATE_ENGINES.includes(engine)) throw fail(400, tr('不认识这个程序'));
    if (batchRunning || starting) throw fail(409, lockedMessage());
    return execute(engine, { cli: engine === 'gemini' ? getEngines().gemini?.cli : null });
  }

  async function runBatch() {
    try {
      for (const item of job.items) {
        job.current = item.engine;
        item.status = 'running';
        notify();
        let result;
        try { result = await execute(item.engine, { target: item.to, cli: item.cli }); }
        catch { result = { ok: false, verified: false, output: tr('更新或版本核验失败，请稍后重试') }; }
        item.status = result.busy ? 'skipped_busy' : result.ok ? 'updated' : 'failed';
        item.verified = !!result.verified;
        if (result.from) item.from = result.from;
        if (result.to) item.to = result.to;
        item.message = result.output;
        job.completed++;
        job.summary[result.busy ? 'skippedBusy' : result.ok ? 'updated' : 'failed']++;
        notify();
      }
    } finally {
      job.current = null;
      job.status = 'done';
      job.finishedAt = now();
      batchRunning = false;
      notify();
    }
  }

  function startBatch() {
    if (batchRunning) return Promise.resolve({ ok: true, alreadyRunning: true, job: snapshot() });
    if (starting) return starting.then((result) => ({ ...result, alreadyRunning: true }));
    if (locks.size) throw fail(409, lockedMessage());
    // 先占住批量入口，再异步读官方元数据，防止多窗口同时创建任务。
    starting = Promise.resolve().then(async () => {
      const checked = await checkUpdates(getEngines());
      const engines = getEngines();
      if (checked.updates?.gemini?.cli && checked.updates.gemini.cli !== engines.gemini?.cli) throw fail(409, tr('程序版本或使用方式已改变，无法核验，请刷新程序列表后重试'));
      const candidates = UPDATE_ENGINES.filter((engine) => engines[engine]?.path && checked.updates?.[engine]?.status === 'update');
      if (!candidates.length) {
        if (UPDATE_ENGINES.some((engine) => engines[engine]?.path && ['error', 'unavailable'].includes(checked.updates?.[engine]?.status))) throw fail(503, tr('暂时无法确定哪些程序需要更新，请稍后重试'));
        return { ok: true, empty: true, job: null };
      }
      job = {
        id: `upd-${crypto.randomUUID()}`, status: 'running', startedAt: now(), finishedAt: null, current: null, total: candidates.length, completed: 0,
        items: candidates.map((engine) => ({ engine, name: NAMES[engine], cli: engine === 'gemini' ? engines[engine].cli : engine, status: 'pending', from: checked.updates[engine].current, to: checked.updates[engine].latest, verified: false, message: '' })),
        summary: { updated: 0, skippedBusy: 0, failed: 0 },
      };
      batchRunning = true;
      notify();
      const result = { ok: true, job: snapshot() };
      // 任务属于服务端；页面关闭、启动请求断开都不会取消它。
      setImmediate(() => { runBatch().catch(() => {}); });
      return result;
    }).finally(() => { starting = null; });
    return starting;
  }
  return { startBatch, updateOne, snapshot, guardRun, isUpdating: (engine) => locks.has(updateEngineKey(engine)) };
}
