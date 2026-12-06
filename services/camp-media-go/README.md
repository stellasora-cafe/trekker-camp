# camp-media-go

旅人营地的可选 Go 边缘服务。Go 1.24+，仅使用标准库，构建时设置 `CGO_ENABLED=0`。运行镜像包含 CA 证书和用于视频截帧的 ffmpeg。

## HTTP 接口

| GET 路径 | 行为 |
| --- | --- |
| `/healthz` | 返回服务状态、媒体缓存统计和 Go 内存指标。 |
| `/proxy/{name}?url=<encoded>` | 代理媒体。大视频、音频流式转发。支持下列图片参数。 |
| `/identicon/{seed}` | 按种子生成 128×128 PNG。 |
| `/files/{key...}` | 从只读文件根目录提供文件，支持 Range 和 If-Modified-Since。 |
| `/url?url=<encoded>&lang=zh-CN` | 返回 Misskey URL 预览 JSON。可选的 `lang` 作为 Accept-Language 发送给上游，按语言分别缓存。 |
| `/video-thumbnail?url=<encoded>` | 截取第 1 秒的画面，短视频回退到第 0 秒，返回 JPEG。 |
| `/video-thumbnail/thumbnail.webp?thumbnail=1&url=<encoded>` | Misskey 自动生成的兼容路径，响应类型同为 `image/jpeg`。 |

代理支持 `emoji=1`（128 像素）、`avatar=1`（320 像素）、`thumbnail=1` 或 `preview=1`（512 像素）。图片等比缩小，多种尺寸同时出现时取最小值。`static=1` 提取首帧，可与尺寸参数组合。支持 JPEG、PNG 和 GIF，调整 GIF 尺寸时保留动画。WebP、AVIF 等格式按原始字节返回。解码前检查尺寸，上限为 4000 万像素，动画另有累计帧像素和帧数限制。

三个远程接口共用 HTTP(S) 地址校验、连接时 IP 检查和最多三次重定向限制。相同请求合并执行。URL 预览只接收 2 MiB 以内的 HTML，使用独立的 16 MiB、15 分钟缓存。媒体响应带 CSP、nosniff 和 immutable，缓存命中可使用 ETag。通过 `X-Cache` 查看 HIT、MISS 或流式响应的 BYPASS。视频作业的并发和时限覆盖下载与截帧；缺少 ffmpeg 时返回 503。

## 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| CAMP_MEDIA_LISTEN | `:3090` | 监听地址 |
| CAMP_MEDIA_CACHE_MB | 64 | 共享媒体缓存容量（MiB） |
| CAMP_MEDIA_ENTRY_MAX_MB | 2 | 单个代理响应的缓存上限（MiB） |
| CAMP_MEDIA_MAX_BODY_MB | 32 | 代理和视频作业的字节上限（MiB） |
| CAMP_MEDIA_UPSTREAM_TIMEOUT_SEC | 15 | 上游超时（秒） |
| CAMP_FILES_DIR | 空 | 本地文件根目录，设置后启用 /files。Compose 设置为 /srv/files。 |
| CAMP_VIDEO_CONCURRENCY | 2 | 同时下载或截帧的作业数 |
| CAMP_VIDEO_TIMEOUT_SEC | 15 | 单个视频作业的总时限（秒，含排队） |
| CAMP_FFMPEG_BIN | ffmpeg | ffmpeg 可执行文件路径或命令名 |

## Compose 和 Caddy

在源码工作目录叠加可选服务，`CAMP_DATA_DIR` 指向本站数据目录。

```sh
docker compose -f compose.vps.yml -f compose.maintenance.yml -f compose.media-go.yml up -d --build media-go
```

在已有 Caddy 站点块中按需加入以下路由。使用本地 Drive 存储时才将 `/files/*` 交给 Go 服务。将 Misskey 的 `videoThumbnailGenerator` 设为本站公开地址加 `/video-thumbnail`，客户端即可访问生成的缩略图地址。

```caddyfile
@edge path /proxy/* /identicon/* /files/* /url /video-thumbnail /video-thumbnail/thumbnail.webp
handle @edge {
    reverse_proxy media-go:3090
}

handle {
    reverse_proxy web:3000
}
```

上线静态卸载时，把同一发布版本的 `built/_frontend_vite_/` 和 `packages/backend/assets/` 分别只读挂载到 Caddy 容器的 `/srv/vite` 和 `/srv/static-assets`。将以下两段插在默认 `handle` 前。开发环境的 Vite 请求继续由开发服务器处理。

```caddyfile
handle_path /vite/* {
    root * /srv/vite
    file_server
}
handle_path /static-assets/* {
    root * /srv/static-assets
    file_server
}
```

## 本地验证

```sh
CGO_ENABLED=0 go test -v ./...
CGO_ENABLED=0 go build ./...
```
