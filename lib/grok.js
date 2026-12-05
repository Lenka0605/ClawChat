import { isJointDiscussion, jointEngineHome } from './joint-discussion.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './store.js';
import { fatalCliStderr, grokPrompt, startGrokAcp } from './grok-acp.js';
import { tr } from './i18n.js';
import { agentEnv } from './agent-env.js';
import { recordGrokBilling } from './usage.js';

// 只通过官方账号登录使用 Grok，免费额度和订阅额度由官方账号决定。
// 单独的配置目录不加载用户的自定义模型、API Key、插件或其他 CLI 的技能。
export const GROK_AGENT = { id: 'grok', name: 'Grok', label: 'Grok', fullName: 'Grok（xAI 的 Grok Build）', engine: 'grok' };
export const GROK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const ROOT = path.join(DATA_DIR, 'grok');
const active = new Map();
const removing = new Map();
let quotaRead = null;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const DEFAULT_MODEL = 'grok-4.7';
const READ_TOOLS = 'read_file,grep,list_dir,web_search,web_fetch';
const CONFIG = `[cli]\nauto_update = false\nuse_leader = false\n[models]\ndefault = "${DEFAULT_MODEL}"\nmax_retries = 0\nsubagent_rate_limit_max_attempts = 0\n[features]\nmanaged_config = false\ntelemetry = false\nfeedback = false\ncodebase_indexing = false\nsubagent_bundle = false\nimage_gen = false\n[session]\nload_envrc = false\n[compat.claude]\nagents = false\nhooks = false\nmcps = false\nrules = false\nskills = false\n[compat.codex]\nhooks = false\nskills = false\n[compat.cursor]\nagents = false\nhooks = false\nmcps = false\nrules = false\nskills = false\n[managed_mcps]\nenabled = false\ngateway_tools_enabled = false\n[memory]\nenabled = false\n[memory_v2]\nenabled = false\n[workflows]\nenabled = false\n`;
const nativeHome = () => process.env.GROK_HOME || path.join(os.homedir(), '.grok');
const failed = (error) => ({ done: Promise.resolve({ ok: false, error, steps: [], session: null }), kill() {} });
function cleanup(temp) {
  if (!temp) return;
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
  catch (err) { console.error('[clawchat] Grok 临时目录清理失败：', err.message); }
}
const profileFor = (room, side) => isJointDiscussion(room) || side || room.permission === 'readonly' ? 'read-only' : room.permission === 'full' ? 'off' : 'workspace';

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, value, { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

// 不拷贝未知凭据类型；已有的独立目录允许保留官方刷新过的 OAuth 凭据。
function oauthCredentials(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = Object.entries(data).filter(([key, value]) =>
      /^https:\/\/(?:auth|accounts)\.x\.ai(?:::|\/|$)/.test(key) && value && /^(?:oauth2?|oidc)$/i.test(value.auth_mode || '') && value.key);
    return entries.length ? JSON.stringify(Object.fromEntries(entries)) : null;
  } catch { return null; }
}

function prepareHome(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  writePrivate(path.join(home, 'config.toml'), CONFIG);
  // 清掉开发期间旧实现的副本；登录始终由官方 CLI 共用同一个文件和刷新锁。
  for (const name of ['auth.json', 'auth-source.json']) fs.rmSync(path.join(home, name), { force: true });
}

function ownerPrefix(room) {
  return crypto.createHash('sha256').update(String(room.id || room.cwd)).digest('hex').slice(0, 24) + '-';
}
function ownerHome(room, agent = 'grok') {
  if (isJointDiscussion(room)) return jointEngineHome(room, 'grok');
  if (!/^grok[2-9]?$/.test(agent)) throw new Error('Grok 成员编号无效');
  return path.join(ROOT, 'homes', ownerPrefix(room) + agent);
}

function prepareSandbox(home, room, side) {
  const profile = profileFor(room, side);
  const authDir = path.resolve(nativeHome());
  // auth 文件必须与终端共用，否则单次使用的 refresh_token 会互相作废。
  // 官方 CLI 自己维护文件锁、刷新和原子写入；ClawChat 不读出令牌后自行刷新或回写。
  // 下列既有配置和插件加入 deny。认证目录仍须供原生 CLI 原子刷新登录，
  // 当前 CLI 的整进程沙盒无法再单独禁止模型工具访问 auth.json；这里不能宣称实现了凭据隔离。
  const protectedNames = ['config.toml', 'managed_config.toml', 'requirements.toml', 'sandbox.toml', 'trusted_folders.toml', 'hooks', 'hooks-paths', 'plugins', 'bundled', 'bundles', 'mcp_credentials.json'];
  const deny = protectedNames.map((name) => path.join(authDir, name)).filter((file) => fs.existsSync(file));
  if (profile !== 'off') writePrivate(path.join(home, 'sandbox.toml'), `[profiles.clawchat]\nextends = ${JSON.stringify(profile)}\nread_write = [${JSON.stringify(authDir)}]\ndeny = ${JSON.stringify(deny)}\n`);
  writePrivate(path.join(home, 'requirements.toml'), `[sandbox]\nprofile = ${JSON.stringify(profile === 'off' ? 'off' : 'clawchat')}\n[grok_com_config]\ndisable_api_key_auth = true\n`);
}

// 联合群的 Grok 目录不在 grok/homes 里。删群和忘掉记忆时按房间号把它找出来，不存在就不创建。
function jointGrokHomes(room, agent) {
  if (!isJointDiscussion(room) && !room.joint) return [];
  const root = path.resolve(DATA_DIR, 'joint');
  const homes = new Set();
  const add = (sessionDir) => {
    if (!sessionDir) return;
    const home = path.resolve(sessionDir, 'cli', 'grok');
    const relative = path.relative(root, home);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
    let realRoot, real;
    try {
      // 不跟着联合目录内的链接去删除其他群的记忆；系统自身的 /tmp、/var 别名由根目录统一解析。
      let cursor = root;
      for (const part of relative.split(path.sep)) {
        cursor = path.join(cursor, part);
        if (fs.lstatSync(cursor).isSymbolicLink()) return;
      }
      realRoot = fs.realpathSync(root); real = fs.realpathSync(home);
    } catch { return; }
    // active/removing 按运行时原路径登记，不能改用 realpath，否则 Mac 的 /var 别名会漏停正在运行的任务。
    if (real.startsWith(realRoot + path.sep)) homes.add(home);
  };
  if (room.jointSessionDir) add(room.jointSessionDir);
  if (room.id) {
    const base = path.join(root, crypto.createHash('sha256').update(String(room.id)).digest('hex'), 'sessions');
    const names = [];
    if (agent) names.push(agent);
    else {
      try { for (const ent of fs.readdirSync(base, { withFileTypes: true })) if (ent.isDirectory()) names.push(ent.name); } catch {}
    }
    for (const name of names) if (!agent || name === agent) add(path.join(base, name));
  }
  const joint = room.joint;
  if (joint?.hostUrl && joint.hostRoom && joint.selfNode && !String(joint.hostUrl).includes('\0')) {
    const scope = crypto.createHash('sha256').update(`${joint.hostUrl}\0${joint.hostRoom}\0${joint.selfNode}`).digest('hex');
    const base = path.join(root, scope, 'sessions');
    try {
      for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
        if (ent.isDirectory() && (!agent || ent.name === agent)) add(path.join(base, ent.name));
      }
    } catch {}
  }
  return [...homes];
}

// agent 不传：整个群的所有 Grok 成员；传 grok/grok2：只清这一位。
// 正在退出的命令收尾后再删，新的同名成员等清理完再启动，避免旧任务删掉新记忆。
export async function removeGrokHome(room, agent) {
  const root = path.join(ROOT, 'homes');
  const prefix = ownerPrefix(room);
  const homes = new Set([...active.keys(), ...removing.keys()].filter((home) => path.basename(home).startsWith(prefix)));
  try {
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) if (dir.isDirectory() && dir.name.startsWith(prefix)) homes.add(path.join(root, dir.name));
  } catch {}
  if (agent) {
    if (!/^grok[2-9]?$/.test(agent)) throw new Error('Grok 成员编号无效');
    const target = path.join(root, prefix + agent);
    for (const home of [...homes]) if (home !== target) homes.delete(home);
  }
  for (const home of jointGrokHomes(room, agent)) homes.add(home);
  await Promise.all([...homes].map((home) => {
    if (removing.has(home)) return removing.get(home);
    const handles = [...(active.get(home) || [])];
    const pending = (async () => {
      for (const handle of handles) handle.kill();
      await Promise.allSettled(handles.map((handle) => handle.done));
      // 用量记录跟着原生会话一起清；其他群、其他成员不受影响。
      const sessions = path.join(home, 'sessions');
      try {
        for (const group of fs.readdirSync(sessions, { withFileTypes: true })) {
          if (!group.isDirectory()) continue;
          for (const id of fs.readdirSync(path.join(sessions, group.name))) if (UUID.test(id)) fs.rmSync(path.join(ROOT, 'usage', `${id}.json`), { force: true });
        }
      } catch {}
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    })();
    removing.set(home, pending);
    return pending.finally(() => { if (removing.get(home) === pending) removing.delete(home); });
  }));
}

export function grokEnv(home, source = process.env) {
  // 只保留系统环境和本站账号入口，不继承付费 Key、外部登录助手或别家的凭据。
  const env = agentEnv('grok', source);
  return { ...env, GROK_HOME: home, GROK_AUTH_PATH: path.join(nativeHome(), 'auth.json'), GROK_DISABLE_API_KEY_AUTH: '1', GROK_DISABLE_AUTOUPDATER: '1', GROK_MEMORY: '0', GROK_WORKFLOWS: '0', GROK_CAMPAIGNS: '0', GROK_DISABLE_EXPERIMENTS: '1' };
}

export function grokApiKeyWarning(home = nativeHome()) {
  try {
    const text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    if (/^\s*(?:api_key|env_key|base_url|auth_provider)\s*=/m.test(text) || /^\s*\[(?:model\.|model_providers\.|auth_provider\.|endpoints\b)/m.test(text)) {
      return tr('Grok 的个人配置里有自定义接口或 API Key；ClawChat 已隔离这些设置，只使用官方账号登录');
    }
  } catch {}
  return '';
}

export function parseGrokModels(stdout) {
  const text = stdout.replace(/\x1b\[[0-9;]*m/g, '');
  const models = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*[*•-]\s+(grok-[\w.-]+)(?:\s|$)/);
    if (!m || models.some((x) => x.id === m[1])) continue;
    models.push({ id: m[1], name: m[1], description: '', vision: true, context: 0, efforts: [...GROK_EFFORTS], defaultEffort: 'low' });
  }
  const defaultModel = text.match(/Default model:\s*(grok-[\w.-]+)/i)?.[1] || models[0]?.id || DEFAULT_MODEL;
  return { models, defaultModel, loggedIn: /You are logged in with grok\.com\./i.test(text) && !/not authenticated|not logged in/i.test(text) };
}

// 每次检测程序（启动、刷新程序列表、点更新之后）都把模型上限重新读一遍：出了上下文更大的新模型，进度条跟着变
export function resetGrokWindows() {
  grokWindows = null;
}

export async function detectGrok({ which, run }) {
  resetGrokWindows();
  const bin = which('grok');
  const info = { path: bin, cli: 'grok', authMode: 'subscription', version: null, ok: false, loggedIn: false, apiKeyWarning: grokApiKeyWarning(), models: [], efforts: [...GROK_EFFORTS], defaultModel: DEFAULT_MODEL, defaultLabel: DEFAULT_MODEL, defaultEffort: 'low' };
  if (!bin) return info;
  let temp;
  try {
    fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
    temp = fs.mkdtempSync(path.join(ROOT, 'detect-'));
    prepareHome(temp);
    const env = grokEnv(temp);
    const version = await run(bin, ['--version'], 15000, env);
    info.version = version.stdout.trim().split('\n')[0] || null;
    info.ok = !!version.ok;
    const list = await run(bin, ['models'], 15000, env);
    Object.assign(info, parseGrokModels(`${list.stdout}\n${list.stderr}`));
    info.defaultLabel = info.defaultModel;
    if (!info.loggedIn) info.error = tr('请在终端运行 grok login 登录 Grok；免费或订阅额度由账号决定');
  } catch (err) { info.error = tr('Grok 检测失败：{error}', { error: err.message }); }
  finally { cleanup(temp); }
  return info;
}

function sessionDir(home, id) {
  if (!UUID.test(id || '')) return null;
  const root = path.join(home, 'sessions');
  let dirs;
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const file = path.join(root, dir.name, id);
    if (fs.existsSync(path.join(file, 'summary.json'))) return file;
  }
  return null;
}

// Grok 回来的 modelUsage 常常不带 contextWindow（它的文档说「不知道就不写」），但它自己的模型目录
// （每个群的 GROK_HOME 里的 models_cache.json）写着每个模型的上限：从那里补
let grokWindows = null;
let grokWindowsAt = 0;
export function grokModelWindow(model) {
  if (!model) return 0;
  if (!grokWindows || Date.now() - grokWindowsAt > 10 * 60 * 1000) {
    grokWindows = {};
    grokWindowsAt = Date.now();
    try {
      for (const d of fs.readdirSync(path.join(ROOT, 'homes'))) {
        let cache;
        try { cache = JSON.parse(fs.readFileSync(path.join(ROOT, 'homes', d, 'models_cache.json'), 'utf8')); } catch { continue; }
        for (const [id, m] of Object.entries(cache?.models || {})) {
          const w = Number(m?.info?.context_window);
          // 各群的目录新旧不一：同一个模型取最大的那个（上限只会往大了调）
          if (w > 0 && w > (grokWindows[id] || 0)) grokWindows[id] = w;
        }
      }
    } catch {}
  }
  return grokWindows[model] || 0;
}

export function grokSessionUsage(id) {
  if (!UUID.test(id || '')) return null;
  let u;
  try { u = JSON.parse(fs.readFileSync(path.join(ROOT, 'usage', `${id}.json`), 'utf8')); } catch { return null; }
  if (u && !u.window) {
    const w = grokModelWindow(u.model);
    if (w >= (u.used || 0)) u.window = w;
  }
  return u;
}

// 只有模型拥堵可以自动重试：errorType 为 model_capacity 且 retryable 为 true。
// 登录失效、额度耗尽、单纯的 429 都不进循环，也不改走付费 API。
export function classifyGrokFailure(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || '');
  const pack = (errorType, error) => ({ errorType, retryable: errorType === 'model_capacity', error });
  const mapped = (source) => text.includes(source) || text.includes(tr(source));
  if (mapped('Grok 登录已失效，请在终端运行 grok login 重新登录；不会自动改用 API Key') || /not authenticated|not logged in|not signed in|unauthenticated|unauthorized|invalid.{0,20}(?:token|credential)|token.{0,20}expir|\b401\b/i.test(text)) {
    return pack('auth', tr('Grok 登录已失效，请在终端运行 grok login 重新登录；不会自动改用 API Key'));
  }
  if (mapped('Grok 的免费或订阅额度暂时用完了，请等额度恢复后再试；不会自动改用付费 API') || /(?:quota|credits?).{0,30}(?:exceed|exhaust|deplet|insufficient)|(?:insufficient|out of|exhausted|exceeded).{0,20}(?:quota|credits?)|usage.{0,40}(?:limit|exhaust)|(?:weekly|subscription).{0,40}(?:limit|exhaust|insufficient)|\b402\b/i.test(text)) {
    return pack('quota', tr('Grok 的免费或订阅额度暂时用完了，请等额度恢复后再试；不会自动改用付费 API'));
  }
  // resource-exhausted 也可能表示用户配额耗尽；只有明确描述模型容量不足才允许无人值守重试。
  if (mapped('Grok 的模型目前请求太多，暂时排不上，请过几分钟再试；不会自动改用付费 API') || /(?:model|server|service).{0,50}(?:at capacity|overloaded)|(?:at capacity|overloaded).{0,50}(?:model|server|service)|\bhigh demand\b/i.test(text)) {
    return pack('model_capacity', tr('Grok 的模型目前请求太多，暂时排不上，请过几分钟再试；不会自动改用付费 API'));
  }
  if (mapped('Grok 请求过于频繁，暂时受限，请稍后再试；不会自动改用付费 API') || /rate.?limit|too many requests|\b429\b/i.test(text)) {
    return pack('rate_limit', tr('Grok 请求过于频繁，暂时受限，请稍后再试；不会自动改用付费 API'));
  }
  if (mapped('Grok 无法在保留当前记忆时切换权限，原会话已保留，请先恢复原权限再试') || /sandbox.{0,100}(?:differ|mismatch|chang)|(?:differ|mismatch).{0,100}sandbox/i.test(text)) {
    return pack('sandbox', tr('Grok 无法在保留当前记忆时切换权限，原会话已保留，请先恢复原权限再试'));
  }
  return { errorType: '', retryable: false, error: text };
}

export function grokError(value) {
  return classifyGrokFailure(value).error;
}

function withGrokFailure(error, source, extra) {
  const c = classifyGrokFailure(source == null ? error : source);
  return { ok: false, error: c.errorType ? c.error : error, errorType: c.errorType, retryable: c.retryable, ...extra };
}

export function grokArgs({ room, session, side, systemPrompt, promptFile, newId }) {
  const args = ['--prompt-file', promptFile, '--output-format', 'streaming-messages-json', '--no-subagents', '--always-approve', '--rules', systemPrompt || '', '--reasoning-effort', room.efforts?.grok || 'low'];
  // CLI 会在读取策略 pin 之前检查旧会话，续聊不能显式传与旧值冲突的 --sandbox。
  if (!session) args.push('--sandbox', profileFor(room, side) === 'off' ? 'off' : 'clawchat');
  if (room.models?.grok) args.push('--model', room.models.grok);
  if (session) args.push('--resume', session);
  if (session && side) args.push('--fork-session');
  if (newId) args.push('--session-id', newId);
  if (isJointDiscussion(room)) {
    args.splice(args.indexOf('--always-approve'), 1);
    args.push('--tools', '', '--disable-web-search', '--no-memory', '--no-plan');
    for (const tool of ['Bash', 'Edit', 'Read', 'Grep', 'MCPTool', 'WebFetch', 'WebSearch']) args.push('--deny', tool);
  }
  else if (side || room.permission === 'readonly') args.push('--tools', READ_TOOLS);
  return args;
}

function toolStep(block, cwd) {
  const i = block.input || {};
  const name = block.name || '';
  const file = i.file_path || i.path || i.target_file || '';
  // 项目文件夹经过软链接（/tmp、/var 这类）时，Grok 报的是真实路径：两种写法都试，项目内的才能显示成相对路径
  let real = cwd;
  try { real = fs.realpathSync(cwd); } catch {}
  const rels = file ? [cwd, real].map((base) => path.relative(base, file)).filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r)) : [];
  const text = rels[0] || file;
  if (/bash|terminal|shell|command/i.test(name)) return { kind: 'run', text: i.command || i.cmd || '' };
  if (/edit|write|replace|patch/i.test(name)) return { kind: 'edit', text };
  if (/read|list_dir/i.test(name)) return { kind: 'read', text };
  if (/grep|glob|search_file/i.test(name)) return { kind: 'search', text: i.pattern || i.query || '' };
  if (/web|fetch/i.test(name)) return { kind: 'web', text: i.query || i.url || '' };
  if (/task|agent/i.test(name)) return { kind: 'task', text: i.description || name };
  return { kind: 'tool', text: name };
}

function watchGrokSession(home, currentId, onActivity) {
  // Grok 跑长命令时，进度事件有时好几分钟才从输出里出来，界面就误以为它卡住了。
  // 它自己会把这一轮的事件、命令输出实时写进会话目录：每 15 秒看一眼有没有更新，有就算「还有动静」
  let sessionSeen = 0;
  let watchDir = null;
  const sessionWatch = setInterval(() => {
    watchDir ||= sessionDir(home, currentId());
    if (!watchDir) return;
    let t = 0;
    const mtime = (p) => { try { t = Math.max(t, fs.statSync(p).mtimeMs); } catch {} };
    for (const f of ['events.jsonl', 'updates.jsonl', 'chat_history.jsonl', 'terminal']) mtime(path.join(watchDir, f));
    try { for (const f of fs.readdirSync(path.join(watchDir, 'terminal'))) mtime(path.join(watchDir, 'terminal', f)); } catch {}
    if (t > sessionSeen) {
      if (sessionSeen) onActivity?.();
      sessionSeen = t;
    }
  }, 15000);
  sessionWatch.unref?.();
  return sessionWatch;
}

export function runGrok(opts, { which, spawnJsonl }) {
  const bin = which('grok');
  if (!bin) return failed(tr('找不到 grok 命令，请先安装官方 Grok Build，再运行 grok login 登录'));
  const { room, session, side = false, prompt, systemPrompt = '', images = [], onStep = () => {}, onActivity } = opts;
  if (session && !UUID.test(session)) return failed(tr('Grok session not found：会话编号无效'));
  // 一个成员在一个群里只有一个本体任务；独立目录防止并行群之间的权限策略串用。
  const ownedHome = ownerHome(room, opts.agent);
  let home = ownedHome;
  const wait = removing.get(ownedHome) || quotaRead;
  if (wait) {
    let stopped = false;
    let child;
    const done = wait.then(() => {
      if (stopped) return { ok: false, error: tr('Grok 已停止'), steps: [], session: session || null };
      child = runGrok(opts, { which, spawnJsonl });
      return child.done;
    });
    const handle = { done, kill() { stopped = true; return child?.kill(); } };
    if (!side && !isJointDiscussion(room)) handle.steer = async (text, images) => {
      await wait;
      return !stopped && (child?.steer?.(text, images) ?? false);
    };
    // 查额度期间排进来的活也能被删群、忘掉记忆取消。
    return removing.has(ownedHome) ? handle : trackRun(ownedHome, handle);
  }
  let temp;
  let promptFile;
  const useAcp = !side && !isJointDiscussion(room);
  try {
    prepareHome(home);
    if (!oauthCredentials(path.join(nativeHome(), 'auth.json'))) return failed(tr('请在终端运行 grok login 登录 Grok；免费或订阅额度由账号决定'));
    const source = session && sessionDir(home, session);
    if (session && !source) return failed(tr('Grok session not found：找不到上一轮的记忆'));
    fs.mkdirSync(path.join(ROOT, 'runs'), { recursive: true, mode: 0o700 });
    temp = fs.mkdtempSync(path.join(ROOT, 'runs', 'run-'));
    if (side) {
      home = path.join(temp, 'home');
      prepareHome(home);
      if (source) {
        const target = path.join(home, 'sessions', path.basename(path.dirname(source)), session);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.cpSync(source, target, { recursive: true });
      }
    }
    // 官方支持的策略 pin 优先于会话原来的沙盒，切权限无需丢弃或改写记忆。
    // 每群每成员独立；分身用临时目录，不会把只读策略写回本体。
    prepareSandbox(home, room, side);
    if (useAcp) {
      const args = ['agent', '--no-leader', '--always-approve', '--model', room.models?.grok || DEFAULT_MODEL, '--reasoning-effort', room.efforts?.grok || 'low'];
      const env = { ...grokEnv(home), GROK_SUBAGENTS: '0' };
      if (room.permission === 'readonly') {
        const profile = path.join(temp, 'readonly.md');
        writePrivate(profile, `---\nname: clawchat-readonly\ndescription: ClawChat\ntools: [${READ_TOOLS}]\n---\n${systemPrompt}\n`);
        args.push('--agent-profile', profile);
      }
      const steps = [];
      let sid = session || null, stopped = false;
      const step = (value) => { steps.push(value); onStep(value); };
      const child = startGrokAcp({ bin, spawnJsonl, args: [...args, 'stdio'], env, cwd: room.cwd, session, prompt: grokPrompt(prompt, images), rules: systemPrompt,
        model: room.models?.grok || DEFAULT_MODEL, effort: room.efforts?.grok || 'low', onActivity, mapError: grokError,
        onSession(id) {
          if (!UUID.test(id)) throw new Error(tr('Grok 返回的会话编号不一致，本轮已停止，原记忆已保留'));
          sid = id;
        },
        updatesFile: id => { const dir = sessionDir(home, id); return dir && path.join(dir, 'updates.jsonl'); },
        onThink: text => step({ kind: 'think', text }), onSay: text => step({ kind: 'say', text }), onTool: block => step(toolStep(block, room.cwd)),
      });
      const watcher = watchGrokSession(home, () => sid, onActivity);
      const done = child.done.then(r => {
        if (stopped || removing.has(ownedHome)) throw new Error(tr('Grok 已停止'));
        const common = { ok: true, text: r.text, steps, model: r.model, effort: room.efforts?.grok || 'low' };
        if (!sessionDir(home, sid)) return { ...common, session: null, resetSession: true, warning: tr('Grok 已完成这次任务，但记忆没有保存。下次将从聊天记录恢复，请勿重复发送刚才的操作。') };
        if (Number.isFinite(r.used) && r.used > 0) {
          try { writePrivate(path.join(ROOT, 'usage', sid + '.json'), JSON.stringify({ used: r.used, window: r.window >= r.used ? r.window : 0, images: 0, model: r.model })); } catch {}
        }
        return { ...common, session: sid };
      }).catch(err => {
        if (!session && sid) cleanup(sessionDir(home, sid));
        const source = err && Object.prototype.hasOwnProperty.call(err, 'grokSource') ? err.grokSource : null;
        const result = withGrokFailure(grokError(err.message), source, { steps, session: session || null });
        if (err.grokRetryable === false || stopped) result.retryable = false;
        if (stopped) result.error = tr('Grok 已停止');
        return result;
      }).finally(() => { clearInterval(watcher); cleanup(temp); });
      return trackRun(ownedHome, { done, steer: child.steer, kill() { stopped = true; return child.kill(); } });
    }
    promptFile = path.join(temp, 'prompt.txt');
    writePrivate(promptFile, grokPrompt(prompt, images));
  } catch (err) {
    cleanup(temp);
    return failed(tr('Grok 启动失败：{error}', { error: err.message }));
  }
  const steps = [];
  let sid = session || null;
  let model = room.models?.grok || DEFAULT_MODEL;
  let result;
  let fatal = '';
  let fatalSource = null;
  let stopped = false;
  let authenticated = false;
  let lastUsage;
  let lastWindow = 0;
  const newId = !session || side ? crypto.randomUUID() : null;
  const expectedId = newId || session;
  const step = (s) => { steps.push(s); onStep(s); };
  let proc;
  const reject = (message, source = null) => {
    if (!fatal) {
      const c = classifyGrokFailure(source == null ? message : source);
      fatal = c.errorType ? c.error : message;
      fatalSource = source;
    }
    queueMicrotask(() => proc?.kill());
  };
  const inspectError = (value) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value || '');
    const c = classifyGrokFailure(text);
    if (c.errorType) reject(c.error, text);
    return c.error;
  };
  try {
    proc = spawnJsonl(bin, grokArgs({ room, session, side, systemPrompt, promptFile, newId }), {
      cwd: room.cwd, input: '', env: grokEnv(home), inheritEnv: false,
      onStderr(text) {
        onActivity?.();
        const line = fatalCliStderr(text, { completeOnly: true });
        if (line) reject(line, line);
      },
      onEvent(ev) {
        onActivity?.();
        if (ev.session_id) {
          if (ev.session_id !== expectedId) reject(tr('Grok 返回的会话编号不一致，本轮已停止，原记忆已保留'));
          else sid = ev.session_id;
        }
        if (ev.type === 'system' && ev.subtype === 'init') {
          authenticated = ev.apiKeySource === 'oauth';
          // 启动失败时 CLI 也会发一个空的占位 init，真正原因在 result.errors 里。
          if (!authenticated && ev.session_id) reject(tr('Grok 没有使用官方账号登录，本轮已停止，防止按 API 计费；请运行 grok login'));
          if (ev.model && ev.model !== 'unknown') model = ev.model;
        }
        if (ev.type === 'system' && ev.subtype === 'api_retry') inspectError(ev);
        if (ev.type === 'error') reject(inspectError(ev.message || ev.error || ev));
        if (ev.type === 'system' && ev.subtype === 'status' && ev.status === 'compacting') step({ kind: 'compact', text: tr('Grok 正在整理记忆，请稍等'), busy: true });
        if (ev.type === 'system' && ev.subtype === 'compact_boundary') step({ kind: 'compact', text: tr('记忆整理好了，接着干') });
        if (ev.type === 'assistant' && !ev.parent_tool_use_id) {
          const u = ev.message?.usage;
          if (u) lastUsage = u;
          if (ev.message?.model && ev.message.model !== 'unknown') model = ev.message.model;
          for (const block of ev.message?.content || []) {
            if (block.type === 'text' && block.text?.trim()) step({ kind: 'say', text: block.text.trim() });
            else if (block.type === 'thinking' && block.thinking?.trim()) step({ kind: 'think', text: block.thinking.trim() });
            else if (block.type === 'tool_use') step(toolStep(block, room.cwd));
          }
        }
        if (ev.type === 'result') {
          result = ev;
          lastWindow = ev.modelUsage?.[model]?.contextWindow || 0;
          if (ev.is_error || ev.subtype !== 'success') reject(inspectError(ev.result || ev.errors || ev.subtype));
        }
      },
    });
  } catch (err) {
    cleanup(temp);
    return failed(tr('Grok 启动失败：{error}', { error: err.message }));
  }
  const sessionWatch = watchGrokSession(home, () => sid || expectedId, onActivity);
  const done = proc.done.then(async ({ code, signal, stderr }) => {
    clearInterval(sessionWatch);
    const ok = !removing.has(ownedHome) && !stopped && !fatal && authenticated && code === 0 && !signal && result?.subtype === 'success' && !result.is_error;
    // 只用最后一次主模型调用算上下文，不能用整轮累计 token 当上下文长度。
    if (!removing.has(ownedHome) && !side && (ok || session) && UUID.test(sid || '') && lastUsage) {
      const used = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'].reduce((sum, k) => sum + (Number(lastUsage[k]) || 0), 0);
      try { writePrivate(path.join(ROOT, 'usage', `${sid}.json`), JSON.stringify({ used, window: lastWindow >= used ? lastWindow : 0, images: 0, model })); } catch {}
    }
    if (ok) {
      const text = String(result.result || '');
      const index = steps.findLastIndex((s) => s.kind === 'say' && s.text.trim() === text.trim());
      if (index >= 0) steps.splice(index, 1);
      if (!side && !sessionDir(home, sid)) {
        // 工具已经做完，不能为了补存记忆重跑这一轮。下轮由 hub 带聊天记录恢复。
        return { ok: true, text, steps, session: null, resetSession: true, model, effort: room.efforts?.grok || 'low', warning: tr('Grok 已完成这次任务，但记忆没有保存。下次将从聊天记录恢复，请勿重复发送刚才的操作。') };
      }
      return { ok: true, text, steps, session: sid, model, effort: room.efforts?.grok || 'low' };
    }
    await proc.kill();
    if (newId) {
      const created = sessionDir(home, newId);
      if (created) fs.rmSync(created, { recursive: true, force: true });
    }
    const stderrLine = fatalCliStderr(stderr);
    const structured = result?.result || result?.errors || (result?.subtype && result.subtype !== 'success' ? result.subtype : '');
    const fields = { steps, session: session || null };
    if (fatal) return withGrokFailure(fatal, fatalSource, fields);
    const raw = structured ? (typeof structured === 'string' ? structured : JSON.stringify(structured)) : stderrLine;
    if (raw) return withGrokFailure(grokError(raw), raw, fields);
    const tail = String(stderr || '').trim().split('\n').map(s => s.trim()).filter(Boolean).at(-1);
    if (tail) return { ...withGrokFailure(grokError(tail), tail, fields), retryable: false };
    return { ok: false, error: tr('{bin} 异常退出（{code}）', { bin: 'grok', code }), retryable: false, ...fields };
  }).finally(() => cleanup(temp));
  const handle = { done, kill() { stopped = true; return proc.kill(); } };
  return trackRun(ownedHome, handle);
}

function trackRun(ownedHome, handle) {
  const handles = active.get(ownedHome) || new Set();
  active.set(ownedHome, handles);
  handles.add(handle);
  const release = () => {
    handles.delete(handle);
    if (!handles.size && active.get(ownedHome) === handles) active.delete(ownedHome);
  };
  handle.done.then(release, release);
  return handle;
}

// 通过官方 `grok agent stdio` 的 `_x.ai/billing` 只读查询账号订阅余量，不开聊天会话、不消耗额度。
export async function readGrokUsage(runtime = {}) {
  const bin = runtime.bin || runtime.which?.('grok');
  if (!bin || !oauthCredentials(path.join(nativeHome(), 'auth.json'))) return null;
  // 有 Grok 正在干活（任何一个群，包括联合群）时不查：登录令牌一用就作废，两个进程同时刷新可能把老板登出。
  // 干完以后 server 会再查一次
  if (active.size) return null;
  if (!quotaRead) {
    quotaRead = queryQuota(bin, runtime).catch(() => null).finally(() => { quotaRead = null; });
  }
  return quotaRead;
}

async function queryQuota(bin, runtime) {
  let temp;
  try {
    fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
    temp = fs.mkdtempSync(path.join(ROOT, 'usage-read-'));
    prepareHome(temp);
  } catch {
    cleanup(temp);
    return null;
  }
  let resolve;
  let settled = false;
  let expectedId = 1;
  const reply = new Promise((r) => { resolve = r; });
  const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
  const proc = runtime.spawnJsonl(bin, ['agent', 'stdio'], {
    cwd: process.cwd(), input: '', keepOpen: true, env: grokEnv(temp), inheritEnv: false,
    onEvent(ev) {
      if (settled || ev.method || ev.id !== expectedId) return;
      if (ev.error) { finish(null); return; }
      if (expectedId === 1) {
        expectedId = 2;
        if (!proc.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: '_x.ai/billing', params: {} }) + '\n')) finish(null);
      } else {
        finish(ev.result ? recordGrokBilling(ev.result) : null);
      }
    },
  });
  const timeout = setTimeout(() => finish(null), runtime.requestTimeout || 10000);
  const closed = proc.done.then(() => finish(null), () => finish(null));
  let exitTimer;
  try {
    if (!proc.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'clawchat', version: '1' } } }) + '\n')) finish(null);
    return await reply;
  } finally {
    clearTimeout(timeout);
    proc.end();
    await Promise.race([closed, new Promise((r) => { exitTimer = setTimeout(r, runtime.closeTimeout || 1000); })]);
    clearTimeout(exitTimer);
    await proc.kill();
    await closed;
    cleanup(temp);
  }
}
