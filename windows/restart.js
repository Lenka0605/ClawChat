import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { tr } from '../lib/i18n.js';

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

// 健康响应本身要 ok。传入 commit 时，还必须是这一次要核对的提交（升级看 to，退回后看 from）。
export function healthMatches(json, expect) {
  if (!json || json.ok !== true) return false;
  if (expect?.commit && json.commit !== expect.commit) return false;
  return true;
}

export function validRollback(prev) {
  return !!prev && COMMIT.test(prev.from || '') && COMMIT.test(prev.to || '') && prev.from !== prev.to;
}

// git reset --hard 会留下无关的未跟踪文件，但会覆盖目标提交里有、当前提交里没有的路径，
// 包括被忽略的文件，以及文件和目录类型对不上的路径。已跟踪的改动照旧拒绝。
export async function rollbackUnsafe(root, from, git) {
  const tracked = await git(root, ['status', '--porcelain', '--untracked-files=no']);
  if (!tracked.ok || tracked.out) return true;
  const added = await git(root, ['diff', '--no-renames', '-z', '--name-only', '--diff-filter=A', 'HEAD', from]);
  if (!added.ok) return true;
  for (const rel of added.out.split('\0')) {
    if (!rel) continue;
    if (rel.split('/').includes('..') || path.isAbsolute(rel)) return true;
    const parts = rel.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const partial = parts.slice(0, i).join('/');
      let st;
      try { st = fs.lstatSync(path.join(root, ...parts.slice(0, i))); } catch { continue; }
      const last = i === parts.length;
      if (last) {
        if (st.isDirectory() && !st.isSymbolicLink()) {
          const status = await git(root, ['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=all', '--', partial]);
          const listed = await git(root, ['ls-files', '-z', '--', partial]);
          if (!status.ok || !listed.ok || status.out || !listed.out) return true;
        } else return true;
      } else if (!st.isDirectory() || st.isSymbolicLink()) {
        const listed = await git(root, ['ls-files', '-z', '--', partial]);
        if (!listed.ok || !listed.out) return true;
      }
    }
  }
  return false;
}

// 启动器和测试共用的重启流程。git 的工作目录始终是程序目录，不是聊天里的项目目录。
// alive(timeout, { commit })：这次启动要核对的提交。没有待回退记录时不传。
export async function restartServer({ root, dataDir, alive, isStopped = async () => !(await alive()), startServer, showError, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, exitTimeout = 20000, healthTimeout = 90000, git = runGit }) {
  const pendingFile = path.join(dataDir, 'update-prev.json');
  const rollbackFile = path.join(dataDir, 'update-rollback.json');
  const checkGit = (args) => git(root, args);
  const wait = async (want, timeout, attempt, expectCommit) => {
    const end = now() + timeout;
    const expect = expectCommit ? { commit: expectCommit } : undefined;
    while (now() < end) {
      if (attempt?.failed) return false;
      if (want ? await alive(Math.min(1500, Math.max(1, end - now())), expect) : await isStopped()) return true;
      await sleep(Math.min(250, Math.max(1, end - now())));
    }
    return false;
  };
  const report = (reason) => { showError(reason); return { ok: false, error: reason }; };
  const launch = async (expectCommit) => {
    try {
      const attempt = startServer();
      if (await wait(true, healthTimeout, attempt, expectCommit)) return { ok: true, attempt };
      // 覆盖程序文件之前，必须确认失败的新进程已经停下。
      const stopped = await attempt.stop();
      return { ok: false, stopped, error: attempt.error || tr('等待 ClawChat 启动超过了 90 秒') };
    } catch (err) { return { ok: false, stopped: false, error: String(err.message || err) }; }
  };
  let recorded = null;
  try { recorded = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch {}
  if (!(await wait(false, exitTimeout))) return report(tr('旧的 ClawChat 服务还没退出，请稍后再试，或查看 server.log'));
  const next = await launch(validRollback(recorded) ? recorded.to : undefined);
  if (next.ok) {
    try { fs.rmSync(pendingFile, { force: true }); } catch {}
    return { ok: true };
  }
  if (!next.stopped || !(await isStopped())) return report(tr('新服务没能启动，且无法确认它已经退出，未自动覆盖程序文件：{error}', { error: next.error }));
  let prev;
  try { prev = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return report(next.error); }
  if (!validRollback(prev)) return report(tr('升级回退记录不完整，未自动修改程序文件'));
  const [head, commit, ancestry] = await Promise.all([
    checkGit(['rev-parse', 'HEAD']),
    checkGit(['cat-file', '-e', `${prev.from}^{commit}`]),
    checkGit(['merge-base', '--is-ancestor', prev.from, prev.to]),
  ]);
  if (!head.ok || head.out !== prev.to || !commit.ok || !ancestry.ok || await rollbackUnsafe(root, prev.from, git)) return report(tr('程序目录有改动，或已不是这次升级的版本，未自动回退，请保留日志后处理'));
  const reset = await checkGit(['reset', '--hard', prev.from]);
  if (!reset.ok) return report(tr('自动退回旧版本失败：{error}', { error: reset.err }));
  try {
    const tmp = `${rollbackFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...prev, reason: next.error }), { mode: 0o600 });
    fs.renameSync(tmp, rollbackFile);
    fs.rmSync(pendingFile, { force: true });
  } catch (err) {
    // 代码已退回，仍尝试启动；日志留下通知没能保存的原因。
    console.error('[clawchat] 升级回退提示没能保存', err.message);
  }
  const old = await launch(prev.from);
  if (!old.ok) return report(tr('已经退回旧版本，但仍然无法启动：{error}', { error: old.error }));
  return { ok: true, rolledBack: true };
}

function runGit(root, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, out, stderr) =>
      resolve({ ok: !err, out: args.includes('-z') ? (out || '') : (out || '').trim(), err: (stderr || err?.message || '').trim() }));
  });
}
