import type { FastifyReply } from 'fastify';
import type { ServerResponse } from 'node:http';

// This stream only invalidates cached views. No event, address, name, text or
// secret ever travels in it. Each subscriber obtains its own snapshot as usual.
export class ChangeFeed {
  private clients = new Set<ServerResponse>();
  private previous?: string;
  private sequence = 0;
  private heartbeat = Date.now();

  subscribe(reply: FastifyReply) {
    if (this.clients.size >= 24) return reply.code(503).send({ error: 'stream_limit' });
    const stream = reply.raw;
    reply.hijack();
    stream.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Accel-Buffering': 'no',
    });
    const forget = () => this.clients.delete(stream);
    stream.once('close', forget);
    stream.once('error', forget);
    this.clients.add(stream);
    stream.write('retry: 2500\nevent: ready\ndata: ' + this.sequence + '\n\n');
  }

  update(read: () => string) {
    if (!this.clients.size) return;
    const snapshot = read();
    const changed = snapshot !== this.previous;
    if (!changed && Date.now() - this.heartbeat < 15000) return;
    this.heartbeat = Date.now();
    this.previous = snapshot;
    const payload = changed ? 'data: ' + ++this.sequence + '\n\n' : ': alive\n\n';
    for (const s of this.clients) {
      if (s.destroyed || s.writableEnded) this.clients.delete(s);
      else if (s.writableNeedDrain) s.destroy();
      else s.write(payload);
    }
  }

  close() {
    for (const s of this.clients) s.end();
    this.clients.clear();
  }
}
