# Architecture

## What this system is

A knowledge intelligence engine. It turns documents into a graph of facts in which every fact is
tied to the exact passage that states it, then answers questions by solving them **against that
graph**. The language model reads text and interprets questions. It never supplies facts.

Three rules shape everything else:

1. **No evidence, no fact.** A relationship is stored only when its quote is found verbatim in the source text.
2. **The graph finds the chain, not the model.** The model turns a question into a typed query plan; deterministic code executes the plan and records the edges it used.
3. **Derived state is disposable.** Postgres holds the evidence ledger. Facts, conflicts and the Neo4j graph can all be recomputed from it.

## Services

```
 browser / API client
        |
      nginx  ------------------ static web app (apps/web)
        |  /api, /ws
   apps/api  (Fastify)          auth, REST, WebSocket, runs queries
     |   |   |   \
     |   |   |    \------------ apps/processor (FastAPI, internal only)
     |   |   |                  parse, extract, plan, synthesize, embed
     |   |   Redis             BullMQ queues, cache, pub/sub, rate limits
     |   Neo4j                  graph projection, traversal
   Postgres + pgvector          system of record, FTS, vectors
        |
   apps/worker (BullMQ)         ingestion pipeline, outbox projector, recovery
        |
   object storage               originals, parsed text (filesystem or S3)
```

| Unit | Owns | Must not |
|---|---|---|
| `apps/web` | UI | hold business rules |
| `apps/api` | identity, permissions, HTTP contracts | parse documents or call an LLM directly |
| `apps/worker` | job lifecycle, stage order, retries | serve user traffic |
| `apps/processor` | everything model-shaped: parsing, LLM and embedding providers | touch a database; it is stateless |
| `packages/shared` | Zod contracts, ontology, plan schema | perform IO |
| `packages/database` | SQL, migrations, object storage, crypto | know about graphs or ranking |
| `packages/document-parser` | file validation, chunking, URL fetching | extract facts |
| `packages/entity-extractor` | grounding checks, entity resolution | write to Neo4j |
| `packages/graph-engine` | fact consolidation, conflicts, projection, traversal | rank text |
| `packages/retrieval-engine` | vector, keyword and graph retrieval, fusion, context budget | write anything |
| `packages/reasoning-engine` | plan validation, linking, plan execution, answer checks | invent edges |
| `packages/observability` | logs, traces | |

## Ingestion

```
upload -> validate -> [parse -> chunk -> extract -> embed -> integrate -> project -> validate]
          (API)        `------------------------- worker ---------------------------------'
```

The brief's fourteen steps map onto these stages: `parse` covers text extraction, layout,
normalisation and sections; `extract` covers entities and relationships; `integrate` covers entity
resolution and graph construction in the ledger; `project` writes Neo4j; keyword and vector indexes
update with their rows.

**Resumable.** Every stage persists its output before the job row advances. Extraction is saved per
chunk, so a restart repeats at most the chunk that was in flight. On start and every 30 seconds the
worker re-queues jobs whose heartbeat has gone stale.

**Idempotent.** Entity-independent IDs (chunks, evidence, facts, conflicts) are UUIDv5 of their content key.
Running a stage twice writes the same rows.

**Failure.** Retries use exponential backoff. After the last attempt the job is marked
`dead_letter`, copied to a dead-letter queue and can be retried from the UI. Permanent errors
(encrypted PDF, corrupt file) skip the retries.

**Concurrency.** Parsing, extraction and embedding run in parallel. `integrate` takes a Postgres
advisory lock per knowledge base, because two documents that both introduce "IBM" must not
create it twice.

## The evidence ledger

`relationship_evidence` and `entity_mentions` are the ground truth. For each
`(source, type, target)` triple, `consolidate()` groups its evidence into facts:

- statements with compatible dates and values support one fact and raise its confidence;
- statements with different values become **separate** facts. "Owns 60%" and "owns 75%" both survive;
- the function is pure and order-independent, so upload order cannot change the graph.

Upload, delete, reprocess, merge and split all do the same thing: change the evidence, then
recompute only the triples touched. This is how updates stay incremental and how deleting a document
removes exactly the facts that depended on it.

Changes reach Neo4j through a transactional outbox (`graph_outbox`), so a crash between the two
databases leaves a pending row, never silent drift. "Rebuild graph" replays the ledger.

## Query path

```
question
  -> plan        LLM -> typed graph pattern (variables, relation options, time scope, operation)
  -> validate    relation types in ontology, anchors really in the question, hop budget
  -> link        mention -> entity (exact, alias, normalised, trigram, embedding)
  -> execute     join patterns over Neo4j one hop at a time, beam-limited
  -> evidence    load ledger rows for every edge used; drop paths with an unsupported edge
  -> conflicts   attach open conflicts touching the path
  -> hybrid      vector + keyword + graph context, fused, token-budgeted
  -> synthesize  LLM writes claims that cite supplied evidence IDs
  -> verify      reject unknown citations and entities that are not in the evidence
```

If the plan cannot be satisfied, the answer says which link is missing. If the model's prose fails
verification, a deterministic template renders the verified path instead.

Each claim is labelled `stated`, `inferred`, `hypothesis`, `conflicting` or `unsupported`.

## Security

- Tenancy: every row and node carries `org_id` and `kb_id`. Repositories and the graph store take a scope object; there is no unscoped read method.
- Sessions are opaque random tokens, stored hashed, in an HttpOnly SameSite=Strict cookie. API keys are stored as SHA-256 hashes. Passwords use scrypt.
- Provider credentials are AES-256-GCM encrypted with a key from the environment.
- Documents are untrusted. They reach the model only as delimited data, the model has no tools, its output must match a schema, and every quote must exist in the source. Instruction-like text is flagged on the document.
- URL ingestion resolves DNS once, rejects private ranges on every redirect and pins the address it checked.

## Decisions

| # | Decision | Why | Trade-off |
|---|---|---|---|
| 1 | Postgres ledger, Neo4j projection | rebuilds, exact deletes, simple backup | two stores to keep in step, hence the outbox |
| 2 | pgvector, not Qdrant | transactional with chunks, one less service | Qdrant scales further; `VectorStore` is the seam |
| 3 | No LangChain or LlamaIndex | the needed surface is one structured-output call; both would hide the validation points | we own prompt and provider code |
| 4 | Plans are graph patterns, not generated Cypher | validated, bounded, tenant-safe | expressiveness limited to the plan schema |
| 5 | Relationship types are Neo4j types, checked against a strict pattern | index-backed typed traversal | type names cannot be Cypher parameters |
| 6 | The API runs queries, the worker runs ingestion | interactive latency is not queued behind bulk work | |
| 7 | Development `mock` provider is a rule-based extractor and planner | works offline and is honestly limited | it understands a small set of phrasings |
| 8 | Packages export TypeScript source, apps are bundled by esbuild | no inter-package build step | |
