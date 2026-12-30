-- Lets the projector find a deleted edge without scanning: a fact's id fixes its endpoints and type.
ALTER TABLE graph_outbox ADD COLUMN meta jsonb NOT NULL DEFAULT '{}';
