-- The model stops having an opinion about the reasoning.
--
-- 018 moved the level onto the project and nothing has read this column since;
-- leaving it would leave two places to look and one of them wrong.
--
-- Rebuilt rather than dropped: SQLite refuses DROP COLUMN on a column named in
-- a CHECK constraint, and this one is. Same shape as 012, which built this
-- table in the first place — read backwards.
CREATE TABLE provider_model_new (
  id              TEXT PRIMARY KEY,
  provider_id     TEXT NOT NULL REFERENCES provider (id) ON DELETE CASCADE,
  model_id        TEXT NOT NULL,
  display_name    TEXT,
  context_window  INTEGER,
  price_in        REAL,
  price_out       REAL,
  capabilities    TEXT,
  refused         TEXT,
  UNIQUE (provider_id, model_id)
);
INSERT INTO provider_model_new (id, provider_id, model_id, display_name,
                                context_window, price_in, price_out, capabilities, refused)
  SELECT id, provider_id, model_id, display_name,
         context_window, price_in, price_out, capabilities, refused
    FROM provider_model;
DROP TABLE provider_model;
ALTER TABLE provider_model_new RENAME TO provider_model;
