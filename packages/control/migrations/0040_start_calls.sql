-- Each start call a member made (POST /v1/projects/:projectId/machines), recorded before its provider
-- listing (SEC's C1 on the start route): a start lists the platform's provider account fresh and may
-- create, so calls are bounded per user and per organization over a short window, and the N+1st in
-- the window is refused before any provider is asked.
--
-- It holds no money, and nothing may read it to decide a launch, a charge or a balance: it only bounds
-- how often starts are tried. Rows past the window are pruned by a scheduled job; losing them only
-- lets the next calls through sooner.
CREATE TABLE start_calls (
  user_id TEXT NOT NULL REFERENCES users (id),
  org_id TEXT NOT NULL REFERENCES orgs (id),
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991)
) STRICT;

CREATE INDEX start_calls_user ON start_calls (user_id, at_ms);
CREATE INDEX start_calls_org ON start_calls (org_id, at_ms);
