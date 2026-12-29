## Hakimi v2.2.3 · 额度、会话用量与 Tio 工作小结

### 额度与模型切换

- AGY 用冰川蓝、Codex 用极光绿显示剩余额度。只有一个周期时显示单环，有两个周期时并排显示，重置时间随周期更新。
- 修复 Codex 只返回周额度时被误标为 5 小时的问题。缺少数据时隐藏对应圆环，额度用尽时保留 0%。
- Claude 跟随当前 API 地址显示服务商。即使服务商不支持查询余额，也会显示名称或域名。修复切换后仍显示上一家余额的问题。
- AGY 和 Codex 切换时先显示各自缓存的模型列表，再后台刷新。Claude 新增 Low、Medium、High、Max 四档思考强度，具体支持情况取决于所用模型。

### 会话与上下文

- 生成时可查看输出速度、本轮 Token 和上下文占用。引擎尚未返回用量时显示估算值，收到用量后校准。
- 在「Token 与上下文」中可选择跟随引擎、智能提前压缩或仅手动。提前压缩支持自定义阈值，可能消耗模型额度。
- 工具步骤显示具体操作与进度。项目侧栏支持在指定项目中新建会话、重命名和管理会话。

### Tio 工作助手

- 支持生成每日小结和近 7 日周报，整理项目进展、相关链接与下一步计划，可自定义时间和筛选规则。
- **数据与用量提示**　Tio 默认开启。应用运行时，默认在每天 17:00 或之后首次检查时生成小结。汇总会读取本机相关会话记录、链接和 Git 提交信息，通过可用的 AI 引擎处理，可能消耗额度。可在设置中关闭 Tio 常驻助手。

### 下载与安装

| 平台 | 文件 |
| --- | --- |
| Windows x64 安装版 | `Hakimi-Setup-2.2.3.exe` |
| Windows x64 免安装版 | `Hakimi-2.2.3-Portable.exe` |
| macOS Apple Silicon | `Hakimi-2.2.3-macOS-arm64.dmg` |
| macOS Intel | `Hakimi-2.2.3-macOS-x64.dmg` |

更新前请完全退出旧版。当前安装包未签名，请从 [GitHub Releases](https://github.com/innocence-Cyang/hakimi-winter-night/releases/tag/v2.2.3) 下载并核对文件的 SHA-256 摘要。

[查看与 v2.2.2 的完整差异](https://github.com/innocence-Cyang/hakimi-winter-night/compare/v2.2.2...v2.2.3)
