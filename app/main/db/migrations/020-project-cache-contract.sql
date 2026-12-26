-- What the reader had chosen when the key was written.
--
-- `cache_key` digests two kinds of thing: the reader's choices, and the
-- versions of our own instructions. A digest cannot say which of them moved,
-- and a finished book needs exactly that told apart: a model or a language
-- changed on purpose means the work is to be done again, a prompt we reworded
-- in an update does not. Without the difference, resuming a book the gate had
-- refused translated it from the first page after every such update.
--
-- The rows already keyed are given what they say today. It is the closest
-- thing to the truth that is left, and it errs towards keeping work already
-- paid for.
ALTER TABLE project ADD COLUMN cache_contract TEXT;

UPDATE project
   SET cache_contract = json_array(model_id, reasoning_level, source_language, target_language)
 WHERE cache_key IS NOT NULL;
