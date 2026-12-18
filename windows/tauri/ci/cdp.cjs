// 直接连接已安装外壳的 WebView2 页面，不创建另一张浏览器页面来冒充应用。
const fs = require('node:fs');
async function targets() {
  const r = await fetch('http://127.0.0.1:9944/json/list', { signal: AbortSignal.timeout(1500) });
  if (!r.ok) throw Error('无法读取本次 WebView2 调试目标');
  return r.json();
}
async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let next = 0;
  const pending = new Map();
  const fail = () => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Error('WebView2 已断开')); } pending.clear(); };
  ws.addEventListener('close', fail);
  ws.addEventListener('error', fail);
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const p = pending.get(message.id);
    if (!p) return;
    pending.delete(message.id); clearTimeout(p.timer);
    if (message.error) p.reject(Error(message.error.message)); else p.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(Error('WebView2 调试连接超时')); }, 3000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(Error('WebView2 调试连接失败')); }, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(Error('WebView2 调试连接已关闭'));
    const id = ++next;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`WebView2 命令超时：${method}`)); }, 10000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return {
    async reloadWithoutAvatar() {
      await send('Network.enable');
      await send('Network.setCacheDisabled', { cacheDisabled: true });
      await send('Network.setBlockedURLs', { urls: ['*/icons/gpt.png*'] });
      await send('Page.reload', { ignoreCache: true });
    },
    async evaluate(fn) {
      const result = await send('Runtime.evaluate', { expression: `(${fn.toString()})()`, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    },
    async screenshot(file) { const result = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(result.data, 'base64')); },
    close() { ws.close(); },
  };
}
module.exports = { targets, connect };
