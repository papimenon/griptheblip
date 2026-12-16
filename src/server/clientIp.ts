import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

/**
 * Parse one address as it appears in X-Forwarded-For or on a socket and return one canonical string
 * per host: ports and brackets are stripped, IPv6 is lowercased and expanded, and IPv4-mapped IPv6
 * (::ffff:a.b.c.d) becomes plain IPv4. Returns null for anything that is not an IP address, so a
 * client cannot mint a fresh rate-limit key by decorating the same address.
 */
export function canonicalIp(raw: string): string | null {
  let s = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (bracketed) s = bracketed[1] as string;
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const v = isIP(s);
  if (v === 4) return s.split('.').map(Number).join('.');
  if (v !== 6) return null;
  // expand to 8 groups, turning an embedded IPv4 tail into two groups
  let head = s.toLowerCase();
  const tail4 = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(head);
  if (tail4) {
    const o = (tail4[2] as string).split('.').map(Number);
    head = `${tail4[1]}${(((o[0] as number) << 8) | (o[1] as number)).toString(16)}:${(((o[2] as number) << 8) | (o[3] as number)).toString(16)}`;
  }
  const [l = '', r] = head.split('::');
  const left = l ? l.split(':') : [];
  const right = r === undefined ? [] : r ? r.split(':') : [];
  const groups = r === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const n = groups.map((g) => parseInt(g, 16));
  if (n.length !== 8 || n.some((x) => Number.isNaN(x))) return null;
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return `${(n[6] as number) >> 8}.${(n[6] as number) & 255}.${(n[7] as number) >> 8}.${(n[7] as number) & 255}`;
  return n.map((x) => x.toString(16)).join(':');
}

/**
 * The address to key per-client limits on. By default only the socket's own address counts and
 * forwarded headers are ignored, because anyone can send them. Behind a reverse proxy set
 * `trustProxy` to the number of proxies in front of this server (GTB_TRUST_PROXY): the client is
 * then read from the right of X-Forwarded-For, skipping that many trusted hops. If the header has
 * fewer entries than the setting implies, or the selected entry is not a valid IP address, the
 * header is not trusted and the (canonicalized) socket address is used.
 */
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxy = 0): string {
  const rawSocket = req.socket.remoteAddress ?? 'unknown';
  const socketAddr = canonicalIp(rawSocket) ?? rawSocket;
  if (!(trustProxy > 0)) return socketAddr;
  const raw = req.headers['x-forwarded-for'];
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  const chain = header.split(',').map((s) => s.trim()).filter(Boolean);
  // chain + this socket = every hop; the last `trustProxy` entries are our own proxies
  const hops = [...chain, socketAddr];
  const idx = hops.length - 1 - trustProxy;
  if (idx < 0) return socketAddr;
  return canonicalIp(hops[idx] as string) ?? socketAddr;
}
