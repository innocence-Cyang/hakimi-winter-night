# Hakimi

<img src="./hakimi.png" width="88" height="88" alt="Hakimi">

原「哈基米 · 冬日雪夜」从 v1.1.0 起使用英文启动名 Hakimi。保留原来的用户数据目录，冬日雪夜仍为默认主题。

> 一款**独立、轻量、高颜值**的 Electron 桌面 AI 客户端——专为 **Google Antigravity CLI (`agy`)** 与 **Gemini** 打造，摆脱黑框终端，把日常对话与写代码放进一片安静的冬日雪夜。

![Hakimi v1.1.0 · 冬日雪夜](./docs/screenshots/hero-winter-night.jpg)

截图使用演示账号数据，实际额度与可用模型以登录账号为准。

| 晨曦初雪 · 极致高清 | 夜樱微雨 · 极致高清 |
| :---: | :---: |
| ![晨曦初雪](./docs/screenshots/theme-dawn-snow.jpg) | ![夜樱微雨](./docs/screenshots/theme-sakura-night.jpg) |
| **森海流萤 · 极致高清** | **高透双栏设置与五套主题** |
| ![森海流萤](./docs/screenshots/theme-forest-firefly.jpg) | ![设置面板](./docs/screenshots/settings-themes.jpg) |

## 为什么做这个客户端？（特色定位）

- **完全独立的桌面 App，不是官方皮肤插件**：不依赖、不修改官方 Antigravity 桌面端文件，官方客户端或 CLI 常规更新都不会覆盖或弄坏你的界面。
- **开箱即用，零命令行门槛**：不用自己折腾黑框终端，界面内一键自动安装官方 `agy` 组件、一键登录 Google 账号、实时查看 5 小时/每周剩余额度、一键新建项目并直达资源管理器打开目录/文件。
- **多会话并行 + 工作中继续发消息排队**：支持多个对话同时在后台独立回复互不阻塞；当前对话正在回复时也无需手动停止，直接继续发消息自动排队衔接。
- **双引擎 + 网页版，有没有 Pro 都能用**：同时支持 **Antigravity Pro (`agy` CLI)** 与 **免费自带 Gemini API Key**，左上角还可一键唤起正版 Chrome/Edge 独立窗口直达 Gemini 网页版。
- **5 套实景主题 + 专属配乐 + 自定义壁纸**：内置 **冬日雪夜 / 晨曦初雪 / 夜樱微雨 / 森海流萤 / 极简深空** 5 套 16:9 实景主题，背景、粒子特效、文案与纯 Web Audio 实时合成氛围音景全面联动；支持导入本地自定义壁纸，并提供 **轻快 / 均衡 / 极致（0 模糊纯高清实景）** 三档画质一键调节。
- **安全透明，数据全留本机**：基于 GPL-3.0 完全开源，底层直接调用本机官方 `agy` CLI 或直连 Google 官方接口，不经过任何第三方中转服务器；聊天记录、壁纸、API Key 与配置全部存在本机用户目录，本地服务仅监听 `127.0.0.1`。

---

## 📥 一键下载安装（普通用户推荐，无需 Node.js）

直接前往 [**Releases 最新版本页面**](https://github.com/innocence-Cyang/hakimi-winter-night/releases/latest) 下载对应安装包（支持 Windows 10 / 11 64 位）：

- **安装版（推荐）**　下载 `Hakimi-Setup-x.x.x.exe`，按提示安装后从桌面或开始菜单启动 Hakimi。
- **绿色便携版**　下载 `Hakimi-x.x.x-Portable.exe`，无需安装，双击直接打开。

> 提示：开源软件未购买商业代码签名，首次运行若 Windows 弹出「保护你的电脑」，点击 **「更多信息 → 仍要运行」** 即可。安装后在左下角 **「设置与额度」** 中一键安装登录 `agy`，或切换至 **「引擎与关于」** 填入免费的 [Gemini API Key](https://aistudio.google.com/apikey) 即可开聊。

---

## ✨ 核心亮点

### v1.1.0 工作区

- 启动图标和侧栏统一使用透明底六角雪花，配合定制 Hakimi 字标。左下角可直接查看 5 小时和本周剩余额度及重置时间。
- 点击右上角「冰晶光圈」可分别调节雾感、侧栏渐隐、底部渐隐，以及额度卡和输入框的透明度。渐隐调到 0 即可关闭，卡片透明度默认 85%。

![按模型选择推理强度](./docs/screenshots/model-picker.png)

- 点击输入框上方的模型名，在同一行选择可用档位。没有推理档位的模型可直接点选。旁边的盾牌菜单只控制执行权限。
- 在 Antigravity 对话中输入 `@` 搜索工作区文件，输入 `/` 打开指令菜单。用方向键选择，回车或 Tab 插入，Esc 关闭。点击 `+` 可以添加本地附件。
- 附件显示在工作区、模型和权限按钮上方。点击图片可放大预览，多张图片可用滚轮横向浏览。上传、移除附件和消息排队时，底部按钮保持原位。

![附件与输入区](./docs/screenshots/attachment.png)

- 等当前回复结束后，点击圆环或单独发送 `/compact`，客户端会调用 `agy conversations compact -y <会话 ID>`。只处理当前会话。实际是否压缩由本机 CLI 判定。
- 圆环以 20 万 token 为参考值估算占用，不代表模型的实际最大窗口。压缩后显示「待更新」，收到新用量后刷新。输出速度在流式回复期间按字符估算，有输出 token 统计时改用本轮统计。

### 界面与引擎

- **❄ 冬日雪夜浪漫美学**
  - 通顶无边框深邃极光雪夜背景 + 清透分层微雾毛玻璃（底板极清透，文字载体稳重清晰）
  - 实时六角冰晶雪花 + Bokeh 景深前景飘雪 + 偶发/指尖双击许愿流星
  - VisionOS 级跟随鼠标冰晶镜面高光 + AI 思考极光流光边框
  - 纯 Web Audio API 零依赖实时合成 **「冬夜微音」** 落雪微风白噪音
  - 一键 **「☾ 沉浸赏雪」** 模式，隐去窗口纯粹看雪
- **⚡ 双模式 + 双引擎自由切换**
  - **左上角双模式切换**：在 **本地工作区**（`Ctrl+1`）与 **Gemini 官方网页版**（`Ctrl+2`，独立持久化登录态、切走保活）之间秒切
  - **引擎 1 · Antigravity Pro (`agy` CLI)**：通过官方 `agy` 非交互流式模式复用你自己的 Google AI Pro 订阅，支持全部 20+ 模型切换、执行模式切换（自动/规划/自动编辑/完全放行）、工作区项目切换、本机历史对话续聊与一键删除
  - **引擎 2 · Gemini API Key（无需 Pro 订阅）**：在左下角「设置与额度 → AI 对话引擎」填入免费申请的 [Google AI Studio API Key](https://aistudio.google.com/apikey) 即可流式聊天与看图分析，支持自定义 Base URL
- **🔒 隐私与数据安全**
  - **程序与个人数据完全分离**：对话记录、偏好设置与粘贴图片均保存在当前用户的系统目录（`%APPDATA%\hakimi-winter-night\`），不写入程序安装目录，升级不丢数据、打包不泄隐私
  - 本地桥接服务仅监听 `127.0.0.1:3888`，自动读取 Windows 系统代理，仅限本机个人使用

---

## 🚀 快速开始（开发 / 源码运行）

### 环境要求
- Windows 10 / 11
- [Node.js](https://nodejs.org/) 20+

### 1. 克隆并安装依赖
```bash
git clone https://github.com/innocence-Cyang/hakimi-winter-night.git
cd hakimi-winter-night
npm install
```

### 2. 启动客户端
```bash
npm start
```
或者直接双击项目目录中的 `启动冬日雪夜客户端.bat`（无黑框静默启动）。

### 3. 配置 AI 引擎（二选一）

#### 方式 A：使用自己的 Antigravity Pro 订阅（`agy` CLI）
1. 在 PowerShell 中安装官方 Antigravity CLI：
   ```powershell
   irm https://antigravity.google/cli/install.ps1 | iex
   ```
2. 登录你的账号（或双击 `登录Pro账号.bat`）：
   ```powershell
   agy login
   ```
3. 启动客户端后，底部即可自由选择账号下全部模型。

#### 方式 B：使用免费 Gemini API Key（无需安装 `agy`）
1. 前往 [Google AI Studio](https://aistudio.google.com/apikey) 免费创建一个 API Key。
2. 打开客户端左下角 **「设置与额度」 → 「AI 对话引擎」**，切换为 **Gemini API Key** 并粘贴保存即可直接对话与粘贴截图分析。

---

## 📦 打包成独立 Windows `.exe`

界面样式已随包提供。修改页面中的 Tailwind 类后运行 `npm run styles`，打包时也会自动生成。运行 `npm test` 检查后端会话保护，运行 `npm run test:ui` 在隔离的 Electron 窗口测试菜单和指令。两组测试均使用模拟会话。

项目已内置 `electron-builder` 配置，会自动排除个人数据文件（`client-data.json`、`uploads/` 等）：

```bash
# 同时打包 NSIS 安装版 + 绿色便携版（输出到 dist/ 目录）
npm run build

# 仅打包安装版 (Setup.exe)
npm run build:nsis

# 仅打包免安装便携版 (Portable.exe)
npm run build:portable
```

> 打包后的 `.exe` 内置 Electron 运行时，**其他人的电脑无需安装 Node.js** 即可直接运行。

---

## ⌨️ 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl + 1` | 切换到本地工作区 |
| `Ctrl + 2` | 切换到 Gemini 官方网页版 |
| `Ctrl + V` | 在输入框快捷粘贴截图/图片 |
| `Enter` / `Shift + Enter` | 发送消息 / 换行 |
| `双击空白夜空` | 放一颗冬夜许愿流星 |
| `F5` / `Ctrl + R` | 刷新当前视图 |

---

## 🗺️ 后续更新计划（Roadmap）

- [x] **主题、壁纸与专属配乐联动**：内置 5 套 16:9 实景主题 + 自定义本地壁纸 + 5 套主题专属 Web Audio 氛围音景 + 三档画质（含 0 模糊极致高清）（`v1.0.9` 已上线）
- [x] **多会话并行与工作中排队续发**：支持多个对话同时在后台独立工作，当前对话回复中也可继续发消息自动排队衔接（`v1.0.8` 已上线）
- [x] **工作区与文件直达**：支持在项目列表中一键打开 Windows 资源管理器并直达对应文件（`v1.0.7` 已上线）
- [ ] **应用内新版本提醒**：自动检测 GitHub Releases 新版本并提示下载

---

## 👤 作者信息

- **作者**：[innocence-Cyang](https://github.com/innocence-Cyang)
- **项目主页**：[github.com/innocence-Cyang/hakimi-winter-night](https://github.com/innocence-Cyang/hakimi-winter-night)
- **交流反馈**：欢迎在 [Issues](https://github.com/innocence-Cyang/hakimi-winter-night/issues) 提交建议或点亮 ⭐ Star 支持！

---

## 📄 开源协议

本项目基于 [GNU General Public License v3.0 (GPL-3.0)](./LICENSE) 开源。任何修改或衍生版本对外分发时，必须同样以 GPL-3.0 开源并保留原作者署名。

> 免责声明：本项目为个人本地桌面界面客户端，不内置任何账号凭证或 API Key，使用者需自行登录个人合法账号或配置个人 API Key，并遵守对应服务商的使用条款。
