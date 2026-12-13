# 本地 SDK 和只读 MCP 工具

如果需要直接收信、按来信回复或启动指定联系人的收发测试，使用 [Windows 服务端 HTTP 接口](WINDOWS-SERVER.md)。下文的 MCP 工具保持只读。

预览包包含 `dist/client.mjs`、同目录的 TypeScript 声明 `client.d.mts` 和 `dist/mcp.cjs`。先启动托盘，再使用这些入口。连接目标固定为本机 IPv4 回环，默认端口 17631。客户端不会自动开启转发、登录客户端或读取连接令牌。

## 不接入任何外部工具，直接查看状态

从解压的 Windows 运行包目录运行这条命令。只返回本机编号、权限、计数和状态，不显示昵称、抖音号和私聊正文。

```powershell
.\runtime\node.exe --input-type=module -e "import {DouShanLumaClient} from './dist/client.mjs'; console.log(await new DouShanLumaClient().health())"
```

也可以在浏览器打开 [脱敏状态](http://127.0.0.1:17631/api/health)。`online` 表示桌面通道就绪，`enabled` 表示允许对外转发。检查 `network.events` 和 `network.api` 了解传输情况。没有会话绑定时 `chats` 为空，处于后台等待的会话可能仍能接收来信。

## 只读 MCP

MCP 服务按需作为子进程启动，使用标准输入和输出。不会监听额外端口。项目不会自动注册 MCP。需要时，在受信任的 MCP 客户端中添加本地 stdio 服务，以下路径仅作示例，请替换成实际解压路径。

| 字段 | 示例值 |
| --- | --- |
| 名称 | `doushanluma` |
| 命令 | `C:\Apps\DouShanLuma\runtime\node.exe` |
| 参数，单独一项 | `C:\Apps\DouShanLuma\dist\mcp.cjs` |
| 可选环境变量 | `DSL_PORT=17631` |

不需要提供 OneBot Token、抖音登录信息或数据目录。若从源码使用，先运行 `pnpm build`，命令改为本地 Node 24 的可执行路径，参数改为源码目录中的 `dist/mcp.cjs`。

| 工具 | 用法 |
| --- | --- |
| `doushan_status` | 检查版本、桌面、连接、转发开关、收发计数和可用会话数。 |
| `doushan_sessions` | 查询会话收信与回复权限。可用 `uid` 只查一个本地数字 ID。 |
| `doushan_activity` | 查询脱敏运行事件。`limit` 为 1 到 60，默认 15。 |
| `doushan_wait` | 使用上一步事件的 `id` 作为 `afterId`，等待后续事件。`timeoutSeconds` 为 1 到 30，默认 10。`truncated` 表示还有更早的变化未包含在结果中。 |

以上工具不能发送、读取私聊正文、修改配置或请求任意网址。`writable` 计数反映当下桌面和名单允许的会话数，自动回复还需启用对应开关并连通机器人。运行记录中的事件 ID、消息 ID、发送任务 ID、联系人数字 ID 各有独立用途，不能互换。实现使用 [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) 和 [stdio 传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。

## 在本机开发应用

将下列示例保存为运行包目录中的 `inspect.mjs`，使用 `.\runtime\node.exe .\inspect.mjs` 运行。首次订阅和后续变化都只收到一个进程内序号，读取最新快照后才能看到具体状态。运行 30 秒后示例退出。

```javascript
import { DouShanLumaClient } from './dist/client.mjs'

const client = new DouShanLumaClient({ port: 17631 })
for await (const revision of client.changes(AbortSignal.timeout(30_000))) {
  const status = await client.health()
  console.log(revision, status.counts, status.network.state)
}
```

`changes()` 使用 `GET /api/changes` 的服务器推送事件。断线后调用者可以重新订阅并读取快照。这个临时序号不作为消息键或断点。控制台内置自动重连和定时刷新后备方式。

### 明确选择访问范围

| 构造选项 `access` | 允许的 SDK 调用 |
| --- | --- |
| `diagnostics`，默认 | `health()`、`activity(limit)`、`changes(signal)` |
| `history` | 上述调用和 `messages(uid, {before, limit})`，限定单个本地用户，最多 50 条。 |
| `reply` | 另可调用 `reply(messageId, uid, text)`，按选中来信安排一次手动回复。 |

这些选项限制 SDK 方法，不能代替操作系统账号隔离。本机控制台面向可信用户。不要把本机端口映射到公网。私聊记录的读取与回复应仅在获授权的应用中启用，MCP 不使用这两种扩展权限。

手动回复需要入站数字 ID、匹配的联系人 ID 和单行正文。回复结果中的任务 ID 和 `pending` 仅表示进入队列。以日志中的 `sent`、`failed` 或 `unknown` 为准。响应中断时先查询原记录，相同来源和内容再次提交只返回原任务。避免在状态不明时绕过队列另行发送。
