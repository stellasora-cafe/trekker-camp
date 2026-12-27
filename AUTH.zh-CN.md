# 旅人营地 · 注册验证与密码恢复

注册保留用户名、密码、社区规则和邀请码流程。关闭「使用手机验证码」时，用户通过邮箱验证码注册，验证成功后才创建账号，邮箱直接标记为已验证。开启时支持中国大陆手机号（+86）及短信验证码注册；同时开启「允许邮箱注册」后，用户可以选择手机或邮箱。所有开关保存后即时生效，无需重启服务。

登录必须使用用户名和密码；开启两步验证的账号还需完成 TOTP、备用码或安全密钥验证。短信、邮箱验证码不用于登录，独立的免密码通行密钥登录入口已关闭。手机号注册后，未验证邮箱的旅人会持续看到「绑定并验证邮箱」横幅，可前往「设置 → 邮箱」完成绑定；横幅没有关闭按钮，验证后自动消失。关闭手机验证码后，已有手机号用户的横幅继续显示，开关切换不会因尚未绑定邮箱的账号而受阻。

升级保留已有账号的密码和两步验证，并为已保存完整短信凭据和签名的站点保留手机验证码开启状态；新安装默认关闭。手机验证码开启时，已有账号可在「设置 → 手机号」绑定号码；换绑需要验证新旧手机号，并确认密码及已开启的两步验证。关闭后隐藏手机设置、停用短信发送、换绑和短信找回，已发出的短信验证码也会被拒绝。手机号对其他旅人不可见，本人界面显示脱敏号码。首次管理员初始化及管理员创建账号保留现有入口。

## 客户端会话与第三方 API

网页登录与旅人营地客户端各自使用独立设备会话。密码、人机验证、TOTP、备用码和安全密钥沿用同一登录流程；原生客户端还支持从已登录的浏览器授权。浏览器授权请求十分钟内有效，只能领取一次。设置中的「登录设备」显示设备类型、系统、登录时间和最近活动，可退出指定设备；撤销会话会同步关闭该设备的实时连接。

请求入口按以下协议区分：

| 调用方 | 业务入口 | 请求头 | 实时连接 |
| --- | --- | --- | --- |
| 网页 | `/api/<endpoint>` | `X-Camp-Client: web-v1` | `/streaming?client=web-v1` |
| 旅人营地客户端 | `/api/client/<endpoint>` | `X-Camp-Client: desktop-v1` | `/client-streaming` |
| 第三方应用 | `/api/<endpoint>` | `X-Camp-Client: third-party-v1` | `/streaming?client=third-party-v1` |

客户端使用 `Authorization: Bearer <设备会话>`。第三方继续使用原有 OAuth／MiAuth 权限范围与授权管理，同时须发送第三方协议请求头；OAuth 令牌兑换同样需要该请求头。未声明协议的普通 Misskey 客户端授权请求会被拒绝。匿名公开读取保持开放，请求头本身不授予账号权限。第三方凭证与设备会话分别验证，不能混用入口。

Agent 使用开放平台签发的专用密钥和 `X-Camp-Client: agent-v1` 调用 `/api/agent/v1`。接入流程、账号限额及接口清单见[营地开放平台指南](DEVELOPER-API.zh-CN.md)。

### 尘沙工具箱 NoyaBox

工具箱使用系统浏览器完成 OAuth 授权。用户在营地确认读取和同步权限后，工具箱获取仅限游戏资料的令牌。首次发现新的区服与 UID 组合时，工具箱会询问是否绑定。绑定和重新绑定的资料默认仅自己可见，公开内容由玩家在营地个人资料页逐项设置。

1. 在本机监听 `http://127.0.0.1:<端口>/callback`，从 47631 到 47635 选择一个可用端口。客户端标识及元数据地址为 `https://camp.stellasora.cafe/oauth/noyabox.json`。营地只接受元数据列出的完整回调地址。
2. 在浏览器发起 `GET /oauth/authorize`，带上 `response_type=code`、`client_id`、`redirect_uri`、随机 `state`、PKCE 的 `code_challenge` 和 `code_challenge_method=S256`。工具箱请求的 `scope` 是 `read:game-profiles write:game-profiles`。使用此客户端标识请求其他权限会被拒绝。
3. 校验回调路径、`state` 和 `iss=https://camp.stellasora.cafe`。用户拒绝时结束流程。收到授权码后以表单格式请求 `POST /oauth/token`，提交 `grant_type=authorization_code`、`code`、`code_verifier` 以及原来的 `client_id` 和 `redirect_uri`。公共客户端无需提供客户端密钥。
4. 兑换和后续 API 请求均带 `X-Camp-Client: third-party-v1`。已授权请求另带 `Authorization: Bearer <access_token>`。撤销令牌后，工具箱停止同步并提示重新连接。撤权不会删除云端档案。

#### 游戏资料接口

以下路径均使用 `POST /api/game-profiles/<操作>`，请求体为 JSON。账号以令牌对应的营地用户为准。同一区服可绑定多个 UID，同一 UID 也可由不同营地用户独立同步。客户端应按营地用户、绑定 ID 和版本分别保存待上传的数据。

| 操作 | 调用条件 | 请求与结果 |
| --- | --- | --- |
| `list` | 读取权限 | 发送 `{}`，返回 `ownerId`、`username` 和 `profiles`，包含已解绑的档案 |
| `bind` | 读取及写入权限 | 发送 `region` 和字符串 `uid`，返回绑定摘要，含 `id`、`revision` 和 `active` |
| `sync` | 读取及写入权限 | 发送 `id`、`revision` 与本次观测的数据，返回合并后的完整快照。只发送前两项即可恢复数据 |
| `unbind` | 写入权限 | 发送 `id` 和 `revision`，隐藏资料并永久保留历史，直到本人另行删除 |
| `show` | 允许匿名访问 | 发送 `userId`，可选 `cardId`。服务端按访客身份过滤。设置 `summary: true` 可略去抽卡和好感度明细及排行 |
| `update` | 仅营地本人会话 | 发送 `id`、`revision` 以及 `visibility` 或 `primary: true`，设置分项可见范围或主资料卡 |
| `delete` | 仅营地本人会话 | 发送已解绑档案的 `id` 和最新 `revision`，永久删除该用户的这份云端档案 |

区服代码为 `cn`、`bili`、`jp`、`tw`、`intl`、`kr`。解绑或重新绑定后 `revision` 会变化。若收到 HTTP 409 和 `STALE_GAME_PROFILE`，停止该版本的上传并刷新列表，切勿将旧队列改为新版本重放。

- `profile` 搭配 `profileAt`，`affinity` 搭配 `affinityAt`。时间均为 Unix 毫秒。资料按字段合并，缺少的字段保持原值。好感度只接收包含所有已知旅人 ID 的较新快照，避免游戏加载时丢失旅人。
- `history` 每批含 `category`、`gid`、Unix 秒 `time` 和 `ids`。同一类别、卡池和时间的抽卡按物品及其出现次数识别，顺序不同也能去重。相同批次保留任一来源观测到的最大份数。单次请求体上限 1 MiB，分批时应将相同批次放在同一请求中。
- 可见范围为 `private`、`followers` 和 `public`。整张卡的 `card` 与各字段同时生效。分享前以匿名身份调用 `show` 并指定 `audience: "public"`，只使用返回的可见内容。指定 `audience` 只能收窄权限。

协议字段与限制见[游戏资料结构](packages/backend/src/core/game-profiles/schema.ts)，授权、恢复、解绑和访客过滤的可运行示例见[端到端测试](packages/backend/test/e2e/game-profiles.ts)。

### 桌面版本握手

客户端首次启动和检查前端更新时，请求 `GET /_desktop/frontend/manifest.json`，并发送：

```http
X-Camp-Desktop-Version: 0.1.0
X-Camp-Host-Api: 2
```

版本号是安装的桌面宿主版本；`X-Camp-Host-Api` 是该宿主支持的前端协议版本。当前服务端要求宿主版本至少为 `0.1.0`、协议恰为 `2`。这些要求由 `packages/backend/src/server/desktop-compatibility.ts` 统一维护。兼容响应包含原有 `revision`、`sha256`、`size`、`archive` 字段，以及 `minimumVersion`、`hostApi`、`serverVersion`。清单不缓存；归档仍按哈希下载。前端尚未发布或归档声明的协议与当前服务端不一致时返回 HTTP 503，客户端保留重试入口。

所有 `/api/client/<endpoint>` 请求在 `X-Camp-Client: desktop-v1` 之外也必须携带上述两个版本请求头。实时连接 `/client-streaming` 支持相同请求头；标准 WebSocket API 通过查询参数发送版本，例如 `/client-streaming?client=desktop-v1&desktopVersion=0.1.0&hostApi=2`。请求头优先，显式的不兼容请求头不会被查询参数覆盖。

缺少版本信息、宿主版本过低或协议不兼容时，握手及桌面业务接口返回 HTTP 426；WebSocket 在升级连接前返回相同的 JSON 响应：

```json
{
  "error": {
    "code": "CLIENT_UPDATE_REQUIRED",
    "message": "A desktop client update is required."
  },
  "minimumVersion": "0.1.0",
  "hostApi": 2,
  "serverVersion": "0.2.0"
}
```

错误对象还包含标准 `id`、`kind` 字段。客户端收到该响应后进入包体更新流程；普通前端热更新无法替代宿主升级。业务认证与版本校验独立执行，版本声明不授予账号权限。网页、PWA 及第三方应用继续使用各自入口，无需发送桌面版本字段。

两端持续维持实时连接，断线后自动重连、恢复订阅并补取数据，无需整页刷新。素材目录中的公开资源变更触发 `clientResourcesUpdated`，客户端通过 `client-resources` 查询资源版本，原位更新资源缓存。

## 后台配置

### Cap 人机验证

在「控制面板 → 安全 → Bot防御」选择 **Cap**，完成预览中的验证后保存。原有验证码选项继续保留，切换时只启用选中的方案。

Cap Core 在本站后端生成和验证挑战，控件、WebAssembly 与解压脚本随本站构建发布，无需额外服务或填写密钥。签名密钥由服务端生成并保存在 Redis，所有进程共享；清空 Redis 后，进行中的挑战和验证令牌失效，用户重新验证即可。挑战兑换与表单提交分别执行原子单次消费，令牌到期自动清除，Redis 不可用时拒绝验证。

Cap 沿用现有保护入口：注册验证码发送、短信验证码发送，以及未开启两步验证账号的密码登录。后台保存也会消费预览令牌。登录失败或验证码发送失败后，需要重新完成人机验证。

### 邮箱与短信

在「控制面板 → 邮件服务器」开启邮件服务并配置 SMTP，可保存配置后发送测试邮件。邮箱注册始终要求完成验证码验证。页面提供两个独立开关：

- 「仅允许 QQ 邮箱和 Gmail 注册」仅接受 `@qq.com` 与 `@gmail.com`，其他邮箱会提示使用这两种邮箱。
- 「QQ 邮箱仅允许数字邮箱注册」要求 QQ 邮箱使用 `QQ号码@qq.com`，Gmail 保持可用。单独开启时也只限制 QQ 邮箱的账号部分。

限制同时在发送注册验证码和创建账号前检查，保存后即时生效；已有账号绑定邮箱和找回密码沿用原有规则。

在「控制面板 → 短信验证码」开启「使用手机验证码」，按需打开「同时允许邮箱注册」，并填写：

- 阿里云号码认证服务的 AccessKey ID、AccessKey Secret，权限限于 `dypns:SendSmsVerifyCode` 和 `dypns:CheckSmsVerifyCode`。
- 号码认证控制台提供的赠送签名和配套模板 CODE，模板变量使用 `code`、`min`。
- 认证方案前缀，默认 `camp`。程序使用 `-su`、`-old`、`-new`、`-pw`、`-test` 后缀区分注册、旧手机、新手机验证、密码重置和后台测试；发送与核验使用相同方案及 OutId。

「发送测试短信」先保存当前配置，再向输入的手机号发送注册模板短信。测试同样计入发送限额，测试验证码只用于检查短信送达。

后台分别配置五种短信模板，默认使用阿里云赠送模板：

| 场景 | 默认模板 CODE |
| --- | --- |
| 注册 | `100001` |
| 换绑时向新手机号发码 | `100002` |
| 通过手机号重置密码 | `100003` |
| 尚未绑定手机号的账号首次绑定 | `100004` |
| 换绑时验证当前已绑定手机号 | `100005` |

已有登录／注册模板配置会保留，其余模板使用上述默认值，管理员可分别修改。模板由后端按用途及账号当前绑定状态选择。

登录窗口的「忘记密码」自动带入当前用户名。账号有已验证邮箱且站点启用邮件时，优先显示邮箱验证码找回；手机验证码开启时，前端在 15 秒后显示手机找回选项，等待期间没有提示或倒计时；没有已验证邮箱时直接显示短信找回。关闭手机验证码后仅显示邮箱找回，不启动短信等待计时；没有可用邮箱时提示联系管理员。直接打开找回页面时先输入用户名。后端只返回是否优先使用邮箱，发送短信无需恢复会话或等待。重置密码保留两步验证设置，完成后需使用新密码登录。邮箱解绑、撤销验证或手机号换绑后，对应旧验证码失效。已有邮件重置链接继续可用。

Secret 仅写入后台配置，读取接口只返回是否已设置；输入框留空时保留现有密钥。手机号注册在短信配置完整后可用。邮箱恢复验证码使用「邮件服务器」中的 SMTP 设置，仅发送至与用户名匹配、已验证且归属唯一的邮箱。邮箱验证码、邮箱绑定、密码重置链接和登录提醒支持简体中文、繁体中文和日语，缺少译文时使用简体中文。旧的邮箱注册完成链接停止创建账号。

阿里云接口：[SendSmsVerifyCode](https://help.aliyun.com/zh/pnvs/developer-reference/api-dypnsapi-2017-05-25-sendsmsverifycode)、[CheckSmsVerifyCode](https://help.aliyun.com/zh/pnvs/developer-reference/api-dypnsapi-2017-05-25-checksmsverifycode)。验证码由阿里云生成，核验必须返回 `Model.VerifyResult = PASS`。请求使用 HTTPS 与 [RPC 签名](https://help.aliyun.com/en/cmn/developer-reference/signature-mechanism)，发送不自动重试。

## 防护与限额

发送短信验证码或邮箱注册验证码前，会校验「安全 → 机器人防护」当前启用的 CAPTCHA。支持 hCaptcha、mCaptcha、reCAPTCHA、Turnstile 和测试 CAPTCHA；关闭 CAPTCHA 时沿用站点配置。管理员测试短信要求管理员本人凭据，并执行发送限流。

邮箱绑定、邮件找回密码和通知邮件使用 SMTP，无需新增的 CAPTCHA，也不占用短信额度。邮箱恢复验证码有效期固定为 5 分钟、最多核验 5 次，独立于短信配置。邮箱绑定和旧版邮件找回接口保持原有频控。

邮箱注册验证码有效期为 5 分钟、最多核验 5 次，同一邮箱 60 秒内最多发送一次、每小时 5 次、每天 10 次，同一 IP 每小时 20 次、每天 100 次。这些参数使用固定默认值，无需配置短信服务；邮箱注册不占用全站短信日额度。发送失败时不会生成可用于注册的验证码。

短信验证码默认有效期为 5 分钟、最多核验 5 次。以下短信限额在 Redis 中跨服务进程、跨用途累计，开发环境也执行限制：

| 范围 | 默认上限 |
| --- | --- |
| 同一手机号 | 60 秒间隔、每小时 5 次、每天 10 次 |
| 同一 IP | 每小时 20 次、每天 100 次 |
| 同一已登录账号 | 每小时 10 次、每天 20 次 |
| 全站全部 IP、账号和用途 | 每个北京时间自然日 100 条 |

后台可调整这些数值、验证码有效期和最多尝试次数。号码、IP 和账号的小时及每日额度从首次请求开始计时；全站额度在北京时间每天 00:00 重置。全站额度在调用阿里云发送接口前由 Redis 原子预占，多进程、多 IP 并发也不会超额，发送失败仍占用额度。无发送对象或未通过验证码用途、人机验证的请求不会占用全站短信额度。正确配置反向代理的客户端 IP 转发，使 IP 限额按真实访问者生效。

触发本地发送限制时，接口返回 `info.retryAfter`（秒）、`info.resetMs` 和 `Retry-After` 响应头，取所有已耗尽额度中最晚的恢复时间。页面显示剩余等待时间并同步倒计时；修改手机号后重新检查新号码的限制。短信服务商未提供恢复时间的限制使用「操作频繁，请稍后重试」提示。

验证码与用途、接收地址和账号绑定，重新发送会使同用途的旧挑战失效。验证与消费采用 Redis 原子操作，完成后不可重放。手机号数据库唯一索引阻止并发重复绑定；邮箱绑定按大小写归一化检查唯一归属。

## 验证

后端 `test/unit/phone-auth.ts` 使用隔离 Redis 和模拟阿里云响应测试 CAPTCHA、发送参数、核验结果、限流及重放，覆盖全站并发额度与北京时间零点重置。`test/e2e/phone-auth.ts`、`test/e2e/registration-options.ts` 和 `test/e2e/2fa.ts` 通过真实 API 和测试数据库覆盖注册、热切换、邮箱限制、验证前不创建账号、密码登录、恢复、2FA、换绑及配置权限。前端 `test/unit/verification-code.test.ts` 覆盖注册方式切换、邮箱限制、绑定横幅、已验证邮箱优先、短信关闭后的邮箱找回、发送倒计时和表单状态变化。

收发联调可使用 `test/misc/fake-aliyun.py` 和 Mailpit。假的阿里云服务通过 HTTPS 接收并校验 RPC 签名，实际生成六位验证码并核验 `CheckSmsVerifyCode`；测试收件箱在 8080 端口，发送失败模拟入口为 `POST /fail-next-send`。在隔离 Docker 网络中将 `dypnsapi.aliyuncs.com` 指向该服务，为其签发测试证书，并通过 `NODE_EXTRA_CA_CERTS` 让测试应用信任该 CA；将 SMTP 配置指向 Mailpit 的 1025 端口。测试收件箱仅绑定本机，测试凭据固定为 `test-pnvs-id` / `test-pnvs-secret`。生产服务地址、TLS 校验及验证码逻辑沿用正式实现。

上线前需配置本站阿里云凭据、签名、模板和 SMTP，并用团队测试手机号与邮箱检查实际送达。生产更新按 `DEPLOY.zh-CN.md` 使用 `camp update` 执行备份、迁移和健康检查。
