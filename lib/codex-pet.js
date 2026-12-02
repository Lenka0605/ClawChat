// 像素伙伴里 ChatGPT 的形象：Codex 自带的桌宠精灵表。
// 这张图是 OpenAI 的，不放进公开仓库：运行时从老板本机装的 ChatGPT.app 里只读取出来，缩小后缓存在数据目录。
// 只认写死的那个位置（app.asar 里 webview/assets/ 下的 codex-spritesheet-v*.webp），不接受外面传进来的路径。
// 没装、读不出来、格式对不上，一律返回 null，前端换成备用图标，不报错。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DATA_DIR } from './store.js';

const ASAR = '/Applications/ChatGPT.app/Contents/Resources/app.asar';
const NAME = /^codex-spritesheet-v\d+\.[0-9a-f]+\.webp$/;
const MAX_HEADER = 64 * 1024 * 1024; // asar 头里的文件目录，再大就不正常了
const MAX_IMAGE = 16 * 1024 * 1024;
const CACHE_DIR = path.join(DATA_DIR, 'companions');

// 读 asar 头，找到精灵表在包里的位置。asar 格式：前 16 字节里第 4 字节起是头的长度、第 12 字节起是 JSON 的长度，
// JSON 后面是文件内容，文件的 offset 从「8 + 头长度」算起
function locate(fd, size) {
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const headerSize = head.readUInt32LE(4);
  const jsonSize = head.readUInt32LE(12);
  if (headerSize > MAX_HEADER || jsonSize > headerSize || jsonSize < 2) return null;
  const json = Buffer.alloc(jsonSize);
  fs.readSync(fd, json, 0, jsonSize, 16);
  const dir = JSON.parse(json.toString('utf8'))?.files?.webview?.files?.assets?.files;
  if (!dir || typeof dir !== 'object') return null;
  const name = Object.keys(dir).filter((n) => NAME.test(n)).sort().at(-1);
  const entry = name && dir[name];
  if (!entry || entry.unpacked) return null; // 没打进包里的不读：只认这一个文件
  const offset = 8 + headerSize + Number(entry.offset);
  const len = Number(entry.size);
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(len) || len <= 0 || len > MAX_IMAGE || offset + len > size) return null;
  return { name, offset, len };
}

// 测试时传一个假的 asar 进来；正式只用上面写死的 ASAR
export function _extract(file = ASAR) {
  let fd;
  try {
    const st = fs.statSync(file);
    fd = fs.openSync(file, 'r');
    const at = locate(fd, st.size);
    if (!at) return null;
    const buf = Buffer.alloc(at.len);
    fs.readSync(fd, buf, 0, at.len, at.offset);
    if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
    return { key: `${st.size}-${Math.floor(st.mtimeMs)}-${at.name}`, buf };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

// 原图 1536 宽，小人只显示 40 像素：用系统自带的 sips 缩到一半存成 png；sips 不行就存原图
function shrink(src, out) {
  return new Promise((resolve) => {
    execFile('/usr/bin/sips', ['-s', 'format', 'png', '--resampleWidth', '768', src, '--out', out], { timeout: 20000 }, (err) => {
      resolve(!err && fs.existsSync(out));
    });
  });
}

let pending = null;
// 返回 { file, type }，没有就 null。ChatGPT.app 升级了（大小、时间变了）才重新取
export function codexPet() {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  pending ||= (async () => {
    let st;
    try { st = fs.statSync(ASAR); } catch { return null; }
    const meta = path.join(CACHE_DIR, 'codex-pet.json');
    try {
      const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
      const file = path.join(CACHE_DIR, m.file);
      if (m.size === st.size && m.mtime === Math.floor(st.mtimeMs) && /^codex-pet\.(png|webp)$/.test(m.file) && fs.existsSync(file)) {
        return { file, type: m.file.endsWith('.png') ? 'image/png' : 'image/webp' };
      }
    } catch {}
    const got = _extract();
    if (!got) return null;
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const raw = path.join(CACHE_DIR, 'codex-pet.webp');
    fs.writeFileSync(raw, got.buf);
    const png = path.join(CACHE_DIR, 'codex-pet.png');
    const file = (await shrink(raw, png)) ? 'codex-pet.png' : 'codex-pet.webp';
    if (file === 'codex-pet.png') fs.rmSync(raw, { force: true });
    fs.writeFileSync(meta, JSON.stringify({ size: st.size, mtime: Math.floor(st.mtimeMs), file }));
    return { file: path.join(CACHE_DIR, file), type: file.endsWith('.png') ? 'image/png' : 'image/webp' };
  })().catch(() => null).finally(() => { pending = null; });
  return pending;
}
