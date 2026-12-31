-- Sub-rupiah remainder written off (or absorbed) when a bill is settled.
-- The pesantren collects whole rupiah, so a legacy bill with sen is settled by
-- its rounded balance; the difference is recorded here instead of leaving the
-- invoice PARTIAL with a few cents owed forever.
ALTER TABLE "invoices"
  ADD COLUMN "rounding_adjustment" DECIMAL(15,2) NOT NULL DEFAULT 0;
