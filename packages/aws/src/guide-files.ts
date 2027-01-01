import { DeleteObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { GuideFiles } from '@game-api/core';
import { s3 } from './client.ts';

const TYPES = { txt: 'text/plain; charset=utf-8', json: 'application/json' };

/** AI に渡す説明を、配信網がそのまま出す S3 の入れ物に置く。鍵は、開く住所と同じ /ai/ から始まる。 */
export function s3GuideFiles(bucket: string, client: S3Client = s3()): GuideFiles {
  const at = (name: string) => ({ Bucket: bucket, Key: `ai/${name}` });
  return {
    put: async (name, text) => {
      await client.send(
        new PutObjectCommand({
          ...{ ...at(name), Body: text },
          ContentType: name.endsWith('.json') ? TYPES.json : TYPES.txt,
          // サーバーが答えるときと同じ長さだけ控えさせる。
          CacheControl: 'public, max-age=60, stale-if-error=0',
        }),
      );
    },
    remove: async (name) => {
      await client.send(new DeleteObjectCommand(at(name)));
    },
  };
}
