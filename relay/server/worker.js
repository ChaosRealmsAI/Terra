import { DurableObject } from 'cloudflare:workers';
import { Hub, allowOrigin } from './hub.js';
import { KEY, PROTOCOL } from '../shared/wire.js';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (typeof env.TERRA_RELAY_KEY !== 'string' || !KEY.test(env.TERRA_RELAY_KEY))
      return new Response(null, { status: 503 });
    if (url.pathname !== (env.TERRA_RELAY_PATH || '/') || url.search)
      return new Response(null, { status: 404 });
    if (
      req.method !== 'GET' ||
      req.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
      req.headers.get('Sec-WebSocket-Protocol') !== PROTOCOL ||
      !allowOrigin(req.headers.get('Origin'), env.TERRA_ALLOWED_ORIGINS)
    )
      return new Response(null, { status: 403 });
    // A deployment is one private relay, with no dependency on an account service.
    const id = env.TERRA_HUB.idFromName('v1');
    return env.TERRA_HUB.get(id).fetch(req);
  },
};

export class TerraHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql=ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS revoked_pair (link TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
    this.hub = new Hub(env.TERRA_RELAY_KEY, {
      phoneCode: env.TERRA_PHONE_CODE === '1',
      revoked: {
        has: (link)=>sql.exec('SELECT 1 FROM revoked_pair WHERE link=?',link).toArray().length!==0,
        add: (link,until)=>sql.exec('INSERT OR REPLACE INTO revoked_pair VALUES (?,?)',link,until),
        sweep: (now)=>sql.exec('DELETE FROM revoked_pair WHERE expires<=?',now),
      },
    });
    for (const ws of ctx.getWebSockets()) this.hub.restore(ws, ws.deserializeAttachment());
  }
  async fetch() {
    if (this.hub.sessions.size >= 128) return new Response(null, { status: 429 });
    const [client, ws] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ws);
    this.hub.connect(ws);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm>Date.now()+10000) await this.ctx.storage.setAlarm(Date.now() + 10000);
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'Sec-WebSocket-Protocol': PROTOCOL },
    });
  }
  async webSocketMessage(ws, data) {
    await this.hub.receive(ws, data);
  }
  webSocketClose(ws) {
    this.hub.drop(ws);
  }
  webSocketError(ws) {
    this.hub.drop(ws);
  }
  async alarm() {
    this.hub.sweep();
    if (this.hub.sessions.size) await this.ctx.storage.setAlarm(Date.now() + 10000);
    else {
      const [{due}]=this.ctx.storage.sql.exec('SELECT MIN(expires) AS due FROM revoked_pair').toArray();
      if (due) await this.ctx.storage.setAlarm(due);
    }
  }
}
