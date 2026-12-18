import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareProgram } from '../runtime/program.mjs';

function fixture(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-程序 目录-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const root = path.join(runtime, '用户', 'program');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const repo = path.join(runtime, 'source');
  for (const dir of ['windows', 'lib']) fs.mkdirSync(path.join(repo, dir), { recursive: true });
  for (const file of ['server.js', 'windows/restart.js', 'lib/processes.js']) fs.writeFileSync(path.join(repo, file), '');
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"clawchat"}');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.email=test@example.org', '-c', 'user.name=test', 'commit', '-qm', '打包');
  git(repo, 'bundle', 'create', path.join(runtime, 'program.bundle'), 'HEAD');
  const head = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(runtime, 'program.commit'), head);
  return { root, runtime, head, git, install: () => prepareProgram({ root, runtime, git: 'git' }) };
}

test('内置程序离线首装，中文路径、原提交、在线升级上游和再次启动', (t) => {
  const { root, head, git, install } = fixture(t);
  install();
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/main');
  assert.equal(git(root, 'remote', 'get-url', 'origin'), 'https://github.com/Lenka0605/ClawChat.git');
  assert.equal(git(root, 'status', '--porcelain'), '');
  fs.writeFileSync(path.join(root, 'server.js'), '保留本地文件');
  install();
  assert.equal(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), '保留本地文件');
});
test('提交不符时不留下半套程序，恢复后能重新安装', (t) => {
  const { root, runtime, head, install } = fixture(t);
  const revision = path.join(runtime, 'program.commit');
  fs.writeFileSync(revision, 'a'.repeat(40));
  assert.throws(install, /mismatch/);
  assert.deepEqual(fs.readdirSync(path.dirname(root)), []);
  fs.writeFileSync(revision, head);
  install();
  assert.ok(fs.existsSync(path.join(root, 'server.js')));
});
test('现有目录缺文件时不覆盖用户文件', (t) => {
  const { root, install } = fixture(t);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'example.txt'), '保留');
  assert.throws(install);
  assert.deepEqual(fs.readdirSync(root), ['example.txt']);
});
