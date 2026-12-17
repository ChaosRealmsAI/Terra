import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { WebSocketServer } from 'ws';
import { Hub, allowOrigin } from './hub.js';
import { fileBlocks } from './blocks.js';
import { MAX_FRAME, PROTOCOL } from '../shared/wire.js';

// Bind the non-TLS backend only to loopback, for use behind a TLS reverse proxy.
export async function startRelay({
  key,
  tls,
  host = '127.0.0.1',
  port = 0,
  path = '/',
  origins = '',
  clock,
  blocksFile,
  phoneCode = false,
} = {}) {
  if (!tls && !['127.0.0.1', '::1'].includes(host)) throw Error('非回环地址需要 TLS 证书');
  if (!/^\/[^?#\s]*$/.test(path)) throw Error('TERRA_RELAY_PATH 无效');
  const revoked = blocksFile ? fileBlocks(blocksFile) : undefined;
  const hub = new Hub(key, { ...clock, phoneCode, revoked });
  const server = tls ? https({ ...tls, minVersion: 'TLSv1.2' }) : http();
  const ws = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME,
    perMessageDeflate: false,
    handleProtocols: (protocols) => protocols.has(PROTOCOL) && PROTOCOL,
  });
  server.on('request', (_, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (request, socket, head) => {
    if (
      request.url !== path ||
      request.headers['sec-websocket-protocol'] !== PROTOCOL ||
      !allowOrigin(request.headers.origin, origins) ||
      hub.sessions.size >= 128
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    ws.handleUpgrade(request, socket, head, (conn) => {
      conn.on('error', () => hub.drop(conn));
      conn.on('close', () => hub.drop(conn));
      conn.on('message', (buf, binary) => hub.receive(conn, binary ? buf : buf.toString('utf8')));
      hub.connect(conn);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const timer = setInterval(() => hub.sweep(), 3000);
  timer.unref();
  return {
    hub,
    port: server.address().port,
    close: async () => {
      clearInterval(timer);
      for (const socket of ws.clients) socket.terminate();
      ws.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
