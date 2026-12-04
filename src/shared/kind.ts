import type { ParticipantKind } from './types';

/** User-Agent fragments of browser-automation tooling (Playwright/Puppeteer/Selenium/headless Chrome). */
const AUTOMATION_UA = /HeadlessChrome|Playwright|Puppeteer|Selenium|PhantomJS/i;

export function isAutomationUserAgent(ua: string | undefined | null): boolean {
  return !!ua && AUTOMATION_UA.test(ua);
}

/**
 * Classify a participant. "agent" wins over "human" on any signal: a self-declared agent, an automated
 * browser (`navigator.webdriver`), `?kind=agent` in the URL, or an automation User-Agent. A human at a
 * normal browser has none of these, so stays "human". Never downgrades an agent to human.
 */
export function resolveKind(s: { declared?: ParticipantKind | undefined; webdriver?: boolean; query?: string | null; userAgent?: string | null }): ParticipantKind {
  if (s.declared === 'agent' || s.webdriver) return 'agent';
  if (s.query && new URLSearchParams(s.query).get('kind') === 'agent') return 'agent';
  if (isAutomationUserAgent(s.userAgent)) return 'agent';
  return 'human';
}
