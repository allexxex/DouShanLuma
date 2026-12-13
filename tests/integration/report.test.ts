import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Gateway, Protocol } from '../../packages/onebot-v11/onebot.ts';
import { Store } from '../../packages/core/store.ts';
import { defaults, networkConfig, selfId } from '../../packages/shared/contracts.ts';

async function until(check: () => boolean, ms = 3000) {
  for (const start = Date.now(); !check() && Date.now() - start < ms; ) await delay(15);
  assert.ok(check());
}
async function fixture(t: test.TestContext, writable = true) {
  const s = new Store(':memory:');
  s.setPolicy({ ...defaults, enabled: true });
  const g = new Gateway(
    new Protocol(
      s,
      () => true,
      async () => 1,
      () => writable,
    ),
    () => true,
  );
  const calls: Record<string, unknown>[] = [];
  const problems: string[] = [];
  let release: ServerResponse | undefined;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const expected = 'sha1=' + createHmac('sha1', 'local-sign-key').update(body).digest('hex');
    if (
      req.method !== 'POST' ||
      req.headers['x-signature'] !== expected ||
      req.headers.authorization ||
      req.headers['x-self-id'] !== String(selfId)
    )
      problems.push('invalid request');
    if (req.url !== '/event') {
      problems.push('redirect followed');
      res.end();
      return;
    }
    const data = JSON.parse(body);
    calls.push(data);
    switch (data.raw_message) {
      case '正常':
        res.end(JSON.stringify({ reply: '原会话单次回复' }));
        break;
      case '跨会话':
        res.end(JSON.stringify({ reply: '禁止', user_id: 999 }));
        break;
      case '错误引用':
        res.end(JSON.stringify({ reply: '[CQ:reply,id=999]禁止' }));
        break;
      case '跳转':
        res.writeHead(307, { Location: '/elsewhere' });
        res.end();
        break;
      case '大响应':
        res.end('x'.repeat(65537));
        break;
      case '等待':
        release = res;
        break;
      default:
        res.writeHead(204);
        res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cfg = networkConfig.parse({
    mode: 'http',
    forwardPort: 6700,
    url: '',
    token: 'never-leaves-core',
    reportSecret: 'local-sign-key',
    reportUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/event',
  });
  t.after(() => {
    g.stop();
    server.closeAllConnections();
    server.close();
    s.close();
  });
  g.start(cfg);
  await until(() => g.connected);
  assert.equal(calls[0].meta_event_type, 'lifecycle');
  const add = (text: string, id = text) =>
    s.ingest({
      account: 'bot',
      contact: 'A',
      conversation: 'thread',
      name: '用户',
      text,
      nativeId: id,
      direction: 'in',
      kind: 'private_text',
      time: 123,
    }).id;
  const post = async (text: string) => {
    const id = add(text);
    g.push();
    await until(() => !['queued', 'issued', 'relay_attempted'].includes(s.message(id)!.flow));
    return s.message(id)!;
  };
  return { s, g, cfg, calls, problems, add, post, release: () => release };
}

test('HTTP 上报签名覆盖原始 JSON，快速回复只占用正确来源一次，空响应释放联系人', async (t) => {
  const { s, g, post, calls, problems } = await fixture(t);
  const msg = await post('正常');
  assert.equal(msg.flow, 'handled');
  const job = s.take(false)!;
  assert.equal(job.text, '原会话单次回复');
  s.finish(job.id, { state: 'sent', nativeId: 'receipt' });
  const second = await post('无回复');
  assert.equal(second.flow, 'reported');
  assert.equal((await post('跨会话')).flow, 'reported');
  assert.equal((await post('错误引用')).flow, 'reported');
  assert.equal(s.activity().filter((e) => e.event === 'quick_reply_rejected').length, 2);
  assert.equal(s.take(false), undefined);
  assert.equal(calls.filter((e) => e.post_type === 'message').length, 4);
  assert.deepEqual(problems, []);
  assert.doesNotMatch(JSON.stringify(g.state), /sign-key|never-leaves/);
});

test('HTTP 上报遇到重定向不转发正文，仅重试心跳，失败事件不重投', async (t) => {
  const { g, post, calls, problems } = await fixture(t);
  assert.equal((await post('跳转')).flow, 'unconfirmed');
  assert.equal(g.state.detail, 'report_http_error');
  await until(() => g.connected, 4000);
  g.push();
  assert.ok(calls.some((m) => m.meta_event_type === 'heartbeat'));
  assert.equal(calls.filter((m) => m.raw_message === '跳转').length, 1);
  assert.deepEqual(problems, []);
  await post('大响应');
  assert.equal(g.state.detail, 'report_response_too_large');
});

test('HTTP 上报仅收信不会建发送任务，切换服务时取消未完成响应', async (t) => {
  const { s, g, cfg, add, post, release } = await fixture(t, false);
  assert.equal((await post('正常')).flow, 'reported');
  assert.equal(s.take(false), undefined);
  const id = add('等待');
  g.push();
  await until(() => !!release());
  g.start({ ...cfg, mode: 'reverse' });
  release()!.end(JSON.stringify({ reply: '过期' }));
  await delay(40);
  assert.equal(s.message(id)?.flow, 'unconfirmed');
  assert.equal(s.take(false), undefined);
  assert.equal(g.connected, false);
});

test('HTTP 上报地址限制为本机 HTTP 或 HTTPS 且不能在地址中保存令牌', () => {
  const base = { mode: 'http', url: '', forwardPort: 6700, token: 't' };
  for (const reportUrl of [
    'http://example.org/hook',
    'https://user:secret@example.org',
    'https://example.org/?access_token=x',
    'file:///tmp',
    'ws://localhost/',
  ])
    assert.equal(networkConfig.safeParse({ ...base, reportUrl }).success, false);
  assert.ok(networkConfig.safeParse({ ...base, reportUrl: 'https://example.org/hook' }).success);
});
