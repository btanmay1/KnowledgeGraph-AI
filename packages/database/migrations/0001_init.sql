CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Identity ------------------------------------------------------------------
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  name text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email ON users (lower(email));

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organization_members (
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('viewer','editor','admin','owner')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX organization_members_user ON organization_members (user_id);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  created_by uuid REFERENCES users ON DELETE SET NULL,
  name text NOT NULL,
  prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  role text NOT NULL CHECK (role IN ('viewer','editor','admin')),
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_keys_org ON api_keys (org_id);

CREATE TABLE organization_settings (
  org_id uuid PRIMARY KEY REFERENCES organizations ON DELETE CASCADE,
  llm_provider text,
  llm_model text,
  llm_base_url text,
  llm_key_encrypted text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  actor_type text NOT NULL,
  actor_id uuid,
  action text NOT NULL,
  target_type text,
  target_id text,
  detail jsonb NOT NULL DEFAULT '{}',
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_org ON audit_logs (org_id, id DESC);

-- Knowledge bases -----------------------------------------------------------
CREATE TABLE knowledge_bases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  visibility text NOT NULL DEFAULT 'organization' CHECK (visibility IN ('organization','restricted')),
  ontology jsonb NOT NULL DEFAULT '{"entity_types":[],"relation_types":[]}',
  settings jsonb NOT NULL DEFAULT '{}',
  created_by uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX knowledge_bases_name ON knowledge_bases (org_id, lower(name));

CREATE TABLE knowledge_base_members (
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('viewer','editor','admin')),
  PRIMARY KEY (kb_id, user_id)
);

CREATE TABLE folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  parent_id uuid REFERENCES folders ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX folders_name ON folders (kb_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'), lower(name));

-- Documents -----------------------------------------------------------------
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  folder_id uuid REFERENCES folders ON DELETE SET NULL,
  title text NOT NULL,
  filename text NOT NULL,
  format text NOT NULL,
  source_url text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','ready','failed','deleting')),
  error text,
  -- 0..1 weight applied to evidence from this document
  reliability real NOT NULL DEFAULT 0.8 CHECK (reliability BETWEEN 0 AND 1),
  published_at text,
  metadata jsonb NOT NULL DEFAULT '{}',
  flags jsonb NOT NULL DEFAULT '[]',
  active_version_id uuid,
  created_by uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_kb ON documents (kb_id, created_at DESC);
CREATE INDEX documents_folder ON documents (folder_id);
CREATE UNIQUE INDEX documents_name ON documents (kb_id, coalesce(folder_id, '00000000-0000-0000-0000-000000000000'), filename);

CREATE TABLE document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents ON DELETE CASCADE,
  version int NOT NULL,
  sha256 text NOT NULL,
  size_bytes bigint NOT NULL,
  mime text NOT NULL,
  original_key text NOT NULL,
  parsed_key text,
  page_count int,
  char_count int,
  stats jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);
ALTER TABLE documents ADD FOREIGN KEY (active_version_id) REFERENCES document_versions ON DELETE SET NULL;

CREATE TABLE document_chunks (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions ON DELETE CASCADE,
  ordinal int NOT NULL,
  content text NOT NULL,
  section text,
  page_start int,
  page_end int,
  char_start int NOT NULL,
  char_end int NOT NULL,
  token_estimate int NOT NULL,
  -- searchable only once the version is active
  active boolean NOT NULL DEFAULT false,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(section,'') || ' ' || content)) STORED,
  UNIQUE (version_id, ordinal)
);
CREATE INDEX document_chunks_kb ON document_chunks (kb_id, document_id);
CREATE INDEX document_chunks_tsv ON document_chunks USING gin (tsv);

CREATE TABLE embeddings_metadata (
  chunk_id uuid NOT NULL REFERENCES document_chunks ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  model text NOT NULL,
  dim int NOT NULL,
  embedding vector NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chunk_id, model)
);
CREATE INDEX embeddings_kb ON embeddings_metadata (kb_id, model);
CREATE INDEX embeddings_384 ON embeddings_metadata USING hnsw ((embedding::vector(384)) vector_cosine_ops) WHERE dim = 384;
CREATE INDEX embeddings_1024 ON embeddings_metadata USING hnsw ((embedding::vector(1024)) vector_cosine_ops) WHERE dim = 1024;
CREATE INDEX embeddings_1536 ON embeddings_metadata USING hnsw ((embedding::vector(1536)) vector_cosine_ops) WHERE dim = 1536;

CREATE TABLE processing_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  document_id uuid REFERENCES documents ON DELETE CASCADE,
  version_id uuid REFERENCES document_versions ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('ingest','rebuild')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','dead_letter','cancelled')),
  stage text,
  completed_stages text[] NOT NULL DEFAULT '{}',
  progress real NOT NULL DEFAULT 0,
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 4,
  error text,
  stage_ms jsonb NOT NULL DEFAULT '{}',
  usage jsonb NOT NULL DEFAULT '{}',
  heartbeat_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX processing_jobs_kb ON processing_jobs (org_id, kb_id, created_at DESC);
CREATE INDEX processing_jobs_doc ON processing_jobs (document_id);
CREATE INDEX processing_jobs_live ON processing_jobs (status, heartbeat_at) WHERE status IN ('queued','running','failed');

CREATE TABLE chunk_extractions (
  chunk_id uuid PRIMARY KEY REFERENCES document_chunks ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  extractor text NOT NULL,
  result jsonb NOT NULL,
  rejected jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chunk_extractions_version ON chunk_extractions (version_id);

-- Evidence ledger -----------------------------------------------------------
CREATE TABLE entities_metadata (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  canonical_name text NOT NULL,
  name_norm text NOT NULL,
  type text NOT NULL,
  description text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}',
  confidence real NOT NULL DEFAULT 0.5,
  -- canonical name or type set by a person; extraction must not overwrite it
  pinned boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','merged')),
  merged_into uuid REFERENCES entities_metadata ON DELETE SET NULL,
  embedding vector,
  embedding_model text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX entities_norm ON entities_metadata (kb_id, name_norm) WHERE status = 'active';
CREATE INDEX entities_type ON entities_metadata (kb_id, type) WHERE status = 'active';
CREATE INDEX entities_trgm ON entities_metadata USING gin (name_norm gin_trgm_ops);

CREATE TABLE entity_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  entity_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  alias text NOT NULL,
  alias_norm text NOT NULL,
  source text NOT NULL CHECK (source IN ('extracted','manual')),
  UNIQUE (entity_id, alias_norm)
);
CREATE INDEX entity_aliases_norm ON entity_aliases (kb_id, alias_norm);
CREATE INDEX entity_aliases_trgm ON entity_aliases USING gin (alias_norm gin_trgm_ops);

CREATE TABLE entity_mentions (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  entity_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  original_entity_id uuid NOT NULL,
  document_id uuid NOT NULL REFERENCES documents ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions ON DELETE CASCADE,
  chunk_id uuid NOT NULL REFERENCES document_chunks ON DELETE CASCADE,
  surface text NOT NULL,
  type text NOT NULL,
  aliases text[] NOT NULL DEFAULT '{}',
  description text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}',
  confidence real NOT NULL,
  char_start int NOT NULL,
  char_end int NOT NULL,
  page int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX entity_mentions_entity ON entity_mentions (entity_id);
CREATE INDEX entity_mentions_doc ON entity_mentions (document_id);

CREATE TABLE relationships (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  source_entity_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  target_entity_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  type text NOT NULL,
  description text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}',
  confidence real NOT NULL,
  valid_from text,
  valid_to text,
  -- valid_to was deduced from a later statement rather than stated
  valid_to_inferred boolean NOT NULL DEFAULT false,
  negated boolean NOT NULL DEFAULT false,
  temporal_status text NOT NULL DEFAULT 'current' CHECK (temporal_status IN ('current','historical','uncertain')),
  review_status text NOT NULL DEFAULT 'unreviewed' CHECK (review_status IN ('unreviewed','confirmed','rejected')),
  evidence_count int NOT NULL,
  extracted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX relationships_source ON relationships (kb_id, source_entity_id, type);
CREATE INDEX relationships_target ON relationships (kb_id, target_entity_id, type);

CREATE TABLE relationship_evidence (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  -- null only inside the transaction that recomputes facts
  relationship_id uuid REFERENCES relationships ON DELETE SET NULL,
  source_entity_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  target_entity_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  original_source_id uuid NOT NULL,
  original_target_id uuid NOT NULL,
  type text NOT NULL,
  document_id uuid NOT NULL REFERENCES documents ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions ON DELETE CASCADE,
  chunk_id uuid NOT NULL REFERENCES document_chunks ON DELETE CASCADE,
  passage text NOT NULL,
  section text,
  page int,
  char_start int NOT NULL,
  char_end int NOT NULL,
  description text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}',
  confidence real NOT NULL,
  valid_from text,
  valid_to text,
  negated boolean NOT NULL DEFAULT false,
  extractor text NOT NULL,
  extracted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX relationship_evidence_rel ON relationship_evidence (relationship_id);
CREATE INDEX relationship_evidence_triple ON relationship_evidence (kb_id, source_entity_id, type, target_entity_id);
CREATE INDEX relationship_evidence_target ON relationship_evidence (target_entity_id);
CREATE INDEX relationship_evidence_doc ON relationship_evidence (document_id);

-- Curation ------------------------------------------------------------------
CREATE TABLE resolution_candidates (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  entity_a uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  entity_b uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  score real NOT NULL,
  signals jsonb NOT NULL,
  reason text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','merged','rejected')),
  decided_by uuid REFERENCES users ON DELETE SET NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX resolution_candidates_kb ON resolution_candidates (kb_id, status, score DESC);

CREATE TABLE entity_merges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  survivor_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  absorbed_id uuid NOT NULL REFERENCES entities_metadata ON DELETE CASCADE,
  method text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  merged_by uuid REFERENCES users ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz
);
CREATE INDEX entity_merges_survivor ON entity_merges (survivor_id);

CREATE TABLE conflicts (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('value','date','exclusive','direction','negation')),
  relationship_a uuid NOT NULL REFERENCES relationships ON DELETE CASCADE,
  relationship_b uuid NOT NULL REFERENCES relationships ON DELETE CASCADE,
  explanation text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  preferred_relationship_id uuid,
  resolution_note text,
  resolved_by uuid REFERENCES users ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conflicts_kb ON conflicts (kb_id, status, created_at DESC);
CREATE INDEX conflicts_a ON conflicts (relationship_a);
CREATE INDEX conflicts_b ON conflicts (relationship_b);

CREATE TABLE graph_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL,
  -- no foreign key: the row must survive deletion of the knowledge base it cleans up
  kb_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('entity','relationship','document','kb')),
  ref_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX graph_outbox_kb ON graph_outbox (kb_id, id);

-- Queries -------------------------------------------------------------------
CREATE TABLE query_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  kb_id uuid NOT NULL REFERENCES knowledge_bases ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE SET NULL,
  api_key_id uuid REFERENCES api_keys ON DELETE SET NULL,
  question text NOT NULL,
  options jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','failed')),
  outcome text CHECK (outcome IN ('answered','partial','insufficient')),
  intent text,
  answer text,
  confidence real,
  result jsonb,
  error text,
  duration_ms int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX query_history_kb ON query_history (org_id, kb_id, created_at DESC);

CREATE TABLE reasoning_traces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  query_id uuid NOT NULL REFERENCES query_history ON DELETE CASCADE,
  ordinal int NOT NULL,
  step text NOT NULL,
  summary text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  duration_ms real NOT NULL,
  UNIQUE (query_id, ordinal)
);

CREATE TABLE claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  query_id uuid NOT NULL REFERENCES query_history ON DELETE CASCADE,
  ordinal int NOT NULL,
  text text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('stated','inferred','hypothesis','conflicting','unsupported')),
  confidence real NOT NULL,
  entity_ids uuid[] NOT NULL DEFAULT '{}',
  relationship_ids uuid[] NOT NULL DEFAULT '{}',
  UNIQUE (query_id, ordinal)
);

CREATE TABLE citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations ON DELETE CASCADE,
  claim_id uuid NOT NULL REFERENCES claims ON DELETE CASCADE,
  query_id uuid NOT NULL REFERENCES query_history ON DELETE CASCADE,
  number int NOT NULL,
  evidence_id uuid,
  document_id uuid REFERENCES documents ON DELETE SET NULL,
  version_id uuid REFERENCES document_versions ON DELETE SET NULL,
  document_title text NOT NULL,
  passage text NOT NULL,
  section text,
  page int,
  char_start int NOT NULL,
  char_end int NOT NULL
);
CREATE INDEX citations_query ON citations (query_id);
CREATE INDEX claims_query ON claims (query_id);
