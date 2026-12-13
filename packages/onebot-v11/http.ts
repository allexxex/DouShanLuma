import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Protocol } from './onebot.ts';

const digest = (token: string) => createHash('sha256').update(token).digest();
const maxBody = 65536;

export async function serveOneBot(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  protocol: Protocol,
  current: () => boolean,
) {
  const finish = (status: number, value?: unknown) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization;
    const credential = auth
      ? /^(?:Bearer|Token) (.+)$/i.exec(auth)?.[1]
      : url.searchParams.get('access_token');
    if (!auth && credential === null) return finish(401);
    if (!credential || !timingSafeEqual(digest(token), digest(credential))) return finish(403);
    if (req.method !== 'GET' && req.method !== 'POST') return finish(405);
    const match = /^\/([a-zA-Z_0-9.]{1,100})\/?$/.exec(url.pathname);
    if (!match) return finish(404);
    url.searchParams.delete('access_token');
    let params: Record<string, unknown> = Object.fromEntries(url.searchParams);
    if (req.method === 'POST') {
      const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (type !== 'application/json' && type !== 'application/x-www-form-urlencoded') return finish(406);
      if (Number(req.headers['content-length']) > maxBody) return finish(413);
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > maxBody) return finish(413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const body =
        type === 'application/json' ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      if (body == null || typeof body !== 'object' || Array.isArray(body)) return finish(400);
      params = { ...params, ...body };
    }
    if (!current()) return finish(503);
    const reply = await protocol.respond({ action: match[1], params });
    return finish(reply.message === 'unsupported_action' ? 404 : 200, reply);
  } catch {
    return finish(400);
  }
}
