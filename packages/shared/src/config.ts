import { z } from 'zod';

const int = (d: number) => z.coerce.number().int().default(d);
const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.string().default('info'),
  API_PORT: int(4000),
  API_HOST: z.string().default('0.0.0.0'),
  PUBLIC_ORIGIN: z.string().default('http://localhost:5173'),
  TRUST_PROXY: z.stringbool().default(false),
  DATABASE_URL: z.string().default('postgres://graphrag:devpassword@localhost:5432/graphrag'),
  DB_POOL_SIZE: int(15),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  NEO4J_URI: z.string().default('bolt://localhost:7687'),
  NEO4J_USER: z.string().default('neo4j'),
  NEO4J_PASSWORD: z.string().default('devpassword'),
  PROCESSOR_URL: z.string().default('http://localhost:8000'),
  PROCESSOR_TOKEN: z.string().default('dev-internal-token'),
  /** 32 bytes, base64. Encrypts stored provider credentials. */
  ENCRYPTION_KEY: z.string().default(''),
  STORAGE_DRIVER: z.enum(['filesystem', 's3']).default('filesystem'),
  STORAGE_PATH: z.string().default('./data/objects'),
  S3_BUCKET: z.string().default('graphrag'),
  S3_REGION: z.string().default('us-east-1'),
  S3_ENDPOINT: z.string().optional(),
  MAX_UPLOAD_MB: int(50),
  MAX_FILES_PER_UPLOAD: int(50),
  RATE_LIMIT_PER_MINUTE: int(300),
  QUERY_RATE_LIMIT_PER_MINUTE: int(30),
  WORKER_CONCURRENCY: int(4),
  EXTRACT_CONCURRENCY: int(4),
  JOB_MAX_ATTEMPTS: int(4),
  JOB_STALE_SECONDS: int(90),
  GRAPH_MAX_DEPTH: int(6),
  GRAPH_MAX_RESULTS: int(500),
  GRAPH_TIMEOUT_MS: int(5000),
  CONTEXT_TOKEN_BUDGET: int(6000),
  ALLOW_SIGNUP: z.stringbool().default(true),
});
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const c = ConfigSchema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (c.NODE_ENV === 'production') {
    const weak: string[] = [];
    if (Buffer.from(c.ENCRYPTION_KEY, 'base64').length !== 32) weak.push('ENCRYPTION_KEY (32 bytes, base64)');
    if (c.PROCESSOR_TOKEN === 'dev-internal-token') weak.push('PROCESSOR_TOKEN');
    if (c.NEO4J_PASSWORD === 'devpassword') weak.push('NEO4J_PASSWORD');
    if (c.DATABASE_URL.includes('devpassword')) weak.push('DATABASE_URL password');
    if (weak.length) throw new Error(`Refusing to start in production with missing or development values: ${weak.join(', ')}`);
  }
  return c;
}
