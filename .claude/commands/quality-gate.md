---
description: 按指定仓库、包或文件范围验证代码质量。
argument-hint: "[repo|backend|frontend|<path/to/file.ts>]"
---

<!--
SPDX-License-Identifier: MIT
SPDX-FileCopyrightText: 2026 Affaan Mustafa and everything-claude-code contributors

上游来源：https://github.com/affaan-m/everything-claude-code (v2.0.0-rc.1)
上游路径：commands/quality-gate.md
上游许可证：MIT — https://github.com/affaan-m/everything-claude-code/blob/main/LICENSE
项目声明：.claude/THIRD_PARTY_LICENSES.md，包含第三方列表与 MIT 全文。

于 2026-05-10 引入 Misskey .claude/。lint、类型检查、测试的流水线概念来自 ECC（MIT），具体实现固定使用 Misskey 的 pnpm、tsc、ESLint、Vitest，移除了 Prettier/Biome 格式化阶段及通用语言检测。
较重的 test:e2e 和 test:fed 按改动或用户明确要求单独执行。
-->

# /quality-gate — Misskey 全范围质量验证

`/quality-gate [scope]`

需要了解整个包或仓库状态时可选使用。
交付必需的改动文件 lint 由 [shipping-misskey-change](../skills/shipping-misskey-change/SKILL.md) 负责。

## 范围

- repo（默认）：全部工作区 lint，以及前后端单元测试。
- backend：仅后端。
- frontend：仅前端。
- path/to/file.ts：仅对指定文件运行 ESLint --quiet。

## 验收

| 范围 | 检查 |
| --- | --- |
| repo | 分别执行 `pnpm --no-bail -r lint`、`pnpm check-dts`、`pnpm --filter backend test`、`pnpm --filter frontend test` |
| backend 或 frontend | `pnpm --filter <包名> lint` 已含类型检查，另运行 `pnpm --filter <包名> test` |
| 单文件 | 在所属包目录运行 `pnpm exec eslint --quiet -- <包内路径>` |

后端测试缺少 `.config/test.yml` 时从 `.github/misskey/test.yml` 创建。某项失败后继续其他独立检查。报告影响验收的错误和遗漏，基线问题需有相同失败的复现证据。实现任务中修复相关问题并复验，纯检查任务保留工作区。
