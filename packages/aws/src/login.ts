import { Signer } from '@aws-sdk/rds-signer';

/**
 * データベースに入るための、15分だけ使える合言葉。つなぐたびに作る。
 * 手元で署名するだけなので、AWS には問い合わせない。つないだあとは、15分を過ぎても切れない。
 */
export function rdsPassword(databaseUrl: string): () => Promise<string> {
  const { hostname, port, username } = new URL(databaseUrl);
  const signer = new Signer({
    ...{ hostname, port: Number(port || 5432), username: decodeURIComponent(username) },
  });
  return () => signer.getAuthToken();
}
