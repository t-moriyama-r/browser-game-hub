ALTER TABLE "items" ADD COLUMN "former_keys" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- 作り直す前の鍵。差し替えを待っている品では、公開中のファイルがどの鍵のものかを言い切れない。戻したときに、もう一度ファイルを確かめる形で移す。
UPDATE "items" SET "former_keys" = jsonb_build_array(jsonb_build_object(
  'sealed', "former_sealed_key",
  'lockedAt', to_char(least("locked_at", "remade_at") AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'remadeAt', CASE WHEN "remade_at" IS NOT NULL THEN
    to_char((least("locked_at", "remade_at") - interval '1 millisecond') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
)) WHERE "former_sealed_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "items" DROP COLUMN "former_sealed_key";