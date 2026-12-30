/** Lambda の関数 URL に届く依頼と、Request、Response の言い換え。Hono 5 には、Lambda につなぐ部品がない。 */

/** 関数 URL に届く形(payload 2.0)のうち、使う所。 */
export interface UrlEvent {
  rawPath: string;
  rawQueryString: string;
  /** Cookie だけは、headers に入らず、こちらに1つずつ届く。 */
  cookies?: string[];
  headers: Record<string, string | undefined>;
  requestContext: { domainName: string; http: { method: string } };
  body?: string;
  isBase64Encoded: boolean;
}

export interface UrlResult {
  statusCode: number;
  headers: Record<string, string>;
  cookies: string[];
  body: string;
  isBase64Encoded: boolean;
}

/** 依頼として読めなければ null。 */
export function requestFrom(event: UrlEvent): Request | null {
  const { rawPath, rawQueryString, cookies = [], requestContext, body } = event;
  const { method } = requestContext.http;
  const url = `https://${requestContext.domainName}${rawPath}${rawQueryString && `?${rawQueryString}`}`;
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(event.headers))
      if (value !== undefined) headers.set(name, value);
    if (cookies.length > 0) headers.set('cookie', cookies.join('; '));
    const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
    return new Request(url, {
      ...{ method, headers },
      ...(hasBody ? { body: Buffer.from(body, event.isBase64Encoded ? 'base64' : 'utf8') } : {}),
    });
  } catch {
    return null;
  }
}

/** 中身は、文字か画像かを見分けずに、いつも base64 で渡す。関数 URL が元に戻して返す。 */
export async function resultFrom(response: Response): Promise<UrlResult> {
  const headers = Object.fromEntries(
    [...response.headers].filter(([name]) => name !== 'set-cookie'),
  );
  return {
    ...{ statusCode: response.status, headers, cookies: response.headers.getSetCookie() },
    body: Buffer.from(await response.arrayBuffer()).toString('base64'),
    isBase64Encoded: true,
  };
}
