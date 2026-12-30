import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { DEAD_LETTER_QUEUE, EVENTS_CHANNEL, QUEUE_NAME, type PlatformEvent } from '@kg/shared';
import type { Queryable } from '@kg/database';

export { Redis };
export const connectRedis = (url: string) => new Redis(url, { maxRetriesPerRequest: null });

export type IngestJob = { jobId: string };

/** Postgres owns job state. Redis only delivers work, so losing Redis loses no jobs. */
export class JobQueue {
  readonly queue: Queue<IngestJob>;
  readonly dead: Queue;
  constructor(private redis: Redis, private maxAttempts: number) {
    this.queue = new Queue(QUEUE_NAME, { connection: redis });
    this.dead = new Queue(DEAD_LETTER_QUEUE, { connection: redis });
  }
  /** The queue ID equals the job ID, so adding the same job twice has no effect. */
  async deliver(jobId: string, delayMs = 0) {
    await this.queue.add('ingest', { jobId }, { jobId, delay: delayMs, removeOnComplete: true, removeOnFail: true });
  }
  async create(q: Queryable, j: { orgId: string; kbId: string; kind: 'ingest' | 'rebuild'; documentId?: string; versionId?: string }): Promise<string> {
    const r = await q.one('INSERT INTO processing_jobs (org_id, kb_id, document_id, version_id, kind, max_attempts) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [j.orgId, j.kbId, j.documentId ?? null, j.versionId ?? null, j.kind, this.maxAttempts]);
    return r!.id as string;
  }
  async bury(jobId: string, error: string) { await this.dead.add('dead', { jobId, error }, { jobId, removeOnComplete: { count: 1000 } }); }
  async counts() { return this.queue.getJobCounts('waiting', 'active', 'delayed'); }
  async close() { await this.queue.close(); await this.dead.close(); }
}

export const publish = (redis: Redis, e: PlatformEvent) => redis.publish(EVENTS_CHANNEL, JSON.stringify(e)).catch(() => 0);
