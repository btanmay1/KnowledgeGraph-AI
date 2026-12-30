/**
 * The ontology is the single source of truth for what can be extracted, how relationships
 * read, and which ones contradict each other. Knowledge bases extend it with custom types.
 */
import { z } from 'zod';

export const ENTITY_TYPES = [
  'Person', 'Organization', 'Product', 'Service', 'Location', 'Event', 'Technology',
  'Concept', 'Date', 'FinancialInstrument', 'Department', 'Document',
] as const;

export const RELATION_NAME = /^[A-Z][A-Z0-9_]{1,48}$/;
export const ENTITY_TYPE_NAME = /^[A-Z][A-Za-z0-9]{1,48}$/;

export const RelationTypeSchema = z.object({
  name: z.string().regex(RELATION_NAME),
  category: z.enum(['ownership', 'employment', 'geographic', 'business', 'structural', 'custom']),
  description: z.string().max(400),
  /** Verb phrase used when a fact is rendered as text: "<source> <verb> <target>". */
  verb: z.string().max(60),
  symmetric: z.boolean().default(false),
  /** At any one time a target can have only one source, e.g. a company has one acquirer. */
  exclusiveTarget: z.boolean().default(false),
  /** A→B and B→A cannot both hold at the same time. */
  antisymmetric: z.boolean().default(false),
  /** The fact is an event at a point in time rather than a state that lasts. */
  event: z.boolean().default(false),
  sourceTypes: z.array(z.string()).default([]),
  targetTypes: z.array(z.string()).default([]),
});
export type RelationType = z.infer<typeof RelationTypeSchema>;

const r = (x: z.input<typeof RelationTypeSchema>): RelationType => RelationTypeSchema.parse(x);

export const BASE_RELATIONS: RelationType[] = [
  r({ name: 'ACQUIRED', category: 'ownership', verb: 'acquired', event: true, antisymmetric: true, exclusiveTarget: true, description: 'Source bought target outright.' }),
  r({ name: 'OWNS', category: 'ownership', verb: 'owns', antisymmetric: true, description: 'Source holds all or part of target. Attribute: percentage.' }),
  r({ name: 'SUBSIDIARY_OF', category: 'ownership', verb: 'is a subsidiary of', antisymmetric: true, description: 'Source is controlled by target.' }),
  r({ name: 'INVESTED_IN', category: 'ownership', verb: 'invested in', event: true, description: 'Source put capital into target without control. Attribute: amount.' }),
  r({ name: 'FOUNDED', category: 'employment', verb: 'founded', event: true, antisymmetric: true, description: 'Source person or organization established target.' }),
  r({ name: 'EMPLOYED_BY', category: 'employment', verb: 'works for', antisymmetric: true, sourceTypes: ['Person'], description: 'Source person holds a position at target. Attribute: role.' }),
  r({ name: 'LOCATED_IN', category: 'geographic', verb: 'is located in', antisymmetric: true, targetTypes: ['Location'], description: 'Source is based in or sits within target.' }),
  r({ name: 'MANUFACTURES', category: 'business', verb: 'manufactures', antisymmetric: true, description: 'Source makes target product.' }),
  r({ name: 'SUPPLIES_TO', category: 'business', verb: 'supplies', description: 'Source provides goods, parts or services to target. Attribute: item.' }),
  r({ name: 'PARTNERS_WITH', category: 'business', verb: 'partners with', symmetric: true, description: 'Formal partnership.' }),
  r({ name: 'COMPETES_WITH', category: 'business', verb: 'competes with', symmetric: true, description: 'Rivals in a market.' }),
  r({ name: 'WORKS_WITH', category: 'business', verb: 'works with', symmetric: true, description: 'Collaboration weaker than a partnership.' }),
  r({ name: 'PART_OF', category: 'structural', verb: 'is part of', antisymmetric: true, description: 'Source is a component, division or member of target.' }),
  r({ name: 'DEPENDS_ON', category: 'structural', verb: 'depends on', description: 'Source needs target to function.' }),
  r({ name: 'CREATED_BY', category: 'structural', verb: 'was created by', antisymmetric: true, description: 'Source product, technology or document was made by target.' }),
  r({ name: 'RELATED_TO', category: 'structural', verb: 'is related to', symmetric: true, description: 'A stated link that no other type describes.' }),
];

export const CustomOntologySchema = z.object({
  entity_types: z.array(z.string().regex(ENTITY_TYPE_NAME)).max(50).default([]),
  relation_types: z.array(RelationTypeSchema).max(50).default([]),
});
export type CustomOntology = z.infer<typeof CustomOntologySchema>;

export type RelationOption = { type: string; direction: 'out' | 'in' };

export class Ontology {
  readonly entityTypes: string[];
  readonly relations: Map<string, RelationType>;
  constructor(custom?: Partial<CustomOntology> | null) {
    this.entityTypes = [...new Set([...ENTITY_TYPES, ...(custom?.entity_types ?? [])])];
    this.relations = new Map(BASE_RELATIONS.map((x) => [x.name, x]));
    for (const x of custom?.relation_types ?? []) this.relations.set(x.name, RelationTypeSchema.parse(x));
  }
  has(type: string) { return this.relations.has(type); }
  get(type: string): RelationType {
    const t = this.relations.get(type);
    if (!t) throw new Error(`Unknown relationship type: ${type}`);
    return t;
  }
  verb(type: string) { return this.relations.get(type)?.verb ?? type.toLowerCase().replaceAll('_', ' '); }
  allowsTypes(type: string, sourceType: string, targetType: string) {
    const t = this.get(type);
    return (!t.sourceTypes.length || t.sourceTypes.includes(sourceType)) &&
      (!t.targetTypes.length || t.targetTypes.includes(targetType));
  }
}

/** Different ways a text can state the same connection. Used to widen a query step that found nothing. */
export const EQUIVALENCE_FAMILIES: RelationOption[][] = [
  [{ type: 'OWNS', direction: 'out' }, { type: 'SUBSIDIARY_OF', direction: 'in' }, { type: 'ACQUIRED', direction: 'out' }],
  [{ type: 'SUPPLIES_TO', direction: 'out' }, { type: 'DEPENDS_ON', direction: 'in' }],
  [{ type: 'MANUFACTURES', direction: 'out' }, { type: 'CREATED_BY', direction: 'in' }],
  [{ type: 'PARTNERS_WITH', direction: 'out' }, { type: 'WORKS_WITH', direction: 'out' }],
];

export function relaxOptions(options: RelationOption[]): RelationOption[] {
  const flip = (o: RelationOption): RelationOption => ({ type: o.type, direction: o.direction === 'out' ? 'in' : 'out' });
  const key = (o: RelationOption) => `${o.type}:${o.direction}`;
  const seen = new Set(options.map(key));
  const out: RelationOption[] = [];
  for (const o of options) {
    for (const fam of EQUIVALENCE_FAMILIES) {
      for (const variant of [fam, fam.map(flip)]) {
        if (!variant.some((v) => key(v) === key(o))) continue;
        for (const v of variant) if (!seen.has(key(v))) { seen.add(key(v)); out.push(v); }
      }
    }
  }
  return out;
}
