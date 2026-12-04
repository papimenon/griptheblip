import { describe, expect, it } from 'vitest';
import { isAutomationUserAgent, resolveKind } from '../src/shared/kind';

describe('resolveKind', () => {
  it('keeps a plain human browser human', () => {
    expect(resolveKind({ declared: 'human', webdriver: false, query: '?code=ABC', userAgent: 'Mozilla/5.0 (Macintosh) Chrome/130 Safari/537.36' })).toBe('human');
    expect(resolveKind({})).toBe('human');
  });
  it('honours a declared agent', () => expect(resolveKind({ declared: 'agent' })).toBe('agent'));
  it('treats navigator.webdriver as agent even if the selector says human', () => expect(resolveKind({ declared: 'human', webdriver: true })).toBe('agent'));
  it('treats ?kind=agent as agent', () => {
    expect(resolveKind({ declared: 'human', query: '?code=ABC&kind=agent' })).toBe('agent');
    expect(resolveKind({ query: '?kind=human' })).toBe('human');
  });
  it('detects automation user agents', () => {
    expect(isAutomationUserAgent('Mozilla/5.0 HeadlessChrome/130.0')).toBe(true);
    expect(isAutomationUserAgent('Mozilla/5.0 Playwright')).toBe(true);
    expect(isAutomationUserAgent('Mozilla/5.0 (iPhone) Safari')).toBe(false);
    expect(isAutomationUserAgent(undefined)).toBe(false);
    expect(resolveKind({ declared: 'human', userAgent: 'HeadlessChrome' })).toBe('agent');
  });
});
