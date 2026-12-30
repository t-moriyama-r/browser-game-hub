import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  ResourceNotFoundException,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
  type LambdaMicrovmsClient,
} from '@aws-sdk/client-lambda-microvms';
import { microvms } from './client.ts';

export interface MicrovmOptions {
  /** 作っておいた写しの ARN。 */
  image: string;
  /** 機械から外へ出る道の ARN。省くと、AWS はインターネットへ出られる道を付けてしまう。 */
  egress: string;
  /** 外から届いてよい、ただ1つのポート。合図の口のポートを入れてはいけない。 */
  port: number;
  /** 始まった機械だけが受け取る値。 */
  payload: string;
  /** 捨てそこねても、ここで AWS が止める長さ。 */
  minutes: number;
  /** 始まるのを待つ長さ(ミリ秒)。 */
  startWithin?: number;
}

export interface Microvm {
  /** 機械の名前(ホスト)。 */
  host: string;
  /** つなぐときに要るヘッダー。 */
  headers: Record<string, string>;
  discard: () => Promise<void>;
}

/** 始まったかを見に行く間隔(ミリ秒)。 */
const LOOK_EVERY = 500;

/**
 * AWS の Lambda MicroVM を1つ始めて、つなげるようになるまで待つ。借りた人が discard で捨てる。
 * 機械には役(IAM ロール)を渡さない。中で動く他人のゲームが守りを破っても、AWS の鍵は手に入らない。
 */
export async function startMicrovm(
  { image, egress, port, payload, minutes, startWithin = 60_000 }: MicrovmOptions,
  client: LambdaMicrovmsClient = microvms(),
): Promise<Microvm> {
  const [, partition = '', , region = ''] = image.split(':');
  const started = await client.send(
    new RunMicrovmCommand({
      imageIdentifier: image,
      ingressNetworkConnectors: [
        `arn:${partition}:lambda:${region}:aws:network-connector:aws-network-connector:HTTP_INGRESS`,
      ],
      egressNetworkConnectors: [egress],
      runHookPayload: payload,
      maximumDurationInSeconds: minutes * 60,
      logging: { disabled: {} },
      // 返事が届かずに頼み直しても、2つは始まらない。
      clientToken: randomUUID(),
    }),
  );
  const microvmIdentifier = started.microvmId;
  if (!microvmIdentifier) throw new Error('MicroVM の番号が返ってきませんでした');
  const discard = async () => {
    try {
      await client.send(new TerminateMicrovmCommand({ microvmIdentifier }));
    } catch (error) {
      // 時間切れで、もう止まっている。
      if (!(error instanceof ResourceNotFoundException)) throw error;
    }
  };
  try {
    const until = Date.now() + startWithin;
    let { state, endpoint } = started;
    while (state !== 'RUNNING') {
      if (state !== 'PENDING') throw new Error(`MicroVM が始まりませんでした: ${String(state)}`);
      if (Date.now() > until) throw new Error('MicroVM が始まるのを待ちきれませんでした');
      await sleep(LOOK_EVERY);
      ({ state, endpoint } = await client.send(new GetMicrovmCommand({ microvmIdentifier })));
    }
    const { authToken } = await client.send(
      new CreateMicrovmAuthTokenCommand({
        ...{ microvmIdentifier, expirationInMinutes: minutes },
        allowedPorts: [{ port }],
      }),
    );
    if (!endpoint || !authToken) throw new Error('MicroVM の住所か鍵が返ってきませんでした');
    return {
      // 資料によって、https:// の付いた形と、名前だけの形がある。
      host: endpoint.replace(/^https:\/\//, '').replace(/\/$/, ''),
      headers: { ...authToken, 'X-aws-proxy-port': String(port) },
      discard,
    };
  } catch (error) {
    // もとの誤りを知らせる。捨てそこねた機械は、minutes で止まる。
    await discard().catch(() => undefined);
    throw error;
  }
}
