import { CopyObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { PictureStore } from '@game-api/core';
import { s3 } from './client.ts';

/** 確認で使えなかった品の画面の写真を、外から開けない S3 の入れ物に置く。消す期限は、入れ物の側で名前の先頭ごとに決める。 */
export function s3Pictures(bucket: string, client: S3Client = s3()): PictureStore {
  return {
    put: async (key, jpeg) => {
      await client.send(
        new PutObjectCommand({
          ...{ Bucket: bucket, Key: key, Body: jpeg, ContentType: 'image/jpeg' },
          // 開いた人の機械や、途中の機械に残さない。
          CacheControl: 'private, no-store',
        }),
      );
    },
    keep: async (from, to) => {
      await client.send(
        new CopyObjectCommand({ Bucket: bucket, CopySource: `${bucket}/${from}`, Key: to }),
      );
    },
  };
}
