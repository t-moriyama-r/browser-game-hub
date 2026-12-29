ALTER TABLE "games" ADD COLUMN "item_data_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "data" json;--> statement-breakpoint
-- 性能を変えたことも、買った人の証明に入れる。端末は、証明にある番号より古い性能を使わない。
DROP TRIGGER games_mark ON games;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER games_mark AFTER UPDATE ON games
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.status, OLD.item_data_version) IS DISTINCT FROM (NEW.status, NEW.item_data_version))
  EXECUTE FUNCTION mark_game();
