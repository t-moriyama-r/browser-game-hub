import { lookup } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

/** 特別な用途に予約された IPv4 の範囲(IANA の一覧)。社内や、このサーバー自身を指すものを含む。 */
const RESERVED_IPV4 = [
  ...['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16'],
  ...['172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16'],
  ...['198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'],
];
/** 公開の IPv6(2000::/3)の中で、別の番号を包んでいるか、文書用のもの。 */
const RESERVED_IPV6 = ['2001::/32', '2001:db8::/32', '2002::/16'];

const reserved = blockList(RESERVED_IPV4, RESERVED_IPV6);
const globalIpv6 = blockList([], ['2000::/3']);

/** 公開されたインターネットの番号か。判断できないものは false。 */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !reserved.check(address, 'ipv4');
    case 6:
      return globalIpv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
    default:
      return false;
  }
}

/** 取ってきたページ。openerPolicy は Cross-Origin-Opener-Policy ヘッダーの値。 */
export type FetchPage = (url: string) => Promise<{ html: string; openerPolicy: string | null }>;

/**
 * 開発者が登録した URL の HTML を取る。
 * URL は誰でも送れるので、サーバーの内側や、同じネットワークの機械につながせない。
 * 名前から引いた番号をその接続でそのまま使い、確かめた後にすり替えられないようにする。
 */
export function createPageFetcher({
  isAllowed = isPublicAddress,
  timeoutMs = 5_000,
  ca,
}: { isAllowed?: (address: string) => boolean; timeoutMs?: number; ca?: string } = {}): FetchPage {
  const guardedLookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      const [first] = addresses ?? [];
      if (error) callback(error, '', 0);
      else if (!first || !addresses.every(({ address }) => isAllowed(address))) {
        callback(new Error(`${hostname} is not a public host`), '', 0);
      } else if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };

  function get(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
    // 番号で書かれた URL では、上の確認が呼ばれない。
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || (isIP(host) && !isAllowed(host))) {
      return Promise.reject(new Error(`${url.origin} is not a public https site`));
    }
    return new Promise((resolve, reject) => {
      request(url, {
        ...{ lookup: guardedLookup, signal, agent: false },
        ...(ca === undefined ? {} : { ca }),
        headers: { accept: 'text/html', 'accept-encoding': 'identity' },
      })
        .on('response', resolve)
        .on('error', reject)
        .end();
    });
  }

  return async (input) => {
    const signal = AbortSignal.timeout(timeoutMs);
    let url = new URL(input);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await get(url, signal);
      const { statusCode = 0, headers } = response;
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        response.destroy();
        const next = new URL(headers.location, url);
        // 別のサイトの中身では、登録されたサイトの持ち主を確かめたことにならない。
        if (next.origin !== url.origin) throw new Error(`redirected to ${next.origin}`);
        url = next;
        continue;
      }
      if (statusCode !== 200) {
        response.destroy();
        throw new Error(`status ${statusCode}`);
      }
      const policy = headers['cross-origin-opener-policy'];
      const openerPolicy = Array.isArray(policy) ? policy.join(',') : (policy ?? null);
      return { html: await readStart(response), openerPolicy };
    }
    throw new Error('too many redirects');
  };
}

/** 先頭の 1MB だけを読む。SDK の行はゲームのスクリプトより前にあるので、これで足りる。 */
async function readStart(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break;
  }
  return Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8');
}

function blockList(ipv4: string[], ipv6: string[]): BlockList {
  const list = new BlockList();
  const add = (type: 'ipv4' | 'ipv6') => (range: string) => {
    const [net = '', prefix] = range.split('/');
    list.addSubnet(net, Number(prefix), type);
  };
  ipv4.forEach(add('ipv4'));
  ipv6.forEach(add('ipv6'));
  return list;
}
