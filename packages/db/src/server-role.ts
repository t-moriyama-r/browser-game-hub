import { sql } from 'drizzle-orm';
import type { Database, Transaction } from './index.ts';

/** 引用符なしで書ける名前だけにする。 */
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** サーバーの利用者を用意できないわけ。 */
export class ServerRoleError extends Error {
  override readonly name = 'ServerRoleError';
}

const rowsOf = async <T>(tx: Transaction, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)).rows as T[];

/**
 * サーバーがふだん使う利用者に、要ることだけを許す。表の持ち主としてつなぎ、表の形を合わせたあとに毎回動かす。
 * 書き足すだけの表では、書き換えと削除を許さない。表の形や、守る仕組み(トリガー)には、どの表でも触れない。
 * AWS の15分だけの鍵で入るなら(isAws)、いなければ作る。合言葉で入る利用者は、先に作っておいてもらう。
 */
export async function prepareServerRole(
  db: Database,
  { role, isAws = false }: { role: string; isAws?: boolean },
): Promise<void> {
  if (!ROLE_NAME.test(role))
    throw new ServerRoleError(
      'サーバーの利用者の名前は、英小文字で始まる、英小文字と数字と _ だけにしてください',
    );
  const name = sql.identifier(role);
  await db.transaction(async (tx) => {
    const [found] = await rowsOf(tx, sql`select 1 from pg_roles where rolname = ${role}`);
    if (!found) {
      if (!isAws)
        throw new ServerRoleError(
          `サーバーの利用者 ${role} がいません。先に、ログインだけできる利用者として作ってください`,
        );
      await tx.execute(sql`create role ${name} login`);
    }
    const [joined] = await rowsOf(
      tx,
      sql`select 1 from pg_auth_members
        where roleid = to_regrole('rds_iam') and member = to_regrole(${role})`,
    );
    if (isAws && !joined) await tx.execute(sql`grant rds_iam to ${name}`);
    await refusePowerful(tx, role);

    await tx.execute(sql`revoke all on schema public from ${name}`);
    await tx.execute(sql`revoke create on schema public from public`);
    await tx.execute(sql`revoke all on all tables in schema public from ${name}, public`);
    await tx.execute(sql`revoke all on all sequences in schema public from ${name}, public`);
    // どこまで形を合わせたかの記録。
    await tx.execute(sql`revoke all on schema drizzle from ${name}, public`);
    await tx.execute(sql`revoke all on all tables in schema drizzle from ${name}, public`);
    await tx.execute(sql`grant usage on schema public to ${name}`);
    await tx.execute(sql`grant select, insert on all tables in schema public to ${name}`);
    await tx.execute(sql`grant usage on all sequences in schema public to ${name}`);
    for (const table of await tables(tx, false))
      await tx.execute(sql`grant update, delete on public.${sql.identifier(table)} to ${name}`);
    await confirm(tx, role);
  });
}

/** 名前の付け方ではなく、守る仕組みが付いているかで、書き足すだけの表を見分ける。 */
const tables = async (tx: Transaction, isAppendOnly: boolean) =>
  (
    await rowsOf<{ table: string }>(
      tx,
      sql`
        select c.relname as "table" from pg_class c
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
          and ${isAppendOnly} = exists (
            select 1 from pg_trigger t
            where t.tgrelid = c.oid and t.tgfoid = 'public.reject_change()'::regprocedure
          )
        order by 1`,
    )
  ).map(({ table }) => table);

/** ほかの利用者になれたり、何でもできたりする利用者には、許すことを絞っても意味がない。 */
async function refusePowerful(tx: Transaction, role: string): Promise<void> {
  const [found] = await rowsOf<{ strong: boolean; member: boolean; owner: boolean }>(
    tx,
    sql`
      select
        r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls
          as strong,
        exists (
          select 1 from pg_auth_members m join pg_roles g on g.oid = m.roleid
          where m.member = r.oid and g.rolname <> 'rds_iam'
        ) as member,
        exists (
          select 1 from pg_shdepend d
          left join pg_class c on d.classid = 'pg_class'::regclass and c.oid = d.objid
            and d.dbid = (select oid from pg_database where datname = current_database())
          where d.refobjid = r.oid and d.deptype = 'o' and c.relpersistence is distinct from 't'
        ) as owner
      from pg_roles r where r.rolname = ${role}`,
  );
  const wrong = [
    found?.strong && '管理の権限を持っています',
    found?.member && 'ほかの利用者の権限を使えます',
    found?.owner && '表などの持ち主になっています',
  ].filter(Boolean);
  if (wrong.length > 0)
    throw new ServerRoleError(
      `サーバーの利用者 ${role} は、${wrong.join('。')}。ログインだけできる利用者に替えてください`,
    );
}

/** 許しすぎていないかを、最後にデータベースに聞く。1つでも残っていれば、全部を元に戻す。 */
async function confirm(tx: Transaction, role: string): Promise<void> {
  const kept = await tables(tx, true);
  const [answer] = await rowsOf<{ rewrites: string[] | null; creates: boolean }>(
    tx,
    sql`
      select
        (select array_agg(c.relname::text) from pg_class c
          where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and (
            has_table_privilege(${role}, c.oid, 'TRUNCATE, TRIGGER, REFERENCES')
            or (c.relname = any(${sql.param(kept)}::text[])
              and (has_any_column_privilege(${role}, c.oid, 'UPDATE')
                or has_table_privilege(${role}, c.oid, 'DELETE')))
          )) as rewrites,
        has_schema_privilege(${role}, 'public', 'CREATE')
          or has_schema_privilege(${role}, 'drizzle', 'USAGE, CREATE')
          or has_database_privilege(${role}, current_database(), 'CREATE') as creates`,
  );
  if (kept.length === 0 || !answer || answer.rewrites || answer.creates)
    throw new ServerRoleError(
      `サーバーの利用者 ${role} の権限を絞れませんでした: ${answer?.rewrites?.join(', ') ?? '表を作れます'}`,
    );
}
