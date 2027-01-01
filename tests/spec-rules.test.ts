import type * as Crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { SERVICE_URL, useHarness } from './support/harness.ts';

const draws = vi.hoisted(() => vi.fn<(max: number) => void>());
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof Crypto>();
  const randomInt = (max: number) => {
    draws(max);
    return crypto.randomInt(max);
  };
  return { ...crypto, randomInt };
});

const h = await useHarness();
const app = createApp({
  countryOf: () => 'JP',
  core: h.core,
  serviceOrigin: SERVICE_URL,
  auth: { authenticate: () => null },
});

test('TC-230-01: 1MB を超える依頼は、ほかを確かめる前に断る', async () => {
  const send = (size: number) =>
    app.request('/v1/orders/x', { method: 'POST', body: 'a'.repeat(size) });
  expect((await send(1024 * 1024)).status).not.toBe(413);
  expect((await send(1024 * 1024 + 1)).status).toBe(413);
});

test('TC-230-02: 秘密の鍵を作る操作を、どの画面と API からも呼ばない', () => {
  const core = readFileSync(new URL('../packages/core/src/developers.ts', import.meta.url), 'utf8');
  expect(core).toContain('async createSecretKey(');
  const apps = new URL('../apps/', import.meta.url);
  const sources = readdirSync(apps, { recursive: true, encoding: 'utf8' }).filter(
    (file) => /(^|\/)src\/.*\.ts$/.test(file) && !file.includes('node_modules'),
  );
  expect(sources.length).toBeGreaterThan(10);
  for (const file of sources)
    expect(readFileSync(new URL(file, apps), 'utf8'), file).not.toContain('createSecretKey');
});

test('TC-230-03: 抽選は、Node.js の暗号用の乱数で決める', async () => {
  const { game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  draws.mockClear();
  const { received } = await h.buy(player, 'gacha', { draws: 5 });
  expect(received).toHaveLength(5);
  expect(draws.mock.calls).toEqual(Array.from({ length: 5 }, () => [100_000]));
});

test('TC-230-04: 額を持つ表はすべて通貨も持ち、時刻は世界標準時で残す', async () => {
  const columns = await h.db.execute<{ table: string; name: string; type: string; blank: string }>(
    sql`select table_name as table, column_name as name, data_type as type, is_nullable as blank
        from information_schema.columns where table_schema = 'public'`,
  );
  const named = (name: string) => columns.rows.filter((column) => column.name === name);
  const currencies = new Map(named('currency').map(({ table, blank }) => [table, blank]));
  expect(named('amount').length).toBeGreaterThan(0);
  for (const { table, blank } of named('amount')) expect(currencies.get(table), table).toBe(blank);
  const times = columns.rows.filter(({ type }) => type.startsWith('timestamp'));
  expect(times.length).toBeGreaterThan(0);
  expect(new Set(times.map(({ type }) => type))).toEqual(new Set(['timestamp with time zone']));
});
