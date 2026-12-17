---
description: 按七个类别评估 Misskey 的 .claude/ 协作配置，包括技能、代理和命令。
argument-hint: "[repo|skills|commands|agents]"
---

<!--
SPDX-License-Identifier: MIT
SPDX-FileCopyrightText: 2026 Affaan Mustafa and everything-claude-code contributors

上游来源：https://github.com/affaan-m/everything-claude-code (v2.0.0-rc.1)
上游路径：commands/harness-audit.md
上游许可证：MIT — https://github.com/affaan-m/everything-claude-code/blob/main/LICENSE
项目声明：.claude/THIRD_PARTY_LICENSES.md，包含第三方列表与 MIT 全文。

于 2026-05-10 引入 Misskey .claude/。七类评分及输出约定来自 ECC（MIT）。
执行层已针对 Misskey 重写：使用仓库命令及 SPDX 检查器，加入 SPDX 覆盖、端点注册、迁移顺序和语言文件一致性等评估维度。
原版通过 scripts/harness-audit.js 自动评分。本版不依赖 ECC 运行时，由 Claude 读取文件并按相同标准评分。
-->

# /harness-audit — Misskey AI 协作配置审计

按七类评估 .claude/ 配置，并提出改进优先级。

## 用法

`/harness-audit [scope]`

scope 可选，支持 repo（默认）、skills、commands、agents。

## 评分类别（各 0–10 分）

| 编号 | 类别 | 依据 |
|---|---|---|
| 1 | 工具覆盖 | 技能、代理、命令数量，工作流缺口及重复 |
| 2 | 上下文效率 | description 冗余、技能长度、重复信息、CLAUDE.md 膨胀 |
| 3 | 质量检查 | 改动文件 lint、quality-gate、专项测试和类型检查、与 CI 一致性 |
| 4 | 知识持久化 | SKILL.md 与 references 同步程度、引用可达性及项目约定一致性 |
| 5 | 验证覆盖 | 前后端测试参考文档，以及端到端、联邦、Storybook、Playwright 指引 |
| 6 | 安全约束 | SPDX、迁移不可变、简中产品文案与上游语言同步规则、密钥检测 |
| 7 | 成本效率 | enabledPlugins 重复或过多、context-budget 是否完善、MCP 是否过量 |

## 验收依据

沿实际入口检查指令、技能、命令和审查代理，核对引用、触发条件、授权范围与交付标准。对照 [项目约定](../../AGENTS.md)、[交付检查](../skills/shipping-misskey-change/SKILL.md) 及对应脚本，定位冲突、失效路径和重复工作。涉及具体行为时选用能复现问题的最小检查。

逐项给出评分依据、问题位置、影响和改进优先级。未覆盖的类别标明原因并从分母中排除，全范围满分 70。审计本身保持只读。
