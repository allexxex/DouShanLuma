// Runs on Node 24. This example handles one NEW message from the isolated
// lab. It will never use the production port or send to a supplied host.
import { setTimeout as delay } from 'node:timers/promises';

const port = Number(process.argv[2] ?? 17633);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || [17631, 17632].includes(port))
  throw Error('需要填写联调页显示的模拟端口');
const base = 'http://127.0.0.1:' + port;
let instance;
async function request(path, data) {
  const resp = await fetch(base + path, {
    method: data ? 'POST' : 'GET',
    headers: {
      'X-DSL-Local': '1',
      ...(instance ? { 'X-DSL-Instance': instance } : {}),
      ...(data ? { 'Content-Type': 'application/json' } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(24000), redirect: 'error',
  });
  if (resp.headers.get('x-dsl-mode') !== 'isolated-lab') throw Error('未识别到模拟端口');
  if (!resp.ok) throw Error('本机请求失败 ' + resp.status);
  return resp.json();
}
async function once() {
  const state = await request('/lab/state');
  if (state.synthetic !== true || state.stage !== 'ready' || !/^[a-f0-9-]{36}$/.test(state.instance))
    throw Error('联调服务尚未就绪');
  instance = state.instance;
  // Omit after on first use. A persisted cursor may be reused in the same session.
  let { cursor } = await request('/api/inbox');
  console.log('已就绪，请关闭页面里的自动回复，然后发送一条模拟来信。');
  for (let i = 0; i < 6; ++i) {
    const batch = await request('/api/inbox?after=' + cursor + '&waitMs=10000');
    for (const m of batch.items) {
      if (!m.canReply || m.jobId || ![1, 2, 3].includes(m.uid)) continue;
      const job = await request('/api/messages/' + m.id + '/reply', {
        uid: m.uid, text: '示例程序已收到来信 #' + m.id,
      });
      console.log(JSON.stringify({ uid: m.uid, sourceId: m.id, jobId: job.id }));
      for (let j = 0; j < 80; ++j) {
        const receipt = await request('/api/outbox/' + job.id);
        if (receipt.uid !== m.uid || receipt.sourceId !== m.id || receipt.id !== job.id)
          throw Error('回执与本次提交不匹配');
        if (receipt.state === 'sent' && receipt.outgoingId) {
          console.log(JSON.stringify({ state: 'sent', outgoingId: receipt.outgoingId }));
          return;
        }
        if (['unknown', 'failed'].includes(receipt.state)) break;
        await delay(300);
      }
      throw Error('尚未确认发送，请核对原任务回执，勿重复发送');
    }
    cursor = batch.cursor;
  }
  console.log('等待结束，未收到可由示例程序回复的新消息。');
}
try { await once(); }
catch (e) { console.error(e.message); process.exitCode = 1; }
