ALTER TABLE evals.eval_grades ADD COLUMN grader_type text;

UPDATE evals.eval_grades
SET grader_type = CASE
  WHEN evidence ? 'quote' AND evidence ? 'model' THEN 'judge'
  ELSE 'deterministic'
END;

ALTER TABLE evals.eval_grades
  ALTER COLUMN grader_type SET DEFAULT 'deterministic',
  ALTER COLUMN grader_type SET NOT NULL;

CREATE TABLE evals.eval_judge_reviews (
  id uuid PRIMARY KEY,
  grade_id uuid NOT NULL REFERENCES evals.eval_grades(id) ON DELETE CASCADE,
  reviewer text NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 120),
  agrees boolean NOT NULL,
  note text CHECK (note IS NULL OR length(note) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (grade_id, reviewer)
);

CREATE INDEX eval_judge_reviews_grade ON evals.eval_judge_reviews(grade_id);
