// 仅连接固定的聊天首页，不能让本地预览网页或子框架获得原生通知接口。
(() => {
  if (window !== window.top || (location.origin !== 'http://127.0.0.1:7317' || location.pathname !== '/')) return;
  window.__clawchatShell = 'tauri';
  // 所有 ChatGPT 分身共用 av-gpt。已有图片能正常解码时仍优先用它。
  const avatar = '__GPT_AVATAR_BASE64__';
  if (avatar.startsWith('iVBORw0KGgo')) {
    const applyAvatar = () => {
      if (!document.head || document.getElementById('clawchat-gpt-avatar')) return;
      const style = document.createElement('style');
      style.id = 'clawchat-gpt-avatar';
      style.textContent = `html:not(.icon-gpt) .av-gpt {
        background-color: white;
        background-image: url("data:image/png;base64,${avatar}");
        background-size: cover;
      }`;
      document.head.appendChild(style);
    };
    applyAvatar();
    window.addEventListener('DOMContentLoaded', applyAvatar, { once: true });
    window.addEventListener('load', applyAvatar, { once: true });
  }
  const invoke = (message) => window.__TAURI__.core.invoke('native_message', { message }).catch(() => {});
  window.webkit = { messageHandlers: { clawchat: { postMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (['notify', 'attention'].includes(message.type)) return invoke(message);
    if (message.type === 'capabilities') return window.__clawchatCapabilities?.({ pickFile: false, biometric: false });
    if (message.type === 'pickFolder' && typeof message.id === 'string') {
      // 用现有的 Windows 文件夹选择接口，保持旧版功能，不开放任意文件系统权限。
      fetch('/api/pick-folder', { method: 'POST', headers: { 'X-ClawChat': '1', 'Content-Type': 'application/json' }, body: '{}' })
        .then((r) => r.ok ? r.json() : { path: null }).then((v) => window.__clawchatPicked?.(message.id, v.path || null))
        .catch(() => window.__clawchatPicked?.(message.id, null));
    }
  } } } };
})();
