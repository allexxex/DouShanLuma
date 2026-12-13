// Local read-only tools only. No generic HTTP tool, no credentials, no
// message content and no configuration or send methods are registered.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DouShanLumaClient } from '../../packages/client-sdk/client.mts';
import { projectVersion } from '../../packages/shared/contracts.ts';

const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
async function result(read: () => Promise<Record<string, unknown>>) {
  try {
    const data = await read();
    return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
  } catch {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: '无法读取本机 DouShanLuma，请检查托盘程序和 DSL_PORT。' }],
    };
  }
}
async function start() {
  const client = new DouShanLumaClient({ port: Number(process.env.DSL_PORT || 17631) });
  const server = new McpServer({ name: 'doushanluma', version: projectVersion });
  server.registerTool(
    'doushan_status',
    {
      title: '检查收发状态',
      description: '显示本机版本、桌面、转发与连接状态、收发计数和会话数量。不会打开客户端。',
      annotations: hints,
      inputSchema: z.strictObject({}),
    },
    () =>
      result(async () => {
        const { chats, ...status } = await client.health();
        return {
          ...status,
          chatCount: chats.length,
          paused: chats.filter((c) => !c.enabled).length,
          writable: chats.filter((c) => c.delivery === 'reply' && c.permitted).length,
        };
      }),
  );
  server.registerTool(
    'doushan_sessions',
    {
      title: '检查会话权限',
      description: '按本地数字 ID 检查已绑定会话的收信、回复、后台切换、名单与错误状态。省略昵称和抖音号。',
      annotations: hints,
      inputSchema: z.strictObject({ uid: z.number().int().positive().optional() }),
    },
    ({ uid }) =>
      result(async () => {
        const { chats } = await client.health();
        return { chats: uid === undefined ? chats : chats.filter((c) => c.uid === uid) };
      }),
  );
  server.registerTool(
    'doushan_activity',
    {
      title: '检查近期运行记录',
      description: '读取最近的事件类型、时间和本地编号。最新事件排在最前。不会返回私聊正文。',
      annotations: hints,
      inputSchema: z.strictObject({ limit: z.number().int().min(1).max(60).default(15) }),
    },
    ({ limit }) => result(async () => ({ events: await client.activity(limit) })),
  );
  server.registerTool(
    'doushan_wait',
    {
      title: '等待新的运行记录',
      description:
        '等待指定运行记录 ID 之后的新事件，最多 30 秒。afterId 使用 doushan_activity 中的事件 id。只返回脱敏事件。',
      annotations: hints,
      inputSchema: z.strictObject({
        afterId: z.number().int().nonnegative(),
        timeoutSeconds: z.number().int().min(1).max(30).default(10),
      }),
    },
    ({ afterId, timeoutSeconds }, ctx) =>
      result(async () => {
        const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
        const signal = AbortSignal.any([ctx.signal, timeout]);
        for await (const _revision of client.changes(signal)) {
          const recent = await client.activity(60);
          const events = recent.filter((e) => e.id > afterId);
          if (events.length)
            return {
              events,
              timedOut: false,
              truncated: recent.length === 60 && recent.at(-1)!.id > afterId + 1,
            };
        }
        if (!timeout.aborted) throw Error('disconnected');
        return { events: [], timedOut: true, truncated: false };
      }),
  );
  await server.connect(new StdioServerTransport());
}

start().catch(() => {
  console.error('DouShanLuma MCP 启动失败，请检查 DSL_PORT 配置。');
  process.exitCode = 1;
});
