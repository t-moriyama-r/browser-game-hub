import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import type { ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AllowedMethods,
  CacheCookieBehavior,
  CachePolicy,
  CacheHeaderBehavior,
  CacheQueryStringBehavior,
  Distribution,
  Function as EdgeFunction,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HttpVersion,
  OriginRequestPolicy,
  PriceClass,
  ResponseHeadersPolicy,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
  type BehaviorOptions,
} from 'aws-cdk-lib/aws-cloudfront';
import { FunctionUrlOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import type { FunctionUrl } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, type IBucket } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, CacheControl, Source } from 'aws-cdk-lib/aws-s3-deployment';
import type { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { SDK_PATH } from '@game-api/contracts';
import { PROXY_SECRET_HEADER } from '@game-api/server';

/** 全員に同じ答えで、サーバーが「控えてよい」と書いて返すもの。sdk.js には鍵と日付が入るので、サーバーが配る。 */
const SHARED_PATHS = [
  SDK_PATH,
  '/v1/games/*/checkout-mode',
  '/v1/games/*/name',
  '/v1/games/*/item-data',
  '/v1/games/*/item-data/version',
];

/**
 * 控えさせる道では、CloudFront は誤りの返事も10秒控え、ほかの人にも見せる。0 にして控えさせない。
 * データベースが起きるのを待つ画面が、起きたあとも待ち続けるのを防ぐ。
 */
const NEVER_KEPT_ERRORS = [404, 414, 500, 501, 502, 503, 504].map((httpStatus) => ({
  httpStatus,
  ttl: Duration.seconds(0),
}));

/** 開かれた住所と接続元を書く。閲覧者が同じ名前で送ってきても、丸ごと入れ替える。 */
export const VIEWER_REQUEST = `function handler(event) {
  var request = event.request;
  request.headers['x-opened-host'] = { value: request.headers.host.value };
  request.headers['x-client-ip'] = { value: event.viewer.ip };
  return request;
}
`;

interface BuiltFile {
  path: string;
  headers: Record<string, string>;
}

export interface FrontProps {
  hosts: string[];
  certificate: ICertificate;
  webAclArn: string | null;
  url: FunctionUrl;
  secret: Secret;
  revision: string;
  /** `build-lambda` で作ったフォルダの中の built。 */
  builtDir: string;
}

/** 配信網と、画面の部品を置く倉庫。 */
export class Front extends Construct {
  readonly distribution: Distribution;
  readonly files: BucketDeployment[];

  constructor(scope: Construct, id: string, props: FrontProps) {
    super(scope, id);
    const bucket = new Bucket(this, 'Files', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    }) as IBucket;
    const { files } = JSON.parse(readFileSync(join(props.builtDir, 'files.json'), 'utf8')) as {
      files: BuiltFile[];
    };
    this.files = this.#place(bucket, join(props.builtDir, 'files'), files);

    const viewer = {
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      functionAssociations: [
        {
          eventType: FunctionEventType.VIEWER_REQUEST,
          function: new EdgeFunction(this, 'ViewerRequest', {
            code: FunctionCode.fromInline(VIEWER_REQUEST),
            runtime: FunctionRuntime.JS_2_0,
          }),
        },
      ],
    };
    const service: BehaviorOptions = {
      ...viewer,
      origin: new FunctionUrlOrigin(props.url, {
        // 秘密の中身は、組み立てた設定には出ない。置くときに、AWS の側で差し込まれる。
        customHeaders: {
          [PROXY_SECRET_HEADER]: props.secret.secretValueFromJson('PROXY_SECRET').unsafeUnwrap(),
        },
        // 停止しているデータベースを待つ間、切らない。
        readTimeout: Duration.seconds(60),
      }),
      originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      allowedMethods: AllowedMethods.ALLOW_ALL,
      cachePolicy: CachePolicy.CACHING_DISABLED,
    };
    const shared: BehaviorOptions = {
      ...service,
      // 控える長さは、サーバーの cache-control のとおりにする。最短を 0 より長くすると、控えてはいけない返事まで控える。
      cachePolicy: new CachePolicy(this, 'AsServerSays', {
        minTtl: Duration.seconds(0),
        defaultTtl: Duration.seconds(0),
        maxTtl: Duration.days(365),
        queryStringBehavior: CacheQueryStringBehavior.all(),
        cookieBehavior: CacheCookieBehavior.none(),
        headerBehavior: CacheHeaderBehavior.none(),
        enableAcceptEncodingBrotli: true,
        enableAcceptEncodingGzip: true,
      }),
    };
    /** AI に渡す説明。`?` から後ろを変えて開いても、同じ控えを返す。 */
    const guides: BehaviorOptions = {
      ...service,
      cachePolicy: new CachePolicy(this, 'Guides', {
        ...{ minTtl: Duration.seconds(0), defaultTtl: Duration.seconds(0) },
        maxTtl: Duration.seconds(60),
        queryStringBehavior: CacheQueryStringBehavior.none(),
        cookieBehavior: CacheCookieBehavior.none(),
        headerBehavior: CacheHeaderBehavior.none(),
        enableAcceptEncodingBrotli: true,
        enableAcceptEncodingGzip: true,
      }),
    };
    const built: BehaviorOptions = {
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      origin: S3BucketOrigin.withOriginAccessControl(bucket),
      cachePolicy: CachePolicy.CACHING_OPTIMIZED,
      responseHeadersPolicy: ResponseHeadersPolicy.SECURITY_HEADERS,
      compress: true,
    };

    this.distribution = new Distribution(this, 'Distribution', {
      // 秘密から差し込む値は、ほかの所が変わったときにだけ読み直される。
      comment: `hub ${props.revision}`,
      domainNames: props.hosts,
      certificate: props.certificate,
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: HttpVersion.HTTP2_AND_3,
      // 日本を含む、2番目に安い範囲。
      priceClass: PriceClass.PRICE_CLASS_200,
      ...(props.webAclArn === null ? {} : { webAclId: props.webAclArn }),
      defaultBehavior: service,
      errorResponses: NEVER_KEPT_ERRORS,
      additionalBehaviors: Object.fromEntries([
        ...SHARED_PATHS.map((path) => [path, shared]),
        ['/ai/*', guides],
        // /pay/<版>/window.js の形。版の所だけを * にして、開いたままの画面が読む前の版も、倉庫から出す。
        ...files.map(({ path }) => [path.replace(/^(\/[^/]+)\/[^/]+/, '$1/*'), built]),
      ]) as Record<string, BehaviorOptions>,
    });
  }

  /** 一覧のとおりのヘッダーを付けて置く。前の版は消さない。開いたままの画面が、読みに来る。 */
  #place(bucket: IBucket, folder: string, files: BuiltFile[]): BucketDeployment[] {
    const groups = Map.groupBy(files, ({ headers }) =>
      JSON.stringify([headers['content-type'], headers['cache-control']]),
    );
    const source = Source.asset(folder);
    const logGroup = new LogGroup(this, 'PlaceLogs', {
      retention: RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    return [...groups].map(([key, members], i) => {
      const [contentType = '', cacheControl = ''] = JSON.parse(key) as string[];
      return new BucketDeployment(this, `Place${i}`, {
        ...{ sources: [source], destinationBucket: bucket, prune: false, logGroup },
        exclude: ['*'],
        include: members.map(({ path }) => path.slice(1)),
        contentType,
        cacheControl: [CacheControl.fromString(cacheControl)],
      });
    });
  }
}
