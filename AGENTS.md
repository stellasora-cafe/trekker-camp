# 旅人营地代理指南

旅人营地是面向星塔旅人简中社区的 Misskey 分支，由团队维护。开发、PR 和推送默认以 `master` 为目标。联邦、ActivityPub、远程互动和第三方部署支持仅在用户明确要求时改动。

## 交付目标

从请求和项目现状确定使用场景、交付物及可观察的完成条件。实现任务持续推进到关键路径可用，失败时修正假设、换用可行方案并复验。审查任务给出有依据的问题、影响和位置。完成后简述成果、验证证据和剩余风险。

## 项目约定

- 简体中文是默认语言，产品文案写入 `locales/zh-CN.yml`。`ja-JP.yml` 用于日文本地化和上游同步，合入上游文案时先合并日文再补齐简中键。其余语言 YAML 保持原样。
- 保留已合入 `master` 或 `develop` 的迁移。结构变更使用新时间戳和成对的 `up()`、`down()`。
- 保持对应源码和构建脚本可获取，遵守各包许可及 SPDX 要求。`packages/misskey-js` 使用 MIT。独立授权素材单独管理。
- 按 [ASSETS.md](ASSETS.md) 仅在运行时从 `/client-assets/camp/` 加载 `private-assets/public/`，Docker 只读挂载。保留无素材时的构建、运行和显示回退。私有素材、链接、子模块和原稿留在公开仓库、前端包和镜像之外。素材库独立提交，其 `master` 推送可能自动发布。
- 按 [DEPLOY.zh-CN.md](DEPLOY.zh-CN.md) 使用 `camp` 子命令。以 `camp status` 确认路径，保留实例配置、数据、凭据和自启设置。授权后用 `camp update` 同步发布产物、固定摘要镜像和素材，迁移前备份，启动后检查健康。CLI 自更新成套交付部署和备份脚本，保持共用锁、旧路径兼容、失败恢复及北京时间 04:00 的 R2 备份。

## 授权与数据保护

保留他人工作、提交钩子和已发布历史。禁止强推 `main`、`develop`、`master`。提交、推送、修改 Git 配置、操作 Issue 或 PR、对外发送、部署生产和删除数据均需相应明确授权。保护密钥和生产配置，漏洞按 [SECURITY.md](SECURITY.md) 私下处理。

## 按任务使用工作流

开发环境见 [SETUP.zh-CN.md](SETUP.zh-CN.md)，团队约定见 [DEVELOPMENT.md](DEVELOPMENT.md)。

- 修改 `packages/backend/` 前阅读 [后端技能](.claude/skills/working-on-backend/SKILL.md)。
- 修改 `packages/frontend/` 或前端文案前阅读 [前端技能](.claude/skills/working-on-frontend/SKILL.md)。
- 创建 Issue 或 PR 前阅读 [团队发布规则](.claude/skills/creating-issues-and-prs/SKILL.md)。
- 交付改动前执行 [交付检查](.claude/skills/shipping-misskey-change/SKILL.md)，其中列出了 `node scripts/check-shipping.mjs` 和各类变更的验收条件。
