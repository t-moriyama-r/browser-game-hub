import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { PictureArchive, PictureHolds, PictureStore } from '@game-api/core';
import { s3 } from './client.ts';

/** 残した写真は、この札が付いている間だけ、入れ物が期限で消す。 */
const EXPIRES = { Key: 'expires', Value: 'yes' };

/** 確認で使えなかった品の画面の写真を、外から開けない S3 の入れ物に置く。消す期限は、入れ物の側で名前の先頭ごとに決める。 */
export function s3Pictures(bucket: string, client: S3Client = s3()): PictureStore {
  return {
    put: async (key, jpeg) => {
      await client.send(
        new PutObjectCommand({
          ...{ Bucket: bucket, Key: key, Body: jpeg, ContentType: 'image/jpeg' },
          // 開いた人の機械や、途中の機械に残さない。
          CacheControl: 'private, no-store',
          Tagging: `${EXPIRES.Key}=${EXPIRES.Value}`,
        }),
      );
    },
    keep: async (from, to) => {
      await client.send(
        new CopyObjectCommand({
          ...{ Bucket: bucket, CopySource: `${bucket}/${from}`, Key: to },
          ...{ TaggingDirective: 'REPLACE', Tagging: `${EXPIRES.Key}=${EXPIRES.Value}` },
        }),
      );
    },
  };
}

/** 見回りが、残した写真を期限で消すかどうかを変えるための口。 */
export function s3PictureHolds(bucket: string, client: S3Client = s3()): PictureHolds {
  return {
    hold: async (key, isHeld) => {
      await client.send(
        new PutObjectTaggingCommand({
          ...{ Bucket: bucket, Key: key },
          Tagging: { TagSet: isHeld ? [] : [EXPIRES] },
        }),
      );
    },
  };
}

/** 運営の画面が、残した写真を見て、消すための口。 */
export function s3PictureArchive(bucket: string, client: S3Client = s3()): PictureArchive {
  return {
    get: async (key) => {
      try {
        const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return (await Body?.transformToByteArray()) ?? null;
      } catch (error) {
        // 一覧を見る許しを付けていないので、S3 は、消えたものにも 403 を返す。
        const status = error instanceof S3ServiceException && error.$metadata.httpStatusCode;
        if (status === 403 || status === 404) return null;
        throw error;
      }
    },
    remove: async (key) => {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}
