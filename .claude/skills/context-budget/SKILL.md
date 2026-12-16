---
name: context-budget
description: 按代理、技能、MCP、规则和 CLAUDE.md 展示 Claude Code 会话的上下文消耗，识别膨胀与重复组件，提出节省建议。用户询问“上下文消耗”“context budget”“context audit”“令牌占用明细”或“还能添加 MCP 吗”等时使用。
---

<!--
SPDX-License-Identifier: MIT
SPDX-FileCopyrightText: 2026 Affaan Mustafa and everything-claude-code contributors

上游来源：https://github.com/affaan-m/everything-claude-code (v2.0.0-rc.1)
上游路径：skills/context-budget/SKILL.md
上游文件头来源：ECC
上游许可证：MIT — https://github.com/affaan-m/everything-claude-code/blob/main/LICENSE
项目声明：.claude/THIRD_PARTY_LICENSES.md，包含第三方组件列表及 MIT 全文。

于 2026-05-10 作为独立副本引入 Misskey .claude/，不依赖 ECC 插件运行时。描述已本地化，并补充 Misskey 专用说明；正文继续使用 MIT 许可证。

Misskey 自有技能和代理较少，MCP、CLAUDE.md 及插件通常占据较多上下文。
-->

# 上下文预算

目标是找出当前会话的主要开销，给出可验证的精简建议。以当前运行环境报告为准，区分常驻指令、技能摘要、按需加载的正文、工具定义及对话内容。沿导入和链接去重，区分已安装、已启用和实际加载的组件。

优先使用真实令牌统计。缺少统计时说明测量范围和估算方法，可按文件大小比较，未知项单列。检查新增组件时估算增量，按用户要求提供逐文件或逐工具明细。

按影响列出重复或过重的内容、来源、建议和预计收益，保留必要的项目约定及授权边界。只有用户要求实施时才修改配置，随后按相同口径复测。
