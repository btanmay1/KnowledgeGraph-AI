import neo4j, { type Driver, type ManagedTransaction } from 'neo4j-driver';
import { AppError, lower, RELATION_NAME, upper, type Config, type RelationOption } from '@kg/shared';
import type { Scope } from './ledger.ts';

export type GraphNode = { id: string; name: string; type: string; description: string; confidence: number; aliases: string[]; degree?: number };
export type GraphEdge = {
  id: string; source: string; target: string; type: string; confidence: number; valid_from: string | null; valid_to: string | null;
  valid_to_inferred: boolean; status: 'current' | 'historical' | 'uncertain'; attributes: Record<string, string>; evidence_count: number; has_conflict: boolean;
};
export type EdgeFilter = {
  types?: string[]; minConfidence?: number;
  /** `current` keeps facts that hold today, `as_of` facts that held on the date. */
  time?: { mode: 'any' | 'current' | 'historical' | 'as_of'; date: string | null };
};
export type Subgraph = { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean };
export type GraphPath = { nodes: GraphNode[]; edges: GraphEdge[] };
export type NeighborStep = { from: string; to: string; edge: GraphEdge };

export type EntityProjection = { id: string; name: string; name_norm: string; type: string; description: string; confidence: number; aliases: string[] };
export type FactProjection = Omit<GraphEdge, 'has_conflict'> & {
  has_conflict: boolean;
  evidence: { id: string; document_id: string; passage: string; page: number | null; char_start: number; char_end: number; confidence: number }[];
};

/** All reads and writes name their tenant. There is deliberately no unscoped method. */
export interface GraphStore {
  init(): Promise<void>;
  neighbors(s: Scope, ids: string[], options: RelationOption[] | null, f: EdgeFilter, perNode?: number): Promise<{ steps: NeighborStep[]; truncated: boolean }>;
  subgraph(s: Scope, centers: string[], depth: number, f: EdgeFilter, limit?: number): Promise<Subgraph>;
  paths(s: Scope, from: string, to: string, maxDepth: number, k: number, f: EdgeFilter): Promise<GraphPath[]>;
  overview(s: Scope, f: EdgeFilter & { entityTypes?: string[] }, limit?: number): Promise<Subgraph>;
  centrality(s: Scope, limit: number): Promise<{ node: GraphNode; degree: number; pagerank: number }[]>;
  counts(s: Scope): Promise<{ entities: number; relationships: number; evidence: number }>;
  upsertEntities(s: Scope, rows: EntityProjection[]): Promise<void>;
  upsertDocuments(s: Scope, rows: { id: string; title: string }[]): Promise<void>;
  replaceFacts(s: Scope, touched: { id: string; source: string; type: string; target: string }[], live: FactProjection[]): Promise<void>;
  deleteNodes(s: Scope, label: 'Entity' | 'Document', ids: string[]): Promise<void>;
  clear(s: Scope): Promise<void>;
  health(): Promise<void>;
  close(): Promise<void>;
}

const HARD = { depth: 8, results: 2000, timeout: 30_000 };
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.floor(v)));
const typeName = (t: string) => { if (!RELATION_NAME.test(t)) throw new AppError(400, 'bad_request', `Invalid relationship type ${t}`); return t; };

export class Neo4jGraphStore implements GraphStore {
  private driver: Driver;
  readonly limits: { depth: number; results: number; timeout: number };
  private indexed = new Set<string>();
  constructor(c: Pick<Config, 'NEO4J_URI' | 'NEO4J_USER' | 'NEO4J_PASSWORD' | 'GRAPH_MAX_DEPTH' | 'GRAPH_MAX_RESULTS' | 'GRAPH_TIMEOUT_MS'>) {
    this.driver = neo4j.driver(c.NEO4J_URI, neo4j.auth.basic(c.NEO4J_USER, c.NEO4J_PASSWORD), {
      disableLosslessIntegers: true, maxConnectionPoolSize: 50, connectionAcquisitionTimeout: 10_000, connectionTimeout: 5_000,
    });
    this.limits = { depth: clamp(c.GRAPH_MAX_DEPTH, 1, HARD.depth), results: clamp(c.GRAPH_MAX_RESULTS, 1, HARD.results), timeout: clamp(c.GRAPH_TIMEOUT_MS, 100, HARD.timeout) };
  }

  private async read(cypher: string, params: Record<string, unknown>): Promise<Record<string, any>[]> {
    const session = this.driver.session({ defaultAccessMode: neo4j.session.READ });
    try {
      return await session.executeRead(async (tx: ManagedTransaction) => (await tx.run(cypher, params)).records.map((r) => r.toObject()), { timeout: this.limits.timeout });
    } catch (e) {
      if (String((e as { code?: string }).code).includes('TransactionTimedOut')) throw new AppError(504, 'graph_timeout', 'The graph query took too long. Reduce the depth or add filters.');
      throw e;
    } finally { await session.close(); }
  }
  private async write(steps: { cypher: string; params: Record<string, unknown> }[]) {
    const session = this.driver.session();
    try { await session.executeWrite(async (tx) => { for (const s of steps) await tx.run(s.cypher, s.params); }, { timeout: 60_000 }); }
    finally { await session.close(); }
  }

  async init() {
    const session = this.driver.session();
    try {
      for (const l of ['Entity', 'Evidence', 'Document']) await session.run(`CREATE CONSTRAINT ${l.toLowerCase()}_id IF NOT EXISTS FOR (n:${l}) REQUIRE n.id IS UNIQUE`);
      await session.run('CREATE INDEX entity_kb_name IF NOT EXISTS FOR (n:Entity) ON (n.kb_id, n.name_norm)');
      await session.run('CREATE INDEX entity_kb_type IF NOT EXISTS FOR (n:Entity) ON (n.kb_id, n.type)');
      await session.run('CREATE INDEX evidence_rel IF NOT EXISTS FOR (n:Evidence) ON (n.kb_id, n.relationship_id)');
      await session.run('CREATE INDEX document_kb IF NOT EXISTS FOR (n:Document) ON (n.kb_id)');
      await session.run('CALL db.awaitIndexes(60)');
    } finally { await session.close(); }
  }
  async health() { await this.driver.verifyConnectivity(); }
  async close() { await this.driver.close(); }

  private filter(s: Scope, f: EdgeFilter) {
    const t = f.time ?? { mode: 'any', date: null };
    const where = ['r.kb_id = $kb', 'r.org_id = $org', 'r.confidence >= $minConfidence'];
    if (t.mode === 'current') where.push(`r.status <> 'historical'`);
    if (t.mode === 'historical') where.push(`r.status = 'historical'`);
    if (t.mode === 'as_of' && t.date) where.push('(r.from_key IS NULL OR r.from_key <= $asOfEnd) AND (r.to_key IS NULL OR r.to_key >= $asOfStart)');
    return {
      where: where.join(' AND '), types: f.types?.length ? `:${f.types.map(typeName).join('|')}` : '',
      params: { kb: s.kbId, org: s.orgId, minConfidence: f.minConfidence ?? 0, asOfStart: t.date ? lower(t.date) : null, asOfEnd: t.date ? upper(t.date) : null },
    };
  }

  async neighbors(s: Scope, ids: string[], options: RelationOption[] | null, f: EdgeFilter, perNode = 100) {
    if (!ids.length) return { steps: [], truncated: false };
    const base = this.filter(s, f);
    const cap = clamp(perNode, 1, this.limits.results);
    const arms = options === null ? [{ dir: 'both', types: base.types || ':!SUPPORTED_BY' }]
      : (['out', 'in'] as const).map((dir) => ({ dir, types: options.filter((o) => o.direction === dir).map((o) => typeName(o.type)).join('|') })).filter((a) => a.types).map((a) => ({ dir: a.dir, types: `:${a.types}` }));
    const branch = arms.map((a) => `WITH n MATCH (n)${a.dir === 'in' ? '<' : ''}-[r${a.types}]-${a.dir === 'out' ? '>' : ''}(m:Entity) WHERE ${base.where} AND m.kb_id = $kb RETURN r, m`).join(' UNION ');
    const rows = await this.read(`
      MATCH (n:Entity) WHERE n.id IN $ids AND n.kb_id = $kb AND n.org_id = $org
      CALL { ${branch} }
      WITH n, r, m ORDER BY r.confidence DESC, r.id
      WITH n, collect({ r: properties(r), type: type(r), s: startNode(r).id, t: endNode(r).id, m: m.id }) AS all
      UNWIND all[0..$cap] AS x
      RETURN n.id AS from, x.m AS to, x.r AS r, x.type AS type, x.s AS s, x.t AS t, size(all) > $cap AS cut LIMIT $limit`,
      { ...base.params, ids: ids.slice(0, this.limits.results), cap: neo4j.int(cap), limit: neo4j.int(this.limits.results) });
    return { steps: rows.map((x) => ({ from: x.from, to: x.to, edge: toEdge(x.r, x.type, x.s, x.t) })), truncated: rows.length >= this.limits.results || rows.some((x) => x.cut) };
  }

  private async nodes(s: Scope, ids: string[]): Promise<GraphNode[]> {
    if (!ids.length) return [];
    const rows = await this.read(`MATCH (n:Entity) WHERE n.id IN $ids AND n.kb_id = $kb AND n.org_id = $org
      RETURN properties(n) AS n, COUNT { (n)-[:!SUPPORTED_BY]-(:Entity) } AS degree`, { ids, kb: s.kbId, org: s.orgId });
    return rows.map((r) => toNode(r.n, r.degree));
  }

  /** Breadth-first and bounded: each hop is one query with a fan-out cap. */
  async subgraph(s: Scope, centers: string[], depth: number, f: EdgeFilter, limit = 100): Promise<Subgraph> {
    const max = clamp(limit, 1, this.limits.results), d = clamp(depth, 0, this.limits.depth);
    const seen = new Set((await this.nodes(s, centers)).map((n) => n.id));
    const edges = new Map<string, GraphEdge>();
    let frontier = [...seen], truncated = false;
    for (let hop = 0; hop < d && frontier.length && seen.size < max; hop++) {
      const r = await this.neighbors(s, frontier, null, f, Math.max(10, Math.ceil((max - seen.size) / frontier.length) * 2));
      truncated ||= r.truncated;
      const next: string[] = [];
      for (const st of r.steps) {
        if (!seen.has(st.to)) {
          if (seen.size >= max) { truncated = true; continue; }
          seen.add(st.to);
          next.push(st.to);
        }
        edges.set(st.edge.id, st.edge);
      }
      frontier = next;
    }
    return { nodes: await this.nodes(s, [...seen]), edges: [...edges.values()], truncated };
  }

  async paths(s: Scope, from: string, to: string, maxDepth: number, k: number, f: EdgeFilter): Promise<GraphPath[]> {
    if (from === to) return [];
    const base = this.filter(s, f);
    const d = clamp(maxDepth, 1, this.limits.depth);
    const rows = await this.read(`
      MATCH (a:Entity {id: $from}), (b:Entity {id: $to}) WHERE a.kb_id = $kb AND b.kb_id = $kb AND a.org_id = $org AND b.org_id = $org
      MATCH p = SHORTEST ${clamp(k, 1, 20)} (a) ((:Entity)-[r${base.types || ':!SUPPORTED_BY'} WHERE ${base.where}]-(m:Entity WHERE m.kb_id = $kb)){1,${d}} (b)
      WHERE all(i IN range(0, size(nodes(p)) - 1) WHERE NOT nodes(p)[i] IN nodes(p)[i + 1..])
      RETURN [n IN nodes(p) | properties(n)] AS nodes, [e IN relationships(p) | { r: properties(e), type: type(e), s: startNode(e).id, t: endNode(e).id }] AS edges`,
      { ...base.params, from, to });
    return rows.map((r) => ({ nodes: r.nodes.map((n: any) => toNode(n)), edges: r.edges.map((e: any) => toEdge(e.r, e.type, e.s, e.t)) }))
      .sort((a, b) => a.edges.length - b.edges.length || score(b) - score(a));
  }

  /** The best-connected entities and the edges among them: the starting view for a large graph. */
  async overview(s: Scope, f: EdgeFilter & { entityTypes?: string[] }, limit = 60): Promise<Subgraph> {
    const base = this.filter(s, f);
    const max = clamp(limit, 1, this.limits.results);
    const top = await this.read(`MATCH (n:Entity) WHERE n.kb_id = $kb AND n.org_id = $org ${f.entityTypes?.length ? 'AND n.type IN $entityTypes' : ''}
      WITH n, COUNT { (n)-[:!SUPPORTED_BY]-(:Entity) } AS degree ORDER BY degree DESC, n.id LIMIT $limit RETURN properties(n) AS n, degree`,
      { kb: s.kbId, org: s.orgId, entityTypes: f.entityTypes ?? [], limit: neo4j.int(max + 1) });
    const nodes = top.slice(0, max).map((r) => toNode(r.n, r.degree));
    const rows = await this.read(`MATCH (a:Entity)-[r${base.types || ':!SUPPORTED_BY'}]->(b:Entity) WHERE a.id IN $ids AND b.id IN $ids AND ${base.where}
      RETURN properties(r) AS r, type(r) AS type, a.id AS s, b.id AS t LIMIT $limit`, { ...base.params, ids: nodes.map((n) => n.id), limit: neo4j.int(this.limits.results) });
    return { nodes, edges: rows.map((x) => toEdge(x.r, x.type, x.s, x.t)), truncated: top.length > max };
  }

  async centrality(s: Scope, limit: number) {
    const CAP = 200_000;
    const rows = await this.read(`MATCH (a:Entity)-[r:!SUPPORTED_BY]->(b:Entity) WHERE a.kb_id = $kb AND a.org_id = $org AND r.kb_id = $kb RETURN a.id AS s, b.id AS t LIMIT $cap`, { kb: s.kbId, org: s.orgId, cap: neo4j.int(CAP) });
    const adj = new Map<string, string[]>();
    const link = (a: string, b: string) => { const l = adj.get(a); if (l) l.push(b); else adj.set(a, [b]); };
    for (const { s: a, t: b } of rows) { link(a, b); link(b, a); }
    const n = adj.size;
    let rank = new Map([...adj.keys()].map((k) => [k, 1 / n]));
    for (let i = 0; i < 25 && n; i++) {
      const next = new Map([...adj.keys()].map((k) => [k, 0.15 / n]));
      for (const [k, out] of adj) for (const o of out) next.set(o, next.get(o)! + (0.85 * rank.get(k)!) / out.length);
      rank = next;
    }
    const top = [...rank].sort((a, b) => b[1] - a[1]).slice(0, clamp(limit, 1, 100));
    const nodes = new Map((await this.nodes(s, top.map(([id]) => id))).map((x) => [x.id, x]));
    return top.filter(([id]) => nodes.has(id)).map(([id, pagerank]) => ({ node: nodes.get(id)!, degree: adj.get(id)!.length, pagerank }));
  }

  async counts(s: Scope) {
    const [r] = await this.read(`RETURN COUNT { MATCH (n:Entity) WHERE n.kb_id = $kb AND n.org_id = $org } AS entities,
      COUNT { MATCH (n:Entity)-[r:!SUPPORTED_BY]->(:Entity) WHERE n.kb_id = $kb AND n.org_id = $org AND r.kb_id = $kb } AS relationships,
      COUNT { MATCH (n:Evidence) WHERE n.kb_id = $kb } AS evidence`, { kb: s.kbId, org: s.orgId });
    return r as { entities: number; relationships: number; evidence: number };
  }

  // --- projection -----------------------------------------------------------
  async upsertEntities(s: Scope, rows: EntityProjection[]) {
    if (!rows.length) return;
    await this.write([{
      cypher: `UNWIND $rows AS x MERGE (n:Entity {id: x.id})
        SET n += { org_id: $org, kb_id: $kb, name: x.name, name_norm: x.name_norm, type: x.type, description: x.description, confidence: x.confidence, aliases: x.aliases, updated_at: datetime() }
        REMOVE n:Concept:Event
        FOREACH (_ IN CASE WHEN x.type IN ['Concept','Technology'] THEN [1] ELSE [] END | SET n:Concept)
        FOREACH (_ IN CASE WHEN x.type = 'Event' THEN [1] ELSE [] END | SET n:Event)`,
      params: { rows, org: s.orgId, kb: s.kbId },
    }]);
  }
  async upsertDocuments(s: Scope, rows: { id: string; title: string }[]) {
    if (rows.length) await this.write([{ cypher: 'UNWIND $rows AS x MERGE (d:Document {id: x.id}) SET d += { org_id: $org, kb_id: $kb, title: x.title }', params: { rows, org: s.orgId, kb: s.kbId } }]);
  }

  async replaceFacts(s: Scope, touched: { id: string; source: string; type: string; target: string }[], live: FactProjection[]) {
    const p = { org: s.orgId, kb: s.kbId };
    const steps: { cypher: string; params: Record<string, unknown> }[] = [];
    for (const [type, rows] of Map.groupBy(touched, (t) => typeName(t.type))) {
      if (!this.indexed.has(type)) {
        const session = this.driver.session();
        try { await session.run(`CREATE INDEX fact_${type.toLowerCase()} IF NOT EXISTS FOR ()-[r:${type}]-() ON (r.id)`); } finally { await session.close(); }
        this.indexed.add(type);
      }
      steps.push({ cypher: `UNWIND $rows AS x MATCH (:Entity {id: x.source})-[r:${type} {id: x.id}]->(:Entity {id: x.target}) DELETE r`, params: { rows } });
    }
    steps.push({ cypher: 'UNWIND $ids AS id MATCH (e:Evidence {kb_id: $kb, relationship_id: id}) DETACH DELETE e', params: { ...p, ids: touched.map((t) => t.id) } });
    for (const [type, facts] of Map.groupBy(live, (f) => typeName(f.type))) {
      steps.push({
        cypher: `UNWIND $rows AS x MATCH (a:Entity {id: x.source, kb_id: $kb}), (b:Entity {id: x.target, kb_id: $kb}) CREATE (a)-[r:${type}]->(b) SET r = x.props, r.org_id = $org, r.kb_id = $kb
          WITH x, a, b UNWIND x.evidence AS v
          MERGE (e:Evidence {id: v.id}) SET e += v, e.org_id = $org, e.kb_id = $kb, e.relationship_id = x.props.id
          MERGE (a)-[:SUPPORTED_BY {relationship_id: x.props.id}]->(e) MERGE (b)-[:SUPPORTED_BY {relationship_id: x.props.id}]->(e)
          WITH e, v MATCH (d:Document {id: v.document_id, kb_id: $kb}) MERGE (e)-[:EXTRACTED_FROM]->(d)`,
        params: {
          ...p, rows: facts.map(({ evidence, source, target, type: _t, attributes, ...f }) => ({
            source, target, evidence, props: { ...f, attributes: JSON.stringify(attributes), from_key: f.valid_from ? lower(f.valid_from) : null, to_key: f.valid_to ? upper(f.valid_to) : null },
          })),
        },
      });
    }
    await this.write(steps);
  }
  async deleteNodes(s: Scope, label: 'Entity' | 'Document', ids: string[]) {
    if (ids.length) await this.write([{ cypher: `MATCH (n:${label}) WHERE n.id IN $ids AND n.kb_id = $kb DETACH DELETE n`, params: { ids, kb: s.kbId } }]);
  }
  async clear(s: Scope) {
    const session = this.driver.session();
    try { // batched so a large graph does not exhaust transaction memory
      for (const l of ['Evidence', 'Entity', 'Document']) await session.run(`MATCH (n:${l}) WHERE n.kb_id = $kb CALL { WITH n DETACH DELETE n } IN TRANSACTIONS OF 2000 ROWS`, { kb: s.kbId });
    } finally { await session.close(); }
  }
}

const score = (p: GraphPath) => p.edges.reduce((a, e) => a * e.confidence, 1);
function toNode(n: any, degree?: number): GraphNode {
  return { id: n.id, name: n.name, type: n.type, description: n.description ?? '', confidence: n.confidence, aliases: n.aliases ?? [], ...(degree === undefined ? {} : { degree }) };
}
function toEdge(r: any, type: string, source: string, target: string): GraphEdge {
  return {
    id: r.id, source, target, type, confidence: r.confidence, valid_from: r.valid_from ?? null, valid_to: r.valid_to ?? null, valid_to_inferred: !!r.valid_to_inferred,
    status: r.status, attributes: r.attributes ? JSON.parse(r.attributes) : {}, evidence_count: r.evidence_count, has_conflict: !!r.has_conflict,
  };
}
