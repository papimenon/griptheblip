import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { AgentService } from './agents';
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
  apiKeys: string[];
  publicDir: string;
  /** directory holding the curated showcase (manifest.json + matches/); omit for an empty showcase */
  showcaseDir?: string | null;
}

export interface App {
  server: Server;
  manager: MatchManager;
  agents: AgentService;
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startApp(opts: AppOptions): Promise<App> {
  const manager = new MatchManager(opts);
  const agents = new AgentService(manager, { maxPollsPerAgent: opts.maxPollsPerAgent, maxPollsGlobal: opts.maxPollsGlobal });
  const mcp = new McpHttpHandler(agents);
  const server = createHttpServer({ manager, agents, mcp, apiKeys: opts.apiKeys, publicDir: opts.publicDir, logDir: opts.logDir, showcaseDir: opts.showcaseDir ?? null, createsPerMinute: opts.createsPerMinute });
  const wss = attachWebSocket(server, manager);
  const sweeper = setInterval(() => manager.sweep(), 30_000);
  sweeper.unref();
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    manager,
    agents,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      clearInterval(sweeper);
      manager.shutdown();
      await mcp.closeAll();
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
