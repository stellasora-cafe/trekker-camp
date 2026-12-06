# camp-native-rs

旅人营地的可选 CPU 运算 worker。需要 Rust 1.85 或更新版本。库和二进制只使用 Rust 标准库。

```sh
cargo test --locked --offline
cargo build --release --locked --offline
./target/release/camp-native-rs --bench
```

将 `CAMP_NATIVE_RS_BIN` 指向生成的可执行文件，或用其路径构造后端的 `NativeAccelClient`。客户端首次请求时启动子进程，以请求 ID 匹配回复。超时或子进程退出会结束待处理请求，下次调用会重新启动。关闭服务时调用 `dispose()`。三个异步便捷函数 `htmlToPlainTextFast`、`extractMfmEntitiesFast` 和 `hmacSha256HexFast` 在本地 worker 不可用时使用 JavaScript 实现。直接调用 `request(op, fields)` 失败时返回 `undefined`。

## NDJSON

标准输入每行一个 UTF-8 JSON 请求。标准输出每行一个回复。例如输入 `{"id":1,"op":"ping"}`，输出 `{"id":1,"ok":true,"result":"pong"}`。错误回复包含相同的 `id`、`ok:false` 和 `error` 字符串。无法解析的行使用 `id:null`。请求结束后进程继续读取下一行。

| op | 额外字段 | result |
| --- | --- | --- |
| ping | 无 | `"pong"` |
| html_to_plain_text | html | 去除标签与隐藏内容、解码实体并合并空白的文本 |
| extract_mfm | text | mentions、hashtags、emojis、urls 四个数组，保留标记，按首次出现顺序去重 |
| blurhash | width、height、xComp、yComp、rgbaBase64 | Base83 BlurHash，分量均为 1 到 9 |
| dominant_color | width、height、rgbaBase64 | `#rrggbb` |
| strip_exif | format（jpeg 或 png）、dataBase64 | 清理后文件的标准 Base64 |
| hmac_sha256 | key、data | UTF-8 密钥和消息的 HMAC-SHA256 小写十六进制摘要 |

图像输入为按行排列的 RGBA8。BlurHash 使用 RGB 通道。主色算法按 RGB 各通道的高四位分桶，以饱和度和透明度加权，从得分最高的桶取加权平均色。全透明输入返回黑色。JPEG 和 PNG 直接处理标记或数据块，保留压缩像素。JPEG 的 APP1 至 APP15 和 COM 均会移除，包括存放在 APP2 的 ICC 配置。PNG 保留色彩配置和 APNG 动画块。

从当前目录运行 `docker build -t camp-native-rs .`。可通过 `docker run --rm -i camp-native-rs` 在标准输入传入请求。

## C ABI

动态库导出 `uint32_t camp_native_abi_version(void)` 和 `int32_t camp_native_sha256(const uint8_t *input, size_t len, uint8_t *output)`。调用方提供可读的输入和可写的 32 字节输出。长度为零时输入可为空。成功返回 0，空输出、非零长度的空输入或超出指针偏移范围的长度返回 -1。
