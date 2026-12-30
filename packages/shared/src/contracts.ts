/** Contracts between the TypeScript services and the Python processor. Both sides validate. */
import { z } from 'zod';
import { PARTIAL_DATE } from './dates.ts';

const partialDate = z.string().regex(PARTIAL_DATE).nullable();

// ---- parse ----
export const ParsedBlockSchema = z.object({
  kind: z.enum(['heading', 'paragraph', 'list_item', 'table_row', 'code']),
  text: z.string(),
  page: z.number().int().positive().nullable(),
  level: z.number().int().min(1).max(6).nullable(),
});
export const ParseResponseSchema = z.object({
  title: z.string().nullable(),
  blocks: z.array(ParsedBlockSchema),
  page_count: z.number().int().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  warnings: z.array(z.string()),
});
export type ParsedBlock = z.infer<typeof ParsedBlockSchema>;
export type ParseResponse = z.infer<typeof ParseResponseSchema>;

// ---- extract ----
export const ExtractedEntitySchema = z.object({
  name: z.string().min(1).max(300),
  type: z.string(),
  aliases: z.array(z.string().max(300)).default([]),
  description: z.string().max(1000).default(''),
  attributes: z.array(z.object({ key: z.string().max(80), value: z.string().max(500) })).default([]),
  confidence: z.number().min(0).max(1),
});
export const ExtractedRelationSchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  type: z.string(),
  description: z.string().max(1000).default(''),
  evidence_quote: z.string().min(1),
  confidence: z.number().min(0).max(1),
  valid_from: partialDate,
  valid_to: partialDate,
  attributes: z.array(z.object({ key: z.string().max(80), value: z.string().max(500) })).default([]),
  negated: z.boolean().default(false),
});
export const ExtractionResultSchema = z.object({
  entities: z.array(ExtractedEntitySchema),
  relationships: z.array(ExtractedRelationSchema),
});
export type ExtractedEntity = z.infer<typeof ExtractedEntitySchema>;
export type ExtractedRelation = z.infer<typeof ExtractedRelationSchema>;
export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;

export const UsageSchema = z.object({
  provider: z.string(), model: z.string(),
  input_tokens: z.number().default(0), output_tokens: z.number().default(0),
});
export type Usage = z.infer<typeof UsageSchema>;

// ---- entity adjudication ----
export const AdjudicationSchema = z.object({
  decision: z.enum(['same', 'different', 'unsure']),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
});
export type Adjudication = z.infer<typeof AdjudicationSchema>;

// ---- query plan ----
export const INTENTS = ['multi_hop', 'lookup', 'comparison', 'connection', 'temporal', 'dependency', 'open'] as const;
export const PlanPatternSchema = z.object({
  id: z.string(),
  question: z.string().max(400),
  from: z.string(),
  to: z.string(),
  options: z.array(z.object({ type: z.string(), direction: z.enum(['out', 'in']) })).min(1).max(8),
  /** Follow the relation repeatedly: ownership chains, indirect dependencies. */
  transitive: z.boolean().default(false),
  /** Extra constraint on this step's date, e.g. "acquired in 2021". */
  year: z.string().regex(/^\d{4}$/).nullable().default(null),
  /** Position or detail the edge must mention: "CEO", "battery cells". */
  qualifier: z.string().max(80).nullable().default(null),
  /** With `transitive`: keep only the far end of each chain, e.g. "ultimate parent". */
  terminal_only: z.boolean().default(false),
});
export const QueryPlanSchema = z.object({
  intent: z.enum(INTENTS),
  anchors: z.array(z.object({ var: z.string(), mention: z.string().min(1) })).max(6),
  variables: z.array(z.object({ var: z.string(), label: z.string(), entity_type: z.string().nullable() })).max(12),
  patterns: z.array(PlanPatternSchema).max(8),
  answer_vars: z.array(z.string()).max(4),
  operation: z.enum(['list', 'count', 'compare_count', 'compare_date', 'compare_value', 'exists', 'connect', 'summarize']),
  time: z.object({ mode: z.enum(['any', 'current', 'historical', 'as_of']), date: partialDate }).default({ mode: 'any', date: null }),
  notes: z.string().default(''),
});
export type PlanPattern = z.infer<typeof PlanPatternSchema>;
export type QueryPlan = z.infer<typeof QueryPlanSchema>;

// ---- synthesis ----
export const CLAIM_KINDS = ['stated', 'inferred', 'hypothesis', 'conflicting', 'unsupported'] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];
export const SynthesisSchema = z.object({
  sufficient: z.boolean(),
  answer: z.string(),
  claims: z.array(z.object({
    text: z.string().min(1),
    kind: z.enum(CLAIM_KINDS),
    evidence_ids: z.array(z.string()),
  })),
  missing: z.string().default(''),
});
export type Synthesis = z.infer<typeof SynthesisSchema>;

// ---- jobs ----
export const STAGES = ['parse', 'chunk', 'extract', 'embed', 'integrate', 'project', 'validate'] as const;
export type Stage = (typeof STAGES)[number];
export const JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'dead_letter', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const QUEUE_NAME = 'ingestion';
export const DEAD_LETTER_QUEUE = 'ingestion-dead';
export const EVENTS_CHANNEL = 'kg:events';
export type PlatformEvent = {
  org_id: string; kb_id: string | null;
  type: 'job' | 'document' | 'graph' | 'query';
  payload: Record<string, unknown>;
};
export const ROLES = ['viewer', 'editor', 'admin', 'owner'] as const;
export type Role = (typeof ROLES)[number];
export function roleAtLeast(have: Role, need: Role) { return ROLES.indexOf(have) >= ROLES.indexOf(need); }
