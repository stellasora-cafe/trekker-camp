# 旅人营地 PR 预览

```mermaid
flowchart LR
  A["GitHub Actions<br/>构建 PR 的 linux/amd64 镜像"] --> B["Cloudflare Worker Preview<br/>每个 PR 一个固定入口"]
  B -->|"访问认证通过"| C["SQLite Durable Object<br/>CampPreviewContainer"]
  C -->|"内部 :3001 就绪后转发"| D["容器内 Misskey :3000<br/>PostgreSQL + Redis"]
  D --> E["三个 SQLite Juicebox 节点<br/>VPS :8788 · CF :8789 · Vercel :8790"]
  E --- F["CF 与 Vercel 各运行一个 KT witness"]
```

同仓库 PR 打开、更新或重新打开时，Actions 发布预览。较新的构建会取消该 PR 的旧构建。预览通过就绪检查后，PR 评论更新为 **Ready**，GitHub Deployment 显示 **View deployment**。PR 关闭或合并后，清理任务删除 Worker Preview、回收该 PR 遗留的容器应用，并将 GitHub Deployments 标为 inactive。

每个 PR 有独立的 Durable Object 命名空间、容器应用、数据库和上传文件。容器空闲 15 分钟后停止，容器重建时会重新初始化数据。冷启动时浏览器每两秒轮询 `/_preview/health`，API 请求最多等五秒。内部 `:3001/ready` 在 PostgreSQL、Redis、三节点、数据库迁移、管理员初始化和注册策略都准备好后返回 200。Durable Object 此时才转发网页、API 和 WebSocket 流量。

每次 PR 构建生成独立的 32 字节 Heartlink 种子，用 HKDF 派生四个后端签名密钥、三个 Juicebox 节点密钥和两个 KT witness 密钥。构建只接收预览公钥 `VITE_HEARTLINK_PINS`，同一次构建的种子通过 Wrangler 的 Preview secrets 提供给容器。三个节点都使用该 PR 的站点地址签名，通过容器内 Misskey 查询目录。CF 与 Vercel witness 在接收第一个已验证的目录树头后提供签名 freshness。预览和生产各自持有独立密钥。

## 预览地址

PR #51 使用 Preview 名称 `pr51-tcweb-sscafe`，固定入口为 `https://pr51-tcweb-sscafe.pudcraft.app`。Cloudflare 在启用 Preview 的 Custom Domain 前添加 `<preview-name>.`。[Workers Previews 自定义域名](https://developers.cloudflare.com/workers/previews/custom-domains/)

`wrangler.jsonc` 为 `pudcraft.app` 声明 `custom_domain: true`、`previews_enabled: true` 和 `enabled: false`。该关联只接收 Preview 流量，`pudcraft.app` 的生产流量继续走现有入口。在 Cloudflare 完整托管 DNS 且 Universal SSL 已启用的情况下，免费的 `*.pudcraft.app` 证书覆盖这些一级子域名。首次配置后为 DNS 和证书签发预留时间，并在绑定前核对现有通配 DNS 记录。[Universal SSL 覆盖范围](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/)

启用 `workers.dev` Preview URLs 后，Wrangler 返回的备用地址也会出现在 PR 评论中。Misskey 的站点标识与页面生成的绝对链接使用自定义域名。

## 一次性配置

1. 在 Cloudflare 账户启用 **Workers Paid** 和 Containers。确认同一账户中的 `pudcraft.app` zone 已激活。[Containers 定价](https://developers.cloudflare.com/containers/pricing/)
2. 在 Workers & Pages 创建专用父 Worker `trekker-camp-preview`，到 **Domains → Custom Domains and Routes → Add Domain** 添加 `pudcraft.app`，将 **Enable for** 设为 **Preview**。需要备用地址时，注册账户的 `workers.dev` 子域名并启用该 Worker 的 **Preview URLs**。也可从审核后的检出运行一次 `npx wrangler deploy` 来应用相同域名和 URL 开关，该命令会同时部署父 Worker 的代码。PR 工作流使用 `wrangler preview` 发布命名预览。[Cloudflare 域名配置步骤](https://developers.cloudflare.com/workers/previews/custom-domains/)
3. 在 GitHub 仓库 **Settings → Secrets and variables → Actions** 添加以下 secrets。两项缺一时工作流会输出一条 notice 并跳过。

   | Secret | 内容 |
   | --- | --- |
   | `CLOUDFLARE_ACCOUNT_ID` | 容器和父 Worker 所在的 Cloudflare 账户 ID |
   | `CLOUDFLARE_API_TOKEN` | 仅授权目标账户，给 **Workers Scripts Edit** 和 **Cloudchamber Edit**，用于发布和删除 Preview、推送容器镜像和回收应用。若用同一 token 配置域名，再对 `pudcraft.app` zone 授予 **Zone Read** 和 **Workers Routes Edit**。 |

   [Workers 权限](https://developers.cloudflare.com/workers/authorization/workers/) · [API Token 权限表](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)
4. 可通过 GitHub repository secrets 配置 `PREVIEW_ADMIN_USERNAME` 和 `PREVIEW_ADMIN_PASSWORD`。默认账号为 `camp_preview_admin`。未配置密码时，容器会生成 24 字节随机密码，保存在容器内部仅 root 可读的文件中，供保留现有数据库的重启使用。团队需要登录时请配置密码 secret。容器在首次接受外部流量前创建管理员并关闭公开注册。
5. GitHub repository variable `PREVIEW_ALLOW_REGISTRATION=true` 可开放预览注册。`PREVIEW_SEED_TEST_USERS=true` 会预建 `preview_alice` 和 `preview_bob`，密码与管理员相同，便于测试 Heartlink 私聊。两项默认为关闭。

## 团队访问

1. **推荐用 Cloudflare Worker 级 Preview Access。** 在 Zero Trust 中仅保护 `trekker-camp-preview` 的预览部署，使用 GitHub OAuth，并将允许策略限制为 `stellasora-cafe` 组织。为 CI 健康检查配置 Service Auth，将服务令牌存入 `CF_ACCESS_CLIENT_ID` 和 `CF_ACCESS_CLIENT_SECRET`。Cloudflare 当前限制 Worker 级 Access 的 WebSocket 支持，团队需要测试 `/streaming` 时可使用下方的内置门禁。[Worker Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker) · [GitHub 身份提供方](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/github/)
2. **内置门禁支持浏览器、API 和 WebSocket。** 添加 GitHub repository secret `PREVIEW_ACCESS_TOKEN` 后重新发布。未认证的请求在 Worker 边缘收到 401，访问网页可输入令牌解锁 12 小时。自动化可用 `Authorization: Bearer <token>`，CI 会对 `/_preview/health` 使用同一令牌。浏览器的 Heartlink Web Worker 会为同源 Juicebox 请求携带访问 Cookie。解锁按域名生效。`POST /_preview/logout` 清除解锁 Cookie。

两种方式都只覆盖预览 Worker。为 `pudcraft.app` 的公开站点和产物子域保留独立访问策略，避免配置 `*.pudcraft.app` Access 通配策略。未启用任何访问限制时，预览访客可浏览公开页面。

## 本地验证和手动运行

在已安装仓库依赖的环境中先构建 Heartlink crypto，再用本地预览种子的公钥构建 Misskey 镜像。默认本地种子可直接用于 `docker run`；团队预览使用独立随机种子。Dry run 会构建预览镜像并打包 Worker。

```bash
pnpm --filter @trekker-camp/heartlink-crypto build
VITE_HEARTLINK_PINS="$(node infra/cf-preview/preview-heartlink-keys.mjs)" \
  docker build --platform linux/amd64 --build-arg VITE_HEARTLINK_PINS -t trekker-camp-base:preview .
cd infra/cf-preview
npm ci
npm run typecheck
npm test
npm run dry-run
npx wrangler preview --help
npx wrangler preview delete --help
bash -n preview-entrypoint.sh
shellcheck preview-entrypoint.sh
```

也可在 GitHub **Actions → Pull request preview → Run workflow** 选默认分支，填写同仓库 PR 号及 `deploy` 或 `delete`。手动发布要求 PR 处于打开状态。CI 会等待自定义域名上的健康检查通过，再标记就绪。

有 Cloudflare 凭据时，可在 `infra/cf-preview` 用同一套脚本手动发布。先用随机 `CAMP_PREVIEW_HEARTLINK_SEED` 生成并构建对应的公钥镜像，再在发布进程中提供同一枚种子和可选的预览环境变量。发布脚本通过 Wrangler 的 `--secrets-file` 注入凭据。

```bash
PREVIEW_NAME=pr51-tcweb-sscafe PREVIEW_URL=https://pr51-tcweb-sscafe.pudcraft.app \
  node ci/cloudflare-preview.mjs deploy
npm run preview:delete -- --name pr51-tcweb-sscafe --skip-confirmation
```

完整回收优先使用 GitHub 的 `delete` 操作。Wrangler 删除 Preview 后可能仍列出名为 `trekker-camp-preview_pr51-tcweb-sscafe_*` 的容器应用，清理任务会按该 PR 的前缀回收。[Cloudflare 容器清理](https://developers.cloudflare.com/workers/previews/resources/#container-application-cleanup)
