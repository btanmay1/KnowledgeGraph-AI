import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { docPrefix, sha256, versionPrefix, type Row } from '@kg/database';
import { fetchUrl, filenameForUrl, FORMATS, sanitizeFilename, validateFile, type Format } from '@kg/document-parser';
import { Ledger, projectPending, type Scope } from '@kg/graph-engine';
import { AppError, badRequest, conflict, notFound, PARTIAL_DATE } from '@kg/shared';
import { publish } from '@kg/queue';
import { audit, authorizeKb, authorizeRow, principalOf, visibleKb, type Context } from '../context.ts';
import { Id, IdParams, Page, page } from '../schemas.ts';

const COLS = `d.id, d.kb_id AS knowledge_base_id, d.folder_id, d.title, d.filename, d.format, d.source_url, d.status, d.error, d.reliability, d.published_at, d.metadata, d.flags, d.active_version_id, d.created_at, d.updated_at,
  v.version, v.size_bytes, v.page_count, v.char_count, v.stats`;
const LATEST = `LEFT JOIN LATERAL (SELECT * FROM document_versions x WHERE x.document_id = d.id ORDER BY (x.id = d.active_version_id) DESC NULLS LAST, x.version DESC LIMIT 1) v ON true`;
const JOB = `(SELECT jsonb_build_object('id', j.id, 'status', j.status, 'stage', j.stage, 'progress', j.progress, 'attempts', j.attempts, 'error', j.error) FROM processing_jobs j WHERE j.document_id = d.id ORDER BY j.created_at DESC LIMIT 1) AS job`;

export const documentRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const { db, store, queue, config } = ctx;

  /** Stores the file and creates the document or its next version. The bytes are saved before any row points at them. */
  async function ingest(req: FastifyRequest, scope: Scope, f: { name: string; data: Buffer; folderId: string | null; sourceUrl?: string }) {
    const filename = sanitizeFilename(f.name);
    const format = validateFile(filename, f.data, config.MAX_UPLOAD_MB * 1048576);
    const hash = sha256(f.data);
    const existing = await db.one(`SELECT d.id, d.status, (SELECT sha256 FROM document_versions v WHERE v.document_id = d.id ORDER BY version DESC LIMIT 1) AS sha FROM documents d WHERE d.kb_id = $1 AND d.folder_id IS NOT DISTINCT FROM $2 AND d.filename = $3`, [scope.kbId, f.folderId, filename]);
    if (existing?.sha === hash && existing.status !== 'failed') return { id: existing.id as string, filename, status: 'unchanged' as const };
    const docId = (existing?.id as string) ?? crypto.randomUUID(), versionId = crypto.randomUUID();
    const key = `${versionPrefix(scope.orgId, scope.kbId, docId, versionId)}/original${path.extname(filename).toLowerCase()}`;
    await store.put(key, f.data, FORMATS[format].mime);
    const p = principalOf(req);
    const { jobId, version } = await db.tx(async (q) => {
      if (!existing) await q.query('INSERT INTO documents (id, org_id, kb_id, folder_id, title, filename, format, source_url, created_by) VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)', [docId, scope.orgId, scope.kbId, f.folderId, filename, format, f.sourceUrl ?? null, p.userId]);
      else await q.query(`UPDATE documents SET status = 'queued', error = NULL, format = $2, source_url = coalesce($3, source_url), updated_at = now() WHERE id = $1`, [docId, format, f.sourceUrl ?? null]);
      return addVersion(q, req, scope, { docId, versionId, sha: hash, size: f.data.length, mime: FORMATS[format].mime, key }, existing ? 'document.new_version' : 'document.upload', filename);
    }).catch((e) => { throw e.code === '23505' ? conflict(`${filename} is being uploaded twice at once`) : e; });
    await queue.deliver(jobId);
    return { id: docId, filename, status: existing ? ('new_version' as const) : ('created' as const), version, job_id: jobId };
  }
  async function addVersion(q: { one: typeof db.one; query: typeof db.query }, req: FastifyRequest, scope: Scope, v: { docId: string; versionId: string; sha: string; size: number; mime: string; key: string }, action: string, filename: string) {
    await q.query('SELECT 1 FROM documents WHERE id = $1 FOR UPDATE', [v.docId]);
    const r = await q.one(`INSERT INTO document_versions (id, org_id, kb_id, document_id, version, sha256, size_bytes, mime, original_key) SELECT $1,$2,$3,$4, coalesce(max(version), 0) + 1, $5,$6,$7,$8 FROM document_versions WHERE document_id = $4 RETURNING version`,
      [v.versionId, scope.orgId, scope.kbId, v.docId, v.sha, v.size, v.mime, v.key]);
    const jobId = await queue.create(q, { ...scope, kind: 'ingest', documentId: v.docId, versionId: v.versionId });
    await audit(q, req, action, { type: 'document', id: v.docId, detail: { filename, version: r!.version } });
    return { jobId, version: r!.version as number };
  }
  const checkFolder = async (kbId: string, folderId: string | null) => {
    if (folderId && !(await db.one('SELECT 1 FROM folders WHERE id = $1 AND kb_id = $2', [folderId, kbId]))) throw notFound('Folder');
  };

  app.post('/documents/upload', { schema: { tags: ['Documents'], summary: 'Upload one or more files', description: 'multipart/form-data. Send `knowledge_base_id` and optional `folder_id` fields before the `files`. A file with a known name becomes a new version. Each file succeeds or fails on its own.', consumes: ['multipart/form-data'] } }, async (req, reply) => {
    principalOf(req);
    if (!req.isMultipart()) throw badRequest('Send the files as multipart/form-data');
    let scope: Scope | null = null, folderId: string | null = null;
    const results: Row[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'field') {
        const value = String(part.value);
        if (part.fieldname === 'knowledge_base_id') scope = (await authorizeKb(ctx, req, parseId(value, 'knowledge_base_id'), 'editor')).scope;
        if (part.fieldname === 'folder_id' && value) { if (!scope) throw badRequest('Send knowledge_base_id before folder_id'); folderId = parseId(value, 'folder_id'); await checkFolder(scope.kbId, folderId); }
        continue;
      }
      if (!scope) throw badRequest('Send the knowledge_base_id field before the files');
      try {
        const data = await part.toBuffer().catch((e) => { throw e.code === 'FST_REQ_FILE_TOO_LARGE' ? new AppError(422, 'file_too_large', `${part.filename}: the file is larger than ${config.MAX_UPLOAD_MB} MB`) : e; });
        results.push(await ingest(req, scope, { name: part.filename, data, folderId }));
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        results.push({ filename: part.filename, status: 'rejected', error: { code: e.code, message: e.message } });
      }
    }
    if (!results.length) throw badRequest('No files were sent');
    const ok = results.some((r) => r.status !== 'rejected');
    return reply.status(ok ? 202 : 422).send({ items: results });
  });

  app.post('/documents/from-url', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags: ['Documents'], summary: 'Fetch a public web page or file', body: z.object({ knowledge_base_id: Id, folder_id: Id.nullable().default(null), url: z.url().max(2000) }) } }, async (req, reply) => {
    const { scope } = await authorizeKb(ctx, req, req.body.knowledge_base_id, 'editor');
    await checkFolder(scope.kbId, req.body.folder_id);
    const r = await fetchUrl(req.body.url, config.MAX_UPLOAD_MB * 1048576);
    return reply.status(202).send(await ingest(req, scope, { name: filenameForUrl(r.finalUrl, r.contentType), data: r.data, folderId: req.body.folder_id, sourceUrl: r.finalUrl }));
  });

  app.get('/documents', { schema: { tags: ['Documents'], summary: 'List documents', querystring: Page.extend({ knowledge_base_id: Id.optional(), folder_id: z.union([Id, z.literal('root')]).optional(), status: z.enum(['queued', 'processing', 'ready', 'failed']).optional(), format: z.enum(Object.keys(FORMATS) as [Format, ...Format[]]).optional(), search: z.string().max(200).optional(), sort: z.enum(['created_at', 'updated_at', 'title']).default('created_at') }) } }, async (req) => {
    const p = principalOf(req), f = req.query;
    if (f.knowledge_base_id) await authorizeKb(ctx, req, f.knowledge_base_id, 'viewer');
    const params: unknown[] = [p.orgId, p.userId];
    const w = [visibleKb(p)];
    const add = (sql: (n: string) => string, v: unknown) => { params.push(v); w.push(sql(`$${params.length}`)); };
    if (f.knowledge_base_id) add((n) => `d.kb_id = ${n}`, f.knowledge_base_id);
    if (f.folder_id === 'root') w.push('d.folder_id IS NULL'); else if (f.folder_id) add((n) => `d.folder_id = ${n}`, f.folder_id);
    if (f.status) add((n) => `d.status = ${n}`, f.status);
    if (f.format) add((n) => `d.format = ${n}`, f.format);
    if (f.search) add((n) => `(d.title ILIKE ${n} OR d.filename ILIKE ${n})`, `%${f.search.replace(/[\\%_]/g, '\\$&')}%`);
    params.push(f.limit, f.offset);
    return page(await db.query(`SELECT ${COLS}, ${JOB}, count(*) OVER () AS total FROM documents d JOIN knowledge_bases k ON k.id = d.kb_id ${LATEST} WHERE ${w.join(' AND ')}
      ORDER BY d.${f.sort} ${f.sort === 'title' ? 'ASC' : 'DESC'}, d.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params), f);
  });

  app.get('/documents/:id', { schema: { tags: ['Documents'], summary: 'One document with versions and extraction statistics', params: IdParams } }, async (req) => {
    const { row } = await authorizeRow(ctx, req, 'documents', req.params.id, 'viewer', 'Document');
    const d = await db.one(`SELECT ${COLS}, ${JOB} FROM documents d ${LATEST} WHERE d.id = $1`, [row.id]);
    const versions = await db.query('SELECT id, version, sha256, size_bytes, page_count, char_count, stats, created_at, parsed_key IS NOT NULL AS has_text FROM document_versions WHERE document_id = $1 ORDER BY version DESC', [row.id]);
    const rejected = await db.query(`SELECT r->>'item' AS item, r->>'reason' AS reason FROM chunk_extractions x, jsonb_array_elements(x.rejected) r WHERE x.version_id = $1 LIMIT 50`, [row.active_version_id]);
    return { ...d, versions, rejected_extractions: rejected };
  });

  app.patch('/documents/:id', { schema: { tags: ['Documents'], summary: 'Edit title, folder, publication date or source reliability', params: IdParams, body: z.object({ title: z.string().trim().min(1).max(300), folder_id: Id.nullable(), published_at: z.string().regex(PARTIAL_DATE).nullable(), reliability: z.number().min(0).max(1) }).partial() } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'documents', req.params.id, 'editor', 'Document');
    const b = req.body;
    if (b.folder_id) await checkFolder(scope.kbId, b.folder_id);
    const pick = <K extends keyof typeof b>(k: K, old: unknown) => (b[k] === undefined ? old : b[k]);
    await db.kbTx(scope.kbId, async (q) => {
      await q.query('UPDATE documents SET title = $2, folder_id = $3, published_at = $4, reliability = $5, updated_at = now() WHERE id = $1', [row.id, pick('title', row.title), pick('folder_id', row.folder_id), pick('published_at', row.published_at), pick('reliability', row.reliability)])
        .catch((e) => { throw e.code === '23505' ? conflict('That folder already has a file with this name') : e; });
      await q.query(`INSERT INTO graph_outbox (org_id, kb_id, kind, ref_id) VALUES ($1,$2,'document',$3)`, [scope.orgId, scope.kbId, row.id]);
      if (b.reliability !== undefined || b.published_at !== undefined) { // both feed confidence and conflict text
        const ledger = await Ledger.open(q, scope);
        await ledger.recompute((await q.query('SELECT DISTINCT source_entity_id AS source, type, target_entity_id AS target FROM relationship_evidence WHERE document_id = $1', [row.id])) as any);
        await ledger.refreshEntities((await q.query('SELECT DISTINCT entity_id FROM entity_mentions WHERE document_id = $1', [row.id])).map((r) => r.entity_id));
      }
      await audit(q, req, 'document.update', { type: 'document', id: row.id, detail: b });
    });
    await project(req, scope);
    return { ok: true };
  });

  app.delete('/documents/:id', { schema: { tags: ['Documents'], summary: 'Delete a document and every fact that only it supported', params: IdParams } }, async (req) => {
    const { row, scope } = await authorizeRow(ctx, req, 'documents', req.params.id, 'editor', 'Document');
    await db.kbTx(scope.kbId, async (q) => {
      await (await Ledger.open(q, scope)).removeDocument(row.id);
      await audit(q, req, 'document.delete', { type: 'document', id: row.id, detail: { title: row.title } });
    });
    await store.deletePrefix(docPrefix(scope.orgId, scope.kbId, row.id));
    await project(req, scope);
    return { ok: true };
  });

  app.post('/documents/:id/reprocess', { schema: { tags: ['Documents'], summary: 'Process the latest file again as a new version', params: IdParams } }, async (req, reply) => {
    const { row, scope } = await authorizeRow(ctx, req, 'documents', req.params.id, 'editor', 'Document');
    if (['queued', 'processing'].includes(row.status)) throw conflict('This document is already being processed');
    const last = (await db.one('SELECT * FROM document_versions WHERE document_id = $1 ORDER BY version DESC LIMIT 1', [row.id]))!;
    const { jobId, version } = await db.tx(async (q) => {
      await q.query(`UPDATE documents SET status = 'queued', error = NULL, updated_at = now() WHERE id = $1`, [row.id]);
      return addVersion(q, req, scope, { docId: row.id, versionId: crypto.randomUUID(), sha: last.sha256, size: last.size_bytes, mime: last.mime, key: last.original_key }, 'document.reprocess', row.filename);
    });
    await queue.deliver(jobId);
    return reply.status(202).send({ job_id: jobId, version });
  });

  const versionOf = async (doc: Row, id?: string) => {
    const v = id ? await db.one('SELECT * FROM document_versions WHERE id = $1 AND document_id = $2', [id, doc.id])
      : await db.one('SELECT * FROM document_versions WHERE document_id = $1 ORDER BY (id = $2) DESC NULLS LAST, version DESC LIMIT 1', [doc.id, doc.active_version_id]);
    if (!v) throw notFound('Document version');
    return v;
  };
  const VersionQuery = z.object({ version_id: Id.optional() });

  app.get('/documents/:id/content', { schema: { tags: ['Documents'], summary: 'Normalised text with sections, pages and the evidence found in it', params: IdParams, querystring: VersionQuery } }, async (req) => {
    const { row } = await authorizeRow(ctx, req, 'documents', req.params.id, 'viewer', 'Document');
    const v = await versionOf(row, req.query.version_id);
    if (!v.parsed_key) throw new AppError(409, 'not_parsed', row.error ?? 'The text of this document is not available yet');
    const { text, sections, pages, blocks } = JSON.parse((await store.get(v.parsed_key)).toString('utf8'));
    const evidence = await db.query(`SELECT e.id, e.relationship_id, e.char_start, e.char_end, e.type, s.canonical_name AS source, t.canonical_name AS target FROM relationship_evidence e JOIN entities_metadata s ON s.id = e.source_entity_id JOIN entities_metadata t ON t.id = e.target_entity_id WHERE e.version_id = $1 ORDER BY e.char_start`, [v.id]);
    return { document_id: row.id, version_id: v.id, version: v.version, current: v.id === row.active_version_id, title: row.title, format: row.format, text, sections, pages, blocks: blocks.map((b: Row) => ({ kind: b.kind, start: b.start, end: b.end, page: b.page, level: b.level })), evidence };
  });

  app.get('/documents/:id/file', { schema: { tags: ['Documents'], summary: 'The original file', params: IdParams, querystring: VersionQuery } }, async (req, reply) => {
    const { row } = await authorizeRow(ctx, req, 'documents', req.params.id, 'viewer', 'Document');
    const v = await versionOf(row, req.query.version_id);
    // Only PDFs open in place. Uploaded HTML must never run on this origin.
    const inline = v.mime === 'application/pdf';
    return reply.type(inline ? v.mime : 'application/octet-stream').header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.filename)}`)
      .header('x-content-type-options', 'nosniff').header('content-security-policy', inline ? "default-src 'none'; object-src 'self'; plugin-types application/pdf; frame-ancestors 'self'" : "default-src 'none'; sandbox").send(await store.get(v.original_key));
  });

  /** The outbox already guarantees the graph catches up, so a failure here only delays it. */
  async function project(req: FastifyRequest, scope: Scope) {
    await projectPending(db, ctx.graph, scope.kbId).catch((err) => req.log.warn({ err }, 'graph projection deferred to the worker'));
    await publish(ctx.redis, { org_id: scope.orgId, kb_id: scope.kbId, type: 'graph', payload: { changed: true } });
  }
};

const parseId = (v: string, name: string) => { const r = Id.safeParse(v); if (!r.success) throw badRequest(`${name} must be a UUID`); return r.data; };
