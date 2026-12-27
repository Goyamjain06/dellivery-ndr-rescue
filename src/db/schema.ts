/** Idempotent schema. Runs on every boot; every statement is IF NOT EXISTS. */
export const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS tenants (
  id          TEXT PRIMARY KEY,
  api_key     TEXT NOT NULL UNIQUE,
  label       TEXT NOT NULL,
  is_default  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ndrs (
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  ndr_id        TEXT NOT NULL,
  awb           TEXT NOT NULL,
  brand         TEXT NOT NULL,
  reason_code   TEXT NOT NULL,
  attempted_at  TIMESTAMPTZ,
  payload       JSONB NOT NULL,
  source        TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ndr_id)
);
CREATE INDEX IF NOT EXISTS ndrs_awb ON ndrs (tenant_id, awb);
CREATE INDEX IF NOT EXISTS ndrs_seen ON ndrs (first_seen_at DESC);

CREATE TABLE IF NOT EXISTS conversations (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id),
  ndr_id           TEXT NOT NULL,
  awb              TEXT NOT NULL,
  brand            TEXT NOT NULL,
  reason_code      TEXT NOT NULL,
  city             TEXT,
  customer_label   TEXT NOT NULL,
  customer_fp      TEXT NOT NULL,
  lang             TEXT NOT NULL,
  status           TEXT NOT NULL,
  mode             TEXT NOT NULL DEFAULT 'bot',
  assignee         TEXT,
  ops_reason       TEXT,
  state            JSONB NOT NULL,
  outcome          JSONB,
  chat_token       TEXT NOT NULL UNIQUE,
  is_eval          BOOLEAN NOT NULL DEFAULT FALSE,
  cod_amount       INTEGER,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  first_contact_at TIMESTAMPTZ,
  first_reply_at   TIMESTAMPTZ,
  last_customer_at TIMESTAMPTZ,
  last_bot_at      TIMESTAMPTZ,
  reminder_sent_at TIMESTAMPTZ,
  handed_off_at    TIMESTAMPTZ,
  resolved_at      TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conv_status ON conversations (status);
CREATE INDEX IF NOT EXISTS conv_awb ON conversations (tenant_id, awb);
CREATE INDEX IF NOT EXISTS conv_created ON conversations (created_at DESC);
CREATE INDEX IF NOT EXISTS conv_updated ON conversations (updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  direction       TEXT NOT NULL,          -- in | out
  author          TEXT NOT NULL,          -- customer | bot | ops | system
  text            TEXT NOT NULL,
  lang            TEXT,
  meta            JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS msg_conv ON messages (conversation_id, id);

CREATE TABLE IF NOT EXISTS timeline (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id TEXT,
  tenant_id       TEXT NOT NULL,
  awb             TEXT NOT NULL,
  type            TEXT NOT NULL,
  detail          JSONB,
  at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tl_awb ON timeline (tenant_id, awb, id);
CREATE INDEX IF NOT EXISTS tl_conv ON timeline (conversation_id, id);

CREATE TABLE IF NOT EXISTS writebacks (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  awb             TEXT NOT NULL,
  action          TEXT NOT NULL,
  payload         JSONB NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL,           -- pending | retrying | succeeded | rejected | failed | blocked
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  response        JSONB,
  actor           TEXT NOT NULL DEFAULT 'bot',
  next_retry_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wb_awb ON writebacks (tenant_id, awb);
CREATE INDEX IF NOT EXISTS wb_retry ON writebacks (status, next_retry_at);

CREATE TABLE IF NOT EXISTS optouts (
  fingerprint     TEXT PRIMARY KEY,
  conversation_id TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS llm_calls (
  id                BIGSERIAL PRIMARY KEY,
  conversation_id   TEXT,
  model             TEXT NOT NULL,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd          DOUBLE PRECISION NOT NULL DEFAULT 0,
  latency_ms        INTEGER NOT NULL DEFAULT 0,
  ok                BOOLEAN NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS brand_configs (
  brand      TEXT PRIMARY KEY,
  config     JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
