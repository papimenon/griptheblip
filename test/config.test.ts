import { describe, expect, it } from 'vitest';
import { ConfigError, resolveServerConfig } from '../src/server/config';

describe('server config (fail closed)', () => {
  it('refuses to start without GTB_API_KEYS', () => {
    expect(() => resolveServerConfig({})).toThrow(ConfigError);
    expect(() => resolveServerConfig({ GTB_API_KEYS: '  , ,' })).toThrow(/GTB_API_KEYS/);
    expect(() => resolveServerConfig({ GTB_DEV: '0' })).toThrow(ConfigError);
    expect(() => resolveServerConfig({ GTB_DEV: 'true' })).toThrow(ConfigError); // only an explicit "1"
  });

  it('accepts configured keys and binds publicly by default', () => {
    const c = resolveServerConfig({ GTB_API_KEYS: 'k1, k2', PORT: '8080' });
    expect(c.apiKeys).toEqual(['k1', 'k2']);
    expect(c.port).toBe(8080);
    expect(c.host).toBe('0.0.0.0');
    expect(c.dev).toBe(false);
  });

  it('dev mode is an explicit opt-in, uses the dev key and binds to localhost only', () => {
    for (const c of [resolveServerConfig({ GTB_DEV: '1' }), resolveServerConfig({}, ['--dev'])]) {
      expect(c.dev).toBe(true);
      expect(c.apiKeys).toEqual(['dev-key']);
      expect(c.host).toBe('127.0.0.1');
    }
    // even if HOST asks for more, dev stays on localhost
    expect(resolveServerConfig({ GTB_DEV: '1', HOST: '0.0.0.0' }).host).toBe('127.0.0.1');
    // real keys are kept in dev mode, no insecure fallback key is added
    expect(resolveServerConfig({ GTB_DEV: '1', GTB_API_KEYS: 'real' }).apiKeys).toEqual(['real']);
  });

  it('rejects an invalid port', () => {
    expect(() => resolveServerConfig({ GTB_API_KEYS: 'k', PORT: 'abc' })).toThrow(/PORT/);
    expect(() => resolveServerConfig({ GTB_API_KEYS: 'k', PORT: '70000' })).toThrow(/PORT/);
  });
});
