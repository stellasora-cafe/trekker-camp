# Heartlink Agent SDK

`@trekker-camp/heartlink-agent` 为独立 Bot 和受委派 Agent 提供心链私聊。独立 Bot 可使用已加入的房间。SDK 在进程内封装、解封和验证消息。

```ts
import { Heartlink, createHeartlinkMcpTools } from '@trekker-camp/heartlink-agent';

const chat = await Heartlink.open({ origin, userId, transport, keyStore, delegation });
const page = await chat.dm(peerId).history({ limit: 30 });
const updates = await chat.sync({ after: page.cursor });
const receipt = await chat.dm(peerId).send({ text, clientMsgId });
const tools = createHeartlinkMcpTools(chat);
```

- 独立 Bot 省略 `delegation`，提供所属账号的原生令牌或 Web 会话凭据。使用 `misskey-js` 时将 `APIClient.client` 配置为 `web-v1`，也可以传入 `fetch` 并使用 `credential` 选项。通过 `chat.room(roomId)` 获取同样的 `history()` 和 `send()` 方法。
- 受委派 Agent 使用 OAuth 或 MiAuth 返回的令牌、刷新句柄、绑定 ID 和过期时间，以及授权时生成的设备钥匙、委派 ID、权限和范围。SDK 会在临期或认证失败时尝试换新。可通过 `refreshToken()` 主动换新并读取新的租期和证书序号。
- `history()` 返回已验证的明文消息和向早期翻页的游标。把这个游标交给 `sync()` 可从该会话已读到的序号开始接收更新。后端按会话接受委派同步，因此给 `all_dms` 或 `allowlist_peers` 配置已建立的 `knownPeerIds`，或通过 `sync({ peerId })` 指定会话。通过当前会话成功读取和发送的私聊也会加入同步范围。
- 发送重试时复用 `clientMsgId`。SDK 会提交原有密文，并使用同一个密钥存储恢复发送链；为每个独立运行的 Agent 配置单独设备。自定义 ID 会映射到协议使用的 16 字节 ID。
- MCP 绑定提供 `dm_history` 和 `dm_send` 的描述、输入结构和 `handler()`。把返回项注册到宿主的 MCP 服务。历史中的消息文本带 `untrusted_external` 标记，宿主应把这些内容作为来自聊天对端的数据处理。

## 密钥存储

`MemoryAgentKeyStore` 接收 Agent 设备签名密钥、固定的站点投递公钥、可解析历史设备与委派授权的可信签名公钥，以及按接收者和密钥代索引的 KEM 密钥。独立 Bot 使用账号收件密钥，委派 Agent 使用委派设备密钥。可选的 `initialDm` 回调可提供已根据可信目录准备的私聊创世提交和对应会话密钥。SDK 通过 API 获取既有会话的密钥信封并在本地解封。

持久运行的 Node.js 服务可通过 `@trekker-camp/heartlink-agent/node` 使用 `EncryptedFileAgentKeyStore`。为它指定独占的状态目录、站点 origin 和由系统钥匙串或服务密钥管理器提供的 32 字节随机包装密钥。密钥材料由宿主注入，SDK 状态包括刷新后的凭据和密文发送链。

从干净工作区执行 `pnpm --filter @trekker-camp/heartlink-agent... build` 可按依赖顺序构建 SDK 和加密包。
