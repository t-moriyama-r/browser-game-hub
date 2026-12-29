import { asc, eq } from 'drizzle-orm';
import type { Lang, SaleCountryInput, SaleCountryView, Words } from '@game-api/contracts';
import { schema, type Database, type ProductDefinition, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

const { saleCountries } = schema;

type Kind = ProductDefinition['kind'];

const namesIn = (lang: Lang) => new Intl.DisplayNames(lang, { type: 'region', fallback: 'none' });
const names = { ja: namesIn('ja'), en: namesIn('en') };
/** 名前はあっても、国の記号ではないもの。島や地域の別名と、国の集まり。 */
const NOT_COUNTRIES = [
  ...['AC', 'CP', 'CQ', 'DG', 'EA', 'IC', 'TA'],
  ...['EU', 'EZ', 'QO', 'UN', 'XA', 'XB', 'ZZ'],
];

/** 国の名前。国の記号でなければ null。 */
const nameOf = (code: string, lang: Lang = 'ja'): string | null =>
  /^[A-Z]{2}$/.test(code) && !NOT_COUNTRIES.includes(code) ? (names[lang].of(code) ?? null) : null;

/**
 * どの国に、何を売るか。税とガチャの決まりは国ごとに違うので、確かめた国だけを運営が開ける。
 * 表にない国には、何も売らない。
 */
export function countryService({ db }: Pick<CoreContext, 'db'>) {
  return {
    async listSaleCountries(): Promise<SaleCountryView[]> {
      const rows = await db.select().from(saleCountries).orderBy(asc(saleCountries.code));
      return rows.map(({ updatedAt, ...row }) => ({
        ...row,
        name: nameOf(row.code) ?? row.code,
        updatedAt: updatedAt.toISOString(),
      }));
    },

    /** 開け閉めする。閉じても、前に買った品は使える。 */
    async setSaleCountry(
      code: string,
      { sells, sellsGacha, conditions }: SaleCountryInput,
      by: OperatorAction,
    ): Promise<void> {
      const usual = nameOf(code) && new Intl.Locale(`und-${code}`).region;
      if (usual && usual !== code) {
        // イギリスの UK のような別名で開け閉めしても、届く国の記号とは合わない。
        throw new ServiceError('invalid_request', {
          ja: `${code} ではなく ${usual} と書いてください`,
          en: `Use ${usual} instead of ${code}`,
        });
      }
      if (!usual)
        throw new ServiceError('invalid_request', {
          ja: `国の記号ではありません: ${code}`,
          en: `Not a country code: ${code}`,
        });
      const values = { sells, sellsGacha, conditions, updatedAt: new Date() };
      await db.transaction(async (tx) => {
        await tx
          .insert(saleCountries)
          .values({ code, ...values })
          .onConflictDoUpdate({ target: saleCountries.code, set: values });
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'country.sales_changed' },
          detail: { country: code, sells, sellsGacha, conditions, reason: by.reason },
        });
      });
    },
  };
}

/** その国に売れないわけ。売れるなら null。kind がなければ、何か1つでも売れるかを見る。 */
export async function whyNotInCountry(
  db: Database | Transaction,
  country: string | null,
  kind?: Kind,
): Promise<Words | null> {
  if (country === null)
    return {
      ja: 'どの国からの購入か確認できないため、現在は購入できません',
      en: 'We cannot tell which country you are buying from, so you cannot buy this right now',
    };
  const open = await db.query.saleCountries.findFirst({ where: eq(saleCountries.code, country) });
  if (!open?.sells) {
    return {
      ja: `${nameOf(country) ?? 'この国'}では、まだ購入できません。すでに買ったものは、そのまま使えます`,
      en: `Not available in your country (${nameOf(country, 'en') ?? country}) yet. Anything you bought before still works`,
    };
  }
  if (kind === 'gacha' && !open.sellsGacha) {
    return {
      ja: `${nameOf(country) ?? 'この国'}では、ガチャはまだ購入できません。ほかの商品は購入できます`,
      en: `Gacha is not available in your country (${nameOf(country, 'en') ?? country}) yet. You can buy other items`,
    };
  }
  return null;
}

export async function requireCountry(
  db: Database | Transaction,
  country: string | null,
  kind: Kind,
): Promise<void> {
  const reason = await whyNotInCountry(db, country, kind);
  if (reason) throw new ServiceError('not_for_sale', reason);
}
