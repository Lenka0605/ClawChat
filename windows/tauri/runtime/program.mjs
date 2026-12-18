// 随安装包提供独立的程序副本。仅首次解包，不覆盖已经在线升级的版本或用户改动。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const origin = 'https://github.com/Lenka0605/ClawChat.git';

export function validateRoot(root) {
  root = fs.realpathSync(root);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'clawchat' || !['server.js', 'windows/restart.js', 'lib/processes.js'].every(f => fs.statSync(path.join(root, f)).isFile())) {
    throw Error('请选择完整的 ClawChat 程序文件夹 / Select a complete ClawChat installation');
  }
  return root;
}

export function prepareProgram({ runtime, root, git = path.join(runtime, 'git', 'cmd', 'git.exe') }) {
  if (fs.existsSync(root)) return validateRoot(root);
  const bundle = path.join(runtime, 'program.bundle');
  const commit = fs.readFileSync(path.join(runtime, 'program.commit'), 'utf8').trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw Error('安装包版本信息损坏 / Invalid bundled revision');
  const parent = path.dirname(root);
  fs.mkdirSync(parent, { recursive: true });
  const stage = fs.mkdtempSync(path.join(parent, 'install-'));
  // 初始化只读本地包，不继承外部仓库、全局钩子、代理改写和模板。日常更新仍使用用户配置。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
  const run = (...args) => execFileSync(git, args, {
    cwd: stage, env, windowsHide: true, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  try {
    run('init', '--quiet', '--template=', '--initial-branch=main');
    run('config', 'core.autocrlf', 'false');
    run('remote', 'add', 'origin', origin);
    run('fetch', '--quiet', '--no-tags', bundle, 'HEAD:refs/remotes/origin/main');
    if (run('rev-parse', 'origin/main') !== commit) throw Error('程序版本校验失败 / Bundled revision mismatch');
    run('checkout', '--quiet', '-B', 'main', '--track', 'origin/main');
    validateRoot(stage);
    fs.renameSync(stage, root);
    return root;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
