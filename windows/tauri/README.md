# Windows 原生外壳小样

这是单独的 Tauri 2 / Rust 小样，尚未替换正式 Windows 启动器。Mac 继续用 Swift。它使用已安装的 ClawChat 源码和原来的 `~/.clawchat` 聊天、会话和配置，不搬迁或清空记忆。

## 试用

1. 先按现有 `Install-Windows.cmd` 安装好 ClawChat、Node.js 22+ 和 Git。这个小样只替换窗口，不负责重新安装 AI。
2. 在本分支的 GitHub Actions → Windows Tauri prototype 中下载 `ClawChat-Windows-Tauri-prototype-x64` 产物，解压并运行其中的安装程序。测试安装包未签名，请核对仓库、分支和 SHA256。
3. 开始菜单打开 **ClawChat Windows Prototype**，首次选择原来安装的 ClawChat 文件夹。Node.js 找不到时，在“启动帮助”中选择 `node.exe`。
4. 窗口右上角关闭只隐藏到托盘，AI 继续工作。单击托盘图标或右键“打开”返回窗口；右键“退出”才保存并结束后台。

小样有独立的开始菜单入口和 WebView2 浏览器资料，不覆盖旧快捷方式。原有聊天与 AI 记忆共用；本机浏览器外观偏好可能需要重新设置。需要 WebView2，安装程序可在缺少时下载微软运行时。

## 当前范围

- 原生窗口、单实例、托盘、关闭到托盘。
- 后台启动与在线升级沿用原有 Node 程序和 `windows/restart.js`；启动失败仍遵循原有回退规则。
- 复用聊天网页的通知开关，AI 在窗口不在前台时回复会调用 Windows 原生通知。
- 首版通知不提供点按定位具体聊天；请点托盘打开。Windows Hello、自动安装 Node/Git、外壳自动升级不在这个小样内。
- 不读取本机其他应用素材；网页仅能从固定的本机聊天首页调用“通知”和“请求注意”，没有通用 shell 或文件接口。选择文件夹走现有服务端接口。

## 构建

Windows 上先安装 Rust、MSVC C++ 构建工具和 Node.js，然后在本目录运行：

```powershell
npm ci
npm test
npm run build
```

GitHub Actions 先在 Mac runner 跑原有全量回归，再在 Windows 跑小样专项、编译、试装、原生窗口/通知调用/隐藏恢复/后台重启检查，生成 NSIS `.exe`。只保留为 Actions 产物，不发布 Release。

原有全量测试的一部分假引擎脚本和路径断言依赖 Unix，第一轮直接在 Windows 跑时失败，日志保留在对应 Actions 记录；本小样没有把这些失败当成通过。Windows 的聊天、图片、升级等完整业务流程仍需按下方清单人工验收。源代码在线升级和外壳升级分开：聊天里的“软件更新”照常更新原程序；小样外壳变动时另装测试安装包。

日志仍在 `~/.clawchat/server.log`，外壳启动日志在 `~/.clawchat/tauri-shell.log`。外壳自己的程序目录选择保存在 Windows 应用配置目录 `com.clawchat.windows-prototype/settings.json`。

## Windows 同事验收清单

- [ ] 首次选择包含中文、空格的 ClawChat 文件夹，窗口正常打开；再次双击不重复启动后台。
- [ ] 发一条消息能收到回复；已有群、聊天记录、原会话记忆都在。
- [ ] 关闭窗口后服务继续运行；托盘“打开”和单击托盘能恢复窗口。
- [ ] 关闭窗口或切到别的软件后，AI 回复出现系统通知；关闭通知开关后不再出现。
- [ ] 上传截图、选择项目文件夹正常；外部链接打开在浏览器。
- [ ] 软件更新、等待干完再更新、更新后自动刷新正常；现有 Windows 启动器仍可用。
- [ ] 托盘“退出”后服务正常保存并退出；再次打开会按原逻辑恢复被打断的活。
- [ ] 7317 被其他程序占用时明确报错，不结束那个程序。

编译成功、自动测试通过不代表上述 Windows 人工验收已经完成。
