# 安全说明

Hakimi 是一款本地桌面客户端，会接触你的 AI 服务账号、API Key 与项目文件。这份文档如实说明它的数据处理方式、当前的安全边界与已知限制，以及发现安全问题时如何报告。

## 数据存储

- 对话记录、偏好设置与粘贴图片保存在本机用户数据目录（如 Windows 的 `%APPDATA%\hakimi-winter-night\`，macOS 的 `~/Library/Application Support/hakimi-winter-night/`），与程序安装目录分离，升级或重装不会丢失。
- 本项目不会把你的聊天记录上传到作者的服务器——作者没有为 Hakimi 运营任何后端服务。发送给 AI 的消息与文件内容会由你选择的服务商（Google / Anthropic / OpenAI 或你配置的兼容 API）处理，其数据政策以服务商条款为准。
- 升级或重装前，建议自行备份重要数据目录；备份文件请按敏感数据保管（见下）。

## 账号与 API Key（请特别注意）

- Hakimi 不内置任何账号凭证或 API Key。所有账号登录与密钥都由你本人提供，只用于连接你选择的 AI 服务。
- **你在设置中填写的 Gemini / Claude 兼容 API Key，目前以明文保存在本机用户数据目录的 `client-data.json` 与应用的 localStorage 中，未做加密。** 这意味着：能读取你用户目录的程序或人，就能拿到这些 Key。请勿在共享电脑上填写长期有效的 Key；建议为 Hakimi 单独创建可随时吊销、带额度上限的 Key。若怀疑泄露，立即在服务商处吊销并更换。
- Codex 多账号切换会把登录凭证归档到 `~/.codex/accounts/`：Windows 上使用系统 DPAPI（当前用户）加密；macOS 上目前为明文副本（与 Codex 官方 `auth.json` 本身的存储形式一致）。Antigravity 多账号仅记录邮箱历史，登录态由官方 CLI 管理。
- 请勿把 `client-data.json`、`~/.codex/` 或包含密钥的配置文件提交到公开仓库或发给他人。仓库的 `.gitignore` 已默认排除这些文件，但仍请在提交前检查。

> 计划中：后续版本拟将 API Key 迁移到系统钥匙串（Electron safeStorage / DPAPI / macOS Keychain）加密存储。在此之前，请按上面的明文现状评估风险。

## 本地服务

- 客户端的本地桥接服务仅监听 `127.0.0.1`（本机回环地址），不对外网开放端口。
- 为防止外部网页跨站调用本地接口（安装组件、读写工作区、打开本地文件等），服务端会校验请求的 Host 与 Origin 必须为回环地址，拒绝跨站来源的请求，写操作还需带客户端标记或同源标记；静态文件服务只放行前端资源，不提供源码与个人数据文件。
- 需要说明的是：本地服务没有独立的登录鉴权。**与你同一台电脑、同一用户下运行的其他程序，理论上仍可调用本地接口**——这与大多数本地开发工具的信任模型相同。请只运行你信任的软件。
- AI 引擎以你本人的账号权限运行，可读写你选择的工作区文件。在「完全放行（Turbo）」等高权限执行模式下，AI 可不经逐项确认执行命令，请确认你理解其影响后再开启；不确定时请使用规划/沙盒模式。

## 安装包与签名

- 当前 Windows / macOS 安装包尚未做代码签名，系统可能提示「未知发布者」或「无法验证开发者」。这不代表文件被篡改，但请务必只从本仓库 [Releases](https://github.com/innocence-Cyang/hakimi-winter-night/releases) 下载，不要使用第三方转载的安装包。
- 自下一个版本起，每个 Release 附带 `SHA256SUMS.txt`，可用它核对下载文件的 SHA-256 与发布版本一致（Windows 在下载目录用 PowerShell 执行 `Get-FileHash .\Hakimi*.exe`；macOS 执行 `shasum -a 256 Hakimi*.dmg`）。历史版本可在 Release 页面查看 GitHub 显示的资产摘要。
- macOS 首次打开如被拦截，可在终端执行 `xattr -cr /Applications/Hakimi.app` 后再启动；请仅对从本仓库下载、且已核对校验和的文件执行此操作。

## 报告安全问题

如果你发现安全漏洞：

1. **优先使用 GitHub 私密报告**：在本仓库的 Security 页签中选择「Report a vulnerability」（如该入口可用），这样细节不会公开。
2. 若私密报告不可用，请先在 [Issues](https://github.com/innocence-Cyang/hakimi-winter-night/issues) 开一个不含利用细节的帖子说明「发现安全问题」，作者会与你联系确认细节。
3. 请勿在公开 Issue 中粘贴真实 API Key、账号凭证或个人数据；复现步骤请使用脱敏信息。

作者会尽力及时确认并修复。感谢你帮助 Hakimi 变得更安全。
