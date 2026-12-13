import { z } from 'zod';

export const key = z.string().min(1).max(256);
export const content = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => s.trim().length > 0);
// The Windows editor and the SDK count UTF-16 units, including surrogate pairs.
export const replyContent = content.refine((s) => s.length <= 4096 && !/\p{Cs}/u.test(s));
export const singleLine = replyContent.refine((s) => !/[\p{Cc}\u2028\u2029]/u.test(s));
export const incoming = z.object({
  account: key,
  contact: key,
  conversation: key,
  nativeId: key,
  name: z.string().max(256),
  text: content,
  time: z.number().int().positive(),
  direction: z.literal('in'),
  kind: z.literal('private_text'),
  laterOutgoingVisible: z.boolean().optional(),
  receiveOnly: z.boolean().optional(),
});
export type Incoming = z.infer<typeof incoming>;
export const chatStatus = z.object({
  contact: key,
  title: key,
  conversation: key,
  enabled: z.boolean(),
  followBackground: z.boolean(),
  allowReplies: z.boolean(),
  bound: z.boolean(),
  detail: key,
  selected: z.boolean().optional(),
  switches: z.number().int().nonnegative().optional(),
});
export type ChatStatus = z.infer<typeof chatStatus>;
const proof = z.string().regex(/^[a-f0-9]{32}$/);
const revision = z.string().regex(/^(new|[A-F0-9]{64})$/);
const identity = z
  .string()
  .trim()
  .min(1)
  .max(220)
  .regex(/^[^\p{Cc}]+$/u);
export const chatCommand = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('detect') }).strict(),
  z.object({ operation: z.literal('cancel'), proof }).strict(),
  z
    .object({
      operation: z.literal('options'),
      revision,
      restoreMinimized: z.boolean(),
      auditBackground: z.boolean().optional(),
    })
    .strict(),
  z.object({ operation: z.literal('recover'), revision, contact: identity }).strict(),
  z.object({ operation: z.literal('rebase'), revision, contact: identity, proof }).strict(),
  z
    .object({
      operation: z.literal('add'),
      revision,
      proof,
      account: identity,
      contact: identity,
      followBackground: z.boolean(),
      allowReplies: z.boolean(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('update'),
      revision,
      contact: identity,
      enabled: z.boolean(),
      followBackground: z.boolean(),
      allowReplies: z.boolean(),
    })
    .strict(),
]);
export type ChatCommand = z.infer<typeof chatCommand> & { expectedConversation?: string };
export const chatReply = z.object({
  ok: z.boolean(),
  error: key.nullish(),
  proof: proof.nullish(),
  title: key.nullish(),
  count: z.number().int().nonnegative().nullish(),
});
export type ChatReply = z.infer<typeof chatReply>;
export const agentStatus = z.object({
  state: z.enum([
    'client_closed',
    'login_required',
    'profile_required',
    'desktop_unavailable',
    'ready',
    'degraded',
  ]),
  account: key.nullable(),
  version: z.string().max(80),
  detail: z.string().max(120),
  canSend: z.boolean().optional(),
  chats: z.array(chatStatus).max(24).nullish(),
  revision: revision.nullish(),
  restoreMinimized: z.boolean().optional(),
  auditBackground: z.boolean().optional(),
  workerRestarts: z.number().int().nonnegative().optional(),
});
export type AgentStatus = z.infer<typeof agentStatus>;
export const outcome = z.discriminatedUnion('state', [
  z.object({ state: z.literal('sent'), nativeId: key }),
  z.object({ state: z.literal('retry'), reason: key }),
  z.object({ state: z.literal('failed'), reason: key }),
  z.object({ state: z.literal('unknown'), reason: key }),
]);
export type Outcome = z.infer<typeof outcome>;
export type SendJob = {
  id: number;
  account: string;
  contact: string;
  conversation: string;
  sourceNativeId: string;
  text: string;
};
const ids = z.array(z.number().int().positive()).max(2000);
export const rules = z
  .object({
    enabled: z.boolean(),
    allow: ids,
    block: ids,
    perMinute: z.number().int().min(1).max(60),
    reconnect: z.boolean(),
  })
  .strict();
export type Rules = z.infer<typeof rules>;
export const defaults: Rules = { enabled: false, allow: [], block: [], perMinute: 6, reconnect: true };
export const selfId = 10000;
export const projectVersion = '0.4.13';
export const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);
export const networkConfig = z
  .object({
    mode: z.enum(['reverse', 'forward', 'http']),
    reportUrl: z
      .string()
      .max(2048)
      .refine((s) => {
        if (!s) return true;
        try {
          const u = new URL(s);
          return (
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash &&
            (u.protocol === 'https:' || (u.protocol === 'http:' && loopback(u.hostname)))
          );
        } catch {
          return false;
        }
      })
      .optional(),
    reportSecret: z
      .string()
      .max(512)
      .regex(/^[\x21-\x7e]*$/)
      .optional(),
    url: z
      .string()
      .max(2048)
      .refine((s) => {
        if (!s) return true;
        try {
          const u = new URL(s);
          return (
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash &&
            (u.protocol === 'wss:' || (u.protocol === 'ws:' && loopback(u.hostname)))
          );
        } catch {
          return false;
        }
      }),
    forwardPort: z.number().int().min(1024).max(65535),
    token: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[\x21-\x7e]+$/),
  })
  .strict();
export type NetworkConfig = z.infer<typeof networkConfig>;
export class Fault extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
