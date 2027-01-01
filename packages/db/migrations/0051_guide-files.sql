CREATE TABLE "guide_changes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "guide_changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"game_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "guide_addresses" ADD COLUMN "revision" text;--> statement-breakpoint
CREATE INDEX "guide_changes_game_id_index" ON "guide_changes" USING btree ("game_id");--> statement-breakpoint
CREATE INDEX "guide_addresses_game_id_index" ON "guide_addresses" USING btree ("game_id");
--> statement-breakpoint
-- 説明に載るものが変わったら、どこから変えても、書き直す頼みを残す。まだ URL を作っていないゲームの分は残さない。
CREATE FUNCTION mark_guide() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed uuid[];
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'games' THEN
      changed := ARRAY[NEW.id];
    WHEN 'developers' THEN
      changed := ARRAY(SELECT id FROM games WHERE developer_id = NEW.id);
    WHEN 'product_versions', 'product_checks' THEN
      changed := ARRAY(SELECT game_id FROM products WHERE id = NEW.product_id);
    WHEN 'orders' THEN
      changed := ARRAY(SELECT game_id FROM players WHERE id = NEW.player_id);
    ELSE
      changed := ARRAY[coalesce(NEW.game_id, OLD.game_id)];
  END CASE;
  INSERT INTO guide_changes (game_id)
    SELECT DISTINCT game_id FROM guide_addresses WHERE game_id = ANY (changed);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER games_guide AFTER UPDATE ON games FOR EACH ROW
  WHEN ((OLD.name, OLD.status, OLD.sales_stopped_at, OLD.plan_problem, OLD.item_data_version)
    IS DISTINCT FROM (NEW.name, NEW.status, NEW.sales_stopped_at, NEW.plan_problem, NEW.item_data_version))
  EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
CREATE TRIGGER developers_guide AFTER UPDATE ON developers FOR EACH ROW
  WHEN (OLD.closed_at IS DISTINCT FROM NEW.closed_at) EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
CREATE TRIGGER products_guide AFTER INSERT OR UPDATE ON products FOR EACH ROW EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
CREATE TRIGGER product_versions_guide AFTER INSERT ON product_versions FOR EACH ROW EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
CREATE TRIGGER items_guide AFTER UPDATE ON items FOR EACH ROW
  WHEN ((OLD.name, OLD.consumable, OLD.remade_at) IS DISTINCT FROM (NEW.name, NEW.consumable, NEW.remade_at))
  EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
CREATE TRIGGER game_origins_guide AFTER INSERT OR UPDATE OR DELETE ON game_origins FOR EACH ROW EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
CREATE TRIGGER product_checks_guide AFTER INSERT OR UPDATE ON product_checks FOR EACH ROW EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
-- 「作ったものを試した」かどうかが、説明に出る。
CREATE TRIGGER orders_guide AFTER UPDATE ON orders FOR EACH ROW
  WHEN (NEW.is_test AND OLD.paid_at IS DISTINCT FROM NEW.paid_at) EXECUTE FUNCTION mark_guide();
--> statement-breakpoint
CREATE TRIGGER guide_addresses_guide AFTER INSERT OR UPDATE OF retired_at ON guide_addresses
  FOR EACH ROW EXECUTE FUNCTION mark_guide();
