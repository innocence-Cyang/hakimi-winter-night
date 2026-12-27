# ❄ Hakimi v2.2.2 · 安全加固版

这一版没有新功能，是一次专门的安全加固。v2.2.1 发布后，我对本地服务和 Electron 外壳做了一轮完整审计，把发现的问题逐项修掉，并把安全现状如实写进 [SECURITY.md](../SECURITY.md)。建议所有用户升级。

## 修了什么（说人话版）

- **堵住外部网页偷偷调用本地接口**：Hakimi 的本地服务只监听你自己的电脑（127.0.0.1），但此前不校验请求来源，理论上你正在浏览的任意网页都能向它发请求，触发安装、切账号、发消息等操作。现在全部接口校验 Host 与 Origin，拒绝跨站请求和 DNS 重绑定攻击。
- **静态文件改白名单**：此前本地服务能直接读到源码、脚本和数据文件，现在只放行前端需要的资源，配置文件和个人数据一律拒绝。
- **Electron 外壳收紧**：双窗口开启沙箱，限制页面导航范围，AI 回复里的外部链接一律转到系统浏览器打开，摄像头等网页权限默认拒绝。
- **修了一个注入面**：Markdown 渲染的转义补上引号，避免 AI 生成内容突破属性注入事件处理。
- **文档如实更新**：README 更新到三引擎定位；新增 SECURITY.md，写清数据存哪、Key 怎么存、本地服务的信任边界。

## 升级提示

- 直接覆盖安装即可，聊天记录、账号和设置都保存在本机数据目录，不受影响。
- 如果升级后界面看起来还是旧的，重启一次客户端即可（旧缓存页面有兼容路径，不会报错）。
- 升级前建议完全退出旧版再安装。

## 下载

- **Windows 安装版（推荐）**：`Hakimi-Setup-2.2.2.exe`
- **Windows 便携版**：`Hakimi-2.2.2-Portable.exe`
- **macOS Apple Silicon (M1~M4)**：`Hakimi-2.2.2-macOS-arm64.dmg`
- **macOS Intel**：`Hakimi-2.2.2-macOS-x64.dmg`

## 未签名与校验（重要）

程序目前还没有代码签名，Windows 会提示未知发布者，macOS 首次打开可能提示「已损坏」或「无法验证开发者」。这不是病毒，是独立开发者还没买证书。请只从本仓库 Releases 下载，并校验 SHA-256：

- Windows：在下载目录打开 PowerShell，运行 `Get-FileHash .\Hakimi-Setup-2.2.2.exe`，与 Release 页面公布的校验值比对。
- macOS：在终端运行 `shasum -a 256 Hakimi-2.2.2-macOS-arm64.dmg` 比对；确认无误后，将 Hakimi 拖入「应用程序」，执行一次 `xattr -cr /Applications/Hakimi.app` 即可正常启动。

## 已知边界（不藏着）

- API Key 目前以明文保存在本机数据文件中。建议为 Hakimi 单独创建专用 Key、设置用量上限，不要与生产环境共用。加密存储（系统钥匙串）已在计划中，涉及数据迁移，会在实机验证后发布。
- 本地服务仍可被你电脑上以同一用户运行的其他程序调用，这是本地工具的共同边界，详见 SECURITY.md。
- 底层调用 Antigravity / Claude Code / Codex 官方 CLI，需自备账号或 API Key；厂商改接口时我会跟进适配。

---

## 以下为可直接粘贴到 GitHub Release 页面的简版说明

## ❄ Hakimi v2.2.2 · 安全加固版（Antigravity × Claude Code × Codex）

这一版没有新功能，是一次专门的安全加固，建议所有用户升级：

- 本地 API 增加跨站与 DNS 重绑定防护，外部网页无法再偷偷调用本地接口
- 静态文件服务改白名单，源码与个人数据文件不再可被直接读取
- Electron 双窗口开启沙箱与导航限制，外部链接转系统浏览器，网页权限默认拒绝
- 修复 Markdown 转义注入面；README 与 SECURITY.md 如实更新

### 📦 下载说明
- **Windows 安装版（推荐）**：`Hakimi-Setup-2.2.2.exe`（自动创建桌面快捷方式）
- **Windows 便携版**：`Hakimi-2.2.2-Portable.exe`（免安装，双击即用）
- **macOS Apple Silicon (M1~M4)**：`Hakimi-2.2.2-macOS-arm64.dmg`
- **macOS Intel**：`Hakimi-2.2.2-macOS-x64.dmg`

覆盖安装即可，聊天记录与设置保留在本机，不受影响。

> **未签名说明**：程序暂未做代码签名，Windows 会提示未知发布者，macOS 首次打开可能提示「已损坏」。请只从本页下载，并用 SHA-256 校验：Windows 运行 `Get-FileHash .\Hakimi-Setup-2.2.2.exe`，macOS 运行 `shasum -a 256 <文件名>`，与本页公布值比对。macOS 校验无误后，将 Hakimi 拖入「应用程序」，在终端执行一次 `xattr -cr /Applications/Hakimi.app` 即可启动。
>
> 已知边界：API Key 目前明文保存在本机，建议使用专用 Key 并设用量上限；加密存储在计划中。详见仓库 SECURITY.md。
