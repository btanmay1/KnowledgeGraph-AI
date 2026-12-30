import { performance } from 'node:perf_hooks';
import { loadLlmSettings, type AiClient } from '@kg/ai-client';
import { insertMany, toVector, versionPrefix, type Database, type ObjectStore, type Row, type SecretBox } from '@kg/database';
import { chunkDocument, detectInjection, normalizeDocument, pageAt, type NormalizedDocument } from '@kg/document-parser';
import { EntityResolver, groundExtraction, groupMentions, type Grounded, type LocalEntity } from '@kg/entity-extractor';
import { Ledger, projectPending, type EvidenceRowInput, type GraphStore, type MentionInput } from '@kg/graph-engine';
import { withSpan, type Logger } from '@kg/observability';
import { publish, type Redis } from '@kg/queue';
import { isPartialDate, normalizeName, Ontology, PermanentError, STAGES, type Config, type Stage } from '@kg/shared';

export type Deps = { config: Config; db: Database; store: ObjectStore; graph: GraphStore; ai: AiClient; box: SecretBox; redis: Redis; log: Logger };
export type StoredDocument = NormalizedDocument & { title: string | null; warnings: string[] };

/** The job stopped being relevant: the document was deleted or a newer version arrived. */
export class Superseded extends Error {}

export class Pipeline {
  private ai: AiClient;
  constructor(private d: Deps, private job: Row, private signal: AbortSignal) { this.ai = d.ai; }

  async run() {
    this.ai = this.d.ai.withSettings(await loadLlmSettings(this.d.db, this.d.box, this.job.org_id));
    if (this.job.kind === 'rebuild') return this.rebuild();
    const done = new Set<string>(this.job.completed_stages);
    await this.setDocument('processing');
    for (const [i, stage] of STAGES.entries()) {
      if (done.has(stage)) continue;
      await this.progress(stage, i / STAGES.length);
      const t = performance.now();
      await withSpan(`ingest.${stage}`, { 'kg.job': this.job.id, 'kg.document': this.job.document_id }, () => this[stage]());
      const r = await this.d.db.one(`UPDATE processing_jobs SET completed_stages = array_append(completed_stages, $2), stage_ms = stage_ms || jsonb_build_object($2::text, $3::int), heartbeat_at = now() WHERE id = $1 RETURNING id`,
        [this.job.id, stage, Math.round(performance.now() - t)]);
      if (!r) throw new Superseded('The document was deleted');
    }
  }

  private async progress(stage: Stage | 'rebuild', fraction: number) {
    if (this.signal.aborted) throw new Error('Worker is shutting down');
    const r = await this.d.db.one('UPDATE processing_jobs SET stage = $2, progress = $3, heartbeat_at = now() WHERE id = $1 RETURNING id', [this.job.id, stage, fraction]);
    if (!r) throw new Superseded('The document was deleted');
    await this.emit('job', { job_id: this.job.id, document_id: this.job.document_id, status: 'running', stage, progress: fraction });
  }
  private emit(type: 'job' | 'document' | 'graph', payload: Row) { return publish(this.d.redis, { org_id: this.job.org_id, kb_id: this.job.kb_id, type, payload }); }
  private async setDocument(status: string, error: string | null = null) {
    await this.d.db.query('UPDATE documents SET status = $2, error = $3, updated_at = now() WHERE id = $1', [this.job.document_id, status, error]);
    await this.emit('document', { document_id: this.job.document_id, status, error });
  }
  private get scope() { return { orgId: this.job.org_id as string, kbId: this.job.kb_id as string }; }

  private async version() {
    const v = await this.d.db.one(`SELECT v.*, d.format, d.filename, d.title, d.published_at, d.metadata, k.ontology,
        (SELECT max(version) FROM document_versions x WHERE x.document_id = v.document_id) AS latest
      FROM document_versions v JOIN documents d ON d.id = v.document_id JOIN knowledge_bases k ON k.id = v.kb_id WHERE v.id = $1`, [this.job.version_id]);
    if (!v) throw new Superseded('The document was deleted');
    if (v.latest > v.version) throw new Superseded('A newer version was uploaded');
    return v;
  }
  private async stored(v: Row): Promise<StoredDocument> { return JSON.parse((await this.d.store.get(v.parsed_key)).toString('utf8')); }

  // --- stages ---------------------------------------------------------------
  async parse() {
    const v = await this.version();
    const parsed = await this.ai.parse(await this.d.store.get(v.original_key), v.format, v.filename);
    const doc = normalizeDocument(parsed.blocks);
    const key = `${versionPrefix(this.scope.orgId, this.scope.kbId, v.document_id, v.id)}/parsed.json`;
    await this.d.store.put(key, Buffer.from(JSON.stringify({ ...doc, title: parsed.title, warnings: parsed.warnings } satisfies StoredDocument)), 'application/json');
    const meta = parsed.metadata as Record<string, unknown>;
    const date = [meta.date, meta['article:published_time'], meta.created].map((x) => (typeof x === 'string' ? x.slice(0, 10) : null)).find(isPartialDate) ?? null;
    await this.d.db.query('UPDATE document_versions SET parsed_key = $2, page_count = $3, char_count = $4 WHERE id = $1', [v.id, key, parsed.page_count, doc.text.length]);
    await this.d.db.query(`UPDATE documents SET title = CASE WHEN title = filename AND $2::text IS NOT NULL THEN $2 ELSE title END, published_at = coalesce(published_at, $3),
        metadata = metadata || $4::jsonb, flags = $5::jsonb WHERE id = $1`,
      [v.document_id, parsed.title?.slice(0, 300) ?? null, date, JSON.stringify(meta), JSON.stringify([
        ...parsed.warnings.map((w) => ({ kind: 'parser', message: w })), ...detectInjection(doc.text).map((m) => ({ kind: 'prompt_injection', message: m })),
      ])]);
  }

  async chunk() {
    const v = await this.version();
    const chunks = chunkDocument(await this.stored(v), v.id);
    await insertMany(this.d.db, 'document_chunks', chunks.map((c) => ({ ...c, org_id: v.org_id, kb_id: v.kb_id, document_id: v.document_id, version_id: v.id })), 'ON CONFLICT (id) DO NOTHING');
  }

  /** Saved chunk by chunk, so a restart repeats only the chunks that were in flight. */
  async extract() {
    const v = await this.version();
    const ontology = new Ontology(v.ontology);
    const todo = await this.d.db.query('SELECT c.* FROM document_chunks c LEFT JOIN chunk_extractions x ON x.chunk_id = c.id WHERE c.version_id = $1 AND x.chunk_id IS NULL ORDER BY c.ordinal', [v.id]);
    const total = (await this.d.db.one('SELECT count(*) AS n FROM document_chunks WHERE version_id = $1', [v.id]))!.n as number;
    let finished = total - todo.length, lastReport = 0;
    const usage = { input_tokens: 0, output_tokens: 0, calls: 0, provider: '', model: '' };
    await pool(todo, this.d.config.EXTRACT_CONCURRENCY, async (c) => {
      if (this.signal.aborted) throw new Error('Worker is shutting down');
      const r = await this.ai.extract({ text: c.content, section: c.section, document_title: v.title, document_date: v.published_at }, ontology);
      const { grounded, rejected } = groundExtraction(c.content, r.result, ontology);
      await this.d.db.query('INSERT INTO chunk_extractions (chunk_id, version_id, kb_id, extractor, result, rejected) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (chunk_id) DO NOTHING',
        [c.id, v.id, v.kb_id, `${r.usage.provider}:${r.usage.model}`, JSON.stringify(grounded), JSON.stringify(rejected)]);
      usage.input_tokens += r.usage.input_tokens; usage.output_tokens += r.usage.output_tokens; usage.calls++;
      usage.provider = r.usage.provider; usage.model = r.usage.model;
      finished++;
      if (Date.now() - lastReport > 1000) { lastReport = Date.now(); await this.progress('extract', (STAGES.indexOf('extract') + finished / total) / STAGES.length); }
    });
    if (usage.calls) await this.d.db.query('UPDATE processing_jobs SET usage = $2 WHERE id = $1', [this.job.id, JSON.stringify(usage)]);
  }

  async embed() {
    const v = await this.version();
    const model = (await this.ai.info()).embedding_model;
    const todo = await this.d.db.query('SELECT c.id, c.section, c.content FROM document_chunks c LEFT JOIN embeddings_metadata e ON e.chunk_id = c.id AND e.model = $2 WHERE c.version_id = $1 AND e.chunk_id IS NULL ORDER BY c.ordinal', [v.id, model]);
    for (let i = 0; i < todo.length; i += 64) {
      const batch = todo.slice(i, i + 64);
      const r = await this.ai.embed(batch.map((c) => c.content), 'document');
      await insertMany(this.d.db, 'embeddings_metadata', batch.map((c, j) => ({ chunk_id: c.id, org_id: v.org_id, kb_id: v.kb_id, model: r.model, dim: r.dim, embedding: toVector(r.vectors[j]!) })), 'ON CONFLICT (chunk_id, model) DO NOTHING');
      await this.progress('embed', (STAGES.indexOf('embed') + (i + batch.length) / todo.length) / STAGES.length);
    }
  }

  async integrate() {
    const v = await this.version();
    const doc = await this.stored(v);
    const rows = await this.d.db.query('SELECT c.id, c.char_start, c.section, c.content, x.result, x.extractor FROM chunk_extractions x JOIN document_chunks c ON c.id = x.chunk_id WHERE x.version_id = $1 ORDER BY c.ordinal', [v.id]);
    const around = (text: string, start: number) => text.slice(Math.max(0, start - 150), start + 250);
    const locals: LocalEntity[] = rows.flatMap((r) => (r.result as Grounded).entities.map((e) => ({ ...e, chunkId: r.id, chunkOffset: r.char_start, context: around(r.content, e.start) })));
    const groups = groupMentions(locals, rows.flatMap((r) => (r.result as Grounded).relations));
    const vectors: number[][] = [];
    let model = '';
    for (let i = 0; i < groups.length; i += 128) {
      const r = await this.ai.embed(groups.slice(i, i + 128).map((g) => `${g.name} (${g.type}). ${g.members[0]!.context}`), 'document');
      vectors.push(...r.vectors); model = r.model;
    }
    const { summary, review } = await this.d.db.kbTx(this.scope.kbId, async (q) => {
      // Checked again under the lock: a delete or a newer version may have won the race.
      const now = await q.one('SELECT (SELECT max(version) FROM document_versions WHERE document_id = $1) AS latest FROM documents WHERE id = $1 AND status <> \'deleting\'', [v.document_id]);
      if (!now || now.latest !== v.version) throw new Superseded('The document changed while it was processed');
      const resolver = new EntityResolver(q, this.scope, { embed: (t) => this.ai.embed(t, 'document'), adjudicate: async (a, b) => (await this.ai.adjudicate(a, b)).result });
      const res = await resolver.resolve(groups, { model, vectors });
      const byMember = new Map(groups.flatMap((g) => g.members.map((m) => [m, res.ids.get(g)!] as const)));
      const byChunk = Map.groupBy(locals, (l) => l.chunkId);
      const mentions: MentionInput[] = locals.map((l) => ({
        entity_id: byMember.get(l)!.entityId, original_id: byMember.get(l)!.originalId, surface: l.name, type: l.type, aliases: l.aliases, description: l.description, attributes: l.attributes,
        confidence: l.confidence, chunk_id: l.chunkId, char_start: l.chunkOffset + l.start, char_end: l.chunkOffset + l.end, page: pageAt(doc, l.chunkOffset + l.start),
      }));
      const evidence: EvidenceRowInput[] = rows.flatMap((r) => (r.result as Grounded).relations.map((rel) => {
        const end = (n: string) => byMember.get(byChunk.get(r.id)!.find((l) => normalizeName(l.name) === normalizeName(n))!)!;
        const s = end(rel.source), t = end(rel.target);
        return {
          source: s.entityId, target: t.entityId, original_source: s.originalId, original_target: t.originalId, type: rel.type, chunk_id: r.id, passage: rel.passage, section: r.section,
          page: pageAt(doc, r.char_start + rel.start), char_start: r.char_start + rel.start, char_end: r.char_start + rel.end, description: rel.description, attributes: rel.attributes,
          confidence: rel.confidence, valid_from: rel.valid_from, valid_to: rel.valid_to, negated: rel.negated, extractor: r.extractor,
        };
      }));
      const ledger = await Ledger.open(q, this.scope);
      await ledger.replaceDocument(v.document_id, v.id, mentions, evidence);
      await q.query('UPDATE documents SET active_version_id = $2 WHERE id = $1', [v.document_id, v.id]);
      await q.query('DELETE FROM document_chunks WHERE document_id = $1 AND version_id <> $2', [v.document_id, v.id]);
      return { summary: { mentions: mentions.length, evidence: evidence.length, entities: groups.length, new_entities: res.created }, review: res.review };
    });
    await this.d.db.query('UPDATE document_versions SET stats = stats || $2::jsonb WHERE id = $1', [v.id, JSON.stringify({ ...summary, review_candidates: review })]);
  }

  async project() {
    const n = await projectPending(this.d.db, this.d.graph, this.scope.kbId);
    if (n) await this.emit('graph', { changed: n });
  }

  /** Confirms that what was stored matches the source, instead of assuming it. */
  async validate() {
    const v = await this.version();
    const doc = await this.stored(v);
    const ev = await this.d.db.query('SELECT id, passage, char_start, char_end, relationship_id FROM relationship_evidence WHERE version_id = $1', [v.id]);
    const broken = ev.filter((e) => doc.text.slice(e.char_start, e.char_end) !== e.passage || !e.relationship_id);
    if (broken.length) throw new PermanentError(`${broken.length} evidence records do not match the source text`);
    const s = (await this.d.db.one(`SELECT (SELECT count(*) FROM document_chunks WHERE version_id = $1) AS chunks,
      (SELECT count(*) FROM document_chunks c WHERE c.version_id = $1 AND NOT EXISTS (SELECT 1 FROM embeddings_metadata e WHERE e.chunk_id = c.id)) AS unembedded,
      (SELECT coalesce(sum(jsonb_array_length(rejected)), 0) FROM chunk_extractions WHERE version_id = $1) AS rejected,
      (SELECT count(DISTINCT relationship_id) FROM relationship_evidence WHERE version_id = $1) AS relationships`, [v.id]))!;
    if (s.unembedded > 0) throw new Error(`${s.unembedded} chunks have no embedding`);
    await this.d.db.query('UPDATE document_versions SET stats = stats || $2::jsonb WHERE id = $1', [v.id, JSON.stringify({ chunks: s.chunks, rejected_extractions: Number(s.rejected), relationships: s.relationships })]);
    await this.setDocument('ready');
  }

  private async rebuild() {
    await this.progress('rebuild', 0.1);
    const t = performance.now();
    await this.d.db.kbTx(this.scope.kbId, async (q) => (await Ledger.open(q, this.scope)).rebuild());
    await this.progress('rebuild', 0.5);
    await projectPending(this.d.db, this.d.graph, this.scope.kbId);
    await this.d.db.query(`UPDATE processing_jobs SET stage_ms = jsonb_build_object('rebuild', $2::int) WHERE id = $1`, [this.job.id, Math.round(performance.now() - t)]);
    await this.emit('graph', { rebuilt: true });
  }
}

/** Runs `fn` over items with limited concurrency; the first failure stops new work. */
export async function pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>) {
  let next = 0, failed: unknown;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length && !failed) { const x = items[next++]!; try { await fn(x); } catch (e) { failed ??= e; } }
  }));
  if (failed) throw failed;
}
