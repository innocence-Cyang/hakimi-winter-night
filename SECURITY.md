# 安全说明

Hakimi 是一款本地桌面客户端，会接触你的 AI 服务账号、API Key 与项目文件。这份文档说明它的数据处理原则，以及发现安全问题时如何报告。

## 数据存储

- 对话记录、偏好设置与粘贴图片保存在本机用户数据目录（如 Windows 的 `%APPDATA%\hakimi-winter-night\`），与程序安装目录分离。
- 升级或重装前，建议自行备份重要数据目录。
- 本项目不会把你的聊天记录上传到作者的服务器——作者没有为 Hakimi 运营任何后端服务。

## 账号与 API Key

- Hakimi 不内置任何账号凭证或 API Key。所有账号登录与密钥都由你本人提供，只用于连接你选择的 AI 服务（Google Antigravity、Anthropic / 兼容 API、OpenAI Codex）。
- 发送给 AI 的消息与文件内容会由对应服务商处理，其数据政策以服务商条款为准。
- 请勿把 API Key 分享给他人，也不要把包含密钥的配置文件提交到公开仓库。若怀疑密钥泄露，请立即在对应服务商处吊销并更换。

## 本地服务

- 客户端的本地桥接服务仅监听 `127.0.0.1`（本机回环地址），不对外网开放端口。
- AI 引擎以你本人的账号权限运行，可读写你选择的工作区文件。在「完全放行」等高权限执行模式下，请确认你理解 AI 将执行的操作。

## 安装包与签名

- 当前 Windows / macOS 安装包尚未做代码签名，系统可能提示「未知发布者」或「无法验证开发者」。这不代表文件被篡改，但请务必只从本仓库 [Releases](https://github.com/innocence-Cyang/hakimi-winter-night/releases) 下载。
- 每个发布文件在 Release 页面附有 SHA-256 摘要，下载后可自行核对一致性。
- macOS 首次打开如被拦截，可在终端执行 `xattr -cr /Applications/Hakimi.app` 后再启动；请仅对从本仓库下载的文件执行此操作。

## 报告安全问题

如果你发现安全漏洞：

1. **优先使用 GitHub 私密报告**：在本仓库的 Security 页签中选择「Report a vulnerability」（如该入口可用），这样细节不会公开。
2. 若私密报告不可用，请先在 [Issues](https://github.com/innocence-Cyang/hakimi-winter-night/issues) 开一个不含利用细节的帖子说明「发现安全问题」，作者会与你联系确认细节。
3. 请勿在公开 Issue 中粘贴真实 API Key、账号凭证或个人数据；复现步骤请使用脱敏信息。

作者会尽力及时确认并修复。感谢你帮助 Hakimi 变得更安全。
