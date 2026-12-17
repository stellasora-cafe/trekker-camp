---
name: working-on-backend
description: 修改 packages/backend/ 时使用，涵盖 NestJS、API、TypeORM、迁移及后端测试。
---

# working-on-backend

按改动选择相关参考资料。

## 按任务组织的工作流（tasks）

每份文件包含完整任务清单和检查点。添加新功能时阅读。

- 添加 REST API 端点 → [references/tasks/adding-api-endpoint.md](references/tasks/adding-api-endpoint.md)
- 创建数据库迁移（TypeORM CLI 生成或手写）→ [references/tasks/creating-migration.md](references/tasks/creating-migration.md)

## 通用知识（knowledge）

供多个任务引用的规范和背景说明。

- NestJS 依赖注入、模块注册及 `@Injectable` 模式 → [references/knowledge/nestjs-di.md](references/knowledge/nestjs-di.md)
- TypeORM 实体、`@Column`、`@Index` 模式及复杂情况 → [references/knowledge/typeorm-patterns.md](references/knowledge/typeorm-patterns.md)
- API 端点的 `meta`、`paramDef`、`res` 完整速查及常见问题 → [references/knowledge/api-meta-paramdef.md](references/knowledge/api-meta-paramdef.md)
- `endpoint-list.ts` 注册方法（遗漏会导致 404）→ [references/knowledge/endpoint-list.md](references/knowledge/endpoint-list.md)
- 后端测试前置条件（`.config/test.yml`）、编写方法和端到端测试辅助函数 → [references/knowledge/backend-testing.md](references/knowledge/backend-testing.md)
