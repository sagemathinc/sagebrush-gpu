-- Which agent abort claimed a container launch (the coordinator's ruling on #809): a random 128-bit id, 32 lowercase hex,
-- written by the abort's own claim batch, so an abort whose answer was lost takes the claim only if that exact id is
-- stored. Several aborts in the same millisecond can't be told apart by the claim's time; by this id they can.
--
-- An id only: no money, nothing launches or charges from it. Rows from before this migration have none (NULL).
ALTER TABLE launches ADD COLUMN abort_claim TEXT CHECK (abort_claim IS NULL OR (length(abort_claim) = 32 AND abort_claim NOT GLOB '*[^0-9a-f]*'));
