import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CLAWCHAT_HOME ||= fs.mkdtempSync(path.join(os.tmpdir(), 'clawchat-pet-'));
const { _extract } = await import('../lib/codex-pet.js');

// 按 asar 的格式拼一个假包：头（16 字节 + 目录 JSON）+ 文件内容
function fakeAsar(files, extra = {}) {
  let offset = 0;
  const entries = {};
  const bodies = [];
  for (const [name, buf] of Object.entries(files)) {
    entries[name] = { size: buf.length, offset: String(offset), ...extra[name] };
    bodies.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify({ files: { webview: { files: { assets: { files: entries } } } } }));
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(json.length + 8, 4);
  head.writeUInt32LE(json.length + 4, 8);
  head.writeUInt32LE(json.length, 12);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'asar-')), 'app.asar');
  fs.writeFileSync(file, Buffer.concat([head, json, ...bodies]));
  return file;
}
const webp = (tag) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from(tag)]);

test('Codex 桌宠：从 asar 里取出写死名字的精灵表；名字不对、没打进包、不是 webp、越界都不取', () => {
  const pet = webp('pet');
  const got = _extract(fakeAsar({ 'other.png': Buffer.from('xx'), 'codex-spritesheet-v6.922b99db4b.webp': pet }));
  assert.ok(got);
  assert.deepEqual(got.buf, pet);
  assert.equal(_extract(fakeAsar({ '../codex-spritesheet-v6.aa.webp': pet, 'codex-sheet.webp': pet })), null);
  assert.equal(_extract(fakeAsar({ 'codex-spritesheet-v6.aa.webp': pet }, { 'codex-spritesheet-v6.aa.webp': { unpacked: true } })), null);
  assert.equal(_extract(fakeAsar({ 'codex-spritesheet-v6.aa.webp': Buffer.from('not an image at all') })), null);
  assert.equal(_extract(fakeAsar({ 'codex-spritesheet-v6.aa.webp': pet }, { 'codex-spritesheet-v6.aa.webp': { size: 1e9 } })), null);
  assert.equal(_extract('/nonexistent/app.asar'), null);
});
