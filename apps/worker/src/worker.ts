import { Worker } from 'bullmq';
import { pendingKnowledgeBases, projectPending } from '@kg/graph-engine';
import { publish, type IngestJob, type JobQueue, type Redis } from '@kg/queue';
import { PermanentError, QUEUE_NAME } from '@kg/shared';
import { Pipeline, Superseded, type Deps } from './pipeline.ts';

export function startWorker(d: Deps, queue: JobQueue, connection: Redis) {
  const stop = new AbortController();

  async function handle(jobId: string) {
    // The claim makes delivery idempotent: a second copy of a live job finds a fresh heartbeat and leaves.
    const job = await d.db.one(`UPDATE processing_jobs SET status = 'running', attempts = attempts + 1, heartbeat_at = now(), started_at = coalesce(started_at, now()), error = NULL
      WHERE id = $1 AND (status IN ('queued','failed') OR (status = 'running' AND heartbeat_at < now() - make_interval(secs => $2))) RETURNING *`, [jobId, d.config.JOB_STALE_SECONDS]);
    if (!job) return;
    const log = d.log.child({ job_id: jobId, document_id: job.document_id, attempt: job.attempts });
    const beat = setInterval(() => { void d.db.query('UPDATE processing_jobs SET heartbeat_at = now() WHERE id = $1', [jobId]).catch(() => {}); }, 10_000);
    const finish = async (status: string, error: string | null) => {
      await d.db.query(`UPDATE processing_jobs SET status = $2, error = $3, progress = CASE WHEN $2 = 'completed' THEN 1 ELSE progress END, finished_at = CASE WHEN $2 IN ('failed','queued') THEN NULL ELSE now() END WHERE id = $1`, [jobId, status, error]);
      await publish(d.redis, { org_id: job.org_id, kb_id: job.kb_id, type: 'job', payload: { job_id: jobId, document_id: job.document_id, status, error, progress: status === 'completed' ? 1 : job.progress } });
    };
    try {
      log.info('job started');
      await new Pipeline(d, job, stop.signal).run();
      await finish('completed', null);
      log.info('job completed');
    } catch (e) {
      const message = (e as Error).message.slice(0, 1000);
      if (e instanceof Superseded) { log.info({ reason: message }, 'job cancelled'); await finish('cancelled', message); return; }
      if (stop.signal.aborted) { // hand the job back without counting the attempt
        await d.db.query(`UPDATE processing_jobs SET status = 'queued', attempts = greatest(0, attempts - 1), heartbeat_at = NULL WHERE id = $1`, [jobId]);
        return;
      }
      const permanent = e instanceof PermanentError || job.attempts >= job.max_attempts;
      log.error({ err: e, permanent }, 'job failed');
      if (permanent) {
        await finish('dead_letter', message);
        await queue.bury(jobId, message);
        if (job.document_id) {
          // Keep serving the previous version when there is one.
          await d.db.query(`UPDATE documents SET status = CASE WHEN active_version_id IS NULL THEN 'failed' ELSE 'ready' END, error = $2, updated_at = now() WHERE id = $1`, [job.document_id, message]);
          await publish(d.redis, { org_id: job.org_id, kb_id: job.kb_id, type: 'document', payload: { document_id: job.document_id, status: 'failed', error: message } });
        }
      } else await finish('failed', message); // the sweep below delivers it again after a backoff
    } finally { clearInterval(beat); }
  }

  const worker = new Worker<IngestJob>(QUEUE_NAME, (j) => handle(j.data.jobId), { connection, concurrency: d.config.WORKER_CONCURRENCY, lockDuration: 60_000 });
  worker.on('error', (err) => d.log.error({ err }, 'queue error'));

  /** Postgres is the truth: anything unfinished that Redis no longer knows about is delivered again. */
  async function sweep() {
    const due = await d.db.query(`SELECT id FROM processing_jobs WHERE
        (status = 'running' AND heartbeat_at < now() - make_interval(secs => $1)) OR
        (status = 'queued' AND created_at < now() - interval '5 seconds') OR
        (status = 'failed' AND heartbeat_at < now() - make_interval(secs => least(300, 5 * power(3, attempts - 1))::int))
      ORDER BY created_at LIMIT 1000`, [d.config.JOB_STALE_SECONDS]);
    for (const j of due) await queue.deliver(j.id);
    for (const kb of await pendingKnowledgeBases(d.db)) await projectPending(d.db, d.graph, kb);
    await d.db.query('DELETE FROM sessions WHERE expires_at < now()');
  }
  let sweeping = false;
  const tick = () => { if (sweeping) return; sweeping = true; sweep().catch((err) => d.log.error({ err }, 'sweep failed')).finally(() => { sweeping = false; }); };
  const timer = setInterval(tick, 5_000);
  tick();

  return {
    handle, sweep,
    async close() { clearInterval(timer); stop.abort(); await worker.close(); },
  };
}
