-- The reasoning level stops belonging to a model and starts belonging to a book.
--
-- It lived on `provider_model` since 012, which meant one choice governed every
-- project reaching that model: a technical essay and a novel translated by the
-- same model could not disagree about how hard it should think. And the choice
-- was made in the providers screen, among endpoints and API keys, nowhere near
-- either book.
--
-- The `coalesce` is what keeps this migration invisible to every cache key
-- already computed. `reasoningOf` has always resolved NULL to 'off', so 'off'
-- is the value already digested into the keys of projects whose model chose
-- nothing. Writing it down changes where the fact lives, never what it says.
--
-- The old column is not dropped here: nothing has stopped reading it yet.
-- 019 takes it away once nothing does.
ALTER TABLE project ADD COLUMN reasoning_level TEXT NOT NULL DEFAULT 'off'
  CHECK (reasoning_level IN ('off', 'low', 'high', 'max'));

UPDATE project SET reasoning_level = coalesce((
  SELECT pm.reasoning_level FROM provider_model pm
   WHERE pm.provider_id = project.provider_id AND pm.model_id = project.model_id
), 'off');
