// 启动页只选择路径、连接后台；聊天界面仍由原来的 Node 服务提供。
const zh = navigator.language.toLowerCase().startsWith('zh');
const en = { title: 'ClawChat for Windows', intro: 'Uses your existing ClawChat installation and chat history. Select its folder on first launch.', root: 'Select ClawChat folder', connect: 'Open ClawChat', help: 'Startup help', prereq: 'Install ClawChat, Node.js 22+ and Git using Install-Windows.cmd first. This app only provides the native desktop window and does not reinstall AI tools or replace shortcuts.', node: 'Select node.exe', logs: 'Logs: .clawchat/tauri-shell.log and server.log in your user folder. Closing the window keeps it in the tray; right-click the tray icon to quit.' };
if (!zh) { document.documentElement.lang = 'en'; for (const el of document.querySelectorAll('[data-text]')) el.textContent = en[el.dataset.text]; }
const status = (s) => { document.querySelector('#status').textContent = s; };
const invoke = (name) => window.__TAURI__.core.invoke(name);
async function connect() {
  const button = document.querySelector('#connect'); button.disabled = true; status(zh ? '正在启动后台…' : 'Starting backend…');
  try { await invoke('connect_backend'); } catch (e) { status(String(e)); button.disabled = false; }
}
for (const [id, command] of [['root', 'choose_root'], ['node', 'choose_node']]) document.querySelector('#' + id).onclick = async () => { try { const p = await invoke(command); if (p) status(p); } catch (e) { status(String(e)); } };
document.querySelector('#connect').onclick = connect;
window.__TAURI__.event.listen('backend-status', ({ payload }) => { if (payload.type === 'error') { status(payload.message); document.querySelector('#connect').disabled = false; } });
connect();
