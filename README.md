# <img src="./hakimi.png" width="40" alt=""> Hakimi · 哈基米

**一个窗口，装下 Antigravity、Claude Code 与 OpenAI Codex。**

Hakimi 是一款三引擎 AI 编程桌面工作台：在同一个项目里随时切换引擎干活，跨引擎自动携带上下文接力；多会话并行、额度与余额一眼可见；再配上冬日雪夜的动态主题，让写代码的夜晚不那么冷。

> Hakimi is a desktop workspace that unifies Google Antigravity, Claude Code and OpenAI Codex in one window — switch engines in the same project, carry context across them, run parallel chats, and keep an eye on quota and balance, all wrapped in animated winter themes.

**[⬇ 下载最新版（Windows / macOS）](https://github.com/innocence-Cyang/hakimi-winter-night/releases/latest)**

开源 GPL-3.0 · 本地运行，聊天记录不上传作者服务器 · Windows / macOS 四端安装包

当前版本 **v2.3.0** · [更新日志](./docs/Release-v2.3.0.md)（以 [Releases](https://github.com/innocence-Cyang/hakimi-winter-night/releases) 页面为准）· Windows 10 / 11 x64 · macOS Apple Silicon 与 Intel · 无需预装 Node.js

![Hakimi 冬日雪夜工作区](./docs/screenshots/hero-winter-night.jpg)

## 为什么用 Hakimi

同时用多个 AI 编程工具的人都懂：窗口来回切、账号来回登、额度还剩多少全靠猜。Hakimi 把这些收进一个窗口：

- **三引擎统一工作台**：`Ctrl + 1 / 2 / 3` 在 Antigravity（AGY）、Claude、Codex 之间切换，同一项目文件夹内无缝换引擎，并支持跨引擎自动携带上下文接力续聊。
- **Codex 侧边聊天**　在 ChatGPT 订阅模式下，开始对话后点右上角侧聊图标、选中文字或输入 `/side 问题`。侧聊在首次提问时带入主对话上下文，使用临时只读线程。按 Esc 收起，点「+」重新开始，关闭窗口后清除。
- **Codex 对话分支**　鼠标移到已完成的回复上点「创建分支」，或输入 `/fork` 从最近完成的回复分支。分支按层级显示在原会话下方，使用独立的 Codex 线程，共用项目文件。旧版回复需要与 Codex 历史唯一匹配。
- **多会话并行**：多个对话在后台同时工作；当前回复生成中也能继续发消息，自动排队衔接；Codex 运行中可不暂停直接插话补充指令。
- **模型指纹一键检测（Codex 订阅 / Claude 兼容 API）**：主界面模型选择器旁一键发起三样本数字挑战，完全离线本地评分，输出参考库排名、置信度与 reasoning / 耗时指标；支持随时中断与脱敏摘要复制。
- **额度与余额监控**　AGY 与 Codex 按账号实际返回的周期显示剩余额度和重置时间。Claude 显示当前 API 服务商，支持查询时同时显示余额。
- **多账号管理**：AGY 与 Codex 支持多账号一键切换，状态联动显示。

<details>
<summary>更多功能</summary>

- **工作区直达**：输入 `@` 实时搜索并引用项目文件，输入 `/` 打开指令菜单，点击 `+` 添加本地附件，`Ctrl + V` 粘贴截图提问。
- **Token 与上下文**　查看输出速度、本轮 Token 和上下文占用，按需启用提前压缩。
- **Tio 工作助手**　定时汇总每日进展，按需生成近 7 日周报，保留相关链接。
- **MCP / 插件 / 技能管理**：Antigravity 的 MCP、插件与技能可视化管理，并可一键同步 AGY 技能至 Codex。
- **裸机一键开箱**：三大引擎均支持免手动配环境一键安装与登录引导，未安装 / 未登录时左下角状态卡直达操作。
- **五套动态主题**：冬日雪夜、晨曦初雪、夜樱微雨、森海流萤、极简深空，带飘雪动画与主题专属氛围音，支持导入自定义壁纸与三档画质。

</details>

## 下载与安装

前往 [Releases 最新版](https://github.com/innocence-Cyang/hakimi-winter-night/releases/latest) 选择对应平台：

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| Windows（推荐） | `Hakimi-Setup-*.exe` | 安装版，自动创建桌面快捷方式 |
| Windows 便携版 | `Hakimi-*-Portable.exe` | 免安装，双击即用 |
| macOS Apple Silicon（M1~M4） | `Hakimi-*-macOS-arm64.dmg` | 拖入「应用程序」 |
| macOS Intel | `Hakimi-*-macOS-x64.dmg` | 拖入「应用程序」 |

更新前请先完全退出旧版本。已有用户的本地数据目录可继续使用，聊天记录与偏好不会丢失。

> **未签名提示**：当前安装包尚未做代码签名，Windows 可能提示「未知发布者」，macOS 首次打开可能提示「已损坏」或「无法验证开发者」。请只从本仓库 Releases 下载；macOS 可在终端执行一次 `xattr -cr /Applications/Hakimi.app` 后正常启动。每个发布文件在 Release 页面附有 SHA-256 摘要，可自行核对（Windows 在下载目录用 PowerShell 执行 `Get-FileHash .\Hakimi*.exe`）。

装好之后如果觉得顺手，欢迎回仓库点个 ⭐ Star。独立开发没什么宣发预算，你的 Star 就是它被更多人看到的方式。

## 快速开始

Hakimi 本身不内置任何账号或密钥，你需要自备对应服务的账号 / API Key，在应用内按引导接入即可：

| 引擎 | 接入方式 |
| --- | --- |
| **Antigravity（AGY）** | 使用自己的 Google AI Pro / Antigravity 订阅。打开左下角「设置与额度」，按提示一键安装官方 `agy` CLI 并登录；选好工作区后输入 `@` 搜索项目文件。 |
| **Claude Code** | 支持 Anthropic 官方账号，也内置 DeepSeek、OpenRouter、智谱、Kimi 等兼容 API 一键预设，填入自己的 API Key 即可；DeepSeek / OpenRouter 余额自动展示。 |
| **OpenAI Codex** | 使用 ChatGPT 订阅账号登录（支持一键安装，Windows 可走 `winget` 免 Node），登录后可查看账号对应的额度周期，切换模型与推理档位。 |

可用模型、额度与费用取决于所选服务和你的账号。界面细节如与本文不符，以应用内实际为准。

## 主题与截图

默认主题「冬日雪夜」带有飘雪与风铃声；也可切换到晨曦初雪、夜樱微雨、森海流萤或极简深空，导入自己的壁纸，并在轻快 / 均衡 / 极致三档画质之间切换。右上角可调节雾感、侧栏与底部渐隐、卡片透明度。

| 晨曦初雪 | 夜樱微雨 |
| --- | --- |
| ![晨曦初雪](./docs/screenshots/theme-dawn-snow.jpg) | ![夜樱微雨](./docs/screenshots/theme-sakura-night.jpg) |

| 森海流萤 | 设置与主题 |
| --- | --- |
| ![森海流萤](./docs/screenshots/theme-forest-firefly.jpg) | ![设置与主题](./docs/screenshots/settings-themes.jpg) |

## 数据与隐私

- **Tio 工作小结**　Tio 默认开启，应用运行时每天 17:00 或之后首次检查时生成小结。汇总会使用本机相关会话记录、链接及 Git 提交信息，通过可用的 AI 引擎处理，可能消耗额度。可在设置中关闭 Tio 常驻助手。
- **本地存储**：对话记录、偏好设置与粘贴图片保存在本机用户数据目录（如 Windows 的 `%APPDATA%\hakimi-winter-night\`），不写入程序安装目录。
- **本地桥接**：客户端的本地服务仅监听 `127.0.0.1`，并校验请求来源以拒绝外部网页的跨站调用；与你在同一台电脑同一用户下运行的其他程序仍可访问本地接口，请只运行可信软件。
- **账号与密钥**：Hakimi 不内置任何账号凭证或 API Key；你登录的账号与填写的密钥只用于连接你选择的 AI 服务。**注意：填写的 API Key 目前以明文保存在本机用户数据目录中**，建议使用可随时吊销、带额度上限的专用 Key，详见 [SECURITY.md](SECURITY.md)。发送给 AI 的内容会由对应服务商（Google / Anthropic / OpenAI 或你配置的兼容 API）处理，请遵守其使用条款。
- 更详细的安全说明见 [SECURITY.md](./SECURITY.md)。

## 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl + 1 / 2 / 3` | 切换 Antigravity / Claude / Codex 引擎 |
| `Ctrl + V` | 在输入框粘贴截图 / 图片 |
| `Enter` / `Shift + Enter` | 发送消息 / 换行 |
| `@` | 搜索并引用工作区文件 |
| `/` | 打开指令菜单 |

## 开发与打包

环境要求：Node.js 20+。

```bash
git clone https://github.com/innocence-Cyang/hakimi-winter-night.git
cd hakimi-winter-night
npm install
npm start          # 本地启动客户端
npm test           # 运行后端测试
node --test tests/codex-threads.test.js  # 本机 Codex CLI + 本地模拟响应
npx electron tests/codex-threads-ui.js    # 侧聊与分支交互测试
npm run build      # 打包 Windows 安装版 + 便携版（输出到 dist/）
npm run build:mac  # 打包 macOS dmg
```

打包后的程序内置 Electron 运行时，其他人的电脑无需安装 Node.js 即可运行。参与贡献前请先读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 反馈与作者

- 作者：[@innocence-Cyang](https://github.com/innocence-Cyang)，一位独立开发者。
- Bug 与建议：欢迎在 [Issues](https://github.com/innocence-Cyang/hakimi-winter-night/issues) 提交，模板已备好。
- 如果 Hakimi 让你的编程夜晚暖和了一点，点个 ⭐ Star 就是最大的鼓励。

愿每一次对话，都发生在你喜欢的风景里。❄️

## 模型指纹一键检测（说明与边界）

- **第一版支持范围**：仅支持 **Codex 订阅**（通过隔离只读临时 thread 采样）与 **Claude 兼容 API**（通过 Anthropic Messages 兼容接口直连采样，如 AMD Token Factory、DeepSeek、OpenRouter、智谱 GLM、Kimi 及自定义中转）。暂不支持 Antigravity、Claude Code 官方订阅与 Gemini API。
- **离线参考库**：检测所需的 `lmfpd-sdk@0.4.0` 与参考库（`resources/lmfpd/data.bin`）随应用离线分发并在加载前核对 SHA-256（清单见 [resources/lmfpd/data-manifest.json](./resources/lmfpd/data-manifest.json)）；校验失败时自动停用检测功能，不会后台联网下载兜底。
- **结果边界**：指纹结果表示回答最像哪个模型，不等于模型身份证明，也不能单独证明没有降智。检测会消耗订阅额度或 API 费用，默认 1 轮（3 个样本，最多 6 个请求），复核 3 轮需手动选择。
- **隐私脱敏**：检测不读取当前项目文件或聊天上下文，API Key 仅在本地服务端读取，历史记录（`model-fingerprint-history.json`）只保留脱敏摘要，不保存密钥、完整地址或原始回复文本。

## 开源协议与第三方声明

本项目基于 [GNU General Public License v3.0](./LICENSE) 开源。任何修改或衍生版本对外分发时，必须同样以 GPL-3.0 开源并保留原作者署名。

- **模型指纹检测依赖**：使用 [`lmfpd-sdk`](https://github.com/Ikaleio/dubias)（v0.4.0）与 [`lmfpd-data`](https://lm.ikale.io) 离线参考数据（均基于 **MIT License**，Copyright © 2026 xqy2006 / Ikaleio/dubias）。数据版本与 SHA-256 摘要记录于 [resources/lmfpd/data-manifest.json](./resources/lmfpd/data-manifest.json)。

> 免责声明：Hakimi 为个人开发的本地桌面客户端，与 Google、Anthropic、OpenAI 无隶属关系。使用者需自行登录个人合法账号或配置个人 API Key，并遵守对应服务商的使用条款。
