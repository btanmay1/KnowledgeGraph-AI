import { createLogger, startTelemetry } from '@kg/observability';
const stopTelemetry = await startTelemetry('kg-api');
const { loadConfig } = await import('@kg/shared');
const { migrate } = await import('@kg/database');
const { createContext } = await import('./bootstrap.ts');
const { buildServer } = await import('./server.ts');

const config = loadConfig();
const log = createLogger('api', config.LOG_LEVEL);
const { ctx, close } = createContext(config);
await migrate(ctx.db);
await ctx.graph.init();
const app = await buildServer(ctx, log);
await app.listen({ port: config.API_PORT, host: config.API_HOST });

let closing = false;
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, async () => {
  if (closing) return;
  closing = true;
  await app.close(); // finishes requests in flight
  await close();
  await stopTelemetry();
  process.exit(0);
});
