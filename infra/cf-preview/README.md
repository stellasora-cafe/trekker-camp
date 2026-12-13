# 旅人营地 PR 预览

PR #52 的 Preview 名称是 `pr52`，入口是 `https://pr52-trekker-camp-preview.hepudding.workers.dev`。`CLOUDFLARE_WORKERS_SUBDOMAIN` 默认是 `hepudding`。该入口同时是 Misskey 的站点地址、GitHub Deployment 地址和 CI 健康检查地址。

同一个 `trekker-camp-preview` Worker 在父域 `https://trekker-camp-preview.hepudding.workers.dev` 处理 `/login` 和 `/callback`。具有 `stellasora-cafe` 有效组织成员资格，或对 `stellasora-cafe/trekker-camp` 有 `admin`、`maintain` 或 `push` 权限的 GitHub 账号可以登录。父域签发 60 秒票据，PR 预览域将票据换成只对该域生效的 12 小时 Cookie。`POST /_preview/logout` 清除预览 Cookie。父域请求和未认证的预览请求在 Worker 边缘完成处理，认证通过的预览流量才进入 Durable Object。CI 使用 `Authorization: Bearer <PREVIEW_ACCESS_TOKEN>` 请求 `/_preview/health`，最多等待八分钟。

同仓库 PR 打开、更新或重新打开时，Actions 发布命名预览。健康检查通过后，PR 评论标为 **Ready**。关闭 PR 时，工作流回收对应的 Preview 和容器应用。每个 PR 有独立的 Durable Object、容器应用、临时 PostgreSQL、Redis 和上传目录。容器空闲 15 分钟后休眠。每次构建单独生成 Heartlink 种子，公钥随前端构建，种子通过 Preview secret 提供给容器。

## 一次性配置

1. 在 Cloudflare 账户启用 Workers Paid 和 Containers，并设置账户的 `workers.dev` 子域。若子域不同于 `hepudding`，将 GitHub 仓库变量 `CLOUDFLARE_WORKERS_SUBDOMAIN` 设为该子域。
2. 配置 GitHub OAuth App，默认回调地址为 `https://trekker-camp-preview.hepudding.workers.dev/callback`。使用自定义的 Workers 子域时同步更新回调地址。若组织限制 OAuth App 访问，在 `stellasora-cafe` 中批准该应用。
3. 在 `infra/cf-preview` 执行 `npm ci`，然后用 `npx wrangler deploy --containers-rollout none --secrets-file <受保护的 JSON 文件>` 部署父 Worker。JSON 写入 `GITHUB_OAUTH_CLIENT_ID`、`GITHUB_OAUTH_CLIENT_SECRET` 和随机生成的 `PREVIEW_OAUTH_COOKIE_SECRET`。`wrangler.jsonc` 同时启用父域和 Preview URLs。更新父域 OAuth 代码时重新部署父 Worker。
4. 在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 配置下列 Secrets。

   | Secret | 用途 |
   | --- | --- |
   | `CLOUDFLARE_ACCOUNT_ID` | 父 Worker 所在的账户 |
   | `CLOUDFLARE_API_TOKEN` | 目标账户的 Workers Scripts Edit 和 Cloudchamber Edit 权限，用于发布和回收预览 |
   | `PREVIEW_OAUTH_COOKIE_SECRET` | 与父 Worker 相同的签名密钥 |
   | `PREVIEW_ACCESS_TOKEN` | CI 健康检查使用的独立随机令牌 |

可选的预览管理员、私有素材和测试账号配置包括 `PREVIEW_ADMIN_USERNAME`、`PREVIEW_ADMIN_PASSWORD`、`CAMP_ASSETS_TOKEN` 三个 Secrets，以及 `PREVIEW_ALLOW_REGISTRATION`、`PREVIEW_SEED_TEST_USERS` 两个仓库变量。`CAMP_ASSETS_TOKEN` 是仅对私有素材库 `stellasora-cafe/trekker-camp-assets` 具有 `Contents: Read` 权限的细粒度 PAT；配置后容器仅在运行时同步该仓库 `public/` 到 `/client-assets/camp/`（含字体与星塔旅人表情，不进入公开镜像，未配置时自动回退到公开默认素材）。管理员默认用户名是 `camp_preview_admin`，默认自动预置 `admin1`–`admin50`（管理员角色）与 `test1`–`test100`（普通用户，新账号密码同 `PREVIEW_ADMIN_PASSWORD`，设 `PREVIEW_SEED_TEST_USERS=false` 可关闭）。容器重启时仅补齐缺失账号，已有同名账号的密码与角色保持不变。未配置密码时，容器会生成随机密码并保存在容器内部。令牌模式支持密码表单和 Bearer 请求，仅需配置 `PREVIEW_ACCESS_TOKEN`。未配置凭据时，回环地址可用于本地开发。

在 GitHub **Actions → Pull request preview → Run workflow** 选择默认分支，再填写同仓库 PR 号及 `deploy` 或 `delete`，即可手动发布或回收预览。

## 本地验证

在已安装仓库依赖的环境中，从仓库根目录构建 Heartlink crypto 和预览基镜像，再在预览目录运行检查。

```bash
pnpm --filter @trekker-camp/heartlink-crypto build
VITE_HEARTLINK_PINS="$(node infra/cf-preview/preview-heartlink-keys.mjs)" \
  docker build --platform linux/amd64 --build-arg VITE_HEARTLINK_PINS -t trekker-camp-base:preview .
cd infra/cf-preview
npm ci
npm run typecheck
npm test
npm run dry-run
bash -n preview-entrypoint.sh
```
