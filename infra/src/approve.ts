import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  HttpVersion,
  PriceClass,
  ResponseHeadersPolicy,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, type IBucket } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, CacheControl, Source } from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import { approveFiles, APPROVE_HEADERS, withServiceOrigin } from '@game-api/approve';
import { APPROVE_FOLDER } from '@game-api/server';
import type { Plan } from './plan.ts';

/**
 * 運営が振込を承認する画面。サーバーの関数にはつながない、動かないファイルだけの配信網。
 * サーバーに入り込んだ人が画面を書き換えられないように、置けるのは `cdk deploy` だけにする。
 */
export class ApproveStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    { plan, appDir, ...props }: StackProps & { plan: Plan; appDir: string },
  ) {
    super(scope, id, props);
    const bucket = new Bucket(this, 'Files', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    }) as IBucket;
    const distribution = new Distribution(this, 'Distribution', {
      comment: 'hub approvals',
      domainNames: [plan.approveHost],
      certificate: new Certificate(this, 'Certificate', {
        domainName: plan.approveHost,
        validation: CertificateValidation.fromDns(),
      }),
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: HttpVersion.HTTP2_AND_3,
      priceClass: PriceClass.PRICE_CLASS_200,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
        // 直した画面が、すぐに出るようにする。開くのは運営の人だけなので、控えなくても重くならない。
        cachePolicy: CachePolicy.CACHING_DISABLED,
        responseHeadersPolicy: this.#headers(),
      },
    });
    this.#place(bucket, join(appDir, 'built', APPROVE_FOLDER), plan);
    new CfnOutput(this, 'PointApproveHostHere', { value: distribution.distributionDomainName });
  }

  /** どこにも通信させず、ほかの画面にも埋め込ませない。 */
  #headers(): ResponseHeadersPolicy {
    const { 'content-security-policy': contentSecurityPolicy, ...others } = APPROVE_HEADERS;
    const byAws = ['referrer-policy', 'x-content-type-options'];
    const override = true;
    return new ResponseHeadersPolicy(this, 'Headers', {
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy, override },
        contentTypeOptions: { override },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override },
        referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.NO_REFERRER, override },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), override },
      },
      customHeadersBehavior: {
        customHeaders: Object.entries(others)
          .filter(([header]) => !byAws.includes(header))
          .map(([header, value]) => ({ header, value, override })),
      },
    });
  }

  /** 署名を持って戻る先(運営の画面)は、ここで書き込む。開く側からは変えられない。 */
  #place(bucket: IBucket, folder: string, plan: Plan): void {
    const logGroup = new LogGroup(this, 'PlaceLogs', {
      retention: RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const read = (name: string) => readFileSync(join(folder, name), 'utf8');
    const files = approveFiles(read('approve.js'), read('style.css'));
    for (const [name, { type, body }] of Object.entries(files))
      new BucketDeployment(this, `Place-${name}`, {
        sources: [Source.data(name, withServiceOrigin(body, plan.settings.SERVICE_ORIGIN ?? ''))],
        ...{ destinationBucket: bucket, prune: false, logGroup, contentType: type },
        cacheControl: [CacheControl.fromString('no-cache')],
      });
  }
}
