import { randomBytes } from 'node:crypto';
import { z } from 'zod';

// This is deliberately a closed set of numbers and enums. Never accept text,
// audio, tool arguments, a browser UA, SDP or a provider's identifiers here.
const count = z.number().int().min(0).max(65535);
const report = z.object({
  key: z.string().regex(/^[\da-f]{48}$/),
  state: z.enum(['connected', 'live', 'hidden', 'user', 'nex', 'page', 'network', 'expired', 'audio', 'failed']),
  device: z.enum(['android', 'other']),
  echo: z.enum(['on', 'off', 'unknown']),
  seconds: count,
  metrics: z.object({
    overlaps: count, similar: count, samples: count, sound: count, sent: count, stalled: count,
    blocked: count, reopened: count, background: count, reconnects: count,
    starts: count, stops: count, recognized: count, unclear: count, late: count,
    waits: count, tools: count, replies: count, cuts: count, errors: count,
    corrections: count, redirects: count.optional(), lastDelayMs: count,
  }).strict(),
}).strict();

type Session = { code: string; expires: number; next: number; closed?: boolean };
const sessions = new Map<string, Session>();

export function beginHealth() {
  const now = Date.now();
  for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
  // Avoid affecting call availability if the optional diagnostics are full.
  if (sessions.size >= 1024) return;
  const key = randomBytes(24).toString('hex');
  const code = randomBytes(4).toString('hex').toUpperCase();
  sessions.set(key, { code, expires: now + 65 * 60_000, next: 0 });
  return { key, code };
}

export function reportHealth(body: unknown) {
  const result = report.safeParse(body);
  if (!result.success) return false;
  const { key, ...summary } = result.data;
  const session = sessions.get(key);
  const now = Date.now();
  if (!session || session.expires <= now) {
    sessions.delete(key);
    return false;
  }
  // Keepalive requests can cross each other on the way through the relay.
  // Acknowledge late packets briefly, without accepting further log writes.
  if (session.closed) return true;
  if (['connected', 'live', 'hidden'].includes(summary.state)) {
    if (now < session.next) return true;
    session.next = now + 10_000;
  } else {
    // The first terminal snapshot always wins, even inside a rate window.
    session.closed = true;
    session.expires = Math.min(session.expires, now + 30_000);
  }
  console.info('nex-call', JSON.stringify({ at: new Date(now).toISOString(), code: session.code, ...summary }));
  return true;
}
