## Hakimi v2.3.0 · 模型指纹一键检测、交互重构与 0 延迟响应

### 模型指纹一键检测

- 主界面模型选择器旁新增**模型检测**入口（第一版支持 **Codex 订阅**隔离只读临时会话采样与 **Claude 兼容 API** 直连采样）。
- 随应用离线内置 `lmfpd-sdk@0.4.0` 与参考库并在加载前严格校验 SHA-256，校验失败自动停用且不联网兜底。
- 支持快速 1 轮（3 样本）与复核 3 轮（9 样本），实时查看样本进度，输出参考库 Top 5 排名、置信度、Reasoning Token / 耗时中位数与推理量异常提示。
- 严格隐私边界：检测不读取当前项目文件或聊天上下文，API Key 仅由本地服务端读取，历史记录与一键复制摘要均自动脱敏。

### 交互体验与视觉升级

- **发消息 0 延迟即时反馈**：发送消息后立即渲染思考气泡、点亮侧边栏工作状态并将发送球切换为停止球，不再等待引擎首包才出现工作提示。
- **发送球智能双态**：生成中无草稿时原位形变为极光停止球，输入新内容后自动切回发送排队态。
- **设置与额度入口解耦**：左下角点击额度区直达当前引擎额度/配置页，点击右侧齿轮直达外观与全局设置。
- **全新应用图标**：更新 Windows（`hakimi.ico`）与 macOS（`hakimi-app.png`）全套高清图标。

### 稳定性与工程加固

- 修复模型指纹检测在 SSE 流异常提前中断时弹窗可能停留在运行态的边界问题。
- 新增 `scripts/ensure-lmfpd-data.js`，在构建与 GitHub Actions 打包前自动校验/拉取离线参考库，确保四端安装包开箱即用。

### 下载与安装

| 平台 | 文件 |
| --- | --- |
| Windows x64 安装版 | `Hakimi-Setup-2.3.0.exe` |
| Windows x64 免安装版 | `Hakimi-2.3.0-Portable.exe` |
| macOS Apple Silicon | `Hakimi-2.3.0-macOS-arm64.dmg` |
| macOS Intel | `Hakimi-2.3.0-macOS-x64.dmg` |

更新前请完全退出旧版。当前安装包未签名，请从 [GitHub Releases](https://github.com/innocence-Cyang/hakimi-winter-night/releases/tag/v2.3.0) 下载并核对文件的 SHA-256 摘要。

[查看与 v2.2.3 的完整差异](https://github.com/innocence-Cyang/hakimi-winter-night/compare/v2.2.3...v2.3.0)
