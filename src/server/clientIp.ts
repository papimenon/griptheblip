import type { IncomingMessage } from 'node:http';

/**
 * The address to key per-client limits on. By default only the socket's own address counts and
 * forwarded headers are ignored, because anyone can send them. Behind a reverse proxy set
 * `trustProxy` to the number of proxies in front of this server (GTB_TRUST_PROXY): the client is
 * then read from the right of X-Forwarded-For, skipping that many trusted hops. If the header has
 * fewer entries than the setting implies, it is not trusted and the socket address is used.
 */
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxy = 0): string {
  const socketAddr = req.socket.remoteAddress ?? 'unknown';
  if (!(trustProxy > 0)) return socketAddr;
  const raw = req.headers['x-forwarded-for'];
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  const chain = header.split(',').map((s) => s.trim()).filter(Boolean);
  // chain + this socket = every hop; the last `trustProxy` entries are our own proxies
  const hops = [...chain, socketAddr];
  const idx = hops.length - 1 - trustProxy;
  return idx >= 0 ? (hops[idx] as string) : socketAddr;
}
