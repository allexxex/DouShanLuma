import { setTimeout as delay } from 'node:timers/promises';
import type { Engine } from '../../packages/core/engine.ts';
import type { Gateway } from '../../packages/onebot-v11/onebot.ts';

// Called only after the request gate and regular scheduler have stopped.
// A short exit budget lets an existing desktop operation finish and its
// OneBot result reach the original socket. Never start another queued send.
// If the peer is gone, preserve the existing per-contact recovery deadline.
export async function settleBeforeExit(engine: Engine, gateway: Gateway, budgetMs = 1800) {
  const deadline = performance.now() + budgetMs;
  engine.beginShutdown();
  gateway.beginShutdown();
  while (engine.settling || gateway.settling) {
    const left = deadline - performance.now();
    if (left <= 0) return false;
    // tick() in shutdown mode can only persist an already returned outcome.
    if (engine.settling) await engine.tick().catch(() => {});
    await delay(Math.min(15, left));
  }
  return true;
}
