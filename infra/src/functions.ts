import { Duration, FileSystem, RemovalPolicy, Stack, TimeZone } from 'aws-cdk-lib';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import {
  Architecture,
  Code,
  Function as LambdaFunction,
  FunctionUrlAuthType,
  type FunctionUrl,
  ParamsAndSecretsLayerVersion,
  ParamsAndSecretsVersions,
  RecursiveLoop,
  Runtime,
  type FunctionProps,
} from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import { Schedule, ScheduleExpression } from 'aws-cdk-lib/aws-scheduler';
import { LambdaInvoke } from 'aws-cdk-lib/aws-scheduler-targets';
import { Construct } from 'constructs';
import type { Data } from './data.ts';
import { PAYOUT_KEY_PARAMETER, type Limits, type Plan } from './plan.ts';

/** Lambda の上限。 */
export const LONGEST_RUN = Duration.minutes(15);

export interface HubFunctionProps {
  /** `build-lambda` で作ったフォルダ。 */
  appDir: string;
  data: Data;
  settings: Record<string, string>;
  revision: string;
}

type Limited = Pick<
  FunctionProps,
  'timeout' | 'reservedConcurrentExecutions' | 'recursiveLoop' | 'retryAttempts'
>;

/** 中身は同じで、入口だけが違う関数。どれにも要ることだけを許し、残りは役ごとに足す。 */
function makeFunction(
  scope: Construct,
  name: string,
  { appDir, data, settings, revision }: HubFunctionProps,
  limited: Limited,
): LambdaFunction {
  const made = new LambdaFunction(scope, name, {
    ...limited,
    code: Code.fromAsset(appDir),
    handler: `app/index.${name.toLowerCase()}`,
    ...{ runtime: Runtime.NODEJS_22_X, architecture: Architecture.X86_64, memorySize: 1024 },
    environment: {
      ...settings,
      DATABASE_URL: data.logins.server.url,
      DATABASE_LOGIN: 'aws',
      QUEUE_URL: data.jobs.queueUrl,
      CHECKS_QUEUE_URL: data.checks.queueUrl,
      FAILED_QUEUE_ARN: data.failed.queueArn,
      MARKS_TABLE: data.marks.tableName,
      SETTINGS_SECRET: data.secret.secretArn,
      // 読むのは起動したときだけ。中身を替えたら、この数を変えて起動し直させる。
      SETTINGS_REVISION: revision,
      CLIENT_IP_HEADER: 'x-client-ip',
      COUNTRY_HEADER: 'cloudfront-viewer-country',
      OPENED_HOST_HEADER: 'x-opened-host',
    },
    logGroup: new LogGroup(scope, `${name}Logs`, {
      retention: RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    }),
    // 秘密を読む、AWS の拡張。読むのは起動したときだけなので、控えさせない。鍵を足したら、すぐ次から使える。
    paramsAndSecrets: ParamsAndSecretsLayerVersion.fromVersion(ParamsAndSecretsVersions.V1_0_103, {
      cacheEnabled: false,
    }),
  });
  made.addToRolePolicy(data.logins.server.mayConnect);
  data.secret.grantRead(made);
  data.marks.grant(made, 'dynamodb:BatchGetItem', 'dynamodb:PutItem');
  for (const queue of [data.jobs, data.checks]) queue.grant(made, 'sqs:SendMessage');
  return made;
}

const ALONE = { timeout: LONGEST_RUN, reservedConcurrentExecutions: 1 };

/** 運営の人が呼ぶ関数。データベースの形を合わせるのは、画面と API を新しくするより先なので、別に置ける。 */
export function makeCommand(scope: Construct, props: HubFunctionProps): LambdaFunction {
  const command = makeFunction(scope, 'Command', props, ALONE);
  // 表の形を合わせる migrate のために、この関数だけが、表の持ち主としても入れる。
  const { owner } = props.data.logins;
  command.addEnvironment('DATABASE_OWNER_URL', owner.url);
  command.addToRolePolicy(owner.mayConnect);
  // あきらめた分を、もとの列へ戻す。
  props.data.failed.grant(
    command,
    'sqs:StartMessageMoveTask',
    'sqs:ReceiveMessage',
    'sqs:DeleteMessage',
    'sqs:GetQueueAttributes',
  );
  return command;
}

/**
 * 振込の関数。決まった時刻にだけ動き、外からも、ほかの関数からも呼べない。
 * 送金の鍵と振込の控えは、この関数だけが読める。
 */
export class Payout extends Construct {
  readonly run: LambdaFunction;

  constructor(
    scope: Construct,
    id: string,
    { payout, ...props }: HubFunctionProps & Pick<Plan, 'payout'>,
  ) {
    super(scope, id);
    const { payoutBook } = props.data;
    // つまずいたら、続けてやり直さずに、次の日に続きから動く。
    this.run = makeFunction(this, 'Payout', props, { ...ALONE, retryAttempts: 0 });
    this.run.addEnvironment('PAYOUT_TABLE', payoutBook.tableName);
    this.run.addEnvironment('PAYOUT_KEY_PARAMETER', PAYOUT_KEY_PARAMETER);
    for (const [name, value] of Object.entries(payout ?? {})) this.run.addEnvironment(name, value);
    // 消す許しは付けない。止めた記録は、AWS に管理者として入った人だけが消せる。
    payoutBook.grant(this.run, 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem');
    this.run.addToRolePolicy(
      new PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [
          Stack.of(this).formatArn({
            ...{ service: 'ssm', resource: 'parameter' },
            resourceName: PAYOUT_KEY_PARAMETER.slice(1),
          }),
        ],
      }),
    );
    new Schedule(this, 'PayoutTime', {
      description: 'Check the records, then send refunds and approved payouts, once a day',
      // 見回りがデータベースを起こしている間に動かす。
      schedule: ScheduleExpression.cron({
        ...{ minute: '12', hour: '12', timeZone: TimeZone.ASIA_TOKYO },
      }),
      target: new LambdaInvoke(this.run, {}),
      enabled: payout !== null,
    });
  }
}

/** 画面と API、裏の仕事、見回り。 */
export class Functions extends Construct {
  readonly web: LambdaFunction;
  readonly jobs: LambdaFunction;
  readonly sweep: LambdaFunction;
  readonly url: FunctionUrl;

  constructor(
    scope: Construct,
    id: string,
    { limits, guides, ...props }: HubFunctionProps & { limits: Limits; guides: IBucket },
  ) {
    super(scope, id);
    const { data } = props;
    this.web = makeFunction(this, 'Web', props, {
      // 停止しているデータベースを待つ 40 秒と、そのあとの仕事。
      timeout: Duration.seconds(60),
      reservedConcurrentExecutions: limits.api,
    });
    // 前に置いた配信網だけが、合言葉を付けて呼べる。合言葉がなければ、アプリが 403 で断る。
    this.url = this.web.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });

    const { mail, checks } = limits.jobs;
    this.jobs = makeFunction(this, 'Jobs', props, {
      timeout: LONGEST_RUN,
      reservedConcurrentExecutions: mail + checks,
      // 15分より先の仕事は、時刻が来るまで列に入れ直す。止まらない繰り返しではない。
      recursiveLoop: RecursiveLoop.ALLOW,
    });
    const reportBatchItemFailures = true;
    this.jobs.addEventSource(
      new SqsEventSource(data.jobs, {
        ...{ reportBatchItemFailures, batchSize: 10, maxConcurrency: mail },
      }),
    );
    // 確認は1件に何分もかかる。まとめて受けると、時間が足りなくなる。
    this.jobs.addEventSource(
      new SqsEventSource(data.checks, {
        ...{ reportBatchItemFailures, batchSize: 1, maxConcurrency: checks },
      }),
    );

    // AI に渡す説明を置くのは、裏の仕事だけ。プログラムが変わったら、全部のゲームの分を書き直す。
    this.jobs.addEnvironment('GUIDES_BUCKET', guides.bucketName);
    this.jobs.addEnvironment(
      'GUIDES_REVISION',
      `${FileSystem.fingerprint(props.appDir)}-${props.revision}`,
    );
    this.jobs.addToRolePolicy(
      new PolicyStatement({
        actions: ['s3:PutObject', 's3:DeleteObject'],
        resources: [guides.arnForObjects('ai/*')],
      }),
    );

    this.sweep = makeFunction(this, 'Sweep', props, ALONE);
    // 確かめる側は、残すと決めた写真を読めない。運営の画面を出す側は、残した分を見て、消すことだけができる。
    // 見回りは、期限で消すかどうかの札だけを変えられる。
    for (const [made, action, ...folders] of [
      [this.jobs, 's3:PutObject', 'waiting', 'kept'],
      [this.jobs, 's3:PutObjectTagging', 'waiting', 'kept'],
      [this.sweep, 's3:PutObjectTagging', 'kept'],
      [this.jobs, 's3:GetObject', 'waiting'],
      [this.web, 's3:GetObject', 'kept'],
      [this.web, 's3:DeleteObject', 'kept'],
    ] as const) {
      made.addEnvironment('PICTURES_BUCKET', data.pictures.bucketName);
      made.addToRolePolicy(
        new PolicyStatement({
          actions: [action],
          resources: folders.map((folder) => data.pictures.arnForObjects(`${folder}/*`)),
        }),
      );
    }
    new Schedule(this, 'SweepTimes', {
      description: 'Look for forgotten work and settle at the end of each month',
      // 1回ごとにデータベースが起きて、5分あまり動く。だれも使わない月の費用は、ほぼこの回数で決まる。
      schedule: ScheduleExpression.cron({
        ...{ minute: '10', hour: '0,12', timeZone: TimeZone.ASIA_TOKYO },
      }),
      target: new LambdaInvoke(this.sweep, {}),
    });
  }
}
