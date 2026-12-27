-- Which of the renderings a run chose are common nouns.
--
-- A name is declared by the model while it translates. A common noun is found
-- afterwards, by counting how the finished book renders it, and settled only
-- when it came out in more ways than one. The two are followed differently: a
-- unit that has the name and not its rendering disagrees, while one that has
-- the noun and not its rendering may simply have put the sentence another way.
ALTER TABLE observed_term ADD COLUMN noun INTEGER NOT NULL DEFAULT 0;
