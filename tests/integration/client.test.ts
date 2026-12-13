import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { BridgeError, DouShanLumaClient } from '../../packages/client-sdk/client.mts';

async function listen(t: test.TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

test('客户端 SDK 默认仅诊断，拒绝自定义主机、非法端口和未授权的读写', async () => {
  assert.throws(() => new DouShanLumaClient({ port: 0 }), /invalid_options/);
  assert.throws(() => new DouShanLumaClient({ host: 'example.invalid' } as never), /invalid_options/);
  const client = new DouShanLumaClient();
  await assert.rejects(client.messages(1), /history_disabled/);
  await assert.rejects(client.reply(1, 1, '测试'), /reply_disabled/);
  await assert.rejects(client.activity(70), /invalid_limit/);
  const writer = new DouShanLumaClient({ access: 'reply' });
  await assert.rejects(writer.messages(0), /invalid_query/);
  await assert.rejects(writer.messages(1, { limit: 80 }), /invalid_query/);
  await assert.rejects(writer.reply(1, 1, '两\n行'), /invalid_reply/);
  await assert.rejects(writer.reply(-1, 1, '错误来源'), /invalid_reply/);
  for (const invalid of ['一\u2028二', '一\u2029二', '\ud83d', '🙂'.repeat(2048) + 'X'])
    await assert.rejects(writer.reply(1, 1, invalid), /invalid_reply/);
});

test('客户端 SDK 丢弃未知字段和敏感返回值，拒绝读取其他会话的结果', async (t) => {
  const port = await listen(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const row = {
      id: 1,
      uid: 9,
      time: 42,
      name: '秘密昵称',
      text: '秘密正文',
      flow: 'filtered',
      reply: null,
      state: null,
      reason: null,
      origin: null,
      sent: null,
      canReply: false,
    };
    if (req.url?.startsWith('/api/messages?')) {
      res.end(JSON.stringify([row]));
      return;
    }
    if (req.url === '/api/activity') {
      res.end(JSON.stringify([{ ...row, event: 'incoming', ref: 1 }]));
      return;
    }
    if (req.url === '/api/health') {
      res.end(
        JSON.stringify({
          version: '0.2.0',
          online: true,
          enabled: true,
          mode: 'reverse',
          accountMismatch: false,
          network: {
            state: 'connected',
            detail: '',
            events: true,
            api: true,
            url: '秘密网址',
            token: '秘密令牌',
          },
          agent: {
            state: 'ready',
            detail: '',
            version: '1.1.36.0',
            canSend: true,
            restoreMinimized: false,
            account: '秘密别名',
          },
          counts: { received: 1, sent: 0, failed: 0, unknown: 0 },
          chats: [
            {
              uid: 9,
              bound: true,
              detail: 'visible_chat_ready',
              delivery: 'reply',
              permitted: true,
              enabled: true,
              allowReplies: true,
              followBackground: true,
              contact: '秘密抖音号',
              title: '秘密联系人',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(409).end(JSON.stringify({ error: '秘密错误', extra: '私密内容' }));
  });
  const sdk = new DouShanLumaClient({ port, access: 'reply' });
  assert.doesNotMatch(JSON.stringify([await sdk.health(), await sdk.activity()]), /秘密/);
  await assert.rejects(sdk.messages(1), /recipient_mismatch/);
  assert.equal((await sdk.messages(9))[0].uid, 9);
  await assert.rejects(
    sdk.reply(1, 9, '测试'),
    (e) => e instanceof BridgeError && e.status === 409 && e.message === 'request_rejected',
  );
});

test('SDK 拒绝跨地址重定向，变化通知支持分段传输、取消和主动结束', async (t) => {
  let redirected = false;
  const port = await listen(t, (req, res) => {
    if (req.url === '/api/changes') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: ready\nda');
      setImmediate(() => res.write('ta: 7\n\n: alive\n\ndata: 8\n\n'));
    } else if (req.url === '/api/health') {
      res.writeHead(307, { Location: '/unintended' }).end();
    } else {
      redirected = true;
      res.end('unexpected');
    }
  });
  const sdk = new DouShanLumaClient({ port });
  await assert.rejects(sdk.health(), /core_unavailable/);
  assert.equal(redirected, false);
  const abort = new AbortController();
  const changes = sdk.changes(abort.signal);
  assert.equal((await changes.next()).value, 7);
  assert.equal((await changes.next()).value, 8);
  const done = changes.next();
  abort.abort();
  assert.ok((await done).done);
  const second = sdk.changes();
  assert.equal((await second.next()).value, 7);
  await second.return();
  assert.ok((await second.next()).done);
});
