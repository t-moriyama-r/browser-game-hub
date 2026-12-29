ALTER TABLE "games" ADD COLUMN "item_data_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "data" json;--> statement-breakpoint
-- 性能を登録したり消したりしたことも、買った人の証明に入れる。
DROP TRIGGER items_mark ON items;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER items_mark AFTER UPDATE ON items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.name, OLD.consumable, OLD.data IS NULL) IS DISTINCT FROM (NEW.name, NEW.consumable, NEW.data IS NULL))
  EXECUTE FUNCTION mark_game();
