# Database

PostgreSQL 16+ with `vector` and `pg_trgm`. Migrations are plain SQL in
`packages/database/migrations`, applied in order under an advisory lock and recorded in `schema_migrations`.

| Area | Tables |
|---|---|
| Identity | `users`, `organizations`, `organization_members`, `sessions`, `api_keys`, `organization_settings`, `audit_logs` |
| Knowledge bases | `knowledge_bases`, `knowledge_base_members`, `folders` |
| Documents | `documents`, `document_versions`, `document_chunks`, `embeddings_metadata`, `processing_jobs`, `chunk_extractions` |
| Ledger | `entities_metadata`, `entity_aliases`, `entity_mentions`, `relationships`, `relationship_evidence` |
| Curation | `resolution_candidates`, `entity_merges`, `conflicts` |
| Projection | `graph_outbox` |
| Query | `query_history`, `reasoning_traces`, `claims`, `citations` |

## Rules

- Every tenant table has `org_id` and, where it applies, `kb_id`, with an index that starts with it.
- `entity_mentions` and `relationship_evidence` are ground truth. `relationships` and `conflicts` are derived, except for `review_status` and conflict resolutions, which are human decisions and survive recomputation.
- `entity_mentions.original_entity_id` and `relationship_evidence.original_*_id` never change. A merge rewrites only the current pointer, so a split can restore the earlier state.
- `citations` store a copy of the passage, so past answers stay readable after a document is deleted.
- Character offsets are Unicode code unit offsets into the version's normalised text, which is stored with the original in object storage.

## Vectors

`embeddings_metadata.embedding` has no fixed dimension, because the embedding model is configurable.
Partial HNSW indexes exist for 384, 1024 and 1536 dimensions. Searches filter by
`kb_id`, `model` and `dim`, with `hnsw.iterative_scan` on so tenant filters do not starve recall.
