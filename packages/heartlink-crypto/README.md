# Heartlink v1 密码协议包

本包处理规范 CBOR 字节、密钥和密码证明。公开入口是 `@trekker-camp/heartlink-crypto`，运行环境须提供 Web Crypto。测试从 `test/vectors/v1-vectors.json` 读取冻结的互操作向量，二进制用十六进制表示。X-Wing 的三个样本来自[草案第 11 版附录 C](https://www.ietf.org/archive/id/draft-connolly-cfrg-xwing-kem-11.html#appendix-C)。

## WebAssembly 加速

安装 `wasm32-unknown-unknown` Rust 目标后，`pnpm --filter @trekker-camp/heartlink-crypto build` 会在 `built/` 生成加速模块。缺少 Cargo 或该目标时，包和前端仍可构建，运行时使用 JavaScript 和 Web Crypto。`build:wasm` 要求生成 WASM，`test:wasm` 用该模块运行现有协议测试。

Heartlink 的 dedicated worker 启动后异步加载 WASM。其他调用方可 `await initHeartlinkWasm(source)`，其中 `source` 可为受信任的二进制、URL 或字符串，省略时指向包内同目录的二进制。加载期间和加载失败后仍可调用协议函数。PIN 派生优先使用原生 SubtleCrypto，超过 1 MiB 的附件可使用 WASM 流式摘要。Ed25519 验签沿用 Noble 的非 ZIP215 规则。

当前 RustCrypto `ml-kem` 和 `ml-dsa` 依赖尚未经过独立审计。协议向量和互操作测试覆盖字节兼容性，独立密码学审计仍是待验收项。

## v1 互操作约定

- 所有域使用规范 HTTPS origin。列表排序比较规范 CBOR 的无符号字节；`kt-log` 维持追加顺序。包含证明的 index 指最终叶序。计数超过 JavaScript 安全整数范围时用 bigint。
- 创世 epoch 的 parentHash 为 48 个零字节。后续 epoch 使用父提交的 48 字节非零摘要。公开的 `seal(secret, origin, ctx, plaintext)` 每次从系统随机源取 16 字节盐。冻结向量通过包内测试入口指定盐。
- `decodeCbor` 的默认预算为深度 128、总项数 16384、单容器长度 16384。映射的键和值分别计数。调用方可通过 `maxDepth`、`maxItems`、`maxContainerLength` 收紧预算。
- 双签名和公钥组的顺序都是 Ed25519、ML-DSA-65。ML-DSA 采用 FIPS 204 确定性签名模式，context 为空。客户端按历史授权取得签名公钥。
- PIN 是六个 ASCII 数字。Hash-to-group 使用 RFC 9380 的 ristretto255 XMD:SHA-512 映射，DST 为 `trekker-heartlink-v1-PIN-ristretto255_XMD:SHA-512_R255MAP_RO_`。节点索引 1、2、3 分别对应 vps、cf、vercel。标量是 32 字节小端规范编码。注册端保留 OPRF 输出至完成包装，之后清除不再需要的秘密。
- DLEQ 的挑战为 `SHA-512(domainEncode(origin, "toprf-dleq", [context, [G,P,B,Z,rG,rB]]))`，将摘要按小端整数对群阶取模。证明为 [c,s]，s = r − c·k mod ℓ。恢复端从已认证注册记录选定索引与 P，并从待处理请求取得 context。向量使用 [origin,userId,regGen,index,requestId,blindedElement] 作 context。合并时重验两份证明。
- 金库签名角色为 `vault-hello`。clientNonce、serverNonce 各 32 字节，sid 为 16 字节。握手摘要为 H(B([HelloBody,HelloSig,kemCiphertext]))。记录为 [recordNumber,Seal(...)]，ctx 为 [nodeId,sid,direction,recordNumber,operation,userId]，方向取 c2s 或 s2c，两端分别从零计数。同一方向的收发操作依序执行。
- 服务端握手结果中的 `hello` 用于传输，`privateState` 只在所选金库域内临时保存。`suspend()` 移交记录会话的密钥和计数器并关闭当前对象。跨请求恢复时，宿主须在节点私有事务中一次性领取状态、更新计数并写回，过期或关闭时清除。客户端用被选节点预先固定的公钥验签。confirm 的加密明文为 [resetAuthKey,HMAC-SHA256(resetAuthKey,D("vault-confirm",challengeFields))]。节点用已登记的 SHA-384 摘要核对收到的专属密钥，并把验 MAC、有效挑战及预算更新绑定到同一事务。
- 附件流的 streamKind 为 `original` 或 `thumbnail`。每个 frame 是一份 Seal 的 CBOR，清单摘要前置帧字节数的 uint32 大端编码。描述符为 [manifest,fileHash,displayMetadata]，capability 为 [blobId,FK,hashSalt]。解密端的 stage 写临时存储，commit 在清单和整文件摘要通过后发布；abort 丢弃暂存。
- 举证方可独立选择原件和缩略图。材料采用设计文档第 7 节九字段布局，其中 peerVerification 为 null 或 [peerUserId,peerDeviceId,directoryRev,signaturePair]。审核调用者先按案件窗口和历史授权取回可信 OpeningAnchor，包括双方账号、设备和站点公钥、签收和授权摘要、凭据链与 epoch 证明。核对函数使用该锚，不从提交材料选择信任根。PeerDevice 来自独立核验的对端目录。验真回执签发会重新验证正文和文件能力。时间线、撤销、预算和历史授权事务由相应服务负责。
