import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import {
  Certificate,
  CertificateValidation,
  type ICertificate,
} from 'aws-cdk-lib/aws-certificatemanager';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import type { Plan } from './plan.ts';

const FIVE_MINUTES = 300;

/** 配信網で使うもののうち、バージニア(us-east-1)にしか作れない、証明書と、依頼を数えて断る部品。 */
export class EdgeStack extends Stack {
  readonly certificate: ICertificate;
  readonly webAclArn: string | null;

  constructor(scope: Construct, id: string, { plan, ...props }: StackProps & { plan: Plan }) {
    super(scope, id, props);
    const [host, ...formerHosts] = plan.hosts;
    // 住所を持っているしるしを DNS に書くまで、ここで待つ。書く中身は、AWS の Certificate Manager の画面に出る。
    this.certificate = new Certificate(this, 'Certificate', {
      domainName: host,
      subjectAlternativeNames: formerHosts,
      validation: CertificateValidation.fromDns(),
    });
    const { perAddress } = plan.limits;
    this.webAclArn = perAddress === null ? null : this.#filter(perAddress);
    new CfnOutput(this, 'CertificateArn', { value: this.certificate.certificateArn });
  }

  #filter(limit: number): string {
    const seen = (metricName: string) => ({
      ...{ metricName, cloudWatchMetricsEnabled: true },
      // 断った依頼の見本に、接続元や Cookie が入る。
      sampledRequestsEnabled: false,
    });
    const { attrArn } = new CfnWebACL(this, 'Filter', {
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: seen('hub'),
      rules: [
        {
          name: 'per-address',
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              aggregateKeyType: 'IP',
              evaluationWindowSec: FIVE_MINUTES,
              limit,
            },
          },
          visibilityConfig: seen('hub-per-address'),
        },
      ],
    });
    return attrArn;
  }
}
