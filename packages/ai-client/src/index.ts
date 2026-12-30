/** Typed client for the Python processor. Every response is re-validated on this side. */
import { z } from 'zod';
import {
  AdjudicationSchema, ExtractionResultSchema, ParseResponseSchema, PermanentError, QueryPlanSchema, SynthesisSchema, UsageSchema,
  type Ontology,
} from '@kg/shared';
import type { Queryable, SecretBox } from '@kg/database';

/** Per-organization provider choice. Null fields fall back to the processor's environment. */
export type LlmSettings = { provider: string | null; model: string | null; baseUrl: string | null; apiKey: string | null };
const NO_SETTINGS: LlmSettings = { provider: null, model: null, baseUrl: null, apiKey: null };

export async function loadLlmSettings(db: Queryable, box: SecretBox, orgId: string): Promise<LlmSettings> {
  const r = await db.one('SELECT * FROM organization_settings WHERE org_id = $1', [orgId]);
  if (!r?.llm_provider) return NO_SETTINGS;
  return { provider: r.llm_provider, model: r.llm_model, baseUrl: r.llm_base_url, apiKey: r.llm_key_encrypted ? box.open(r.llm_key_encrypted) : null };
}

const withUsage = <T extends z.ZodType>(s: T) => z.object({ result: s, usage: UsageSchema });
const EmbedSchema = z.object({ model: z.string(), dim: z.number().int(), vectors: z.array(z.array(z.number())) });
const InfoSchema = z.object({
  status: z.string(), llm_provider: z.string(), llm_model: z.string(), llm_configured: z.boolean(),
  embedding_model: z.string(), embedding_dim: z.number(),
});

const ontologyPayload = (o: Ontology) => ({
  entity_types: o.entityTypes,
  relation_types: [...o.relations.values()].map((r) => ({
    name: r.name, description: r.description, verb: r.verb, symmetric: r.symmetric, source_types: r.sourceTypes, target_types: r.targetTypes,
  })),
});

export class AiClient {
  constructor(private base: string, private token: string, private llm: LlmSettings = NO_SETTINGS) {}
  withSettings(llm: LlmSettings) { return new AiClient(this.base, this.token, llm); }

  private async call<T extends z.ZodType>(path: string, body: unknown, schema: T, timeoutMs: number, raw?: { type: string; data: Buffer }): Promise<z.infer<T>> {
    const headers: Record<string, string> = { 'x-internal-token': this.token, 'content-type': raw?.type ?? 'application/json' };
    if (this.llm.provider) headers['x-llm-provider'] = this.llm.provider;
    if (this.llm.model) headers['x-llm-model'] = this.llm.model;
    if (this.llm.baseUrl) headers['x-llm-base-url'] = this.llm.baseUrl;
    if (this.llm.apiKey) headers['x-llm-key'] = this.llm.apiKey;
    const res = await fetch(`${this.base}${path}`, {
      method: 'POST', headers, body: raw ? new Uint8Array(raw.data) : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text();
      let msg = text.slice(0, 500);
      try { const d = JSON.parse(text).detail; msg = typeof d === 'string' ? d : JSON.stringify(d).slice(0, 500); } catch { /* not JSON */ }
      if (res.status === 422 || res.status === 400) throw new PermanentError(msg);
      throw new Error(`Processor ${path} returned ${res.status}: ${msg}`);
    }
    return schema.parse(await res.json());
  }

  parse(data: Buffer, format: string, filename: string) {
    return this.call(`/v1/parse?format=${encodeURIComponent(format)}&filename=${encodeURIComponent(filename)}`, null, ParseResponseSchema, 180_000, { type: 'application/octet-stream', data });
  }
  extract(input: { text: string; section: string | null; document_title: string; document_date: string | null }, ontology: Ontology) {
    return this.call('/v1/extract', { ...input, ontology: ontologyPayload(ontology) }, withUsage(ExtractionResultSchema), 300_000);
  }
  adjudicate(a: { name: string; type: string; context: string[] }, b: { name: string; type: string; context: string[] }) {
    return this.call('/v1/adjudicate', { a, b }, withUsage(AdjudicationSchema), 60_000);
  }
  plan(question: string, knownEntities: string[], ontology: Ontology) {
    return this.call('/v1/plan', { question, known_entities: knownEntities, ontology: ontologyPayload(ontology) }, withUsage(QueryPlanSchema), 90_000);
  }
  synthesize(input: { question: string; findings: string[]; evidence: { id: string; text: string; source: string }[] }) {
    return this.call('/v1/synthesize', input, withUsage(SynthesisSchema), 120_000);
  }
  embed(texts: string[], kind: 'document' | 'query') {
    return this.call('/v1/embed', { texts, kind }, EmbedSchema, 120_000);
  }
  async info() {
    const res = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Processor health returned ${res.status}`);
    return InfoSchema.parse(await res.json());
  }
}
