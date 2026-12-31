ALTER TABLE "items" ADD COLUMN "former_keys" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- 前の鍵は、作り直す前の分だけが残っている。守ったファイルのあった品なら、開発者に渡したあとの鍵。
UPDATE "items" SET "former_keys" = jsonb_build_array(jsonb_build_object(
  'sealed', "former_sealed_key",
  'lockedAt', to_char(least("locked_at", "remade_at") AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'remadeAt', NULL
)) WHERE "former_sealed_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "items" DROP COLUMN "former_sealed_key";