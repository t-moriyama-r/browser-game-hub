CREATE TABLE "entitlement_changes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "entitlement_changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"subject" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"stopped" boolean DEFAULT false NOT NULL,
	"copied" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX "entitlement_changes_subject_id_index" ON "entitlement_changes" USING btree ("subject","id");--> statement-breakpoint
CREATE INDEX "entitlement_changes_at_index" ON "entitlement_changes" USING btree ("at");--> statement-breakpoint
CREATE INDEX "entitlement_changes_id_index" ON "entitlement_changes" USING btree ("id") WHERE not "entitlement_changes"."copied";
--> statement-breakpoint
-- どこから変えても、データベースが印を残す。時刻は確定の直前に付け、長くかかった取引の印が、前の時刻のまま見えないようにする。
-- このあとの版で、これらの表の行を書き換えてから形を変えるときは、間に SET CONSTRAINTS ALL IMMEDIATE; を入れる。
CREATE FUNCTION mark_player() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'item_grants' THEN
      INSERT INTO entitlement_changes (subject, at) VALUES (coalesce(NEW.player_id, OLD.player_id), clock_timestamp());
    WHEN 'players' THEN
      INSERT INTO entitlement_changes (subject, at) VALUES (NEW.id, clock_timestamp());
    ELSE
      INSERT INTO entitlement_changes (subject, at) SELECT id, clock_timestamp() FROM players WHERE user_id = NEW.id;
  END CASE;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER item_grants_mark AFTER INSERT OR UPDATE OR DELETE ON item_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION mark_player();
--> statement-breakpoint
-- つなぎ直したあとも読み直す。期限の前の証明を、使えないままにしない。
CREATE CONSTRAINT TRIGGER players_mark AFTER UPDATE ON players
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.disconnected_at, OLD.tokens_valid_from) IS DISTINCT FROM (NEW.disconnected_at, NEW.tokens_valid_from))
  EXECUTE FUNCTION mark_player();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER users_mark AFTER UPDATE ON users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.status, OLD.deleted_at) IS DISTINCT FROM (NEW.status, NEW.deleted_at))
  EXECUTE FUNCTION mark_player();
--> statement-breakpoint
CREATE FUNCTION mark_game() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  game uuid;
BEGIN
  IF TG_TABLE_NAME = 'games' THEN game := NEW.id; ELSE game := NEW.game_id; END IF;
  INSERT INTO entitlement_changes (subject, at, stopped)
    SELECT id, clock_timestamp(), status <> 'active' FROM games WHERE id = game;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER games_mark AFTER UPDATE ON games
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION mark_game();
--> statement-breakpoint
-- 証明には、品の名前も入れてある。
CREATE CONSTRAINT TRIGGER items_mark AFTER UPDATE ON items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.name, OLD.consumable) IS DISTINCT FROM (NEW.name, NEW.consumable))
  EXECUTE FUNCTION mark_game();
--> statement-breakpoint
-- サイトの登録は、全部を消してから入れ直す。取引の終わりに見て、使えるかどうかが替わったときだけ印を付ける。
CREATE FUNCTION mark_site() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  site record := coalesce(NEW, OLD);
  mark text := site.game_id || ' ' || site.origin;
  stops boolean := NOT EXISTS (
    SELECT FROM game_origins g WHERE g.game_id = site.game_id AND g.origin = site.origin AND g.verified_at IS NOT NULL
  );
  was boolean := (SELECT c.stopped FROM entitlement_changes c WHERE c.subject = mark ORDER BY c.id DESC LIMIT 1);
BEGIN
  -- 前の印を片付けたあとの登録し直しでも、外に残った「止めている」を消せるように、印がなければ必ず付ける。
  IF stops IS DISTINCT FROM was THEN
    INSERT INTO entitlement_changes (subject, at, stopped) VALUES (mark, clock_timestamp(), stops);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER game_origins_mark AFTER INSERT OR UPDATE OR DELETE ON game_origins
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION mark_site();
