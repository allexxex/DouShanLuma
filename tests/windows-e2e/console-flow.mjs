// Isolated real Core, browser and named pipe. Simulated Agent, no private client access.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { testHome } from './test-home.mjs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

await using tempHome = await testHome('console');
const home = tempHome.path;
const out = process.env.DSL_TEST_REPORT
  ? resolve(process.env.DSL_TEST_REPORT, '..')
  : resolve('artifacts/tests');
await mkdir(out, { recursive: true });
const temp = createServer().listen(0, '127.0.0.1');
await once(temp, 'listening');
const port = temp.address().port;
await new Promise((r) => temp.close(r));
const root = process.env.DSL_PACKAGE || process.cwd();
const runtime = process.env.DSL_PACKAGE ? join(root, 'runtime', 'node.exe') : process.execPath;
const { DouShanLumaClient } = await import(pathToFileURL(join(root, 'dist', 'client.mjs')).href);
const sdk = new DouShanLumaClient({ port });
const mcp = new Client({ name: 'dsl-local-integration', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: runtime,
  args: [join(root, 'dist', 'mcp.cjs')],
  env: { DSL_PORT: String(port) },
  cwd: root,
  stderr: 'pipe',
});
const base = 'http://127.0.0.1:' + port;
const secret = randomBytes(32).toString('hex');
await writeFile(join(home, 'ipc.key'), secret);
const name = 'DouShanLuma-' + createHash('sha256').update(secret).digest('hex').slice(0, 16);
const pipe = createServer().listen('\\\\.\\pipe\\' + name);
await once(pipe, 'listening');
const errors = [],
  jobs = [],
  passed = [];
const success = (name) => {
  passed.push(name);
  console.log('PASS', name);
};
const mac = (s) => createHmac('sha256', secret).update(s).digest('hex');
const accept = once(pipe, 'connection');
const core = spawn(runtime, [join(root, 'dist', 'server.cjs')], {
  cwd: root,
  windowsHide: true,
  stdio: 'ignore',
  env: { ...process.env, DSL_HOME: home, DSL_PORT: String(port) },
});
const request = (uri, body) =>
  fetch(
    base + '/api/' + uri,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-DSL-Local': '1' },
          body: JSON.stringify(body),
        }
      : {},
  );
const status = async () => (await request('status')).json();
let browser, socket, pulse, timer;
try {
  [socket] = await Promise.race([
    accept,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('pipe connection timed out')), 10000);
    }),
  ]);
  clearTimeout(timer);
  const reader = createInterface({ input: socket });
  const send = (obj) => socket.write(JSON.stringify(obj) + '\n');
  const nonce = randomBytes(32).toString('hex');
  const proof = randomBytes(16).toString('hex');
  const chats = [];
  let revision = 'new',
    canceled = false,
    acknowledged = 0,
    restoreMinimized = false,
    auditBackground = true,
    rebased = 0;
  const publish = () =>
    send({
      type: 'status',
      workerMemoryMB: 64,
      data: {
        account: chats.length ? 'visible:my-bot' : null,
        state: chats.length ? 'ready' : 'profile_required',
        detail: chats.length ? chats[0].detail : 'profile_missing',
        version: '1.1.36.0',
        canSend: chats.some((c) => c.enabled && c.allowReplies),
        revision,
        chats,
        restoreMinimized,
        auditBackground,
      },
    });
  reader.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.type === 'auth') {
      assert.equal(msg.proof, mac('core|' + nonce + '|' + msg.challenge));
      send({ type: 'ready', proof: mac('agent|' + nonce + '|' + msg.challenge) });
      publish();
      pulse = setInterval(publish, 3000);
    } else if (msg.type === 'chat') {
      const cmd = msg.command;
      let data = { ok: true };
      if (cmd.operation === 'detect') data = { ok: true, proof, title: '示例联系人', count: 7 };
      else if (cmd.operation === 'cancel') {
        canceled = cmd.proof === proof;
      } else if (cmd.operation === 'recover' || cmd.operation === 'rebase') {
        assert.equal(cmd.revision, revision);
        assert.equal(cmd.contact, 'mock-710');
        assert.equal(chats[0].detail, 'visible_history_gap');
        if (cmd.operation === 'recover') data = { ok: true, proof, title: '示例联系人', count: 4 };
        else {
          assert.equal(cmd.proof, proof);
          rebased++;
          chats[0].detail = 'visible_chat_ready';
          publish();
        }
      } else if (cmd.operation === 'options') {
        assert.equal(cmd.revision, revision);
        restoreMinimized = cmd.restoreMinimized;
        auditBackground = cmd.auditBackground ?? auditBackground;
        revision = randomBytes(32).toString('hex').toUpperCase();
        publish();
      } else {
        assert.equal(cmd.revision, revision);
        assert.equal(cmd.contact, 'mock-710');
        if (cmd.operation === 'add') {
          assert.equal(cmd.proof, proof);
          assert.equal(cmd.account, 'my-bot');
          assert.ok(!cmd.allowReplies && cmd.followBackground);
          chats.push({
            contact: cmd.contact,
            title: '示例联系人',
            conversation: 'synthetic',
            enabled: true,
            followBackground: cmd.followBackground,
            allowReplies: false,
            bound: true,
            detail: 'visible_receive_only',
          });
        } else {
          assert.equal(cmd.operation, 'update');
          Object.assign(chats[0], {
            enabled: cmd.enabled,
            followBackground: cmd.followBackground,
            allowReplies: cmd.allowReplies,
            detail: !cmd.enabled
              ? 'visible_paused'
              : cmd.allowReplies
                ? 'visible_chat_ready'
                : 'visible_receive_only',
          });
        }
        revision = randomBytes(32).toString('hex').toUpperCase();
        publish();
      }
      send({ type: 'chat_result', request: msg.request, data });
    } else if (msg.type === 'send') {
      jobs.push(msg.job);
      assert.equal(msg.job.sourceNativeId, 'incoming-37');
      assert.equal(msg.job.contact, 'mock-710');
      assert.equal(msg.job.text, '收到，这是一条本地模拟回复。');
      send({
        type: 'result',
        request: msg.request,
        data: { state: 'sent', nativeId: 'receipt-' + jobs.length },
      });
    } else if (msg.type === 'ack') acknowledged++;
    else errors.push('unexpected ' + msg.type);
  });
  send({ type: 'hello', nonce });
  browser = await chromium.launch({
    executablePath:
      process.env.DSL_BROWSER ||
      join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', (e) => errors.push(e.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const text = (name) => page.getByText(name, { exact: true });
  const viewport = async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const shoot = (file) => page.screenshot({ path: join(out, 'console-' + file + '.png') });
  await page.goto(base);
  await text('实时更新').waitFor();
  await button('绑定第一个会话 →').click();
  await button('读取当前会话').click();
  await text('示例联系人').waitFor();
  await button('取消').click();
  await page.getByLabel('对方抖音号').waitFor({ state: 'hidden' });
  await button('读取当前会话').click();
  await page.getByLabel('对方抖音号').fill('mock-710');
  assert.ok(canceled);
  await button('确认绑定').click();
  await page.getByRole('article', { name: '示例联系人' }).waitFor();
  await text('ID 1').waitFor();
  assert.equal((await status()).counts.received, 0);
  const writable = page.getByRole('article').getByLabel('允许回复');
  assert.ok(!(await writable.isChecked()));
  await writable.click();
  await text('指定会话收发已就绪').waitFor();
  await page.getByLabel('收信时自动展开最小化的抖音聊天窗口').click();
  await text('已允许自动展开窗口。').waitFor();
  assert.equal((await status()).agent.restoreMinimized, true);
  const idleScan = page.getByLabel('桌面空闲时复查后台会话');
  assert.equal(await idleScan.isChecked(), true);
  await idleScan.click();
  await text('已关闭空闲复查，仍按新消息提示切回。').waitFor();
  assert.equal((await status()).agent.auditBackground, false);
  await idleScan.click();
  await text('已开启空闲复查。').waitFor();
  assert.equal((await status()).agent.auditBackground, true);
  assert.equal((await status()).agent.restoreMinimized, true);
  success('toggled idle checks independently of restoring a minimized window');
  await shoot('sessions');
  await viewport();
  success('bound a verified preview, cancelled stale preview and enabled reply per chat');
  const publicOnly = (data) => {
    const body = JSON.stringify(data);
    assert.doesNotMatch(
      body,
      /示例联系人|确认测试消息|本地模拟回复|mock-710|my-bot|synthetic|incoming-|visible:|wss?:\/\//,
    );
    assert.ok(!body.includes(secret));
  };
  const health = await sdk.health();
  publicOnly(health);
  assert.equal(health.chats[0].delivery, 'reply');
  assert.equal(health.chats[0].uid, 1);
  assert.equal(health.agent.restoreMinimized, true);
  assert.equal(health.enabled, false);
  await assert.rejects(sdk.messages(1), /history_disabled/);
  await assert.rejects(sdk.reply(37, 1, '禁止发送'), /reply_disabled/);
  await mcp.connect(transport);
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'doushan_activity',
    'doushan_sessions',
    'doushan_status',
    'doushan_wait',
  ]);
  assert.ok(
    tools.every(
      (t) => t.annotations.readOnlyHint && !t.annotations.destructiveHint && !t.annotations.openWorldHint,
    ),
  );
  const call = async (name, args = {}) => {
    const reply = await mcp.callTool({ name, arguments: args });
    assert.ok(!reply.isError, JSON.stringify(reply.content));
    publicOnly(reply);
    return reply.structuredContent;
  };
  assert.equal((await call('doushan_status')).writable, 1);
  assert.equal((await call('doushan_sessions', { uid: 1 })).chats[0].bound, true);
  assert.equal((await call('doushan_sessions', { uid: 2 })).chats.length, 0);
  const illegal = await mcp.callTool({
    name: 'doushan_status',
    arguments: { url: 'http://example.invalid', send: true },
  });
  assert.equal(illegal.isError, true);
  assert.equal(jobs.length, 0);
  success(
    'official MCP client negotiated four read-only tools, refused URL injection and exposed no private fields',
  );
  const inject = (n) =>
    send({
      type: 'incoming',
      data: {
        account: 'visible:my-bot',
        contact: 'mock-710',
        conversation: 'synthetic',
        nativeId: 'incoming-' + n,
        name: '示例联系人',
        text: n === 37 ? '请确认测试消息' : '记录 ' + n,
        time: Math.floor(Date.now() / 1000),
        direction: 'in',
        kind: 'private_text',
      },
    });
  await button('消息日志').click();
  await text('尚无私聊记录').waitFor();
  const updates = sdk.changes(AbortSignal.timeout(5000));
  const before = await updates.next();
  assert.equal(before.done, false);
  const afterId = (await call('doushan_activity', { limit: 1 })).events[0].id;
  const watch = call('doushan_wait', { afterId, timeoutSeconds: 5 });
  const tick = performance.now();
  for (let i = 1; i <= 37; i++) inject(i);
  inject(37);
  await page.getByRole('cell').filter({ hasText: '请确认测试消息' }).waitFor({ timeout: 3000 });
  const latencyMs = Math.round(performance.now() - tick);
  const next = await updates.next();
  assert.ok(!next.done && next.value > before.value);
  await updates.return();
  const activity = await watch;
  assert.ok(!activity.timedOut && activity.events.some((e) => e.event === 'incoming'));
  assert.equal((await call('doushan_status')).counts.received, 37);
  const idle = await call('doushan_wait', { afterId: (await sdk.activity(1))[0].id, timeoutSeconds: 1 });
  assert.ok(idle.timedOut && !idle.events.length);
  success('live browser, SDK changes and bounded MCP wait without page navigation or polling delay');
  assert.equal(acknowledged, 38);
  assert.equal((await status()).counts.received, 37);
  await button('更早记录 →').click();
  await page
    .getByRole('cell')
    .filter({ hasText: /^记录 1消息/ })
    .waitFor();
  await page.getByRole('searchbox').fill('确认测试');
  await page.getByRole('cell').filter({ hasText: '请确认测试消息' }).waitFor();
  await button('手动回复').click();
  assert.equal(await button('确认发送').isDisabled(), true);
  await page.getByLabel('回复文字').fill('收到，这是一条本地模拟回复。');
  await shoot('reply');
  await button('确认发送').click();
  await page.locator('.tag.sent').first().waitFor();
  await page.getByRole('cell').filter({ hasText: '收到，这是一条本地模拟回复。' }).waitFor();
  assert.equal(jobs.length, 1);
  const historyClient = new DouShanLumaClient({ port, access: 'history' });
  const [latest] = await historyClient.messages(1, { limit: 1 });
  assert.equal(latest.id, 37);
  assert.equal(latest.origin, 'manual');
  assert.equal((await historyClient.messages(1, { before: latest.id, limit: 2 }))[0].id, 36);
  await assert.rejects(historyClient.reply(latest.id, 1, latest.reply), /reply_disabled/);
  const writer = new DouShanLumaClient({ port, access: 'reply' });
  assert.equal((await writer.reply(latest.id, 1, latest.reply)).state, 'sent');
  await assert.rejects(writer.reply(latest.id, 1, '另一条'), /reply_already_reserved/);
  assert.equal(jobs.length, 1);
  publicOnly(await sdk.activity(60));
  success(
    'SDK history permission, cursor and duplicate reply use the same single-source protection as the browser',
  );
  await page.getByLabel('按状态筛选').selectOption('sent');
  await shoot('log');
  assert.equal((await request('messages/37/reply', { uid: 1, text: '另一条' })).status, 409);
  assert.equal((await request('messages/37/reply', { uid: 1, text: '同步\n换行' })).status, 400);
  assert.equal(
    (await request('inspect', { action: 'send_private_msg', params: { user_id: 1, message: '禁止' } }))
      .status,
    400,
  );
  assert.equal((await request('messages?limit=999')).status, 400);
  assert.equal((await request('reconnect', {})).status, 409);
  success('received 37 distinct messages, paginated, searched and manually replied once');
  await button('连接诊断').click();
  await text('桌面收发状态').waitFor();
  await page.getByText(/桌面进程内存 64 MiB/).waitFor();
  const metrics = await (await request('reliability')).json();
  assert.equal(metrics.workerMemoryMB, 64);
  assert.equal(metrics.writable, 1);
  assert.equal(metrics.mode, 'ready');
  assert.ok(metrics.lastReceivedAt > 1e12 && metrics.lastConfirmedAt > 1e12);
  assert.equal(metrics.pending + metrics.working + metrics.unknown, 0);
  assert.doesNotMatch(JSON.stringify(metrics), /示例联系人|确认测试消息|本地模拟回复|visible:my-bot/);
  success('desktop health panel distinguishes heartbeat, readiness and outcomes without exposing bodies');
  await page.getByLabel('只读接口').selectOption('get_friend_list');
  await button('运行查询').click();
  await page.locator('pre').filter({ hasText: '示例联系人' }).waitFor();
  assert.doesNotMatch(
    JSON.stringify(await (await request('activity')).json()),
    /示例联系人|确认测试消息|本地模拟回复/,
  );
  await shoot('diagnostics');
  success('local inspector only accepts read actions and audit feed does not contain bodies');
  chats[0].detail = 'visible_history_gap';
  publish();
  await button('会话管理').click();
  await button('核对当前位置').click();
  const rebase = button('确认跳过并重新定位');
  const contact = page.getByLabel('对方抖音号');
  await contact.fill('wrong-contact');
  assert.ok(await rebase.isDisabled());
  await contact.press('Enter');
  await contact.fill('mock-710');
  assert.ok(await rebase.isEnabled());
  await contact.press('Enter');
  await button('取消').click();
  assert.equal(rebased, 0);
  await button('核对当前位置').click();
  assert.equal(await contact.inputValue(), '');
  await contact.fill('mock-710');
  await rebase.click();
  await text('已重新定位 示例联系人，从当前位置开始收信。').waitFor();
  assert.equal(rebased, 1);
  assert.equal((await status()).counts.received, 37);
  assert.equal(jobs.length, 1);
  success('gap recovery required a matching contact and explicit confirmation and retained all records');
  await page.setViewportSize({ width: 390, height: 844 });
  await viewport();
  await button('会话管理').click();
  await page.getByRole('article').getByLabel('启用收信').click();
  await text('已暂停').waitFor();
  await viewport();
  await shoot('mobile');
  await button('消息日志').click();
  await page.getByRole('cell').filter({ hasText: '请确认测试消息' }).waitFor();
  await viewport();
  assert.equal(await button('手动回复').count(), 0);
  await page.reload();
  await text('已发送').first().waitFor();
  assert.equal((await status()).counts.sent, 1);
  assert.deepEqual(errors, []);
  assert.equal(jobs.length, 1);
  success('mobile layout, paused chat and dashboard reload without a duplicate send');
  await writeFile(
    process.env.DSL_TEST_REPORT || join(out, 'console-flow.json'),
    JSON.stringify(
      {
        environment: 'production Core and headless Edge, isolated simulated pipe Agent',
        passed,
        latencyMs,
        finished: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
} finally {
  clearTimeout(timer);
  clearInterval(pulse);
  await mcp.close();
  await browser?.close();
  socket?.destroy();
  pipe.close();
  if (core.exitCode === null) {
    const quit = once(core, 'exit');
    core.kill();
    await quit;
  }
}
