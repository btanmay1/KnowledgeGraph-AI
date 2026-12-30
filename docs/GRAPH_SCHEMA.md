# Graph schema

Neo4j holds a projection of the Postgres evidence ledger. Everything here can be rebuilt with
`POST /api/v1/knowledge-bases/:id/rebuild`.

## Nodes

| Label | Key properties |
|---|---|
| `:Entity` | `id, org_id, kb_id, name, name_norm, type, description, confidence, aliases, updated_at` |
| `:Entity:Concept` | entity whose type is `Concept` or `Technology` |
| `:Entity:Event` | entity whose type is `Event` |
| `:Evidence` | `id, org_id, kb_id, relationship_id, passage, page, char_start, char_end, confidence` |
| `:Document` | `id, org_id, kb_id, title` |

## Relationships

```
(:Entity)-[:ACQUIRED|OWNS|... {fact}]->(:Entity)
(:Entity)-[:SUPPORTED_BY {relationship_id}]->(:Evidence)
(:Evidence)-[:EXTRACTED_FROM]->(:Document)
```

A Neo4j edge cannot point at a node, so a fact edge carries `id` and its evidence nodes carry the
matching `relationship_id`. Both end entities also link to the evidence.

Fact edge properties: `id, org_id, kb_id, type, confidence, valid_from, valid_to, status
(current|historical|uncertain), attributes (JSON), evidence_count, has_conflict`.

Dates are ISO strings with their original precision (`2021`, `2021-03`, `2021-03-14`).

## Ontology

Defined in `packages/shared/src/ontology.ts`, extensible per knowledge base.

| Category | Types |
|---|---|
| ownership | ACQUIRED, OWNS, SUBSIDIARY_OF, INVESTED_IN |
| employment | EMPLOYED_BY, FOUNDED |
| geographic | LOCATED_IN |
| business | MANUFACTURES, SUPPLIES_TO, PARTNERS_WITH, COMPETES_WITH, WORKS_WITH |
| structural | PART_OF, DEPENDS_ON, CREATED_BY, RELATED_TO |

Each type declares its direction, whether it is symmetric, and whether a target can have only one
source at a time (used by conflict detection). Custom types must match `^[A-Z][A-Z0-9_]{1,48}$`.

## Constraints and indexes

Unique `Entity.id`, `Evidence.id`, `Document.id`; range indexes on `(kb_id, name_norm)`,
`(kb_id, type)`, `Evidence(kb_id, relationship_id)`.

## Traversal limits

| Setting | Default | Hard ceiling |
|---|---|---|
| `GRAPH_MAX_DEPTH` | 6 | 8 |
| `GRAPH_MAX_RESULTS` | 500 | 2000 |
| `GRAPH_TIMEOUT_MS` | 5000 | 30000 |

Limits are clamped in `Neo4jGraphStore`; callers cannot raise them. Traversals expand one hop per
query with a per-node fan-out cap, and each query runs with a transaction timeout.
