# 旅人营地实时与异步服务

独立 Go 1.24+ 进程，使用标准库。默认监听 `127.0.0.1:8080`。从本目录运行：

```sh
CGO_ENABLED=0 go test -v ./...
CGO_ENABLED=0 go build ./...
CGO_ENABLED=0 go run ./cmd/camp-realtime-go
```

在仓库根目录可选启动 Compose 服务：

```sh
docker compose -f compose.vps.yml -f compose.realtime-go.yml up -d --build realtime-go
curl http://127.0.0.1:3104/healthz
```

### 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| CAMP_LISTEN_ADDR | 127.0.0.1:8080 | HTTP 地址。Compose 容器内使用 :8080 |
| CAMP_STREAM_SHARED_SECRET | 空 | 受信任流订阅者的共享令牌 |
| CAMP_REDIS_ADDR | 空 | 启用 RESP2 桥接，例如 redis:6379 |
| CAMP_REDIS_CHANNEL | 空 | 启用桥接时必填，使用 Misskey 的 config.host（含配置中的端口） |
| CAMP_REDIS_PASSWORD | 空 | Redis AUTH 密码 |
| CAMP_REDIS_DB | 0 | 后端限流使用的 Redis DB，与 Node `redis.db` 一致。Redis Pub/Sub 跨 DB |
| CAMP_UPSTREAM_ORIGIN | 空 | Feed 上游，例如 http://web:3000。配置内部密钥后也可用于推导鉴权 URL |
| CAMP_AUTH_URL | 空 | Node 的内部鉴权 URL。缺省时使用 `CAMP_UPSTREAM_ORIGIN` 的 `/_internal/realtime-auth` |
| CAMP_INTERNAL_AUTH_SECRET | 空 | Go 和 Node 的内部调用密钥，需配置相同的值 |
| CAMP_ALLOW_GUEST_STREAM | 0 | 设为 1 时，即使鉴权服务不可用，访客也能接收公开广播 |
| CAMP_REALTIME_GO_URL | 空 | Node 侧的 Go 服务地址。配置后启用后端限流委托 |
| CAMP_WEBHOOK_WORKERS | 8 | 共享投递线程池的并发数，1–256 |
| CAMP_WEBHOOK_QUEUE | 1024 | 共享待投递队列容量，1–65536 |

### 网页与桌面客户端

网页用 `GET /streaming` 或 `GET /client-ws`，桌面用 `GET /client-streaming`。令牌使用 `Authorization: Bearer <token>` 或查询参数 `i`，协议使用 `X-Camp-Client` 或查询参数 `client`。Go 支持 `web-v1` 和 `desktop-v1`。桌面连接沿用 Node 的版本和宿主 API 检查。

Node 验证凭据、用户及会话的当前状态，并返回本地时间线权限。Go 以内存 SHA-256 键合并同凭据的并发验证，成功结果缓存 30 秒。会话撤销会清除相关缓存，向匹配的连接发送 `clientSessionRevoked`，随后以 4001 关闭。与 Node 一样，正确协议下格式合法但未找到记录的 `cs_` 令牌也按已撤销处理。其他无效凭据返回 401，停权或删除的账号返回 403。账号状态变化、影响访问的配置变化或 Redis 订阅中断会关闭受影响连接，客户端可重新鉴权。

| 客户端流 | Go 的配送范围 |
| --- | --- |
| 广播 | 每条 Redis `broadcast` 自动发送给所有客户端。JSON 和完整 WebSocket 文本帧只编码一次 |
| `localTimeline` | 需要 Node 授予 `ltlAvailable`。读取 `localTimeline` 和现行 Misskey `notesStream`，筛选公开的本站笔记及其公开的本地引用，应用访客可见性、屏蔽关系和订阅选项。静音在鉴权时读取 |
| `main` | 需要登录。只订阅当前用户的 `mainStream:<userId>`，配送关注、账号更新、公告及已读状态等允许的事件 |
| 其他频道和消息 | 聊天、Heartlink、管理、角色、列表、动态笔记订阅，以及需要重新打包的通知、提及和个性化笔记由 Node 提供。Go 拒绝显式原始频道和 `globalTimeline` |

合法订阅使用 `{"type":"channel","body":{"id":"…","type":"…","body":{…}}}` 传送。客户端收到独立队列中的消息，队列满时只会关闭该连接。Go 的客户端出站帧上限是 1 MiB，入站消息上限是 64 KiB。

现有完整客户端继续使用 Node 的流入口。反向代理可把只需要上表 Go 事件的客户端定向到 Go 的流入口，并保留客户端原始 Host 用于 Origin 校验。内部鉴权和限流使用私有 HTTP 路由。支持的 Redis 配置使用相同的发布频道和限流数据源。

### 受信任的原始流订阅

受信任的服务端消费者连接 `GET /streaming`，令牌通过 `Authorization: Bearer <token>` 或查询参数 `i`、`token` 提供。此接口按 Redis 信封的原始 channel 字符串路由。例如：

```json
{"type":"connect","body":{"id":"camp","channel":"broadcast","params":{}}}
```

收到的 JSON 形如 `{"type":"channel","body":{"id":"camp","type":"emojiAdded","body":{}}}`。发送 `{"type":"disconnect","body":{"id":"camp"}}` 取消订阅，应用层 ping 返回 pong。同一连接重复订阅同一频道会替换订阅 ID。params 预留，当前按频道全量转发。每个连接最多 256 个订阅、128 条待发消息。帧及重组消息上限均为 64 KiB。

共享令牌授予原始 Redis 频道访问权限，包括用户私有事件。该模式须配置非空的 `CAMP_STREAM_SHARED_SECRET`，并将令牌和连接限制在可信服务内。

### 限流与异步投递

- `GET /ratelimit/check?key=user-42&limit=10&window=60&cost=1` 消耗令牌。window 单位为秒，cost 默认 1。成功返回 200，余额不足返回 429 和 Retry-After，两个响应均带上限与剩余令牌数。每个进程最多保留 65536 个键。
- Node 配置 `CAMP_REALTIME_GO_URL` 后用毫秒窗口向同一路径委托限流。Go 在与原 Node 限流器相同的 Redis 有序集合内计数，因此切换与回退共用配额。Node 等待最多 50 ms，网络异常、无效响应或 Go 不可用时使用原 Redis 限流器。设定内部密钥后，限流和投递必须携带 `X-Camp-Internal-Secret`；仅开放免鉴权访客流时，这些接口关闭。
- `POST /dispatch/webhook` 接收 `{"url":"https://receiver.example/hook","secret":"key","eventId":"42","type":"note","body":{}}`。目标收到 eventId、type、body 的 JSON，签名为精确请求体的 HMAC-SHA256 小写十六进制，放在 X-Misskey-Hook-Signature，另附 X-Misskey-Hook-Secret。
- `POST /dispatch/push` 接收 url、authorization、ttl、payload。调用方为订阅生成 VAPID Authorization、以 aes128gcm 加密消息，并将密文以标准 Base64 编码为 payload。工作线程向推送服务发送解码后的二进制请求体及 TTL（秒）。
- 两个投递接口入队返回 202，队列满返回 429。目标地址在入队和每次建立连接时检查，直接连接验证后的 IP。重定向结束本次投递。网络错误和 5xx 最多尝试三次。队列存于内存，接收方可按 eventId 去重。SIGINT/SIGTERM 停止接收并等待投递，关闭预算为 30 秒。

### Feed 与监控

`GET /feed/@camp.atom` 请求配置上游的 `/@camp.atom`，保留查询串。并发读取同一 URL 共用一次上游请求。缓存预算为 8 MiB，新鲜期为 5 分钟。上游网络错误或 5xx 时，再保留最多 5 分钟的过期响应。`X-Cache` 标示 HIT、MISS 或 STALE。客户端可用 ETag 与 If-None-Match 验证响应。

`GET /healthz` 返回连接、订阅、Redis 状态、进程内限流条目、队列深度、累计投递结果、Feed 缓存、goroutine 数和已分配堆内存（MiB）。Redis 断线时独立重连。进程健康检查在重连期间仍可用。

### 实时广播基准

从仓库根目录执行。Node 和 Go 可以订阅同一 Docker Redis 频道，或各自使用配置中的 `config.host`。脚本交替测试两端，输出每轮延迟分位数和样本数。可选的 `BENCH_NODE_PID`、`BENCH_GO_PID` 用于采样进程 RSS。

```sh
BENCH_NODE_WS='ws://127.0.0.1:61823/streaming?client=web-v1' \
BENCH_NODE_CHANNEL='127.0.0.1:61823' \
BENCH_GO_WS='ws://127.0.0.1:61824/client-ws?client=web-v1' \
BENCH_GO_CHANNEL='127.0.0.1:61823' \
BENCH_GO_HEALTH='http://127.0.0.1:61824/healthz' \
BENCH_REDIS='redis://127.0.0.1:6379/9' \
node services/camp-realtime-go/bench/fanout.mjs
```
