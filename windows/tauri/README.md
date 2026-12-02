# ClawChat Windows 原生桌面客户端

基于 Tauri 2 / Rust 的 Windows 可选原生桌面外壳（Mac 继续用 Swift 外壳）。它复用已安装的 ClawChat 源码和原有的 `~/.clawchat` 聊天记录、会话记忆与配置，不搬迁或清空任何数据，也保留原有的 `Install-Windows.cmd` 与 Edge 启动方式。

## 安装与使用

1. 先按仓库根目录的 `Install-Windows.cmd` 装好 ClawChat、Node.js 22+ 和 Git（本客户端只提供原生窗口，不负责安装 AI 工具）。
2. 从 GitHub Releases（标签 `win-v*`）或 GitHub Actions → `Windows Tauri` 下载 `ClawChat` Windows `.exe` 安装包（附带 `SHA256SUMS.txt` 校验值）并运行安装。安装包目前未做商业代码签名，若弹出 Windows SmartScreen 提示，点「更多信息 → 仍要运行」即可。
3. 从开始菜单打开 **ClawChat**，首次打开选择之前安装的 ClawChat 文件夹。若找不到 Node.js，点开「启动帮助」手动选择 `node.exe`。
4. 点窗口右上角关闭会收进右下角系统托盘，AI 继续在后台干活。单击托盘图标或右键「打开」可唤回窗口；右键「退出」才会保存记忆并关闭后台。

> **从早期「Windows 小样」升级**：请先在 Windows「应用和功能」里卸载旧的 `ClawChat Windows Prototype`，再安装正式版 `ClawChat`。首次打开时重新选一次 ClawChat 文件夹，原有聊天记录和 AI 记忆都在 `~/.clawchat`，不会丢失。

## 功能与边界

- 原生 WebView2 窗口、单实例唤回、系统托盘、关闭窗口隐藏到托盘。
- 后台启动、在线升级和失败回退沿用原有 Node 服务与 `windows/restart.js`。日常 ClawChat 版本升级照旧在「设置 → 软件更新」里一键完成，原生窗口保持不断线；只有桌面外壳本身更新时才需要重新安装新版 `.exe`。
- 复用聊天界面的通知开关，窗口不在前台时 AI 回复会发送 Windows 原生通知（首版不支持点通知直达具体聊天，请从托盘打开）。
- 网页仅允许固定的本机聊天首页调用通知与窗口提醒，不开放通用 shell 或文件系统插件；选择文件夹继续走原有服务端接口。
- 需要 WebView2 运行时，缺失时安装程序会自动下载微软官方运行时。
- 后台日志仍在 `~/.clawchat/server.log`，外壳启动日志在 `~/.clawchat/tauri-shell.log`，目录设置保存在 `com.clawchat.desktop/settings.json`。

## 本地构建与 CI 发布

在 Windows 上安装 Rust、MSVC C++ 构建工具和 Node.js 22+ 后，在本目录运行：

```powershell
npm ci
npm test
npm run build
```

GitHub Actions 工作流（`.github/workflows/windows-tauri.yml`）：
- `main` 分支改动 `windows/tauri/**`、PR 改动该目录，或手动触发时：先在 macOS 跑原有全量回归，再在 Windows 跑后台管家与桥接单测、Rust 编译与单元测试、生成 NSIS `.exe`、真实静默安装并验证原生窗口 / 通知 / 托盘隐藏与单实例唤回 / 后端重启 / 安全退出，上传 Actions 产物 `ClawChat-Windows-x64`。
- 仅在推送 `win-v*` 标签（版本号须与 `src-tauri/tauri.conf.json` 的 `version` 一致）且上述检查全绿后，自动发布对应的 GitHub Release（附带 `.exe` 安装包与 `SHA256SUMS.txt`）。
