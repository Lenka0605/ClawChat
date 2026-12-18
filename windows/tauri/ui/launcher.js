// 正常启动不需要选目录。手动指定程序只用于旧安装和故障恢复。
const zh = navigator.language.toLowerCase().startsWith('zh');
const en = {
  title: 'ClawChat', connect: 'Try again', help: 'Startup help',
  intro: 'The app and runtime are included. First launch may take a moment. Only choose a folder to use a previous installation.',
  prereq: 'Choose a folder with server.js and package.json, not the folder containing only clawchat.exe.',
  root: 'Choose existing installation', node: 'Choose node.exe',
  logs: 'See tauri-shell.log and server.log in the .clawchat folder in your home directory.',
};
if (!zh) {
  document.documentElement.lang = 'en';
  for (const el of document.querySelectorAll('[data-text]')) el.textContent = en[el.dataset.text];
}
const invoke = (name) => window.__TAURI__.core.invoke(name);
const retry = document.querySelector('#connect');
function show(message, busy) {
  document.querySelector('#status').textContent = message;
  retry.hidden = busy;
  for (const button of document.querySelectorAll('button')) button.disabled = busy;
}
async function connect() {
  show(zh ? '正在准备主程序，完成后自动打开聊天…' : 'Preparing ClawChat. Your chats will open automatically…', true);
  try { await invoke('connect_backend'); } catch (e) { show(String(e), false); }
}
for (const [id, command] of [['root', 'choose_root'], ['node', 'choose_node']]) {
  document.querySelector('#' + id).onclick = async () => {
    try {
      const p = await invoke(command);
      if (!p) return;
      document.querySelector('#selection').textContent = p;
      await connect();
    } catch (e) { show(String(e), false); }
  };
}
retry.onclick = connect;
window.__TAURI__.event.listen('backend-status', ({ payload }) => {
  if (payload.type === 'error') show(payload.message, false);
}).then(connect).catch(e => show(String(e), false));
