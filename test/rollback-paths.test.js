import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-rollback-paths-'));
process.env.CLAWCHAT_HOME = path.join(home, 'data');
const { restartServer } = await import('../windows/restart.js');
after(() => fs.rmSync(home, { recursive: true, force: true }));
const guard = fileURLToPath(new URL('../scripts/update-guard.sh', import.meta.url));

for (const [label, original, rename] of [['重命名冲突', 'old.txt', true], ['前导空格路径', ' private.txt', false]]) {
  test(`自动回退不能覆盖${label}的未跟踪文件`, async () => {
    const repo = path.join(home, label), dataDir = path.join(home, `${label}-data`);
    fs.mkdirSync(repo); fs.mkdirSync(dataDir);
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = (message) => {
      git('add', '-A');
      git('-c', 'user.name=假测试', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    fs.writeFileSync(path.join(repo, original), '原版本文件');
    fs.writeFileSync(path.join(repo, 'version'), '1');
    const from = commit('原版');
    if (rename) fs.renameSync(path.join(repo, original), path.join(repo, 'renamed.txt'));
    else fs.rmSync(path.join(repo, original));
    fs.writeFileSync(path.join(repo, 'version'), '2');
    const to = commit('新版');
    fs.writeFileSync(path.join(repo, original), '用户自己的文件，不能覆盖');
    fs.writeFileSync(path.join(dataDir, 'update-prev.json'), JSON.stringify({ from, to }));
    let clock = 0;
    const result = await restartServer({ root: repo, dataDir, alive: async () => false, isStopped: async () => true,
      startServer: () => ({ stop: async () => true, error: '假启动失败' }), showError() {},
      now: () => clock, sleep: async ms => { clock += ms; }, exitTimeout: 10, healthTimeout: 10 });
    assert.equal(result.ok, false);
    assert.equal(git('rev-parse', 'HEAD'), to);
    assert.equal(fs.readFileSync(path.join(repo, original), 'utf8'), '用户自己的文件，不能覆盖');
    if (process.platform !== 'win32') {
      const verdict = execFileSync('bash', ['-c', 'ROOT="$1"; source "$2"; if rollback_unsafe "$3"; then printf blocked; else printf safe; fi', 'bash', repo, guard, from],
        { encoding: 'utf8', env: { ...process.env, CLAWCHAT_HOME: dataDir } });
      assert.equal(verdict, 'blocked');
    }
  });
}

test('Mac 回退在新服务端口仍开放时拒绝覆盖代码', { skip: process.platform === 'win32' }, async () => {
  const repo = path.join(home, 'occupied-repo'), data = path.join(home, 'occupied-data');
  fs.mkdirSync(repo); fs.mkdirSync(data);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  const commit = value => {
    fs.writeFileSync(path.join(repo, 'version'), value); git('add', '-A');
    git('-c', 'user.name=假测试', '-c', 'user.email=test@example.invalid', 'commit', '-qm', value);
    return git('rev-parse', 'HEAD');
  };
  const from = commit('old'), to = commit('new');
  fs.writeFileSync(path.join(data, 'update-prev.json'), JSON.stringify({ from, to }));
  const server = net.createServer(socket => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    assert.throws(() => execFileSync('bash', ['-c', 'ROOT="$1"; source "$2"; roll_back', 'bash', repo, guard], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CLAWCHAT_HOME: data, CLAWCHAT_DATA: data, CLAWCHAT_NODE: process.execPath, CLAWCHAT_PORT: String(server.address().port) },
    }));
    assert.equal(git('rev-parse', 'HEAD'), to);
    assert.equal(fs.readFileSync(path.join(repo, 'version'), 'utf8'), 'new');
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('Mac 回退路径允许合法的双点文件名', { skip: process.platform === 'win32' }, () => {
  const repo = path.join(home, 'double-dot-repo'); fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  const commit = text => { git('add', '-A'); git('-c', 'user.name=假测试', '-c', 'user.email=test@example.invalid', 'commit', '-qm', text); return git('rev-parse', 'HEAD'); };
  fs.writeFileSync(path.join(repo, 'foo..bar.txt'), '旧版文件');
  fs.writeFileSync(path.join(repo, 'version'), 'old'); const from = commit('old');
  fs.rmSync(path.join(repo, 'foo..bar.txt')); fs.writeFileSync(path.join(repo, 'version'), 'new'); commit('new');
  const verdict = execFileSync('bash', ['-c', 'ROOT="$1"; source "$2"; if rollback_unsafe "$3"; then printf blocked; else printf safe; fi', 'bash', repo, guard, from],
    { encoding: 'utf8', env: { ...process.env, CLAWCHAT_HOME: path.join(home, 'data') } });
  assert.equal(verdict, 'safe');
});
