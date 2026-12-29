CREATE TABLE "entitlement_changes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "entitlement_changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"subject" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"copied" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX "entitlement_changes_subject_at_index" ON "entitlement_changes" USING btree ("subject","at");--> statement-breakpoint
CREATE INDEX "entitlement_changes_id_index" ON "entitlement_changes" USING btree ("id") WHERE not "entitlement_changes"."copied";--> statement-breakpoint
-- 書き忘れると、返金した品がいつまでも使えてしまう。どこから変えても、データベースが印を残す。
CREATE FUNCTION mark_entitlement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'item_grants' THEN
      INSERT INTO entitlement_changes (subject, at) VALUES (coalesce(NEW.player_id, OLD.player_id), clock_timestamp());
    WHEN 'players' THEN
      INSERT INTO entitlement_changes (subject, at) VALUES (NEW.id, clock_timestamp());
    WHEN 'users' THEN
      INSERT INTO entitlement_changes (subject, at) SELECT id, clock_timestamp() FROM players WHERE user_id = NEW.id;
    ELSE
      INSERT INTO entitlement_changes (subject, at) VALUES (OLD.game_id, clock_timestamp());
  END CASE;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER item_grants_mark AFTER INSERT OR UPDATE OR DELETE ON item_grants
  FOR EACH ROW EXECUTE FUNCTION mark_entitlement();
--> statement-breakpoint
-- つなぎ直したあとも読み直す。期限の前の証明を、使えないままにしない。
CREATE TRIGGER players_mark AFTER UPDATE ON players FOR EACH ROW
  WHEN ((OLD.disconnected_at, OLD.tokens_valid_from) IS DISTINCT FROM (NEW.disconnected_at, NEW.tokens_valid_from))
  EXECUTE FUNCTION mark_entitlement();
--> statement-breakpoint
CREATE TRIGGER users_mark AFTER UPDATE ON users FOR EACH ROW
  WHEN ((OLD.status, OLD.deleted_at) IS DISTINCT FROM (NEW.status, NEW.deleted_at))
  EXECUTE FUNCTION mark_entitlement();
--> statement-breakpoint
CREATE TRIGGER game_origins_mark AFTER UPDATE OR DELETE ON game_origins
  FOR EACH ROW EXECUTE FUNCTION mark_entitlement();
--> statement-breakpoint
-- 証明には、品の名前も入れてある。
CREATE TRIGGER items_mark AFTER UPDATE ON items FOR EACH ROW
  WHEN ((OLD.name, OLD.consumable) IS DISTINCT FROM (NEW.name, NEW.consumable))
  EXECUTE FUNCTION mark_entitlement();
