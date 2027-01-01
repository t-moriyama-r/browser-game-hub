import { Duration, Stack } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import {
  Alarm,
  ComparisonOperator,
  Metric,
  Stats,
  TreatMissingData,
  type AlarmProps,
} from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { FilterPattern } from 'aws-cdk-lib/aws-logs';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { CODE_TROUBLE_LOGS, MAILS_CROWDED_LOG } from '@game-api/server';
import type { Data } from './data.ts';
import type { Functions } from './functions.ts';
import type { Plan } from './plan.ts';

const ONE_MINUTE = Duration.minutes(1);
const FIVE_MINUTES = Duration.minutes(5);

/** メールで知らせる警報を作る。 */
export class Bell extends Construct {
  readonly #action: SnsAction;

  constructor(scope: Construct, id: string, email: string) {
    super(scope, id);
    const topic = new Topic(this, 'Topic', { enforceSSL: true });
    // ポリシーを書くと、AWS が初めから付ける許しは消える。書かないと、警報がどれも黙る。
    topic.addToResourcePolicy(
      new PolicyStatement({
        principals: [new ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': Stack.of(this).account } },
      }),
    );
    topic.addSubscription(new EmailSubscription(email));
    this.#action = new SnsAction(topic);
  }

  /** 値が threshold 以上になったら知らせる。 */
  on(
    name: string,
    alarmDescription: string,
    metric: Metric,
    props: Partial<AlarmProps> & { threshold: number },
  ): void {
    new Alarm(this, name, {
      alarmDescription,
      metric,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
      ...props,
    }).addAlarmAction(this.#action);
  }
}

/** 混みすぎ、つまずき、使いすぎに、数分で気づく。 */
export function watchHub(
  bell: Bell,
  { data, functions, plan }: { data: Data; functions: Functions; plan: Plan },
): void {
  const { limits } = plan;
  const { web, jobs, sweep } = functions;
  const most = { statistic: Stats.MAXIMUM, period: ONE_MINUTE };
  /** 画面と API が、記録に mark の付いた行を書いた回数。 */
  const logged = (metricName: string, mark: string, period: Duration) =>
    web.logGroup
      .addMetricFilter(metricName, {
        filterPattern: FilterPattern.literal(JSON.stringify(mark)),
        ...{ metricNamespace: 'Hub', metricName, metricValue: '1' },
      })
      .metric({ statistic: Stats.SUM, period });

  bell.on(
    'ApiCrowded',
    '画面と API が、同時に動ける数の8割まで来ています。続くと、買えない人が出ます。',
    web.metric('ConcurrentExecutions', most),
    { threshold: Math.max(1, Math.ceil(limits.api * 0.8)), evaluationPeriods: 3 },
  );
  bell.on(
    'ApiRefused',
    '同時に動ける数を超えて、断られた人がいます。API_CONCURRENCY を 0 にしている間も届きます。',
    web.metricThrottles({ period: ONE_MINUTE }),
    { threshold: 1 },
  );
  bell.on(
    'ApiBroken',
    '画面と API が、途中で止まっています。',
    web.metricErrors({ period: FIVE_MINUTES }),
    { threshold: 5 },
  );
  bell.on(
    'ApiAnsweringErrors',
    '画面と API が、500 番台の誤りを返し続けています。migrate の忘れか、秘密の書き間違いかもしれません。',
    new Metric({
      namespace: 'AWS/Lambda',
      metricName: 'Url5xxCount',
      dimensionsMap: { FunctionName: web.functionName },
      statistic: Stats.SUM,
      period: FIVE_MINUTES,
    }),
    // データベースが起きるのを待つ間の 503 も数に入るので、続いたときだけ知らせる。
    { threshold: 10, evaluationPeriods: 2 },
  );
  bell.on(
    'MailsCrowded',
    '確認コードのメールが増えすぎています。記録に refusing と出ていれば、確認コードを断っています。1日の数に余裕があっても、1時間の分を使い切ると断ります。断っている間は1時間に1回ほど届き、2時間たっても次の知らせが来なければ、もう断っていません。half なら、1日の分の半分を超えたところです。多く頼んでくる接続元を止め、送信の上限を上げる申請をします。',
    logged('MailsCrowded', MAILS_CROWDED_LOG, FIVE_MINUTES),
    { threshold: 1 },
  );
  bell.on(
    'CodesUnsent',
    '確認コードのメールを、続けて送れていません。ログインできない人が出ています。送信の会社の状態と、SMTP の鍵を確かめます。',
    logged('CodesUnsent', CODE_TROUBLE_LOGS.unsent, Duration.minutes(15)),
    { threshold: 5 },
  );
  bell.on(
    'CodesWrong',
    '確認コードの間違いが、急に増えています。多く送ってくる接続元を確かめて止めます。心当たりがなければ、その時間のログインも見直します。',
    logged('CodesWrong', CODE_TROUBLE_LOGS.wrong, Duration.hours(1)),
    { threshold: limits.wrongCodesPerHour },
  );
  bell.on(
    'JobsBroken',
    '裏の仕事が、途中で止まっています。決済の通知とメールが遅れます。',
    jobs.metricErrors({ period: FIVE_MINUTES }),
    { threshold: 5 },
  );
  bell.on(
    'SweepBroken',
    '見回りか月末の精算でつまずきました。',
    sweep.metricErrors({ period: FIVE_MINUTES }),
    { threshold: 1 },
  );
  bell.on(
    'SweepMissing',
    '見回りが、1日のあいだ動いていません。',
    sweep.metricInvocations({ period: Duration.days(1) }),
    {
      threshold: 1,
      comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: TreatMissingData.BREACHING,
    },
  );
  bell.on(
    'GivenUp',
    '10回つまずいて、あきらめた仕事があります。原因を直してから requeue で戻します。初めに列へ入れてから14日で消えます。',
    data.failed.metricApproximateNumberOfMessagesVisible({ period: FIVE_MINUTES }),
    { threshold: 1 },
  );
  bell.on(
    'DatabaseFull',
    'データベースが、決めた大きさの上限に近いままです。',
    new Metric({
      namespace: 'AWS/RDS',
      metricName: 'ServerlessDatabaseCapacity',
      dimensionsMap: { DBClusterIdentifier: data.database.ref },
      statistic: Stats.AVERAGE,
      period: ONE_MINUTE,
    }),
    { threshold: limits.database * 0.9, evaluationPeriods: 5 },
  );

  // 請求の情報は1日に数回しか変わらない。急な増えかたには、上の警報で気づく。
  for (const amount of limits.bill)
    new CfnBudget(bell, `Bill${amount}`, {
      budget: {
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount, unit: 'USD' },
        // 無料の分で消えている間も、使った額で知らせる。
        costTypes: { includeCredit: false, includeRefund: false },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: 100,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [{ subscriptionType: 'EMAIL', address: plan.alarmEmail }],
        },
      ],
    });
}

/** 配信網に届いた依頼の数。CloudFront の数字は、バージニアにしか出ない。 */
export function watchRequests(bell: Bell, distributionId: string, perMinute: number): void {
  bell.on(
    'ManyRequests',
    '配信網に届く依頼が、急に増えています。配信網の費用には上限がありません。',
    new Metric({
      namespace: 'AWS/CloudFront',
      metricName: 'Requests',
      dimensionsMap: { DistributionId: distributionId, Region: 'Global' },
      statistic: Stats.SUM,
      period: ONE_MINUTE,
    }),
    { threshold: perMinute, evaluationPeriods: 3 },
  );
}
