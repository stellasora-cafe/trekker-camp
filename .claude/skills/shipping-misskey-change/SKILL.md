---
name: shipping-misskey-change
description: 交付、提交、创建 PR 或合并前，按改动范围验证实现与仓库约束。
---

# 交付验收

以 [项目约定](../../../AGENTS.md) 和用户给出的完成条件为准。实现改动运行最相关的测试，结合实际使用路径验证结果。根据影响范围扩大检查。后端测试需要 `.config/test.yml`，缺失时从 `.github/misskey/test.yml` 创建，保留已有配置。

## 通用检查

在仓库根目录运行 `node scripts/check-shipping.mjs`，指定合入基线可用 `--base <ref>`。脚本覆盖已提交、未提交和未跟踪的改动。

- 从所属包运行改动文件的 `eslint --quiet`，纯文档跳过 lint。
- SPDX、语言 YAML 和素材分发检查通过。脚本会修复本次改动中缺失的 SPDX 头并复查。
- 部署脚本、Compose、Caddy 或部署 CI 有变化时自动运行 `bash scripts/check-deploy.sh`，Windows 使用默认 WSL 发行版。

## 专项验收

| 改动 | 完成条件 |
| --- | --- |
| 后端 API | 按 [API 审查清单](../../agents/misskey-api-reviewer.md) 核对端点注册和契约。运行 [pnpm build-misskey-js-with-types](references/tasks/regenerate-misskey-js.md)，一并交付 `packages/misskey-js/src/autogen/` 差异 |
| 实体或迁移 | `pnpm --filter backend check-migrations` 通过，待执行 DDL 为零 |
| Vue 组件 | 按 [组件审查清单](../../agents/vue-component-reviewer.md) 核对交互、国际化和无障碍 |
| 素材机制、忽略规则、源码打包或部署挂载 | `pnpm assets:test` 通过，说明 Docker 不可用时遗漏的镜像验证。私有素材遵循素材库自己的 AGENTS.md 和 RIGHTS.md |
| 部署 CLI | 覆盖自更新、旧路径、备份恢复、迁移和健康检查，公开 CI 使用临时数据和测试凭据 |

修复本次改动导致的问题并复验受影响项。区分通过、失败、已复现的基线问题及未执行项，交代影响验收的原因。用户可感知的改动附一行[更新日志候选](references/tasks/changelog-update.md)，仅在明确要求时编辑 CHANGELOG。
