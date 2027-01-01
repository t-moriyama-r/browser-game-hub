ALTER TABLE "entitlement_changes" ADD COLUMN "data" integer;--> statement-breakpoint
-- ゲームの印に、性能の番号も残す。番号を聞かれたときに、データベースを起こさずに答える。
CREATE OR REPLACE FUNCTION mark_game() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  game uuid;
BEGIN
  IF TG_TABLE_NAME = 'games' THEN game := NEW.id; ELSE game := NEW.game_id; END IF;
  INSERT INTO entitlement_changes (subject, at, stopped, data)
    SELECT id, clock_timestamp(), status <> 'active', item_data_version FROM games WHERE id = game;
  RETURN NULL;
END;
$$;
