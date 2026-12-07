CREATE TABLE evals.interactive_messages (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES evals.interactive_sessions(id) ON DELETE CASCADE,
  turn_id uuid NOT NULL REFERENCES evals.interactive_turns(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  text text NOT NULL CHECK (length(text) BETWEEN 1 AND 131072),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX interactive_messages_session
  ON evals.interactive_messages(session_id, created_at, id);
