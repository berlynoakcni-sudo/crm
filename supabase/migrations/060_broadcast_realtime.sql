-- ============================================================
-- 060_broadcast_realtime.sql
--
-- Enables Supabase Realtime for broadcasts and broadcast_recipients
-- so the Broadcast dashboard receives instant live updates when
-- recipients are marked sent, delivered, read, replied, or failed.
-- ============================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'broadcasts'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE broadcasts;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'broadcast_recipients'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE broadcast_recipients;
  END IF;
END $$;

ALTER TABLE broadcasts REPLICA IDENTITY FULL;
ALTER TABLE broadcast_recipients REPLICA IDENTITY FULL;
