# ClawChat Windows 原生桌面客户端

## 安装与使用

1. 在 [Windows 发布页](https://github.com/Lenka0605/ClawChat/releases/tag/win-v1.1.0) 下载 `ClawChat_1.1.0_x64-setup.exe`，双击安装，完成后打开 ClawChat。支持 Windows 10 / 11 x64。可核对同页的 SHA256SUMS.txt，安装包未做商业代码签名。
2. 第一次启动自动准备主程序并进入聊天，无需另装 Node.js、Git 或运行安装脚本。首次使用 AI 仍需安装对应工具并登录账号或填写 API Key。没有账号的用户可先打开设置。
3. 已有的聊天记录、AI 会话和配置保留在用户目录的 `.clawchat` 下。旧版已选的有效程序目录继续使用，否则客户端会从内置包安装到 `%LOCALAPPDATA%\com.clawchat.desktop\program`，不会覆盖已有程序。自动启动失败时，可在启动帮助里选包含 server.js 和 package.json 的目录。
4. 关窗口会收进托盘。单击托盘图标恢复，右键「退出」保存记忆并关闭后台。

> **从早期「Windows 小样」升级**：请先在 Windows「应用和功能」里卸载旧的 `ClawChat Windows Prototype`，再安装正式版 `ClawChat`。首次打开会自动准备主程序，原有聊天记录和 AI 记忆都在 `~/.clawchat`，不会丢失。

## 功能与边界

- ChatGPT 和多开成员在头像缺失或无法显示时，会用客户端内置的官方头像，无需手动下载。
- 原生 WebView2 窗口、单实例唤回、系统托盘、关闭窗口隐藏到托盘。
- 后台启动、在线升级和失败回退沿用原有 Node 服务与 `windows/restart.js`。日常 ClawChat 版本升级照旧在「设置 → 软件更新」里一键完成，原生窗口保持不断线；只有桌面外壳本身更新时才需要重新安装新版 `.exe`。
- 复用聊天界面的通知开关，窗口不在前台时 AI 回复会发送 Windows 原生通知（首版不支持点通知直达具体聊天，请从托盘打开）。
- 网页仅允许固定的本机聊天首页调用通知与窗口提醒，不开放通用 shell 或文件系统插件；选择文件夹继续走原有服务端接口。
- 需要 WebView2 运行时，缺失时安装程序会自动下载微软官方运行时。
- 后台日志仍在 `~/.clawchat/server.log`，外壳启动日志在 `~/.clawchat/tauri-shell.log`，目录设置保存在 `com.clawchat.desktop/settings.json`。

## 本地构建与 CI 发布

用完整 Git 仓库的已提交版本构建。安装 Rust、MSVC C++、Git、PowerShell 7 和 Node.js 22+ 后，在本目录运行：

```powershell
npm ci
npm test
pwsh -File ci/prepare.ps1
npm run build
```

GitHub Actions 工作流（`.github/workflows/windows-tauri.yml`）：
- `main` 分支改动 `windows/tauri/**`、PR 改动该目录，或手动触发时：先在 macOS 跑原有全量回归，再在 Windows 跑后台管家与桥接单测、Rust 编译与单元测试、生成 NSIS `.exe`、真实静默安装并验证原生窗口 / 通知 / 托盘隐藏与单实例唤回 / 后端重启 / 安全退出，上传 Actions 产物 `ClawChat-Windows-x64`。
- 仅在推送 `win-v*` 标签（版本号须与 `src-tauri/tauri.conf.json` 的 `version` 一致）且上述检查全绿后，自动发布对应的 GitHub Release（附带 `.exe` 安装包与 `SHA256SUMS.txt`）。

安装包使用构建环境中的 Node.js（许可文件在 runtime/node-LICENSE.txt）和 [MinGit 2.56.1.2](https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2)（保留发行包许可文件，构建时校验 SHA-256）。它们仅加入应用自身的进程环境。用户全局环境、AI 登录和聊天数据不随安装包分发。
