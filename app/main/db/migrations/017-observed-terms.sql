-- The renderings a run chose for itself, kept apart from the ones a person
-- approved.
--
-- Not a row in `term`: that table is the list the user reads and decides on,
-- and filling it with a machine's guesses would make it unreadable exactly
-- while asking it to be a list of decisions. These are guesses, they are
-- worth `prefer` at most, and they exist so the rest of the book can agree
-- with a choice already made rather than invent a second one.
--
-- Keyed by `cache_key` for the same reason translations are: a rendering
-- observed under one model, one prompt version or one language pair says
-- nothing about a run under another, and reusing it across that boundary
-- would impose terminology this run never produced.
--
-- `UNIQUE(cache_key, source)` is what decides the race. Two chunks running at
-- once can declare the same name for the first time simultaneously; the first
-- write wins, the loser's declaration is discarded, and its unit becomes a
-- candidate for reconciliation like any other. The winner is never ambiguous:
-- it is the entry the registry actually imposed, which is the one the rest of
-- the book already uses.
CREATE TABLE observed_term (
  cache_key   TEXT NOT NULL,
  source      TEXT NOT NULL,
  target      TEXT NOT NULL,
  -- The unit whose translation first declared it, so the report can say where
  -- a rendering nobody approved entered the book.
  unit_id     TEXT NOT NULL,
  -- How many work units of the book carry the source term, counted when the
  -- declaration was accepted. It orders the block sent to each chunk.
  occurrences INTEGER NOT NULL,
  decided_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (cache_key, source)
);

CREATE INDEX observed_term_by_key ON observed_term(cache_key, occurrences DESC);
