# 旅人营地 VPS 部署

`scripts/deploy.sh` 为本站准备 Linux VPS、按 master 最新成功构建部署应用并同步私有素材。支持 **Ubuntu 22.04、24.04、26.04 LTS**，CPU 架构为 **amd64 / arm64**。宿主机使用 Bash、Python 3、Git 和 Docker，Node 与 pnpm 在镜像中安装。

## 首次部署

桌面客户端的前端更新入口为 `/_desktop/frontend/manifest.json`，与普通网页入口分开。正常 `pnpm build` / Docker 镜像构建会生成完整更新包，随应用一起发布，无需额外启动服务。代理和 CDN 应遵循此目录的响应缓存头：清单 `no-store`，哈希 ZIP 长期缓存。前端发布后客户端在启动、重连及运行期间定时检查，后台下载，在下次启动或用户点击“刷新并更新”时切换；原生宿主更新仍通过桌面安装包交付。

在 Cloudflare 中将本站域名的 A / AAAA 记录指向 VPS，可以开启橙云代理；VPS 开放 TCP 80、443。Caddy 使用 Cloudflare DNS 验证自动申请并续期 HTTPS 证书。默认部署目录为 `/opt/trekker-camp`，应用端口只绑定 `127.0.0.1:3000`。

准备细粒度 GitHub PAT，选择主仓库 `stellasora-cafe/trekker-camp` 和素材仓库 `stellasora-cafe/trekker-camp-assets`，授予 **Actions: Read-only** 与 **Contents: Read-only**，供下载构建产物和读取私有素材。镜像保持私有，另准备仅带 **read:packages** 的 classic PAT，并确保其所属账号可读取 `trekker-camp` 和 `trekker-camp-caddy` 包；GHCR 暂不支持细粒度 PAT，见 [GitHub Container registry 认证说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)。

另准备一个仅授权本站域名的 Cloudflare API token，权限为 **Zone → Zone → Read** 和 **Zone → DNS → Edit**，供 Caddy DNS 插件管理验证记录，参见 [插件权限说明](https://github.com/caddy-dns/cloudflare#configuration)。Cloudflare 的 SSL/TLS 加密模式选择 [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/)。DNS 验证可在橙云开启时进行。

master 的服务端构建成功后，在 VPS 执行：

```bash
sudo -i
apt-get update
apt-get install -y ca-certificates curl python3
curl -fsSL "https://raw.githubusercontent.com/stellasora-cafe/trekker-camp/master/scripts/deploy.sh" -o /tmp/camp-deploy.sh
bash /tmp/camp-deploy.sh install --url https://camp.example.com
```

CLI 只接受 `Server deployment artifact` 工作流在 `master` 上成功完成的构建；`camp update` 自动选择最新可下载产物，跳过失败、未完成、其他分支及已过期产物。可用 `--build <Actions运行编号>` 指定某次成功构建，仍需通过相同校验。

安装包来自 Actions artifact `camp-server`，内部只有 `camp-server.tar.gz`。部署包按白名单生成，只含 Compose、配置模板、CLI、备份脚本、代理配置和镜像版本清单；CLI 解包前核对完整文件清单、构建编号、提交号及固定镜像摘要。GitHub 源码 ZIP/TAR、整仓 clone、桌面工程、测试、`AGENTS.md`、本地配置和私有素材都不作为服务器安装包。Web 与 Caddy 使用同次 Actions 构建的私有 GHCR 镜像。

### 现有服务器迁移到组织仓库与构建产物部署

本次服务端版本保留桌面浏览器授权、设备会话、版本兼容检查与前端资源接口。桌面程序可以在服务端发布后单独进行真实连接测试和发布，无需同步发布安装器。

服务端 PR 合入 `master` 后自动构建，不创建服务端标签或 Release；成功产物才会被 CLI 选中。桌面安装器通过[桌面客户端仓库](https://github.com/stellasora-cafe/trekker-camp-desktop/releases)发布。

此前从旧仓库 clone 部署的服务器，先查看 `camp status` 确认现有部署目录，再更新引导脚本及 CLI：

```bash
curl -fsSL "https://raw.githubusercontent.com/stellasora-cafe/trekker-camp/master/scripts/deploy.sh" -o /tmp/camp-deploy.sh
sudo bash /tmp/camp-deploy.sh self-update
sudo camp update
sudo camp status
```

若旧 CLI 尚未保存部署目录，在 `camp update` 后追加 `--dir <现有部署目录>`。CLI 保留数据目录、应用配置、已保存的 PAT、备份和自启设置。新版本迁移、应用及 HTTPS 健康检查全部通过后，旧主仓库源码、`.git`、开发依赖和代理文档移到本次更新备份目录的 `legacy-source/`，可供恢复；运行目录只保留 Compose、配置、Release 和持久化目录。自定义容器绑定挂载继续保留原路径；如挂载了整个旧源码目录，CLI 会保留源码并提示先调整挂载。私有素材通过新组织地址验证并快进同步后，才将原有 HTTPS/SSH `origin` 迁到 `https://github.com/stellasora-cafe/trekker-camp-assets.git`；访问失败时保留原工作副本和远程地址。已保存 PAT 继续复用；若组织转移后权限已失效，需要提供对新组织素材仓有效的只读 PAT，成功读取后才替换已保存凭据。

将示例域名替换为本站域名。CLI 会隐藏输入 GitHub 细粒度 PAT 和 Cloudflare token，也会读取已有的 `GH_TOKEN`、`GITHUB_TOKEN`、`CLOUDFLARE_API_TOKEN`。私有素材访问成功后，GitHub PAT 自动保存到数据目录的 `.config/github-token`，权限为 root `0600`；后续自动读取，无需安装或登录 `gh`。首次安装后通过 `camp` 命令操作。

安装自动完成：

1. 检测 Ubuntu 版本，安装缺少的 Git 等工具；没有 Docker 时通过官方 APT 源安装 Docker Engine、Compose 和 Buildx。版本对应 `jammy` / `noble` / `resolute`，依据 [Docker Ubuntu 安装文档](https://docs.docker.com/engine/install/ubuntu/)。已有可用 Docker 会被复用。
2. 下载精简构建产物到部署目录的 `.releases/`；单独拉取私有素材仓库，部署时只挂载 `public/`。
3. 从仓库随附的 `.config/docker_example.yml` 和 `.config/docker_example.env` 生成配置，填入域名、随机数据库密码和独立的随机管理员初始化密码 `setupPassword`，保留官方模板的其他默认值与注释；生成 Caddy / Cloudflare DNS 配置，将 `compose.vps.yml` 复制为本站的 `compose.yml`。
4. 认证并拉取构建清单固定摘要的应用及包含 Cloudflare 插件的 Caddy 镜像，验证代理配置，启动 PostgreSQL 18 和 Redis，备份数据库与配置，运行 `pnpm run init` 初始化数据库。
5. 挂载素材，以镜像默认的 `node scripts/start.mjs --migrate` 启动应用，等待容器健康检查和本机 HTTPS `/healthz` 检查成功。

首次打开站点时，输入 CLI 显示的 **初始化密码**，再自行设置管理员用户名和登录密码。初始化密码在应用启动前生成并写入数据目录的 `.config/default.yml`，使用 24 字节随机数；空白或错误的密码会被拒绝。尚未完成管理员创建时，安装完成输出、`camp status` 和菜单中的“查看站点状态”会显示该密码；管理员创建完成后只显示完成状态。已有部署的配置和管理员账号保持原样，更新与 CLI 自更新不会补写或更换初始化密码。站点创建后保持配置中的 `url` 不变。

### 与 Misskey 官方 Docker 部署的关系

CLI 沿用 [Misskey 官方 Docker Compose 安装流程](https://misskey-hub.net/en/docs/for-admin/install/guides/docker/)的配置模板、`init` 初始化和镜像默认启动入口；源码在发布 CI 构建，VPS 消费版本化镜像。上传文件、PostgreSQL 与 Redis 继续使用持久化挂载；Web 容器使用 Misskey 的非 root 用户。程序仍按 Misskey 配置处理媒体代理与对象存储。

本站增加的运维步骤包括：Caddy / Cloudflare 自动 HTTPS、私有素材只读挂载、细粒度 PAT 保存、更新前本地备份、R2 定时备份、健康检查和交互管理。Redis 额外启用 AOF 持久化，应用端口只绑定本机，通过 Caddy 对外提供 HTTPS。更新在停止应用、完成备份后独立执行官方 `pnpm run migrate`；这样迁移失败会保留停站状态，耗时迁移也不会占用启动健康检查的等待时间。随后镜像的 `start.mjs --migrate` 再检查待执行迁移、检查服务连接并启动应用。

### 自定义数据目录

首次安装时指定数据盘目录：

```bash
bash /tmp/camp-deploy.sh install --url https://camp.example.com --data-dir /srv/trekker-camp-data
```

`--dir` 管理代码目录，首次默认 `/opt/trekker-camp`；安装或更新成功后，CLI 会记住实际代码目录，后续直接运行 `camp` 或子命令即可使用。记录保存在 `/usr/local/lib/trekker-camp/deployment-dir`，CLI 自更新会保留，显式 `--dir` 优先于记录。旧版 CLI 升级后，先执行一次 `sudo camp status --dir <已有代码目录>` 即可补存记录。

`--data-dir` 管理持久化数据，默认沿用代码目录。自定义数据目录需位于代码目录之外，两个目录不能互相包含。示例中的存储布局为：

| 位置 | 内容 |
| --- | --- |
| `/srv/trekker-camp-data/.config/` | 应用、数据库、Cloudflare 和 Caddy 配置 |
| `/srv/trekker-camp-data/db/`、`redis/`、`files/` | 数据库、Redis 和上传文件 |
| `/srv/trekker-camp-data/private-assets/` | 私有素材工作副本，仅 `public/` 挂载给应用 |
| `/srv/trekker-camp-data/backups/` | 更新前本地备份、`r2/` 凭据与临时快照 |
| `/srv/trekker-camp-data/caddy/data/`、`caddy/config/` | Caddy 证书和运行状态 |
| `/srv/trekker-camp-data/restic-cache/` | Restic 缓存 |
| `/opt/trekker-camp/.config/data-dir` | 保存的数据根目录，仅 root 可读写 |

后续 `camp update`、`camp backup` 和定时任务自动读取该位置，`camp status` 显示实际路径。已有安装继续使用原目录；传入不同的 `--data-dir` 会停止操作，数据位置变更需安排停机迁移。Docker 引擎自身的镜像存储仍由宿主机 Docker 配置管理。

## 服务端自动构建

每次 PR 合并到 `master` 后，`.github/workflows/server-release.yml` 自动构建 linux/amd64 应用与 Caddy 镜像，最后上传 Actions artifact `camp-server`。服务端不需要 tag 或 Release。应用版本为 `0.2.0`，每次部署通过 Actions 构建编号和完整提交号区分。

`camp-server.tar.gz` 仅含部署 CLI、Compose、示例配置和 `RELEASE.json`。镜像在 `compose.release.yml` 中固定到 digest，不依赖可变标签。对应源码可通过清单中的提交号和应用内源码下载获取。构建产物保留 90 天；若所有成功产物均已过期，可在 `master` 上手动运行该工作流重新生成。

VPS 将候选版本保存到 `.releases/`。下载、校验和镜像预检失败时，现有版本记录保持不变；备份成功后，在迁移前原子记录 `.config/server-release`，确保后续启动使用同一版应用。迁移失败保持停站，不自动用旧应用连接已变更的数据库。旧版本目录与备份继续保留。

```bash
sudo camp update                  # 最新可下载的成功构建
sudo camp update --build 12345678 # 指定成功构建的 Actions 运行编号
```

## 更新与日常操作

### 交互式菜单

安装后直接输入 `camp` 打开终端菜单，也可显式运行 `camp tui`。使用 **↑ / ↓ 和回车**，或菜单标注的数字和字母选择操作，**Q / Esc / 0** 退出。整个菜单会话（含子界面、输入提示和命令输出）使用独立终端屏幕，切换页面时清除上一页内容，退出后恢复原来的终端画面。方向键在当前界面更新高亮；Windows Terminal 的 SSH 连接同样适用。菜单包含站点状态、启停和重启、开机自启、实时日志、应用与素材更新、R2 备份与绑定、首次安装和 CLI 自更新。

```bash
camp
camp --dir /srv/trekker-camp
```

菜单按需调用 `sudo`，版本查看和浏览菜单无需 root；凭据仍通过隐藏输入或环境变量提供。未配置的目录默认选中“首次安装”，需要已有站点的操作会灰显。首次安装依次询问代码目录、站点地址和数据目录，默认分别为 `/opt/trekker-camp`、`https://camp.stellasora.cafe` 和当前代码目录；每项均可直接回车采用方括号中的值。地址或路径无效时在当前步骤重新输入，失败后重试沿用本次会话填写的值；输入 `:q` 返回菜单。

路径和地址确定后，CLI 先读取 GitHub 与 Cloudflare 凭据，再安装系统依赖。凭据使用已有环境变量或隐藏输入，不提供占位 token。

选择“切换代码目录”只改变当前菜单操作的站点，已有数据位置继续从该站点的 `.config/data-dir` 读取。

每次执行结束后按回车返回菜单；查看实时日志时用 `Ctrl+C` 结束日志并返回。更新和备份沿用子命令的停站、备份、失败处理和操作锁。非交互环境中直接运行 `camp` 显示帮助，CI 和定时任务继续使用以下子命令。

### 子命令

```bash
sudo camp update
sudo camp status
sudo camp logs
camp version
```

### 启停和开机自启

```bash
sudo camp start                 # 启动应用、数据库、Redis 和 Caddy，检查 HTTPS
sudo camp stop                  # 停止应用、数据库和 Redis，保留 Caddy 显示维护页
sudo camp restart               # 停止后重新启动，检查 HTTPS
sudo camp autostart on          # 开启开机自启，不立即启动已停止的站点
sudo camp autostart off         # 关闭开机自启，不立即停止正在运行的站点
sudo camp autostart             # 查看 Docker 和各服务的开机自启状态
```

菜单快捷键为 **S 启动、T 停止、R 重启、A 开启自启、D 关闭自启**。这些操作不需要 GitHub 或 Cloudflare token，与更新和备份共用操作锁。启动复用本机已有镜像，使用官方 `start.mjs --migrate` 入口检查待执行迁移后启动；已完成部署的镜像通常没有待执行迁移。`camp status` 同时列出已停止的容器和开机自启状态。

新安装默认开启自启。开启时使用 Docker `always` 重启策略，并启用 Docker 服务随系统启动；关闭时使用 `no` 策略，仅改变本站容器。开机自启设置保存到数据目录的 `.config/compose.autostart.yml`，更新、容器重建及配置备份都会保留。旧安装未切换设置时沿用原来的 `unless-stopped` 策略，手动停止的容器会保持停止，状态中会注明。

使用 `always` 时，`camp stop` 停止本次运行，Docker 或 VPS 重启后会再次启动；需要跨重启保持停站时，先执行 `camp autostart off`，再执行 `camp stop`。R2 定时备份的开关独立管理，关闭站点自启不会关闭备份任务；应用和数据库停止期间备份任务将因数据库未运行而报错。

### 更新应用与素材

**从加密版心链升级前请确认数据库备份可恢复。** 心链恢复 Misskey 原版聊天，新消息以明文存储在站点数据库中。迁移会永久丢弃加密私聊、私信请求、托管加密群消息和端到端加密房间，移除相关密钥、加密举报证据和代理授权。普通群聊的成员关系、原版聊天记录和网盘文件保留。回滚迁移只能重建表结构，恢复旧记录需要升级前的备份。新版网页加载时会尝试清理本站旧心链的本地数据库。未再次打开网页的设备、旧版独立金库和站外附件存储不在数据库迁移范围内。

数据库迁移不会清空 Redis。若升级后出现没有对应消息的未读角标，可在设置中选择“将所有心链标记为已读”。

`update` 获取独占锁后立即停止旧应用并进入维护状态，再读取凭据、下载最新成功构建的精简部署包、拉取和验证固定摘要镜像、同步素材、备份数据库及执行迁移。新应用启动自检期间仍不开放页面、API 或实时连接；CLI 更新、旧源码归档和 HTTPS 检查完成后才解除维护状态。素材清单中的新增表情会在应用启动时自动注册。数据库、上传文件、配置和证书持续保存在原有目录 / Docker 卷中。

Node 大版本随新镜像一起升级，构建与运行阶段使用 Dockerfile 中的同一版本，pnpm 按根目录 `package.json` 的 `packageManager` 安装。依赖在镜像内重新安装，宿主机的 Node、pnpm 和旧容器的 `node_modules` 不参与新容器运行。CLI 在维护期间核对新镜像中的 Node / pnpm 版本，并实际加载图像处理、正则匹配和其他核心原生依赖；版本或原生模块加载失败时终止更新并保持维护状态。

素材工作副本有未提交修改、未发布提交、分叉或处于其他分支时，CLI 会停止并保留现场。主代码仓库不再 clone 或 pull；旧源码在新版本健康检查通过后归档到本次备份目录的 `legacy-source/`。更新使用已有配置；旧版 CLI 生成的 Web `command: [pnpm, start]` 覆盖会在备份后移除，恢复镜像默认启动入口。其他自定义设置保留，`compose.vps.yml` 的其他变化由维护者审查后应用到服务器 `compose.yml`。

下载、凭据验证、备份、迁移或健康检查失败时都保持维护状态，不自动重新开放旧实例。维护标记保存于数据目录 `.config/maintenance/updating`，容器或机器重启后仍有效；旧应用容器在更新期间临时禁用自动重启，保存的自启配置保持不变，新容器按该配置恢复策略。`camp start` / `restart` 不会绕过未完成的更新。修复报错后再次执行 `camp update`，成功时由 CLI 清除标记。首次部署在安装 `camp` 命令前失败时，可以使用 `bash /tmp/camp-deploy.sh update` 继续；尚未生成配置时重新执行 `install`。

首次签发证书时，CLI 显示一条等待提示并重试 HTTPS 检查；超时后显示最终连接错误。此时检查域名解析、80 / 443 端口及 `camp logs` 中的 Caddy 日志，修复后运行 `camp start` 重新检查。首次安装尚无 `camp` 命令时，使用 `bash /tmp/camp-deploy.sh logs --dir <代码目录>` 查看日志。脚本不会自动还原数据库迁移。

Caddy 信任 [Cloudflare 官方网段](https://www.cloudflare.com/ips/)传来的 `CF-Connecting-IP`；EdgeOne 免费版通过回源密钥验证来源后读取 `EO-Connecting-IP`。解析后的访客 IP 统一传给应用，用于登录记录和限流。直接连接 VPS 且没有有效回源密钥的请求使用连接来源地址。

接入 EdgeOne 时，先执行 `camp self-update` 和 `camp update`。CLI 会在数据目录 `.config/cloudflare.env` 中自动生成 `CAMP_EDGEONE_ORIGIN_SECRET`，权限为 root `0600`，后续更新保留该值；同时升级旧版自动生成的 Caddy 代理配置。按 `camp status` 显示的数据目录读取该密钥，在 EdgeOne 规则引擎中为本站全部请求设置**修改回源请求头 → 设置**：请求头名 `X-Camp-Origin-Secret`，值为该密钥。使用“设置”覆盖客户端同名头，保留 EdgeOne 默认的 `EO-Connecting-IP`，回源协议使用 HTTPS。不要把密钥放入响应头或提交到仓库。Caddy 会在转发应用前移除密钥头。未配置或密钥错误时，继续使用连接来源地址；Cloudflare 识别保持可用。

轮换时，将 `.config/cloudflare.env` 中的密钥替换为 `openssl rand -hex 32` 生成的新值，同步修改 EdgeOne 回源规则，再执行 `camp update`。自定义 Caddy 配置需保留文件顶部的 `import /etc/caddy/cloudflare-proxies.caddy`，并使用 `import /etc/caddy/camp-site.caddy` 转发本站请求。

WebSocket 由 Caddy 正常转发，CDN 保持 WebSockets 启用。缓存规则沿用应用响应头，为 `/api/*`、`/streaming*` 和登录页面保留动态访问，避免设置整站强制缓存。

### 独立文章升级与链接

迁移 `1797789350676` 把旧版文章的全文、封面和附件放进 `article` 表，保留作者、可见范围和发布时间。原始导语留在分享帖，文章摘要取自正文。原帖 ID、回复、反应、转发和收藏关系保留。旧的 `/notes/<id>` 继续打开讨论，`/articles/read/<id>` 打开文章。旧文章与分享帖沿用相同的 ID，通过路径区分。新文章和分享帖有各自的 ID。

升级前检查站点 `url` 配置，迁移使用这个地址生成站内链接。先备份，停写后按常规流程迁移。在恢复外部流量前核对原文章数与迁移后的文章数、全文长度和附件顺序，抽查原帖链接、原评论、受限文章和 `/notes/<id>#read`。不要为旧文章补发新帖。

新文章发布后仅出现在个人主页的文章栏。作者可以取消分享，也可以在普通发帖框内修改文案、引用其他帖子后再发出。作者通过文章的分享入口首次发出的关联帖由 `article."postId"` 指向。删除该帖或编辑掉文章链接，不会删除文章。编辑文章会为关联帖开启新的讨论，其他人的分享帖不受影响。旧评论保留原地址，访问时显示“原帖已修改”。系统不提供旧版正文。用户导出中，文章记录以 `type: "article"` 区分，`text` 为全文，分享帖单独导出。

### 文章上线后只回退应用

保留数据库和迁移记录。不要在生产执行 `pnpm revert`、`migration:revert` 或手工删列。独立文章、已修改的内容和绑定原文的草稿无法安全降级到单帖结构，`1797789350676` 会在检测到这些数据时拒绝逆向迁移。更早的 `1797404060448` 和 `1797515479547` 逆向迁移还会删除旧版文章字段及草稿版本。恢复上线前的整库备份也会丢失备份后的写入。

**适用范围**　先在隔离副本上验证目标应用与当前数据库兼容。旧版应用无法识别独立文章和评论所属版本，可能把旧评论重新列出，或把编辑草稿发布成另一个帖子。此类旧版仅可在维护状态下供内部排查，不开放用户流量。恢复对外服务须使用识别独立文章、评论版本和草稿版本的兼容构建。若同批还包含其他迁移，逐项确认兼容性。

1. 用 `camp status` 确认部署目录、数据目录和服务状态。记录部署目录的 `.config/server-release` 指向的当前发布目录，以及当前和目标发布目录 `RELEASE.json` 的提交号与 Web 镜像摘要。保留两套发布文件。先完成备份并验证可读，确认目标镜像可用。不要将密钥或备份提交到仓库。
2. 经授权进入维护窗口，沿用 `scripts/deploy.sh` 的独占锁 `/run/lock/trekker-camp-deploy.lock` 和 `begin_update_maintenance` 流程。确认数据目录下 `.config/maintenance/updating` 生效，外部 API 返回 503，停止所有 Web、队列及其他写入者。保持数据库和 Redis 运行，停写后再做一次 `pg_dump -Fc` 并用 `pg_restore -l` 检查。保存下方查询的有序结果用于比对。
3. 只替换应用进程。沿用部署脚本 `compose()` 的项目、网络、配置和挂载，用最后一份临时 Compose 覆盖文件将 `web.image` 固定为目标摘要，`command` 设为 `["node", "scripts/start.mjs"]`，环境变量设为 `MK_ONLY_SERVER=1`、`MK_NO_DAEMONS=1`、`MK_DISABLE_CLUSTERING=1`。用同一组 Compose 参数执行 `up -d --no-deps --no-build --pull never --force-recreate web`。核对运行镜像与命令，保持维护标记，不切换持久发布指针，不执行默认的 `--migrate`。仅从本机检查 `POST /api/meta` 和测试账号的只读接口。
4. 停止临时 Web，复查下方结果。任何差异都要保持停写、保存现场，核对备份和日志。结果相同后，移除临时覆盖，切回已验证的文章版本，先在维护状态下按同样方式检查 `articles/show`（指定 `articleId` 和 `withBody: true`）、`notes/show`、`notes/replies` 和 `notes/drafts/list`（指定 `draftId`），核对全文、关联分享帖、评论可见性、草稿版本与迁移记录。停止诊断进程后释放手工锁，确认 `camp update` 将选中已验证的兼容构建，再由它接管维护标记、启动队列和恢复正常自启。检查 `camp status`、HTTPS 与读写健康。不要在持有手工锁时嵌套调用 CLI。

```sql
SELECT 'article' AS kind, a.id, md5(jsonb_build_array(a.article, a."articleBody", a.text, a."fileIds", a.visibility,
    a.cw, a."postId", a.revision, a."editedAt", a.mentions, a.tags)::text) AS digest
FROM article a
UNION ALL
SELECT 'post', n.id, md5(jsonb_build_array(n.text, n.cw, n."fileIds", n.visibility, n."editedAt", n.revision,
    n."editCount", n."repliesCount", n."replyId", n."replyRevision")::text)
FROM note n WHERE n.revision <> 0 OR n."replyRevision" <> 0
    OR EXISTS (SELECT 1 FROM article a WHERE a."postId" IN (n.id, n."replyId"))
UNION ALL
SELECT 'draft', id, md5(jsonb_build_array(article, text, "articleRevision", "fileIds", visibility, cw)::text)
FROM note_draft WHERE article IS NOT NULL
UNION ALL
SELECT 'migration', id::text, md5(jsonb_build_array("timestamp", name)::text) FROM migrations
ORDER BY 1, 2;
```

**独立文章迁移演练**　2026-12-21 在隔离的 PostgreSQL 18 中，用含有 20 万字正文、MFM 导语、封面、回复和回应的旧文章验证了迁移。首次升级后原帖 ID 和互动保留，分享留有原导语，卡片摘要来自正文。无新写入时回退比对原始字段一致。重新升级并模拟一次编辑后，逆向迁移被拒绝。

**旧版文章演练记录**　2026-12-17 在隔离的 PostgreSQL 18 和 Redis 7 上，通过新版 API 发布一篇文章并将另一篇草稿更新至版本 1，两份正文均超过十万字。停新版后，在原库启动 `263ab47420` 后端，确认旧版能读摘要、会将文章草稿列为普通草稿。停旧版再启动新版，全文和版本读回一致，文章、草稿及迁移记录比对无差异。演练使用本机构建的后端进程，未切换生产镜像或公网流量。

### CLI 自更新

```bash
sudo camp self-update
camp version
```

`self-update` 从最新成功构建产物成套取出 `deploy.sh` 和 `backup.sh`，检查文件清单、构建身份与 Bash 语法后原子切换入口；也可用 `--build <运行编号>` 指定构建。下载或检查失败时保留旧 CLI。该命令需要主仓库 Actions 读取凭据，无需 Docker；运行中的站点保持原状。

CLI 成套安装到 `/usr/local/lib/trekker-camp/<提交号>-<随机后缀>/`，`current` 指向当前版本，`/usr/local/bin/camp` 是命令入口。`camp version` 显示工具提交号；备份模块从同一版本目录加载。成功执行应用 `camp update` 后，也会成套安装该应用提交携带的 CLI。自更新与部署、备份共用操作锁。

尚无 `self-update` 命令的旧安装，可重新下载上面的入口脚本，执行 `bash /tmp/camp-deploy.sh self-update`，随后使用 `camp` 命令。

### GitHub PAT 保存与更换

GitHub 认证依次使用 `GH_TOKEN`、`GITHUB_TOKEN`、数据目录的 `.config/github-token`，都没有时在终端隐藏询问。使用选中主仓库和素材仓库、权限为 **Actions: Read-only** 与 **Contents: Read-only** 的细粒度 PAT（`github_pat_` 开头）。CLI 不读取 `gh` 登录状态。

首次安装或更新成功同步私有素材后，CLI 自动保存本次 PAT。重开终端、服务器重启和 `camp self-update` 后继续使用该文件。PAT 以明文存放在宿主机的独立文件中，仅 root 可读写；与站点配置一起纳入本地配置备份和 R2 加密备份。

更换 PAT 或首次无人值守部署时，可从终端或部署系统注入新值。新值优先于已保存的 PAT，访问素材成功后替换旧文件，认证失败时保留原文件：

```bash
read -r -s -p 'GitHub token: ' GH_TOKEN
printf '\n'
export GH_TOKEN
sudo --preserve-env=GH_TOKEN camp update
unset GH_TOKEN
```

也可由部署系统的 Secret 环境变量提供 `GH_TOKEN`。CLI 通过临时 `GIT_ASKPASS` 向 Git 提供凭据，PAT 不写入仓库 URL、Git 配置、日志或镜像，临时 helper 不含 PAT，运行结束后删除。`status`、`logs`、启停及自启管理不需要 GitHub PAT。

私有镜像认证依次读取 `GHCR_TOKEN`、数据目录 `.config/ghcr-token`，缺失时隐藏询问 classic PAT（`read:packages`）。CLI 获取令牌对应用户名，通过标准输入登录 GHCR；Docker 凭据只保存在临时目录，操作结束即清除。两个镜像均拉取成功后才保存令牌，权限 root `0600`，失败保留旧令牌。无人值守安装/更新需同时保留 `GH_TOKEN,GHCR_TOKEN` 环境变量。

Cloudflare token 在首次安装时从 `CLOUDFLARE_API_TOKEN` 或隐藏输入读取，保存在仅 root 可读写的 `.config/cloudflare.env`，只注入 Caddy 容器，用于证书续期；普通更新沿用该文件。轮换 token 时更新此文件后执行 `camp update`。首次无人值守安装可使用 `sudo --preserve-env=GH_TOKEN,GHCR_TOKEN,CLOUDFLARE_API_TOKEN bash /tmp/camp-deploy.sh install --url https://camp.example.com`。

### 目录和备份

以下为未指定 `--data-dir` 的默认位置；自定义数据盘使用前面的存储布局。

| 位置 | 内容 |
| --- | --- |
| `/opt/trekker-camp/.config/default.yml` | 站点配置与数据库密码，容器 UID/GID 991 可读取 |
| `/opt/trekker-camp/.config/docker.env` | PostgreSQL 初始化凭据，仅 root 可读写 |
| `/opt/trekker-camp/.config/Caddyfile` | HTTPS 反向代理配置 |
| `/opt/trekker-camp/.config/cloudflare.env` | 证书申请 / 续期的 Cloudflare token，仅 root 可读写 |
| `/opt/trekker-camp/.config/ghcr-token` | 私有镜像的 classic PAT（read:packages），仅 root 可读写 |
| `/opt/trekker-camp/.config/github-token` | Actions 构建产物与私有素材的细粒度 PAT，仅 root 可读写 |
| `/opt/trekker-camp/private-assets/public/` | 运行时只读挂载的私有素材 |
| `/opt/trekker-camp/files/` | 上传文件 |
| `/opt/trekker-camp/db/`、`redis/` | 数据库和 Redis 数据 |
| `/opt/trekker-camp.backups/<时间>-<随机后缀>/` | `database.dump`（pg_dump 自定义格式）与 `config.tar.gz` |
| `/opt/trekker-camp.backups/r2/` | R2 绑定凭据、加密密码、最近成功时间和上传失败时保留的快照，仅 root 可访问 |
| Docker 卷 `caddy_data`、`caddy_config`（带 Compose 项目前缀） | Caddy 证书和状态 |

更新前的本地备份放在代码与 Docker 构建上下文之外，仅 root 可访问，更新不会自动清理。每日 R2 备份同时保存上传文件和运行时素材，设置见下节。数据库恢复使用 PostgreSQL 的 `pg_restore`，由维护者确定恢复版本与停机窗口。

需要其他安装位置时，首次安装传入 `--dir /你的目录`，后续自动使用记录的目录，也可显式传入 `--dir`。使用 root / sudo 执行命令；CLI 只管理这套部署，不更改防火墙规则。

## R2 每日自动备份

先在 Cloudflare R2 创建本站专用的**私有 Bucket**，不启用公开访问。创建限定到该 Bucket 的 **Object Read & Write** 凭据，保存 **Access Key ID**、**Secret Access Key** 和控制台提供的 **S3 API Endpoint**。此处使用 R2 S3 凭据，证书续期仍使用前面的 DNS token。创建步骤和 Endpoint 格式见 [Cloudflare R2 文档](https://developers.cloudflare.com/r2/api/tokens/)。

部署完成后运行：

```bash
sudo camp r2-bind
```

使用自定义数据目录时，R2 凭据与快照自动放到该目录的 `backups/r2/`；下面的默认路径示例按 `camp status` 显示的备份目录替换即可。

按提示输入 Endpoint、Bucket、两项凭据及备份加密密码；凭据和密码隐藏输入。CLI 使用固定版本 `restic/restic:0.19.1` 加密并增量备份到 Bucket 的 `trekker-camp/` 前缀，首次绑定立即备份一次，成功后启用 systemd 定时任务。已有备份仓库使用原来的加密密码；重复绑定复用历史快照。[Restic 的 S3 仓库和密码说明](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html)介绍了恢复所需的凭据。

**每天北京时间 04:00（`Asia/Shanghai`）执行**，与 VPS 的系统时区无关；缺少时区数据库时会自动安装 `tzdata`。关机期间错过任务会在开机后补跑；失败后每 15 分钟重试，6 小时内最多启动 3 次。备份和部署共用锁；备份最多等待正在进行的部署 1 小时。

每次采集数据库与文件快照时短暂停止应用，数据库导出完成后恢复服务，再向 R2 上传。应用原本已停止时保持原状态。文件快照通过硬链接保留已删除文件，采集耗时取决于数据库大小和文件数量。`files/`、素材目录和备份目录需位于同一文件系统，默认部署路径满足这一要求；自定义挂载导致硬链接失败时，采集会终止并恢复应用。

快照内容包括：

- PostgreSQL 的 `database.dump`、`.config/` 配置、两份 Compose 文件和代码提交号 `code-revision`。
- 本机 `files/` 上传文件，以及 `private-assets/public/` 中的运行时素材。

Redis 缓存、Caddy 证书卷、素材原稿、Git 元数据和 R2 自身的访问凭据不进入快照。Caddy 可通过备份中的 DNS 配置重新申请证书；若站点另用对象存储保存上传文件，该存储需单独备份。

加密密码存于 `/opt/trekker-camp.backups/r2/password`，S3 凭据存于同目录的 `repository.env`，均仅 root 可读写。**把加密密码及 R2 访问资料另行保存在密码管理器**，供 VPS 丢失后的恢复使用。远端历史快照持续保留，内容自动去重；不要对仓库对象单独设置过期删除规则。上传失败保留本地快照，成功时只移除本次临时快照，之前的失败副本保留供排查。

```bash
sudo camp backup                 # 立即备份，不需要 GitHub token
sudo camp backup-status          # 最近成功时间、下次运行和任务结果
sudo journalctl -u trekker-camp-backup.service -n 100 --no-pager
```

无人值守绑定可从部署系统注入 `R2_ENDPOINT`、`R2_BUCKET`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BACKUP_PASSWORD`，以 root 运行 `camp r2-bind`。定时任务使用已保存的凭据，不需要额外环境变量。

### 提取远端备份

下面以默认部署路径为例，在 root 终端将最新快照提取到独立的空目录，避免覆盖正在运行的站点。VPS 丢失时，先用另存的 R2 资料与密码重建 `repository.env` 和 `password`，权限均设为 `0600`，再提取备份：

```bash
restore_dir=$(mktemp -d /opt/trekker-camp-restore.XXXXXX)
docker run --rm \
  --env-file /opt/trekker-camp.backups/r2/repository.env \
  --env AWS_DEFAULT_REGION=auto \
  --env RESTIC_PASSWORD_FILE=/run/secrets/backup-password \
  --mount type=bind,source=/opt/trekker-camp.backups/r2/password,target=/run/secrets/backup-password,readonly \
  --mount "type=bind,source=$restore_dir,target=/restore" \
  restic/restic:0.19.1 restore latest --target /restore
```

提取内容位于 `$restore_dir/backup/`。恢复时按 `code-revision` 准备对应代码，停站后还原配置、文件和素材，使用 PostgreSQL 18 的 `pg_restore` 恢复数据库，再启动服务；CLI 不自动覆盖现有数据库。

## 验证 CLI

交付检查执行：

```bash
node scripts/check-shipping.mjs
pnpm assets:test
```

CLI 专项可在 Linux / WSL 中单独运行 `bash scripts/check-deploy.sh`。真实加密恢复检查使用 `RESTIC_TEST_IMAGE=restic/restic:0.19.1 python3 scripts/backup.test.py BackupTests.test_real_restic_encrypted_incremental_backup_and_restore -v`，需要可用 Docker daemon。

部署相关文件发生改动时，`node scripts/check-shipping.mjs` 自动调用同一检查入口；Windows 使用默认 WSL 发行版。需在 Linux 环境安装 Bash、Python 3、Git 和 ShellCheck，Compose 检查需要 Docker CLI。Agent 依照 `AGENTS.md` 与交付技能使用实际数据路径，获得生产部署授权后通过 `camp update` 发布。

`.github/workflows/deploy-cli.yml` 支持 PR、`master` 推送和手动触发，在 Ubuntu 22.04、24.04、26.04 容器中实际安装 Docker 官方 APT 软件包。检查覆盖终端菜单键盘操作、安装向导、普通用户提权、日志中断、失败后返回菜单、CLI 成套自更新、下载失败保留旧命令、自定义数据目录、旧安装路径、私有素材同步、Compose，以及备份 / 迁移 / 健康检查失败处理。运行时检查构建应用镜像，验证 Node / pnpm 版本错配、pnpm 调用其他 Node、原生模块加载失败的拒绝行为，并用 Node 24 旧容器验证升级至当前镜像时保留上传文件、预检失败保留旧容器。R2 流程测试覆盖停站恢复、上传失败、凭据保存和北京时间调度，并使用真实 Restic 镜像离线验证加密、增量备份和恢复。另行构建 Caddy 镜像，在禁用网络的容器中验证 Cloudflare DNS 和访客 IP 配置。结果汇总到 `VPS CLI checks`。测试使用临时仓库和隔离容器；实际 R2 连接在 VPS 绑定时验证。



## 更新与停机维护页

首次部署或升级到本版后，Caddy 独立提供维护页。`camp update` 在下载前停止旧应用，维护页覆盖整个更新过程，包括新应用启动自检和部署收尾；仅在更新成功后恢复访问。`camp stop` 停止 web、db、redis，保留 Caddy。直接停止 web 容器、连接失败或上游返回 502/503/504 时也会切换；没有未完成更新标记时，应用恢复后自动返回正常响应。关闭 Caddy、Docker 或 VPS 后，源站入口不可用，显示内容由 CDN 的故障页配置决定。

维护页沿用「营地·晴空」配色。私有素材库的 `public/maintenance/apology-v1.webp` 与 `apology-still-v1.webp` 通过 `compose.maintenance.yml` 只读挂载到 Caddy，仅开放 `/client-assets/camp/maintenance/` 路径。原稿和授权记录不挂载；缺图时页面保留图形占位和刷新按钮。素材需与代码配套发布。

旧版 CLI 生成的标准反代块会替换为 `import /etc/caddy/camp-site.caddy`，原配置保存为 `.config/Caddyfile.before-maintenance`。域名、TLS 和其他设置保留；自定义反代块需先接入该文件，CLI 遇到未识别配置会保留现场并停止更新。

浏览器文档请求在故障时返回不缓存的 **302**，跳转到独立维护页 `/__camp-maintenance/v1.html`。原路径和查询参数保存在 URL fragment，不参与 CDN 缓存键；「再看看营地」返回同源原地址检查恢复情况。直接打开维护页时按钮返回首页。

维护页始终返回 **200**，浏览器缓存 5 分钟、CDN 缓存 1 小时；动图缓存 1 天。页面带 `X-Camp-Page: maintenance`，正常代理响应带 `X-Camp-Page: app`。API、健康检查、流连接等继续返回不缓存的 **503** JSON 与 `Retry-After: 60`。302 也带 `no-store`，避免应用恢复后仍被重定向。

CDN 配置：Cloudflare 为 `/__camp-maintenance/v1.html` 单独设为「符合缓存条件」，遵循源站 TTL（HTML 默认不缓存）；EdgeOne 为该路径设置遵循源站缓存头。两家均让 `/client-assets/camp/maintenance/*` 按源站缓存头缓存。动态页面、API、健康检查继续绕过缓存，不强制缓存 302/503，不替换源站响应体。规则应让维护页的精确路径优先于动态页面绕过规则。

参考：[Cloudflare 默认缓存行为](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)、[EdgeOne 节点缓存机制](https://edgeone.ai/zh/document/54213)。修改页面后可清理该独立地址缓存；日常应用恢复无需清理维护页缓存。此功能不改变 DNS、证书或可信代理配置。
