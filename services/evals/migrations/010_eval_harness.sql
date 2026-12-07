CREATE TABLE evals.eval_datasets (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  product text NOT NULL CHECK (product IN ('agents', 'growth', 'agency')),
  description text CHECK (description IS NULL OR length(description) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE evals.eval_dataset_versions (
  id uuid PRIMARY KEY,
  dataset_id uuid NOT NULL REFERENCES evals.eval_datasets(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dataset_id, version)
);

CREATE TABLE evals.eval_cases (
  id uuid PRIMARY KEY,
  dataset_version_id uuid NOT NULL REFERENCES evals.eval_dataset_versions(id) ON DELETE CASCADE,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 120),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  turns jsonb NOT NULL CHECK (jsonb_typeof(turns) = 'array'),
  graders jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(graders) = 'array'),
  tags text[] NOT NULL DEFAULT '{}',
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dataset_version_id, key)
);

CREATE INDEX eval_cases_version ON evals.eval_cases(dataset_version_id, created_at);

CREATE TABLE evals.eval_runs (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL,
  dataset_version_id uuid NOT NULL REFERENCES evals.eval_dataset_versions(id),
  sandbox_id uuid NOT NULL REFERENCES evals.sandboxes(id) ON DELETE CASCADE,
  agent_ref_id uuid NOT NULL REFERENCES evals.agent_refs(id) ON DELETE CASCADE,
  k integer NOT NULL DEFAULT 1 CHECK (k BETWEEN 1 AND 10),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  manifest jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(manifest) = 'object'),
  baseline boolean NOT NULL DEFAULT false,
  judge_model text CHECK (judge_model IS NULL OR length(judge_model) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  error text
);

CREATE INDEX eval_runs_status ON evals.eval_runs(status, created_at);
CREATE INDEX eval_runs_batch ON evals.eval_runs(batch_id, created_at);

CREATE TABLE evals.eval_attempts (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES evals.eval_runs(id) ON DELETE CASCADE,
  case_id uuid NOT NULL REFERENCES evals.eval_cases(id) ON DELETE CASCADE,
  attempt integer NOT NULL CHECK (attempt > 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'failed', 'skipped')),
  conversation_id text,
  task_id text,
  state text,
  latency_ms integer CHECK (latency_ms IS NULL OR latency_ms >= 0),
  tokens integer CHECK (tokens IS NULL OR tokens >= 0),
  transcript jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(transcript) = 'array'),
  trace jsonb,
  error text,
  started_at timestamptz,
  completed_at timestamptz,
  UNIQUE (run_id, case_id, attempt)
);

CREATE INDEX eval_attempts_pending ON evals.eval_attempts(status, run_id);
CREATE INDEX eval_attempts_run ON evals.eval_attempts(run_id, case_id, attempt);

CREATE TABLE evals.eval_grades (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES evals.eval_attempts(id) ON DELETE CASCADE,
  grader_key text NOT NULL CHECK (length(grader_key) BETWEEN 1 AND 120),
  criterion text NOT NULL CHECK (length(criterion) BETWEEN 1 AND 200),
  passed boolean NOT NULL,
  score numeric,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  rationale text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX eval_grades_attempt ON evals.eval_grades(attempt_id, created_at);
