import { createServer } from 'node:http';
import { createLogger, startTelemetry } from '@kg/observability';
const stopTelemetry = await startTelemetry('kg-worker');
const { loadConfig } = await import('@kg/shared');
const { createStore, Database, migrate, SecretBox } = await import('@kg/database');
const { Neo4jGraphStore } = await import('@kg/graph-engine');
const { AiClient } = await import('@kg/ai-client');
const { connectRedis, JobQueue } = await import('@kg/queue');
const { startWorker } = await import('./worker.ts');

const config = loadConfig();
const log = createLogger('worker', config.LOG_LEVEL);
const db = new Database(config.DATABASE_URL, config.DB_POOL_SIZE);
await migrate(db);
const graph = new Neo4jGraphStore(config);
await graph.init();
const redis = connectRedis(config.REDIS_URL);
const queue = new JobQueue(redis, config.JOB_MAX_ATTEMPTS);
const worker = startWorker({ config, db, graph, redis, log, store: createStore(config), box: new SecretBox(config.ENCRYPTION_KEY), ai: new AiClient(config.PROCESSOR_URL, config.PROCESSOR_TOKEN) }, queue, connectRedis(config.REDIS_URL));

const health = createServer(async (_q, res) => {
  try { await db.query('SELECT 1'); await redis.ping(); res.writeHead(200).end('ok'); } catch { res.writeHead(503).end('unavailable'); }
}).listen(Number(process.env.WORKER_HEALTH_PORT ?? 4001));
log.info({ concurrency: config.WORKER_CONCURRENCY }, 'worker ready');

let closing = false;
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, async () => {
  if (closing) return;
  closing = true;
  log.info('shutting down');
  health.close();
  await worker.close();
  await queue.close(); await graph.close(); await db.close(); await stopTelemetry();
  process.exit(0);
});
