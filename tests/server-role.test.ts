/** サーバーがふだん使う、データベースの利用者。台帳を守る仕組みを、サーバーの側から外せないことを確かめる。 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readSettings, runCommand, SettingsError, type Env } from '@game-api/server';
import { connect, migrateDatabase, prepareServerRole } from '@game-api/db';
import { describe, expect, inject, onTestFinished, test } from 'vitest';
import { readOwner } from '../apps/server/src/settings.ts';
import { databaseAt, execute, SERVER_ROLE } from './support/database.ts';
import { useHarness } from './support/harness.ts';
import { trial } from './support/trial.ts';

const h = await useHarness();
/** 書き足すだけの表。増やしたら、守る仕組み(トリガー)を付けて、ここにも足す。 */
const KEPT = [
  ...['audit_logs', 'consents', 'gacha_draws', 'ledger_entries', 'ledger_transactions'],
  ...['payout_approvals', 'payout_items', 'product_versions', 'refund_approvals'],
];
const { url } = inject('postgres');

/** 空のデータベースと、名前の重ならない利用者。 */
async function fresh() {
  const name = `role_${randomUUID().replaceAll('-', '')}`;
  await execute(url, `create database ${name}`);
  onTestFinished(async () => {
    await execute(url, `drop database ${name} with (force)`);
    await execute(url, `drop role if exists ${name}`);
  });
  const owner = databaseAt(url, name);
  const server = new URL(owner);
  server.username = name;
  server.password = '';
  const open = (at: string) => {
    const { db, close } = connect(at);
    return { db, close };
  };
  return { role: name, owner, server: server.href, open };
}
const refused = (message: RegExp | string) => ({
  cause: expect.objectContaining({ message: expect.stringMatching(message) as string }) as Error,
});

describe('サーバーの利用者', () => {
  test('TC-158-01: 書き足すだけの表では、読むことと足すことだけができる', async () => {
    const { rows } = await h.db.execute<{ table: string; can: string[] }>(sql`
      select c.relname as "table", array(
        select p from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) p
        where has_table_privilege(c.oid, p)
      ) as can
      from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`);
    expect(rows.length).toBeGreaterThan(30);
    for (const { table, can } of rows)
      expect(can, table).toEqual(
        KEPT.includes(table) ? ['SELECT', 'INSERT'] : ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      );
    expect(rows.map(({ table }) => table)).toEqual(expect.arrayContaining(KEPT));
  });

  test('TC-158-02: 台帳を書き換えることも、守る仕組みを外すことも、データベースが断る', async () => {
    const { rows } = await h.db.execute<{ who: string }>(sql`select current_user as who`);
    expect(rows).toEqual([{ who: SERVER_ROLE }]);
    for (const statement of [
      'update ledger_entries set amount = 0',
      'delete from ledger_entries',
      'truncate ledger_entries',
      'truncate orders cascade',
      'select 1 from ledger_entries for update',
      'alter table ledger_entries disable trigger all',
      'drop trigger ledger_entries_append_only on ledger_entries',
      'drop trigger ledger_entries_balance on ledger_entries',
      'create trigger quiet before insert on ledger_entries for each row execute function reject_change()',
      'create or replace function reject_change() returns trigger language plpgsql as $$ begin return null; end $$',
      'alter function check_ledger_balance() reset search_path',
      'drop function reject_change() cascade',
      'drop table ledger_entries',
      'alter table ledger_entries add column memo text',
      'alter table ledger_entries owner to current_user',
      'create table public.mine (id int)',
      'create schema mine',
      'set session_replication_role = replica',
      'set role postgres',
      'create role helper superuser',
      'select * from drizzle.__drizzle_migrations',
      "copy ledger_entries to program 'true'",
    ])
      await expect(h.db.execute(statement), statement).rejects.toMatchObject(
        refused(/permission denied|must be owner|must be superuser|must have/),
      );
    // 自分に許しても、警告が出るだけで、何も変わらない。
    await h.db.execute('grant update on ledger_entries to public');
    await expect(h.db.execute('update ledger_entries set amount = 0')).rejects.toMatchObject(
      refused('permission denied'),
    );
  });

  test('TC-158-03: 同じ名前の一時の表を作っても、合計が0でない取引は入らない', async () => {
    const { game } = await h.newGame();
    const order = await h.buy(await h.newPlayer(game.id), 'stage2');
    const unbalanced = h.db.transaction(async (tx) => {
      await tx.execute(
        sql`create temporary table ledger_entries (transaction_id uuid, currency text, amount bigint)`,
      );
      await tx.execute(sql`
        insert into public.ledger_entries (transaction_id, account, amount, currency)
        select id, 'x', 1, 'JPY' from public.ledger_transactions where order_id = ${order.id}`);
    });
    await expect(unbalanced).rejects.toMatchObject(refused('does not balance'));
  });

  test('TC-158-04: migrate は持ち主として表を作り、サーバーの利用者として確かめる。何度動かしても同じ', async () => {
    const { role, owner, server, open } = await fresh();
    const env: Env = { ...trial(), DATABASE_URL: server, DATABASE_OWNER_URL: owner };
    // 合言葉で入る利用者は、先に作っておく。いなければ、わけを出して止まる。
    await expect(runCommand(['migrate'], env)).rejects.toThrow(`利用者 ${role} がいません`);
    await execute(url, `create role ${role} login`);
    for (let times = 0; times < 2; times += 1) await runCommand(['migrate'], env);

    const { db, close } = open(server);
    onTestFinished(close);
    expect((await db.query.users.findMany()).length).toBe(0);
    await expect(db.execute('delete from audit_logs')).rejects.toMatchObject(refused('denied'));
    // あとから広げられていても、次の migrate で元に戻る。
    await execute(owner, `grant update (amount) on ledger_entries to ${role}`);
    await execute(owner, `grant all on audit_logs to public`);
    await execute(owner, `grant all on sequence entitlement_changes_id_seq to ${role}`);
    await execute(owner, `grant all on schema drizzle to ${role}`);
    await runCommand(['migrate'], env);
    for (const statement of [
      ...['update ledger_entries set amount = 0', 'delete from audit_logs'],
      ...["select setval('entitlement_changes_id_seq', 1)", 'create table drizzle.mine (id int)'],
    ])
      await expect(db.execute(statement), statement).rejects.toMatchObject(refused('denied'));
  });

  test('TC-158-05: 強い利用者や、ほかの利用者になれる利用者は、サーバーの利用者にしない', async () => {
    const { role, owner, server, open } = await fresh();
    const env: Env = { ...trial(), DATABASE_URL: server, DATABASE_OWNER_URL: owner };
    await execute(url, `create role ${role} login`);
    const parent = `parent_${role}`.slice(0, 60);
    await execute(url, `create role ${parent}`);
    onTestFinished(() => execute(url, `drop role ${parent}`).then(() => undefined));
    for (const [grant, undo, reason] of [
      [`alter role ${role} superuser`, `alter role ${role} nosuperuser`, '管理の権限'],
      [`alter role ${role} createrole`, `alter role ${role} nocreaterole`, '管理の権限'],
      [`alter role ${role} createdb`, `alter role ${role} nocreatedb`, '管理の権限'],
      [`alter role ${role} replication`, `alter role ${role} noreplication`, '管理の権限'],
      [`alter role ${role} bypassrls`, `alter role ${role} nobypassrls`, '管理の権限'],
      [`grant ${parent} to ${role}`, `revoke ${parent} from ${role}`, 'ほかの利用者'],
    ]) {
      await execute(owner, grant ?? '');
      await expect(runCommand(['migrate'], env), grant).rejects.toThrow(reason);
      await execute(owner, undo ?? '');
    }
    await execute(owner, `grant create on database ${role} to ${role}`);
    await expect(runCommand(['migrate'], env)).rejects.toThrow('権限を絞れませんでした');
    await execute(owner, `revoke create on database ${role} from ${role}`);
    // 前からその利用者で表を作っていたときは、別の利用者に替えてもらう。
    await execute(owner, `create table old (id int)`);
    await execute(owner, `alter table old owner to ${role}`);
    await expect(runCommand(['migrate'], env)).rejects.toThrow('持ち主になっています');
    await execute(owner, 'drop table old');

    const { db, close } = open(owner);
    onTestFinished(close);
    for (const name of ['', 'Hub', 'hub;drop', 'hub"x', '1hub'])
      await expect(prepareServerRole(db, { role: name }), name).rejects.toThrow('名前');
    // 使っている途中の一時の表は、持ち主とは数えない。
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local role ${sql.identifier(role)}`);
      await tx.execute(sql`create temporary table busy (id int)`);
    });
    await runCommand(['migrate'], env);
    // 分けたあとに持ち主の接続先を渡し忘れたら、そう知らせる。
    await expect(runCommand(['migrate'], { ...env, DATABASE_OWNER_URL: '' })).rejects.toThrow(
      'DATABASE_OWNER_URL: 入っていません',
    );
    // 別の人で入る書き方は、名前が違っていても見つける。
    const disguised = `${server}?user=postgres`;
    await expect(runCommand(['migrate'], { ...env, DATABASE_URL: disguised })).rejects.toThrow(
      `${role} として入れません`,
    );
  });

  test('TC-158-06: AWS の15分だけの鍵で入る利用者は、いなければ migrate が作る', async () => {
    const { role, owner, open } = await fresh();
    // AWS のデータベースには、初めからある。
    await execute(url, 'create role rds_iam').catch(() => undefined);
    const { db, close } = open(owner);
    onTestFinished(close);
    await migrateDatabase(db);
    const prepare = () => prepareServerRole(db, { role, isAws: true });
    await prepare();
    // 先に手で作った人にも、鍵で入るための役を付ける。
    await db.execute(sql`revoke rds_iam from ${sql.identifier(role)}`);
    await prepare();
    const { rows } = await db.execute(sql`
      select rolcanlogin as login, pg_has_role(rolname, 'rds_iam', 'member') as iam
      from pg_roles where rolname = ${role}`);
    expect(rows).toEqual([{ login: true, iam: true }]);
  });

  test('TC-158-07: 本番では、持ち主と分けずに migrate できない。持ち主の接続先は、ほかの役が受け取らない', async () => {
    const word = 'secret-word';
    const at = (user: string, place = 'db.example.com/hub') =>
      `postgres://${user}:${word}@${place}`;
    const settings = (more: Env): Env => ({ ...trial(), DATABASE_URL: at('server'), ...more });
    const why = (args: string[], env: Env) =>
      runCommand(args, env).then(
        () => '',
        (error: unknown) => {
          if (error instanceof SettingsError) return error.message;
          throw error;
        },
      );
    const production = (env: Env) =>
      readOwner(env, { ...readSettings(settings({})), mode: 'production' });
    expect(() => production({})).toThrow('DATABASE_OWNER_URL: 入っていません');
    expect(production({ DATABASE_OWNER_URL: at('owner', 'db.example.com:5432/hub') })).toEqual({
      databaseUrl: at('owner', 'db.example.com:5432/hub'),
      serverRole: 'server',
    });
    expect(readOwner({}, readSettings(settings({})))).toBeNull();
    for (const [owner, hint] of [
      [at('server'), '別の利用者'],
      [at('owner', 'other.example.com/hub'), '同じデータベース'],
      [at('owner', 'db.example.com/other'), '同じデータベース'],
      [at('owner').replace('postgres', 'mysql'), 'postgres://'],
    ])
      expect(await why(['migrate'], settings({ DATABASE_OWNER_URL: owner }))).toContain(hint);
    expect(
      await why(
        ['migrate'],
        settings({
          ...{ DATABASE_LOGIN: 'aws', DATABASE_OWNER_URL: at('owner') },
          DATABASE_URL: 'postgres://server@db.example.com/hub?sslmode=verify-full',
        }),
      ),
    ).toContain('DATABASE_OWNER_URL: DATABASE_LOGIN が aws のときは');
    const DATABASE_OWNER_URL = at('owner');
    for (const role of ['web', 'worker', 'sweep']) {
      const message = await why([role], settings({ DATABASE_OWNER_URL }));
      expect(message, role).toContain('DATABASE_OWNER_URL: migrate にだけ');
      expect(message).not.toContain(word);
    }
  });
});
