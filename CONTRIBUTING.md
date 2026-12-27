# 贡献指南

感谢你愿意为 Hakimi 出一份力！无论是报 Bug、提建议还是交代码，都欢迎。

## 提 Issue

- Bug 请使用「Bug 报告」模板，写清版本、系统、复现步骤。
- 功能建议请使用「功能建议」模板，说明使用场景。
- 提问前请先搜索已有 Issue，避免重复。
- 请勿在 Issue 中粘贴真实 API Key、账号凭证或个人数据。

## 本地开发

环境要求：Node.js 20+。

```bash
git clone https://github.com/innocence-Cyang/hakimi-winter-night.git
cd hakimi-winter-night
npm install
npm start        # 启动客户端
npm test         # 运行测试
npm run test:ui  # UI 测试
```

打包：`npm run build`（Windows）、`npm run build:mac`（macOS）。

## 提交代码

1. Fork 本仓库，从 `main` 切出你的分支。
2. 改动尽量小而聚焦；一个 PR 只解决一个问题。
3. 提交前跑一遍 `npm test`，确保不破坏现有功能。
4. Commit message 建议使用中文并带类型前缀，如 `fix: 修复额度显示异常`、`feat: 新增主题`、`docs: 更新说明`。
5. PR 描述中说明改动内容、原因与验证方式；涉及界面的请附截图。

## 约定

- 不要把个人数据文件（如 `client-data.json`、`uploads/`）提交进仓库。
- 涉及账号、API Key、本地服务的改动，请在 PR 中特别说明安全影响。
- 本项目以 GPL-3.0 开源，提交代码即表示同意以相同协议发布。
