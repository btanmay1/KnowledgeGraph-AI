import { AiClient } from '@kg/ai-client';
import { createStore, Database, SecretBox } from '@kg/database';
import { Neo4jGraphStore } from '@kg/graph-engine';
import { connectRedis, JobQueue } from '@kg/queue';
import { QueryService } from '@kg/reasoning-engine';
import type { Config } from '@kg/shared';
import type { Context } from './context.ts';

/** The one place where implementations are chosen. Everything else depends on interfaces. */
export function createContext(config: Config): { ctx: Context; close: () => Promise<void> } {
  const db = new Database(config.DATABASE_URL, config.DB_POOL_SIZE);
  const graph = new Neo4jGraphStore(config);
  const redis = connectRedis(config.REDIS_URL);
  const ai = new AiClient(config.PROCESSOR_URL, config.PROCESSOR_TOKEN);
  const box = new SecretBox(config.ENCRYPTION_KEY);
  const queue = new JobQueue(redis, config.JOB_MAX_ATTEMPTS);
  const queries = new QueryService({ db, graph, ai, box, tokenBudget: config.CONTEXT_TOKEN_BUDGET, maxDepth: graph.limits.depth, cache: { get: (k) => redis.get(k), set: (k, v, s) => redis.set(k, v, 'EX', s) } });
  return { ctx: { config, db, graph, redis, ai, box, queue, queries, store: createStore(config) }, close: async () => { await queue.close(); redis.disconnect(); await graph.close(); await db.close(); } };
}
