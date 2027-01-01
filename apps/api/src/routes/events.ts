import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { WebSocket } from 'ws';
import { EVENTS_CHANNEL, type PlatformEvent } from '@kg/shared';
import { principalOf, visibleKb, type Context } from '../context.ts';

type Client = { socket: WebSocket; orgId: string; kbs: Set<string>; refresh: () => Promise<void> };

/** Live updates. One Redis subscription per API process, fanned out to the sockets allowed to see each event. */
export const eventRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const clients = new Set<Client>();
  const sub = ctx.redis.duplicate();
  sub.on('error', (err) => app.log.warn({ err }, 'event subscription error'));
  await sub.subscribe(EVENTS_CHANNEL);
  sub.on('message', async (_c, raw) => {
    const e = JSON.parse(raw) as PlatformEvent;
    for (const c of clients) {
      if (c.orgId !== e.org_id || c.socket.readyState !== 1) continue;
      if (e.kb_id && !c.kbs.has(e.kb_id)) { await c.refresh().catch(() => {}); if (!c.kbs.has(e.kb_id)) continue; }
      c.socket.send(JSON.stringify({ type: e.type, knowledge_base_id: e.kb_id, ...e.payload }));
    }
  });
  const beat = setInterval(() => { for (const c of clients) { c.socket.ping(); void c.refresh().catch(() => {}); } }, 30_000);
  app.addHook('onClose', async () => { clearInterval(beat); sub.disconnect(); for (const c of clients) c.socket.terminate(); });

  app.get('/events', {
    websocket: true, schema: { hide: true },
    // Browsers do not apply the same-origin policy to WebSockets, so the origin is checked by hand.
    preValidation: async (req) => { principalOf(req); const o = req.headers.origin; if (o && o !== ctx.config.PUBLIC_ORIGIN && URL.parse(o)?.host !== req.host) throw new Error('Origin not allowed'); },
  }, async (socket, req) => {
    const p = principalOf(req);
    const c: Client = { socket, orgId: p.orgId, kbs: new Set(), refresh: async () => { c.kbs = new Set((await ctx.db.query(`SELECT k.id FROM knowledge_bases k WHERE ${visibleKb(p)}`, [p.orgId, p.userId])).map((r) => r.id)); } };
    socket.on('close', () => clients.delete(c));
    socket.on('error', () => clients.delete(c));
    await c.refresh();
    clients.add(c);
    socket.send(JSON.stringify({ type: 'ready' }));
  });
};
