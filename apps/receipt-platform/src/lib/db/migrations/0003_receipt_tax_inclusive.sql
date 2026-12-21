ALTER TABLE receipts
  ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE receipts
  SET tax_inclusive = TRUE
  WHERE tax_inclusive = FALSE
    AND COALESCE((raw_extraction_json->>'tax_inclusive')::boolean, FALSE) = TRUE;
