import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { AgentService } from './agents';
import { HouseService, type BotRunner } from './house';
import { createHttpServer } from './http';
import { McpHttpHandler } from './mcp';
import { MatchManager, type ManagerOptions } from './matchManager';
import { attachWebSocket } from './ws';

export interface AppOptions extends ManagerOptions {
  port?: number;
  host?: string;
  maxPollsPerAgent?: number;
  maxPollsGlobal?: number;
  createsPerMinute?: number;
  /** failed join / spectate-by-code lookups allowed per remote address per minute (default 10) */
  codeFailuresPerMinute?: number;
  apiKeys: string[];
  publicDir: string;
  /** directory holding the curated showcase (manifest.json + matches/); omit for an empty showcase */
  showcaseDir?: string | null;
  /** house bots (AI partner, quick-match fallback) allowed at once; default 0 (off) */
  houseBots?: number;
  /** quick-match wait before a house bot takes the free seat (ms, default 30 s) */
  quickFallbackMs?: number;
  quickRetryMs?: number;
  /** a house bot alone in an unstarted match gives up its seat after this long (ms, default 90 s) */
  houseLobbyTimeoutMs?: number;
  /** replaces the exploring bot (tests) */
  botRunner?: BotRunner;
  /** browser pages on other hosts redirect here */
  canonicalHost?: string | null;
  /** trusted reverse-proxy hops for client addresses (see clientIp); 0 = ignore X-Forwarded-For */
  trustProxy?: number;
}

export interface App {
  server: Server;
  manager: MatchManager;
  agents: AgentService;
  house: HouseService;
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startApp(opts: AppOptions): Promise<App> {
  const manager = new MatchManager(opts);
  const agents = new AgentService(manager, { maxPollsPerAgent: opts.maxPollsPerAgent, maxPollsGlobal: opts.maxPollsGlobal, principalLive: (p) => house.principalLive(p) });
  const mcp = new McpHttpHandler(agents);
  let botBase = '';
  const house = new HouseService(manager, {
    maxBots: opts.houseBots ?? 0,
    baseUrl: () => botBase,
    onBotDone: (principal) => agents.releasePrincipal(principal),
    ...(opts.quickRetryMs !== undefined ? { quickRetryMs: opts.quickRetryMs } : {}),
    ...(opts.quickFallbackMs !== undefined ? { quickFallbackMs: opts.quickFallbackMs } : {}),
    ...(opts.houseLobbyTimeoutMs !== undefined ? { lobbyTimeoutMs: opts.houseLobbyTimeoutMs } : {}),
    ...(opts.botRunner ? { run: opts.botRunner } : {}),
    log: (m) => console.warn(m),
  });
  const server = createHttpServer({
    manager,
    agents,
    mcp,
    house,
    apiKeys: opts.apiKeys,
    publicDir: opts.publicDir,
    logDir: opts.logDir,
    showcaseDir: opts.showcaseDir ?? null,
    createsPerMinute: opts.createsPerMinute,
    canonicalHost: opts.canonicalHost ?? null,
    trustProxy: opts.trustProxy,
  });
  const wss = attachWebSocket(server, manager, { codeFailuresPerMinute: opts.codeFailuresPerMinute, trustProxy: opts.trustProxy });
  const sweeper = setInterval(() => manager.sweep(), 30_000);
  sweeper.unref();
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const host = opts.host ?? '127.0.0.1';
  // the bots reach the server over loopback when it listens on every interface
  botBase = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host}:${port}`;
  return {
    server,
    manager,
    agents,
    house,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      clearInterval(sweeper);
      house.close();
      manager.shutdown();
      await mcp.closeAll();
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
