import { describe, expect, it } from 'vitest';
import { clientIp } from '../src/server/clientIp';
import { resolveServerConfig, ConfigError } from '../src/server/config';

const req = (remote: string | undefined, xff?: string | string[]) =>
  ({ socket: { remoteAddress: remote }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }) as Parameters<typeof clientIp>[0];

describe('clientIp', () => {
  it('ignores X-Forwarded-For unless a proxy is trusted', () => {
    expect(clientIp(req('10.0.0.1', '1.2.3.4'))).toBe('10.0.0.1');
    expect(clientIp(req('10.0.0.1', '1.2.3.4'), 0)).toBe('10.0.0.1');
    expect(clientIp(req(undefined))).toBe('unknown');
  });

  it('reads from the right, skipping exactly the trusted hops (a forged left entry is ignored)', () => {
    expect(clientIp(req('10.0.0.1', '9.9.9.9, 1.2.3.4'), 1)).toBe('1.2.3.4');
    expect(clientIp(req('10.0.0.1', ['9.9.9.9', '1.2.3.4']), 1)).toBe('1.2.3.4');
    expect(clientIp(req('10.0.0.1', '1.2.3.4, 10.0.0.2'), 2)).toBe('1.2.3.4');
  });

  it('falls back to the socket address when the header is missing or shorter than the trusted chain', () => {
    expect(clientIp(req('10.0.0.1'), 1)).toBe('10.0.0.1');
    expect(clientIp(req('10.0.0.1', '1.2.3.4'), 2)).toBe('10.0.0.1');
  });
});

describe('clientIp canonicalisation', () => {
  const via = (token: string, remote = '10.0.0.1') => clientIp(req(remote, `9.9.9.9, ${token}`), 1);
  it('strips ports and brackets so reconnects share one key', () => {
    expect(via('1.2.3.4:51234')).toBe('1.2.3.4');
    expect(via('1.2.3.4:1')).toBe(via('1.2.3.4:65535'));
    expect(via('[2001:db8::1]:443')).toBe('2001:db8:0:0:0:0:0:1');
    expect(via('[2001:db8::1]')).toBe('2001:db8:0:0:0:0:0:1');
  });
  it('canonicalises IPv6 (case, zero compression) and unwraps IPv4-mapped addresses', () => {
    expect(via('2001:DB8::1')).toBe(via('2001:0db8:0000:0000:0000:0000:0000:0001'));
    expect(via('::1')).toBe('0:0:0:0:0:0:0:1');
    expect(via('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(via('[::ffff:1.2.3.4]:80')).toBe('1.2.3.4');
    expect(via('::ffff:0102:0304')).toBe('1.2.3.4');
  });
  it('trims whitespace', () => {
    expect(via('   1.2.3.4  ')).toBe('1.2.3.4');
  });
  it('falls back to the canonical socket address when the selected token is not an IP', () => {
    for (const bad of ['garbage', 'unknown', '1.2.3', '1.2.3.4.5', '999.1.1.1', '1.2.3.4:port', '[::1', 'a:b:c', '1.2.3.4 evil']) expect(via(bad, '::ffff:10.0.0.1'), bad).toBe('10.0.0.1');
  });
  it('canonicalises the socket address the same way', () => {
    expect(clientIp(req('::ffff:10.0.0.1'))).toBe('10.0.0.1');
    expect(clientIp(req('::FFFF:10.0.0.1'), 0)).toBe('10.0.0.1');
    expect(clientIp(req('2001:DB8::1'))).toBe('2001:db8:0:0:0:0:0:1');
  });
});

describe('GTB_TRUST_PROXY', () => {
  const env = (v?: string) => ({ GTB_API_KEYS: 'k', ...(v === undefined ? {} : { GTB_TRUST_PROXY: v }) });
  it('defaults to 0 and parses a hop count', () => {
    expect(resolveServerConfig(env()).trustProxy).toBe(0);
    expect(resolveServerConfig(env('1')).trustProxy).toBe(1);
  });
  it('rejects junk', () => {
    for (const v of ['-1', 'x', '1.5', '99']) expect(() => resolveServerConfig(env(v))).toThrow(ConfigError);
  });
});
