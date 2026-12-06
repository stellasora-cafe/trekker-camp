# Heartlink 门限金库

`@trekker-camp/heartlink-vault` 提供三节点 TOPRF 恢复、独立清单头、CF 与 Vercel 双见证，以及主站 Fetch 盲转发器。所有协议消息使用 `@trekker-camp/heartlink-crypto` 的规范 CBOR、混合签名与 X-Wing 通道。主站只持有登录票据签发钥、三个目标地址和客户端所需的公开材料。

## 接入客户端

从包根入口导入 `ThresholdVaultClient`。构造参数包含 HTTPS `origin`、`userId`、`providerId`、`profileId`、从可信发行物取得的三个 `nodeKeys`，以及向主站登录接口请求票据的 `ticket(node, op)`。默认 transport 是同源 Fetch。主站通过 `newTicketClaims` 和 `signVaultTicket` 为每个 hello 签发独立票据。每张票据必须指定 vps、cf 或 vercel 中的一个 nodeId。接收节点逐项核验 origin、账号、节点、用途、有效期和签名，并在账号事务内按当前时间一次性消费 jti。

- `registerPin({ pin, bk, rootBlobHash, management, savePending })` 接受六位 ASCII PIN、随机 32 字节 BK、已暂存根包的 SHA-384 摘要及当前管理签名钥。客户端为三节点分别签署分片承诺、代号、槽与根包摘要、节点专属重置摘要。每个节点只收到自己的秘密分片。注册和轮换都先在 VPS 预约，再在 CF 和 Vercel 预约。三个准备回执齐备后，各节点持久签署激活决定并保留旧槽及原预算；集齐三份决定才允许各节点安装新槽。待激活决定一经签署即须完成。此前撤销 pending 槽会将原 opId 的状态标为 destroyed。
- `savePending(change)` 是必填的持久化回调，必须等本地事务提交后才返回。回调失败会在首次网络请求前终止操作。宿主将公开的 `change.registration` 暂存为不可变槽，把 BK 加密的 `change.localJournal` 保存在可信设备。遇到网络中断，调用 `resumePinChange(bk, change)` 继续原 opId。三节点激活后发布对应槽引用，删除本地日志。原代数由 `rotatePin(expectedActiveGen, options)` 显式传入，改 PIN 使用新的随机多项式。节点丢失数据库并以原固定节点密钥重建后，客户端从另外两个存活节点的认证 status 通道取得 60 秒有效的活动槽证明。空节点核验两个不同节点对同一账号、旧代号、槽摘要、根包摘要、承诺摘要的签名以及用户的新槽管理签名，直接准备下一代。重试会刷新证明。
- `recoverWithPin(pin, registration, preferredOrder?)` 从站点存放的公开槽和 PIN 恢复 BK。任意两份经验证的 DLEQ 响应即可完成，在前选节点故障、限流或证明错误时补选第三个节点。解封后等待两个 confirm 请求结束。确认回包丢失时仍交回已验证的 BK，节点按其已提交的确认或超时策略结算预算。
- `readVerifiedManifestHead()` 返回带认证初始化标志的法定集合头。`publishManifestHead(expected, body, signer, opId, transition)` 在不可变清单页和签名头上传后调用。初始三元组为 `emptyHead`，首个根代和修订均为 1。跨根需要当前管理钥对 `[binding, activeSlotBinding]` 的 `vault-root-transition` 授权。客户端先让三节点持久预约同一变更，再凭三份准备回执逐节点提交；收到全部三个 published 回执才返回。读头要求至少两份响应通过新鲜挑战验签，所有有效响应必须指向同一已完成状态。看到待提交标记或不同头时，读取报错。中断后用相同 expected、body、signer、opId 和 transition 重试，补齐滞后节点后再发下一修订。省略 opId 时客户端从账号、前驱和新头确定性生成。
- `fetchWitnessedFreshness(options)` 验证目录签名、CF 与 Vercel 的同头声明、时间窗和已有固定头的一致性。宿主提供持久固定的 `previous`，按需取得 RFC 9162 证明，并通过 `save(expected, next)` 在本地事务中比较并写入新固定头。首次初始化使用 null，后续读取该持久记录。

在 Web Worker 执行客户端 PIN 操作，以容纳 Argon2id 的 64 MiB 工作内存。

## 路由与存储

主站用 `createVaultBlindProxyHandler({ vps, cf, vercel })` 将本站 `/heartlink-vault/v1/nodes/` 下列出的路径转发到固定源。使用 `application/cbor`。明文路由提示 `x-heartlink-user` 只用于选择用户事务和 Durable Object。节点将它与票据、握手及加密记录认证的账号逐项核对。用户 cookie、Authorization 和连接头在代理处终止。代理在联系上游前按流累计字节数，超过 1 MiB 返回 HTTP 413。外层消息和解密后的业务请求按深度 32、总项数 8192、单容器长度 1024 解码。

hello 请求为 `[operation, signedTicket, clientHello]`，响应为密码包定义的 ServerHello。后续请求为 `[sid, kemCiphertextOrNull, vaultRecord]`。普通操作在一次往返后关闭会话。成功 eval 将会话持久化为只接受 confirm 的状态，双向记录号递增至 1。会话和挑战分别从签发时起有效 60 秒。错误请求的已认证业务操作与会话消费分别暂存，持久提交后才释放加密响应。

SQLite 和 DO 按账号版本暂存异步密码操作，在同步事务内校验版本并一次写入。进程或实例被重建后，版本、会话计数、预算、挑战及收据均从数据库恢复。PostgreSQL 在一条独占连接上锁住用户或见证范围行，提交之前持有行锁。槽、单次会话、票据、评估结果、操作回执、清单头、见证检查点、账户状态和历史声明分行保存。

每代默认 7 次预算，三个诚实节点跨对最多组成 10 次完整猜测。相同 requestId 及请求摘要取回原 DLEQ 响应。成功 confirm 核对当前挑战、节点重置钥摘要及 HMAC，然后复位该节点预算。过期挑战按其到期时刻结算退避，最后一次失败或超时后该代锁定。

## 运行配置

每个节点使用独立部署账户。协议所用公钥组、根签名种子组均以 `toBase64Url(encodeCbor([ed, pq]))` 传入。种子组的两项各为独立随机 32 字节，生成算法是 `generateHybridSignKeyPair(edSeed, dsaSeed)`。

| 配置 | 内容 |
| --- | --- |
| VAULT_CONFIG | 公开配置 JSON，含 origin、providerId、profileId、ticketKey、nodeKeys（vps/cf/vercel）和 authorizedKeys。可将 JSON 分段到 VAULT_CONFIG、VAULT_CONFIG_1、VAULT_CONFIG_2 等连续绑定中，Workers 每段控制在 4 KiB。 |
| authorizedKeys | 按用户、角色（management、full-device）、keyId 索引当前有效公钥。部署者通过可信授权目录维护这些固定值，撤销时同步三域。直接使用引擎时可传入节点独立的 authorizedKey 解析器。 |
| 见证公开配置 | 在 CF、Vercel 的 JSON 中提供 logId、directoryKeyId、directoryKey、setId。启用显式身份重置时提供独立的 resetAuthority 公钥。 |
| VAULT_NODE_SEEDS | 本节点的秘密双签种子。启动时重算本节点公钥并与 nodeKeys 核对。 |
| VAULT_WITNESS_SEEDS | 本云域见证的独立秘密双签种子。客户端发行物固定 CF、Vercel 见证公钥及 setId。 |

**VPS** 使用 Node 24.22 或兼容运行时，从包目录运行 `node built/entries/vps-server.js`。提供独立卷上的 VAULT_DB_PATH，默认监听 127.0.0.1:8788，可通过 VAULT_HOST 和 PORT 选择容器内网。GET /healthz 返回 200。SQLite 使用 WAL、FULL 同步、5 秒 busy timeout。进程收到 SIGINT/SIGTERM 后停止接受新连接，关闭数据库。卷与主站常规备份隔离。

**Cloudflare** 使用 deploy/cloudflare/wrangler.toml.example 中的两个 SQLite-backed DO 绑定及迁移。Worker 在选择 VAULT_USERS 前独立核验 hello 票据，并在用户 DO 内再次验票与消费。用户 DO 在首次成功写入时建表，提交会话后按持久化到期时间设置 alarm。Worker 按用户选择 VAULT_USERS，见证固定使用 KT_WITNESS 的 directory 实例。用户 DO 用 alarm 清理过期握手和会话。定时触发器每五分钟请求见证续签。

**Vercel** 在独立 Postgres 执行 deploy/vercel/schema.sql。将 pg 或 Neon 的连接池与环境变量传给 `createVercelVaultHandler(pool, env)`，在匹配上述路径的 Web Function 中将返回值同时导出为 GET 和 POST。postgres.js 可通过 `postgresJsPool(sql)` 接入。驱动必须支持事务期间保留同一连接。数据库使用默认 READ COMMITTED 隔离与行锁。过期记录随持有同一范围行锁的事务分批清理。deploy/vercel/vercel.json.example 给出五分钟见证续签路径，部署环境需提供相应的定时能力。

**见证提交** 使用 POST witness/submit-sth，输入为 `[[STH, directorySignature], consistencyProof, appendedEvents]`。每个事件为 `[logRow, accountValue, nextIdentityPublicKey, actorSignature, oldMapSiblings]`。目录使用 kt-sth 域对 STH 双签，主体使用 kt-event 域对 `[logId, ...logRow.slice(0, 6)]` 双签。日志行及账户值按设计文档第 9 节编码。见证从空树重放，按不透明账户核验初次登记、连续更新、轮换或显式重置，再逐项重算账户映射根和追加日志根。同一身份代下 inboxGen 和 securityRev 单调递增或持平。收件束、授权根、撤销及普通目录更新须提升 securityRev。唯有 add-full-device 事件可沿用原 securityRev，此时追加第六项 `[signedDeviceCert, oldLeafHashes, insertionIndex, leftRowOrNull, rightRowOrNull]`。oldLeafHashes 是按设备行规范 CBOR 顺序排列的 32 字节旧叶摘要；左右边界行格式为 `[deviceId, certHash, status]`。见证核验当前 IK 签发的 full 设备证书、两个边界和新旧根，确认恰好插入一份新设备且其余权限根未变。单批请求上限 1 MiB。首次续签前应向两端提交有效树头。GET witness/freshness 返回 `[[STH, directorySignature], [statement, witnessSignature]]`。

## 本地验证

从仓库根目录运行 `pnpm --filter @trekker-camp/heartlink-vault build`、`pnpm --filter @trekker-camp/heartlink-vault lint` 和 `pnpm --filter @trekker-camp/heartlink-vault test`。测试通过主站盲代理连接本机 HTTP 侧车、以 SQLite 实现的 DO 测试绑定和保留行锁语义的 Postgres 测试连接池。esbuild 以 browser 平台独立打包 CF 和 Vercel 入口，并检查产物的导入表。
