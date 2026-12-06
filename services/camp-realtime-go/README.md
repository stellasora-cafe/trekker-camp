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
| CAMP_UPSTREAM_ORIGIN | 空 | 启用 Feed 代理，例如 http://web:3000 |
| CAMP_WEBHOOK_WORKERS | 8 | 共享投递线程池的并发数，1–256 |
| CAMP_WEBHOOK_QUEUE | 1024 | 共享待投递队列容量，1–65536 |

### 流订阅

受信任的服务端消费者连接 `GET /streaming`，令牌通过 `Authorization: Bearer <token>` 或查询参数 `i`、`token` 提供。此接口按 Redis 信封的原始 channel 字符串路由。例如：

```json
{"type":"connect","body":{"id":"camp","channel":"broadcast","params":{}}}
```

收到的 JSON 形如 `{"type":"channel","body":{"id":"camp","type":"emojiAdded","body":{}}}`。发送 `{"type":"disconnect","body":{"id":"camp"}}` 取消订阅，应用层 ping 返回 pong。同一连接重复订阅同一频道会替换订阅 ID。params 预留，当前按频道全量转发。每个连接最多 256 个订阅、128 条待发消息。帧及重组消息上限均为 64 KiB。

共享令牌授予原始 Redis 频道访问权限，包括用户私有事件。保留 Misskey 面向浏览器的流入口和用户权限过滤。将本服务的 HTTP 接口限制在可信进程和容器网络内，限流策略与投递目的地由内部调用方提供。

### 限流与异步投递

- `GET /ratelimit/check?key=user-42&limit=10&window=60&cost=1` 消耗令牌。window 单位为秒，cost 默认 1。成功返回 200，余额不足返回 429 和 Retry-After，两个响应均带上限与剩余令牌数。每个进程最多保留 65536 个键。
- `POST /dispatch/webhook` 接收 `{"url":"https://receiver.example/hook","secret":"key","eventId":"42","type":"note","body":{}}`。目标收到 eventId、type、body 的 JSON，签名为精确请求体的 HMAC-SHA256 小写十六进制，放在 X-Misskey-Hook-Signature，另附 X-Misskey-Hook-Secret。
- `POST /dispatch/push` 接收 url、authorization、ttl、payload。调用方为订阅生成 VAPID Authorization、以 aes128gcm 加密消息，并将密文以标准 Base64 编码为 payload。工作线程向推送服务发送解码后的二进制请求体及 TTL（秒）。
- 两个投递接口入队返回 202，队列满返回 429。目标地址在入队和每次建立连接时检查，直接连接验证后的 IP。重定向结束本次投递。网络错误和 5xx 最多尝试三次。队列存于内存，接收方可按 eventId 去重。SIGINT/SIGTERM 停止接收并等待投递，关闭预算为 30 秒。

### Feed 与监控

`GET /feed/@camp.atom` 请求配置上游的 `/@camp.atom`，保留查询串。并发读取同一 URL 共用一次上游请求。缓存预算为 8 MiB，新鲜期为 5 分钟。上游网络错误或 5xx 时，再保留最多 5 分钟的过期响应。`X-Cache` 标示 HIT、MISS 或 STALE。客户端可用 ETag 与 If-None-Match 验证响应。

`GET /healthz` 返回连接、订阅、Redis 状态、限流条目、队列深度、累计投递结果、Feed 缓存、goroutine 数和已分配堆内存（MiB）。Redis 断线时独立重连。进程健康检查在重连期间仍可用。
