/** 一覧に載っているわけ。詐欺、悪いプログラム、望まないプログラム。 */
export const SITE_THREATS = ['phishing', 'malware', 'unwanted'] as const;
export type SiteThreat = (typeof SITE_THREATS)[number];

/**
 * 危険なサイトの一覧。外のサービスにつなぐときは、この形に合わせたものを渡す。
 * ページを開くのではなく、住所だけを照らす。
 */
export interface SiteList {
  /** 載っていれば、そのわけ。載っていなければ null。照らせなかったときは、null にせず例外を投げる。 */
  find(url: string, signal: AbortSignal): Promise<SiteThreat | null>;
}

/** 練習用の一覧。住所に「unsafe-sample」が入っているページだけが載っている。 */
export class PracticeSiteList implements SiteList {
  find(url: string): Promise<SiteThreat | null> {
    return Promise.resolve(url.includes('unsafe-sample') ? 'phishing' : null);
  }
}
