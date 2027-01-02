/** AWS に置くひとそろい(infra)。契約せずに、組み立てた設定の中身を確かめる。AWS には触らない。 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { APPROVE_HEADERS } from '@game-api/approve';
import {
  buildApp,
  PAYOUT_KEY_PARAMETER,
  readPlan,
  SECRET_NAMES,
  VIEWER_REQUEST,
} from '@game-api/infra';
import { SDK_PATH } from '@game-api/contracts';
import {
  BROWSER_PORTS,
  buildFiles,
  CODE_TROUBLE_LOGS,
  MAILS_CROWDED_LOG,
  readSettings,
  type Env,
} from '@game-api/server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Passkey } from './support/passkey.ts';
import { trial } from './support/trial.ts';

type Props = Record<string, unknown>;
interface Resource {
  Type: string;
  Properties: Props;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
  DependsOn?: string[];
}
type Template = Record<string, Resource>;

const DECIDED = [
  ...['DATABASE_URL', 'CLIENT_IP_HEADER', 'COUNTRY_HEADER'],
  // 動かしたままの入れ物の設定。AWS では使わない。
  ...['BROWSER_URL', 'BROWSER_SECRET'],
];
/** 秘密は、覚えやすい別の値にして、組み立てた設定に出ないことを見る。 */
const everything = trial();
const secrets = Object.fromEntries(
  Object.entries(everything).filter(([name]) => SECRET_NAMES.includes(name)),
);
/** 本人が、手元の .env.aws に書くもの。 */
const written = (more: Env = {}): Env => ({
  ...Object.fromEntries(
    Object.entries(everything).filter(
      ([name]) => !SECRET_NAMES.includes(name) && !DECIDED.includes(name),
    ),
  ),
  ALARM_EMAIL: 'alarm@example.com',
  ALARM_WRONG_CODES_PER_HOUR: '321',
  REQUESTS_PER_ADDRESS: '2000',
  PAYOUT_APPROVERS: 'none',
  SMTP_HOST: '',
  ...more,
});

/** `cdk synth` と同じ設定で組み立てる。違うと、試験しているものと置くものが違ってしまう。 */
const { context } = JSON.parse(
  readFileSync(new URL('../infra/cdk.json', import.meta.url), 'utf8'),
) as { context: Record<string, unknown> };

/** 振込を動かすのに要る設定。 */
const PAYOUT: Env = {
  PAYOUT_APPROVERS: new Passkey().approverLine,
  ...{ REFUND_DAY_LIMIT: '1', LOSS_UNSIGNED_LIMIT: '2', LOSS_LIMIT: '3' },
  OPEN_LOSS_LIMIT: '1000000',
};

let folder = '';
let appDir = '';
/** ブラウザの機械の写しの材料。鍵の入った設定も、間違えて置いてある。 */
let sourceDir = '';
let builds = 0;
let files: { path: string; headers: Record<string, string> }[] = [];
let stacks: Record<string, Template> = {};
/** 置いたあとに、画面に出る名前。 */
let shown: string[] = [];
/** まとめて消す操作を断る、まとまりの名前。 */
let guarded: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'infra-'));
  appDir = join(folder, 'lambda');
  await mkdir(join(appDir, 'app'), { recursive: true });
  await writeFile(join(appDir, 'app/index.mjs'), '');
  sourceDir = join(folder, 'source');
  for (const path of [
    ...['Dockerfile', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
    ...['packages/a/src/index.ts', 'apps/b/package.json'],
    ...['.env', '.env.aws', 'apps/b/.env', 'packages/a/node_modules/c/index.js'],
    ...['docs/x.md', '.git/config', 'infra/cdk.json', 'packages/a/local.pem', 'apps/b/local.key'],
  ]) {
    await mkdir(join(sourceDir, dirname(path)), { recursive: true });
    await writeFile(join(sourceDir, path), path);
  }
  files = await buildFiles(join(appDir, 'built'));
  stacks = build();
}, 60_000);
afterAll(() => rm(folder, { recursive: true, force: true }));

function build(more: Env = {}): Record<string, Template> {
  builds += 1;
  const app = buildApp({
    ...{ plan: readPlan(written(more)), appDir, sourceDir },
    app: { context, outdir: join(folder, `out-${builds}`) },
  });
  const made = app.synth().stacks;
  shown = made.flatMap(({ template }) =>
    Object.keys((template as { Outputs?: object }).Outputs ?? {}),
  );
  guarded = made
    .filter(({ terminationProtection }) => terminationProtection)
    .map(({ stackName }) => stackName);
  return Object.fromEntries(
    made.map(({ stackName, template }) => [
      stackName,
      (template as { Resources: Template }).Resources,
    ]),
  );
}

const all = (from = stacks) => Object.values(from).flatMap((template) => Object.entries(template));
const ofType = (type: string, from = stacks) =>
  all(from)
    .filter(([, { Type }]) => Type === type)
    .map(([id, resource]) => ({ id, ...resource }));
/** 承認の画面を除いた残り。画面は、サーバーとつながない別のまとまりなので、別に確かめる(TC-161-30)。 */
const hub = (from: Record<string, Template>) =>
  Object.fromEntries(Object.entries(from).filter(([name]) => name !== 'HubApprove'));
const only = (type: string, from = stacks) => {
  const [found, ...rest] = ofType(type, hub(from));
  if (!found || rest.length > 0) throw new Error(`${type} が1つではありません`);
  return found;
};
/** 入口の名前(web、jobs、sweep、command)で関数を選ぶ。 */
const lambda = (name: string, from = stacks) => {
  const found = ofType('AWS::Lambda::Function', from).find(
    ({ Properties }) => Properties.Handler === `app/index.${name}`,
  );
  if (!found) throw new Error(`${name} がありません`);
  return found;
};
/** 名前の中の言葉で、同じ種類の部品から1つを選ぶ。 */
const named = (type: string, word: string, from = stacks) => {
  const [found, ...rest] = ofType(type, from).filter(({ id }) => id.includes(word));
  if (!found || rest.length > 0) throw new Error(`${word} が1つではありません`);
  return found;
};
/** 関数に許したこと。`動作 相手の部品` の形。 */
const allowed = (name: string, from = stacks): string[] => {
  const { Role } = lambda(name, from).Properties as { Role: { 'Fn::GetAtt': [string] } };
  return ofType('AWS::IAM::Policy', from)
    .filter(({ Properties }) => JSON.stringify(Properties.Roles).includes(Role['Fn::GetAtt'][0]))
    .flatMap(
      ({ Properties }) =>
        (Properties.PolicyDocument as { Statement: { Action: unknown; Resource: unknown }[] })
          .Statement,
    )
    .flatMap(({ Action, Resource }) =>
      [Action]
        .flat()
        .flatMap((action) =>
          [Resource].flat().map((resource) => `${String(action)} ${JSON.stringify(resource)}`),
        ),
    );
};

describe('AWS に置くひとそろい', () => {
  test('TC-115-01 置き場所のすべての部品を、コードから組み立てられる', () => {
    expect(Object.keys(stacks).sort()).toEqual([
      'Hub',
      'HubApprove',
      'HubData',
      'HubEdge',
      'HubWatch',
    ]);
    const types = new Set(all().map(([, { Type }]) => Type));
    for (const type of [
      ...['AWS::RDS::DBCluster', 'AWS::DynamoDB::Table', 'AWS::SQS::Queue'],
      ...['AWS::SecretsManager::Secret', 'AWS::Lambda::Function', 'AWS::Lambda::Url'],
      ...['AWS::Lambda::EventSourceMapping', 'AWS::Scheduler::Schedule'],
      ...['AWS::CloudFront::Distribution', 'AWS::CertificateManager::Certificate'],
      ...['AWS::WAFv2::WebACL', 'AWS::S3::Bucket', 'Custom::CDKBucketDeployment'],
      ...['AWS::SES::EmailIdentity', 'AWS::CloudWatch::Alarm', 'AWS::Budgets::Budget'],
    ])
      expect(types, type).toContain(type);
    // 使わなくても毎月の費用がかかるものは、置かない。
    for (const [id, { Type }] of all())
      expect(Type, id).not.toMatch(/NatGateway|VPCEndpoint|LoadBalancer|DBProxy|::KMS::Key/);
  });

  test('TC-115-15 手順書に出てくる名前が、置いたあとの画面と、読む設定にそろっている', () => {
    const guide = readFileSync(new URL('../docs/running.md', import.meta.url), 'utf8');
    const part = guide.slice(guide.indexOf('## AWS の部品を作る'), guide.indexOf('## 購入の証明'));
    for (const name of [
      ...['Dkim1', 'Dkim2', 'Dkim3', 'SenderName', 'SettingsSecret', 'CommandFunction'],
      ...['PointHostsHere', 'PointApproveHostHere'],
    ]) {
      if (name !== 'Dkim2') expect(part).toContain(`\`${name}\``);
      expect(shown).toContain(name);
    }
    for (const name of [...SECRET_NAMES, ...Object.keys(stacks)])
      expect(part).toContain(`\`${name}`);
  });

  test('TC-159-01 手順書は、部品を置く前に、2段階認証を必ず済ませる順になっている', () => {
    const guide = readFileSync(new URL('../docs/running.md', import.meta.url), 'utf8');
    const start = guide.indexOf('### 初めて置く');
    const steps = guide.slice(start, guide.indexOf('\n### ', start + 1));
    const before = steps.slice(0, steps.indexOf('pnpm cdk'));
    expect(before).toContain('2段階認証が済むまで、次へ進まないでください');
    for (const word of ['ルートユーザー', 'IAM Identity Center', 'アクセスキーは作りません'])
      expect(before).toContain(word);
    expect(before.match(/https:\/\/docs\.aws\.amazon\.com\/[^)]+/g)).toHaveLength(5);
  });

  test('TC-115-02 関数に渡る設定と秘密を合わせると、サーバーがそのまま起動できる', () => {
    for (const name of ['web', 'jobs', 'sweep', 'command']) {
      const { Variables } = lambda(name).Properties.Environment as {
        Variables: Record<string, unknown>;
      };
      const given = Object.fromEntries(
        Object.entries(Variables).map(([key, value]) => [key, filled(key, value)]),
      );
      const { DATABASE_OWNER_URL: owner, ...own } = given;
      // 表の持ち主としての接続先は、運営の人が呼ぶ関数だけに渡る。
      expect(owner, name).toBe(
        name === 'command'
          ? 'postgres://postgres@made:5432/postgres?sslmode=verify-full'
          : undefined,
      );
      const { aws, proxy, databaseUrl, origin, browser } = readSettings({ ...secrets, ...own });
      // ブラウザを借りられるのは、列の仕事をする関数だけ。
      expect(browser, name).toEqual(
        name === 'jobs'
          ? { image: arnOf('microvm-image'), egress: arnOf('network-connector') }
          : null,
      );
      expect(aws.login, name).toBe(true);
      expect(aws.queue?.jobs).not.toBe(aws.queue?.checks);
      expect(aws.marksTable).toBe('made');
      expect(proxy.ipHeader).toBe('x-client-ip');
      expect(proxy.countryHeader).toBe('cloudfront-viewer-country');
      expect(proxy.hostHeader).toBe('x-opened-host');
      expect(databaseUrl).toBe('postgres://hub_server@made:5432/postgres?sslmode=verify-full');
      expect(origin).toBe(everything.SERVICE_ORIGIN);
      expect(Variables.SETTINGS_SECRET, name).toEqual(expect.any(Object));
    }

    function arnOf(type: string): string {
      return `arn:aws:lambda:ap-northeast-1:123456789012:${type}:made`;
    }
    /** 作ったあとに決まる番号を、形だけ同じ値に替える。 */
    function filled(key: string, value: unknown): string {
      if (typeof value === 'string') return value;
      const text = JSON.stringify(value);
      if (key === 'DATABASE_URL' || key === 'DATABASE_OWNER_URL') {
        const [, parts] = (value as { 'Fn::Join': [string, unknown[]] })['Fn::Join'];
        return parts.map((part) => (typeof part === 'string' ? part : 'made')).join('');
      }
      if (key.endsWith('QUEUE_URL')) {
        const id = Object.keys(stacks.HubData ?? {}).find((name) => text.includes(name));
        return `https://sqs.example.com/${id ?? text}`;
      }
      if (key === 'BROWSER_IMAGE') return arnOf('microvm-image');
      if (key === 'BROWSER_EGRESS') return arnOf('network-connector');
      return key.endsWith('_ARN') ? 'arn:aws:made' : 'made';
    }
  });

  test('TC-115-03 同時に動く数、データベースの大きさ、請求に、上限と警報がある', () => {
    const atOnce = (name: string) => lambda(name).Properties.ReservedConcurrentExecutions;
    expect(['web', 'jobs', 'sweep', 'command'].map(atOnce)).toEqual([50, 5, 1, 1]);
    const received = ofType('AWS::Lambda::EventSourceMapping').map(
      ({ Properties }) =>
        (Properties.ScalingConfig as { MaximumConcurrency: number }).MaximumConcurrency,
    );
    // 合わせて、jobs の同時に動ける数と同じ。多いと、列から出したのに動けない仕事が、つまずいた数に入る。
    expect(received.reduce((sum, count) => sum + count)).toBe(5);
    expect(only('AWS::RDS::DBCluster').Properties.ServerlessV2ScalingConfiguration).toEqual({
      ...{ MinCapacity: 0, MaxCapacity: 4, SecondsUntilAutoPause: 300 },
    });
    expect(ofType('AWS::Budgets::Budget').map(({ Properties }) => Properties)).toEqual(
      [10, 50, 100].map((Amount) => ({
        Budget: {
          ...{ BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount, Unit: 'USD' } },
          CostTypes: { IncludeCredit: false, IncludeRefund: false },
        },
        NotificationsWithSubscribers: [
          {
            Notification: {
              ...{ NotificationType: 'ACTUAL', ComparisonOperator: 'GREATER_THAN' },
              ...{ Threshold: 100, ThresholdType: 'PERCENTAGE' },
            },
            Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'alarm@example.com' }],
          },
        ],
        ResourceTags: expect.anything() as unknown,
      })),
    );
    // 1回ごとにデータベースが起きる。
    expect(named('AWS::Scheduler::Schedule', 'Sweep').Properties).toMatchObject({
      ...{ ScheduleExpression: 'cron(10 0,12 * * ? *)', State: 'ENABLED' },
      ScheduleExpressionTimezone: 'Asia/Tokyo',
    });

    const alarms = ofType('AWS::CloudWatch::Alarm').map(({ Properties }) => Properties);
    const [most, sum, mean] = ['Maximum', 'Sum', 'Average'];
    const [over, under] = ['GreaterThanOrEqualToThreshold', 'LessThanThreshold'];
    const [web, jobs, sweep] = ['web', 'jobs', 'sweep'].map((name) => ({
      FunctionName: { Ref: lambda(name).id },
    }));
    const failed = ofType('AWS::SQS::Queue').find(({ Properties }) => !Properties.RedrivePolicy);
    const summary = alarms.map(
      ({ MetricName, Namespace, Dimensions, Statistic, ComparisonOperator, ...rest }) => [
        `${String(Namespace)} ${String(MetricName)}`,
        ...[Statistic, rest.Period, rest.EvaluationPeriods, ComparisonOperator, rest.Threshold],
        rest.TreatMissingData,
        Object.fromEntries(
          ((Dimensions ?? []) as { Name: string; Value: unknown }[]).map(({ Name, Value }) => [
            Name,
            Value,
          ]),
        ),
      ],
    );
    const madeIn = (id: string | undefined) =>
      expect.objectContaining({
        'Fn::GetStackOutput': expect.objectContaining({
          OutputName: expect.stringContaining(id ?? 'none') as unknown,
        }) as unknown,
      }) as unknown;
    expect(summary).toEqual([
      ['AWS/Lambda ConcurrentExecutions', most, 60, 3, over, 40, 'notBreaching', web],
      ['AWS/Lambda Throttles', sum, 60, 1, over, 1, 'notBreaching', web],
      ['AWS/Lambda Errors', sum, 300, 1, over, 5, 'notBreaching', web],
      ['AWS/Lambda Url5xxCount', sum, 300, 2, over, 10, 'notBreaching', web],
      ['Hub MailsCrowded', sum, 300, 1, over, 1, 'notBreaching', {}],
      ['Hub CodesUnsent', sum, 900, 1, over, 5, 'notBreaching', {}],
      ['Hub CodesWrong', sum, 3_600, 1, over, 321, 'notBreaching', {}],
      ['AWS/Lambda Errors', sum, 300, 1, over, 5, 'notBreaching', jobs],
      ['AWS/Lambda Errors', sum, 300, 1, over, 1, 'notBreaching', sweep],
      // 動いていないことは、数字が来ないことで分かる。
      ['AWS/Lambda Invocations', sum, 86_400, 1, under, 1, 'breaching', sweep],
      [
        ...['AWS/SQS ApproximateNumberOfMessagesVisible', most, 300, 1, over, 1, 'notBreaching'],
        { QueueName: madeIn(failed?.id) },
      ],
      [
        ...['AWS/RDS ServerlessDatabaseCapacity', mean, 60, 5, over, 3.6, 'notBreaching'],
        { DBClusterIdentifier: madeIn(only('AWS::RDS::DBCluster').id) },
      ],
      [
        ...['AWS/CloudFront Requests', sum, 60, 3, over, 10_000, 'notBreaching'],
        { DistributionId: madeIn('FrontDistribution'), Region: 'Global' },
      ],
    ]);

    // 確認コードが増えすぎた知らせは、画面の関数が記録に書いた行から拾う。
    const { LogGroup } = lambda('web').Properties.LoggingConfig as { LogGroup: unknown };
    const filters = ofType('AWS::Logs::MetricFilter').map(({ Properties }) => Properties);
    expect(filters).toEqual(
      [
        ['MailsCrowded', MAILS_CROWDED_LOG],
        ['CodesUnsent', CODE_TROUBLE_LOGS.unsent],
        ['CodesWrong', CODE_TROUBLE_LOGS.wrong],
      ].map(([MetricName, mark]) => ({
        ...{ FilterPattern: `"${mark}"`, LogGroupName: LogGroup },
        MetricTransformations: [{ MetricNamespace: 'Hub', MetricName, MetricValue: '1' }],
      })),
    );
    // 知らせる数は、公開しているコードに書かず、置くときに決めてもらう。
    for (const wrong of ['', '0', 'たくさん'])
      expect(() => readPlan(written({ ALARM_WRONG_CODES_PER_HOUR: wrong }))).toThrow(
        'ALARM_WRONG_CODES_PER_HOUR',
      );

    // 鳴ったものが、メールで届く。
    const topics = ofType('AWS::SNS::Topic').map(({ id }) => id);
    const told = ofType('AWS::SNS::Subscription').map(({ Properties }) => Properties);
    expect(told).toEqual(
      topics.map((id) => ({
        ...{ Protocol: 'email', Endpoint: 'alarm@example.com', TopicArn: { Ref: id } },
      })),
    );
    for (const { AlarmActions } of alarms)
      expect(topics.map((Ref) => [{ Ref }])).toContainEqual(AlarmActions);
    for (const { Properties } of ofType('AWS::SNS::TopicPolicy'))
      expect(Properties.PolicyDocument).toMatchObject({
        Statement: expect.arrayContaining([
          expect.objectContaining({
            ...{ Effect: 'Allow', Action: 'sns:Publish' },
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Resource: (Properties.Topics as unknown[])[0],
            Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
          }),
        ]) as unknown,
      });
    expect(ofType('AWS::SNS::TopicPolicy')).toHaveLength(topics.length);

    const wider = build({ API_CONCURRENCY: '200', DATABASE_MAX_ACU: '16' });
    expect(lambda('web', wider).Properties.ReservedConcurrentExecutions).toBe(200);
    expect(only('AWS::RDS::DBCluster', wider).Properties).toMatchObject({
      ServerlessV2ScalingConfiguration: { MaxCapacity: 16 },
    });
    for (const wrong of ['-1', '1.5', 'たくさん', '1001'])
      expect(() => readPlan(written({ API_CONCURRENCY: wrong }))).toThrow('API_CONCURRENCY');
  });

  test('TC-115-04 API_CONCURRENCY を 0 にすると、受け付けだけが止まり、裏の仕事は続く', () => {
    const stopped = build({ API_CONCURRENCY: '0' });
    expect(lambda('web', stopped).Properties.ReservedConcurrentExecutions).toBe(0);
    for (const name of ['jobs', 'sweep', 'command'])
      expect(lambda(name, stopped)).toEqual(lambda(name));
  });

  test('TC-190-08 本番で SSO の鍵を1つでも書き忘れたら、置く前に止める', () => {
    const all = { GOOGLE_CLIENT_ID: 'a', LINE_CLIENT_ID: 'b', GITHUB_CLIENT_ID: 'c' };
    const plan = (SERVICE_MODE: string, ids: Record<string, string>) => () =>
      readPlan(written({ SERVICE_MODE, ...ids }));
    for (const name of Object.keys(all)) {
      const secret = name.replace('_ID', '_SECRET');
      expect(plan('production', { ...all, [name]: '' })).toThrow(
        `${secret} も、秘密に入れてください`,
      );
    }
    expect(plan('production', all)).not.toThrow();
    expect(plan('trial', {})).not.toThrow();
  });

  test('TC-115-05 秘密は設定に書けず、組み立てたものにも出ない', () => {
    for (const name of SECRET_NAMES) {
      const attempt = () => readPlan(written({ [name]: 'do-not-show-this' }));
      expect(attempt, name).toThrow(`${name}: ここには書かず`);
      expect(attempt, name).not.toThrow('do-not-show-this');
    }
    const text = JSON.stringify(stacks);
    for (const [name, value] of Object.entries(secrets))
      if (value !== 'practice') expect(text.includes(value ?? ''), name).toBe(false);
    // 合言葉は、置くときに AWS の側で差し込まれる。
    const { DistributionConfig } = only('AWS::CloudFront::Distribution').Properties;
    const { Origins } = DistributionConfig as {
      Origins: { OriginCustomHeaders?: { HeaderValue: { 'Fn::Join': [string, unknown[]] } }[] }[];
    };
    const [value] = Origins.flatMap(({ OriginCustomHeaders }) => OriginCustomHeaders ?? []);
    expect(value?.HeaderValue['Fn::Join'][1]).toEqual([
      '{{resolve:secretsmanager:',
      expect.anything(),
      ':SecretString:PROXY_SECRET::}}',
    ]);
    expect(text.match(/\{\{resolve:/g)).toHaveLength(1);
    expect(only('AWS::SecretsManager::Secret').Properties.GenerateSecretString).toMatchObject({
      ...{ SecretStringTemplate: '{}', GenerateStringKey: 'PROXY_SECRET', PasswordLength: 64 },
    });
  });

  test('TC-115-06 足りない設定は、名前だけをまとめて知らせて止まる', () => {
    const { status, stderr, stdout } = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../infra/src/main.ts', import.meta.url))],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          SERVICE_ORIGIN: 'http://wrong.example.com/x',
          PROOF_KEY: 'a',
        },
      },
    );
    expect(status).toBe(1);
    for (const name of ['ALARM_EMAIL', 'MAIL_FROM', 'REQUESTS_PER_ADDRESS', 'SERVICE_ORIGIN'])
      expect(stderr).toContain(name);
    expect(stderr + stdout).not.toContain('wrong.example.com');
    for (const name of ['DATABASE_URL', 'QUEUE_URL', 'SETTINGS_SECRET'])
      expect(() => readPlan(written({ [name]: 'x' })), name).toThrow('組み立てるときに決まる');
  }, 30_000);

  test('TC-115-07 つまずいた決済の通知を、列から消さず、間を空けてやり直せる', () => {
    const queues = ofType('AWS::SQS::Queue').map(({ Properties }) => Properties);
    for (const { MessageRetentionPeriod } of queues)
      expect(MessageRetentionPeriod).toBe(14 * 24 * 60 * 60);
    const worked = queues.filter(({ RedrivePolicy }) => RedrivePolicy);
    expect(worked).toHaveLength(2);
    const { Timeout, RecursiveLoop } = lambda('jobs').Properties;
    for (const { RedrivePolicy, VisibilityTimeout } of worked) {
      expect(RedrivePolicy).toMatchObject({ maxReceiveCount: 10 });
      expect(VisibilityTimeout).toBeGreaterThan(Number(Timeout));
    }
    for (const { Properties } of ofType('AWS::Lambda::EventSourceMapping'))
      expect(Properties.FunctionResponseTypes).toEqual(['ReportBatchItemFailures']);
    expect(RecursiveLoop).toBe('Allow');
    expect(
      allowed('jobs').filter((line) => line.startsWith('sqs:ChangeMessageVisibility ')),
    ).toHaveLength(2);
    expect(allowed('command').join('\n')).toContain('sqs:StartMessageMoveTask');
  });

  test('TC-115-08 なくすと戻せないものは、まとめて消しても残り、35日前まで戻せる', () => {
    for (const type of [
      ...['AWS::RDS::DBCluster', 'AWS::DynamoDB::Table', 'AWS::SecretsManager::Secret'],
      ...['AWS::SQS::Queue', 'AWS::S3::Bucket'],
    ])
      for (const { id, DeletionPolicy, UpdateReplacePolicy } of ofType(type))
        expect([DeletionPolicy, UpdateReplacePolicy], id).toEqual([
          'RetainExceptOnCreate',
          'Retain',
        ]);
    expect(guarded).toEqual(['HubData']);
    const database = only('AWS::RDS::DBCluster').Properties;
    expect(database).toMatchObject({
      ...{ BackupRetentionPeriod: 35, DeletionProtection: true, WithExpressConfiguration: true },
      // タグが1つもないと、AWS が作るのを断る。
      Tags: [{ Key: 'Project', Value: 'browser-game-hub' }],
    });
    expect(Object.keys(database)).not.toContain('MasterUserPassword');
    expect(named('AWS::DynamoDB::Table', 'Marks').Properties).toMatchObject({
      KeySchema: [{ AttributeName: 'subject', KeyType: 'HASH' }],
      TimeToLiveSpecification: { AttributeName: 'expires', Enabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      DeletionProtectionEnabled: true,
    });
  });

  test('TC-115-09 画面の部品は倉庫から、残りはサーバーから配り、会員の返事は控えない', () => {
    const { DistributionConfig: config } = only('AWS::CloudFront::Distribution').Properties as {
      DistributionConfig: {
        Origins: { Id: string; OriginCustomHeaders?: { HeaderName: string }[] }[];
        DefaultCacheBehavior: Behavior;
        CacheBehaviors: (Behavior & { PathPattern: string })[];
        CustomErrorResponses: { ErrorCode: number; ErrorCachingMinTTL: number }[];
        ViewerCertificate: { MinimumProtocolVersion: string };
      };
    };
    interface Behavior {
      TargetOriginId: string;
      CachePolicyId: unknown;
      OriginRequestPolicyId?: string;
      ResponseHeadersPolicyId?: string;
      FunctionAssociations?: unknown[];
      ViewerProtocolPolicy: string;
    }
    /** CloudFront と同じに、先に書いた形から当てはめる。 */
    const behaviorFor = (path: string) =>
      config.CacheBehaviors.find(({ PathPattern }) =>
        new RegExp(
          `^${PathPattern.replace(/[.]/g, '\\.').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
        ).test(path),
      ) ?? config.DefaultCacheBehavior;
    const server = config.Origins.find(({ OriginCustomHeaders }) => OriginCustomHeaders);
    expect(server?.OriginCustomHeaders?.map(({ HeaderName }) => HeaderName)).toEqual([
      'x-proxy-secret',
    ]);

    // 組み立てた一覧と、置く先とヘッダーが同じ。
    const placed = ofType('Custom::CDKBucketDeployment', hub(stacks)).flatMap(({ Properties }) => {
      const { Include, Exclude, Prune, SystemMetadata } = Properties as {
        Include: string[];
        Exclude: string[];
        Prune: boolean;
        SystemMetadata: Record<string, string>;
      };
      // 前の版は、開いたままの画面が読みに来るので、消さない。
      expect([Exclude, Prune]).toEqual([['*'], false]);
      return Include.map((name) => ({ path: `/${name}`, headers: SystemMetadata }));
    });
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    expect(placed.sort(byPath)).toEqual(
      files
        .map(({ path, headers: { 'x-content-type-options': sniffing, ...headers } }) => {
          // これだけは倉庫に付けられないので、配信網が付ける。
          expect(sniffing).toBe('nosniff');
          return { path, headers };
        })
        .sort(byPath),
    );
    for (const { PathPattern, ResponseHeadersPolicyId, TargetOriginId } of config.CacheBehaviors)
      if (TargetOriginId !== server?.Id && PathPattern !== '/ai/*')
        expect(ResponseHeadersPolicyId).toBe('67f7725c-6f97-4210-82d7-5512b31e9d03');
    for (const { path } of files) {
      const older = path.replace(/^(\/[^/]+)\/[^/]+/, '$1/0123456789abcdef');
      for (const each of [path, older])
        expect(behaviorFor(each).TargetOriginId, each).not.toBe(server?.Id);
    }

    // 新しい画面が読みに来る前に、部品を置き終える。
    expect(lambda('web').DependsOn).toEqual(
      expect.arrayContaining(
        ofType('Custom::CDKBucketDeployment', hub(stacks)).map(({ id }) => id),
      ),
    );

    const policies = ofType('AWS::CloudFront::CachePolicy');
    /** その道に付けた、控え方の決まり。 */
    const cachingOf = (path: string) => {
      const { Ref: used } = behaviorFor(path).CachePolicyId as { Ref?: string };
      const found = policies.find(({ id }) => id === used);
      if (!found) throw new Error(`${path} に決まりがありません`);
      return found;
    };
    const shared = cachingOf(SDK_PATH);
    for (const path of [
      ...[SDK_PATH, '/v1/games/g1/checkout-mode', '/v1/games/g1/name'],
      ...['/v1/games/g1/item-data', '/v1/games/g1/item-data/version'],
    ])
      expect(behaviorFor(path).CachePolicyId, path).toEqual({ Ref: shared.id });
    // 最短が 0 より長いと、no-store の返事まで控える。
    expect(shared.Properties.CachePolicyConfig).toMatchObject({
      ...{ MinTTL: 0, DefaultTTL: 0 },
      ParametersInCacheKeyAndForwardedToOrigin: {
        QueryStringsConfig: { QueryStringBehavior: 'all' },
        HeadersConfig: { HeaderBehavior: 'none' },
        CookiesConfig: { CookieBehavior: 'none' },
      },
    });
    // AI に渡す説明は、`?` から後ろを変えて開いても同じ控えを返し、直したら60秒で替わる。
    expect(cachingOf('/ai/0123456789ABCDEFGHabcd.txt').Properties.CachePolicyConfig).toMatchObject({
      ...{ MinTTL: 0, DefaultTTL: 0, MaxTTL: 60 },
      ParametersInCacheKeyAndForwardedToOrigin: {
        QueryStringsConfig: { QueryStringBehavior: 'none' },
        HeadersConfig: { HeaderBehavior: 'none' },
        CookiesConfig: { CookieBehavior: 'none' },
      },
    });
    for (const path of [
      '/',
      '/pay',
      '/console',
      '/app/me',
      '/v1/me/items',
      '/v1/games/g1/products',
    ])
      expect(behaviorFor(path).CachePolicyId, path).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
    for (const behavior of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) {
      expect(behavior.ViewerProtocolPolicy).toBe('redirect-to-https');
      if (behavior.TargetOriginId !== server?.Id) continue;
      expect(behavior.FunctionAssociations).toHaveLength(1);
      expect(behavior.OriginRequestPolicyId).toBe('b689b0a8-53d0-40ab-baf2-68738e2966ac');
    }
    // 決めないと、「起動中です」の 503 を10秒控えて、ほかの人にも見せる。
    const kept = new Map(
      config.CustomErrorResponses.map((error) => [error.ErrorCode, error.ErrorCachingMinTTL]),
    );
    for (const code of [404, 500, 502, 503, 504]) expect(kept.get(code), String(code)).toBe(0);
    expect(config.ViewerCertificate.MinimumProtocolVersion).toBe('TLSv1.2_2021');
  });

  test('TC-115-10 開かれた住所と接続元は、閲覧者が送ってきた値を使わない', () => {
    const { FunctionCode } = only('AWS::CloudFront::Function').Properties;
    expect(FunctionCode).toBe(VIEWER_REQUEST);
    const request = {
      uri: '/',
      headers: {
        host: { value: 'hub.example.com' },
        'x-opened-host': { value: 'evil.example.com' },
        'x-client-ip': { value: '198.51.100.9', multiValue: [{ value: '198.51.100.9' }] },
      },
    };
    const event = { request, viewer: { ip: '203.0.113.5' } };
    const { headers } = runInNewContext(`${VIEWER_REQUEST}; handler(event)`, {
      event,
    }) as typeof request;
    expect(JSON.parse(JSON.stringify(headers))).toEqual({
      host: { value: 'hub.example.com' },
      'x-opened-host': { value: 'hub.example.com' },
      'x-client-ip': { value: '203.0.113.5' },
    });
  });

  test('TC-115-11 関数に許すのは、役ごとに要ることだけ。倉庫は公開しない', () => {
    const common = [
      ...['dynamodb:BatchGetItem', 'dynamodb:PutItem', 'rds-db:connect'],
      ...['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue', 'sqs:SendMessage'],
    ];
    const actions = (name: string) =>
      [...new Set(allowed(name).map((line) => line.split(' ')[0] ?? ''))].sort();
    expect(actions('web')).toEqual([...common, 's3:DeleteObject', 's3:GetObject'].sort());
    /** データベースに、だれとして入れるか。 */
    const users = (name: string) =>
      allowed(name)
        .filter((line) => line.startsWith('rds-db:connect '))
        .map((line) => /\/(\w+)"\]\]\}$/.exec(line)?.[1]);
    for (const name of ['web', 'jobs', 'sweep']) expect(users(name), name).toEqual(['hub_server']);
    expect(users('command').sort()).toEqual(['hub_server', 'postgres']);
    expect(actions('sweep')).toEqual([...common, 's3:PutObjectTagging'].sort());
    expect(actions('jobs')).toEqual(
      [
        ...common,
        ...['s3:DeleteObject', 's3:GetObject', 's3:PutObject', 's3:PutObjectTagging'],
        ...['ChangeMessageVisibility', 'DeleteMessage', 'GetQueueAttributes', 'GetQueueUrl'].map(
          (name) => `sqs:${name}`,
        ),
        'sqs:ReceiveMessage',
        ...['RunMicrovm', 'GetMicrovm', 'CreateMicrovmAuthToken', 'TerminateMicrovm'].map(
          (name) => `lambda:${name}`,
        ),
        'lambda:PassNetworkConnector',
      ].sort(),
    );
    expect(actions('command')).toEqual(
      [
        ...common,
        ...['DeleteMessage', 'GetQueueAttributes', 'ReceiveMessage', 'StartMessageMoveTask'].map(
          (name) => `sqs:${name}`,
        ),
      ].sort(),
    );
    for (const name of ['web', 'jobs', 'sweep', 'command'])
      for (const line of allowed(name)) expect(line).not.toMatch(/ "\*"$/);

    for (const { Properties } of ofType('AWS::S3::Bucket'))
      expect(Properties.PublicAccessBlockConfiguration).toEqual({
        ...{ BlockPublicAcls: true, BlockPublicPolicy: true },
        ...{ IgnorePublicAcls: true, RestrictPublicBuckets: true },
      });
    // だれでも呼べる入口は、画面と API の1つだけ。
    const open = ofType('AWS::Lambda::Permission').filter(
      ({ Properties }) => Properties.Principal === '*',
    );
    for (const { Properties } of open)
      expect(JSON.stringify(Properties.FunctionName)).toContain(lambda('web').id);
    expect(ofType('AWS::Lambda::Url')).toHaveLength(1);
  });

  test('TC-249-07 AI に渡す説明は倉庫から出し、なければサーバーが答える。置けるのは裏の仕事だけ', () => {
    const { id, Properties } = named('AWS::S3::Bucket', 'Guides');
    expect(Properties.VersioningConfiguration).toBeUndefined();
    expect(Properties.PublicAccessBlockConfiguration).toMatchObject({ BlockPublicPolicy: true });
    for (const name of ['web', 'jobs', 'sweep', 'command', 'payout'])
      expect(
        allowed(name)
          .filter((line) => line.includes(id))
          .map((line) => `${line.split(' ')[0]} ${/\/(\w+\/\*)/.exec(line)?.[1]}`)
          .sort(),
        name,
      ).toEqual(name === 'jobs' ? ['s3:DeleteObject ai/*', 's3:PutObject ai/*'] : []);
    const { Environment } = lambda('jobs').Properties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(Environment.Variables).toMatchObject({
      GUIDES_BUCKET: { Ref: id },
      GUIDES_REVISION: expect.stringMatching(/^\w{64}-/) as string,
    });

    const { DistributionConfig: config } = only('AWS::CloudFront::Distribution').Properties as {
      DistributionConfig: {
        CacheBehaviors: Record<string, unknown>[];
        OriginGroups: {
          Items: {
            Id: string;
            FailoverCriteria: { StatusCodes: { Items: number[] } };
            Members: { Items: { OriginId: string }[] };
          }[];
        };
        Origins: { Id: string; DomainName: unknown; CustomOriginConfig?: object }[];
      };
    };
    const guides = config.CacheBehaviors.find(({ PathPattern }) => PathPattern === '/ai/*');
    const group = config.OriginGroups.Items.find(({ Id }) => Id === guides?.TargetOriginId);
    const [first, second] = (group?.Members.Items ?? []).map(({ OriginId }) =>
      config.Origins.find(({ Id }) => Id === OriginId),
    );
    expect(JSON.stringify(first?.DomainName)).toContain(id);
    expect(second?.CustomOriginConfig).toBeDefined();
    // 一覧を見る許しがないので、S3 は、ないものにも 403 を返す。
    expect(group?.FailoverCriteria.StatusCodes.Items).toEqual(expect.arrayContaining([403, 404]));
    expect(guides?.AllowedMethods).toEqual(['GET', 'HEAD', 'OPTIONS']);

    // `?` から後ろを渡すと、S3 が、その指図のとおりの種類で返す。
    const asked = ofType('AWS::CloudFront::OriginRequestPolicy').find(
      ({ id: one }) => one === (guides?.OriginRequestPolicyId as { Ref?: string }).Ref,
    );
    expect(asked?.Properties.OriginRequestPolicyConfig).toMatchObject({
      QueryStringsConfig: { QueryStringBehavior: 'none' },
      CookiesConfig: { CookieBehavior: 'none' },
      HeadersConfig: {
        HeaderBehavior: 'whitelist',
        Headers: ['x-opened-host', 'x-client-ip', 'CloudFront-Viewer-Country'],
      },
    });
    const headers = ofType('AWS::CloudFront::ResponseHeadersPolicy').find(
      ({ id: one }) => one === (guides?.ResponseHeadersPolicyId as { Ref?: string }).Ref,
    );
    expect(headers?.Properties.ResponseHeadersPolicyConfig).toMatchObject({
      CorsConfig: {
        AccessControlAllowOrigins: { Items: ['*'] },
        AccessControlAllowCredentials: false,
      },
      CustomHeadersConfig: { Items: [{ Header: 'x-robots-tag', Value: 'noindex' }] },
      SecurityHeadersConfig: { ContentTypeOptions: { Override: true } },
    });
  });

  test('TC-233-01 画面の写真は、商品を確かめる関数だけが書ける。残すと決めた分は、運営の画面を出す関数だけが見て、消せる', () => {
    const { id, Properties } = named('AWS::S3::Bucket', 'Pictures');
    const on = (name: string) =>
      allowed(name)
        .filter((line) => line.includes(id))
        .map((line) => `${line.split(' ')[0]} ${/\/(\w+\/\*)/.exec(line)?.[1]}`);
    expect(on('jobs').sort()).toEqual([
      's3:GetObject waiting/*',
      's3:PutObject kept/*',
      's3:PutObject waiting/*',
      's3:PutObjectTagging kept/*',
      's3:PutObjectTagging waiting/*',
    ]);
    // 見回りは、中身を見ることも、消すこともできない。
    expect(on('sweep')).toEqual(['s3:PutObjectTagging kept/*']);
    expect(on('web').sort()).toEqual(['s3:DeleteObject kept/*', 's3:GetObject kept/*']);
    for (const name of ['command', 'payout']) expect(on(name), name).toEqual([]);
    for (const name of ['web', 'jobs', 'sweep', 'command', 'payout']) {
      const { Environment } = lambda(name).Properties as {
        Environment: { Variables: Record<string, unknown> };
      };
      const isGiven = 'PICTURES_BUCKET' in Environment.Variables;
      expect(isGiven, name).toBe(['web', 'jobs', 'sweep'].includes(name));
    }
    expect(Properties.VersioningConfiguration).toBeUndefined();
    expect(Properties.LifecycleConfiguration).toEqual({
      Rules: [
        { Id: 'waiting', Prefix: 'waiting/', ExpirationInDays: 1, Status: 'Enabled' },
        {
          ...{ Id: 'kept', Prefix: 'kept/', ExpirationInDays: 180, Status: 'Enabled' },
          TagFilters: [{ Key: 'expires', Value: 'yes' }],
        },
        { Id: 'longest', Prefix: 'kept/', ExpirationInDays: 730, Status: 'Enabled' },
      ],
    });
    expect(Properties.OwnershipControls).toEqual({
      Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }],
    });
    // 暗号にしていない通信は断る。
    const policies = ofType('AWS::S3::BucketPolicy').filter(({ Properties: { Bucket } }) =>
      JSON.stringify(Bucket).includes(id),
    );
    expect(policies).toHaveLength(1);
    // 許しは1つも書かない。あるのは、断る決まりだけ。
    expect(policies[0]?.Properties.PolicyDocument).toMatchObject({
      Statement: [{ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }],
    });
    expect(JSON.stringify(policies)).not.toContain('"Allow"');
    expect(JSON.stringify(Properties.BucketEncryption)).toContain('AES256');
  });

  test('TC-114-14 ブラウザの機械は、どこにもつながらない道だけを持ち、借りられるのは列の仕事だけ', () => {
    const image = only('AWS::Lambda::MicrovmImage');
    const egress = only('AWS::Lambda::NetworkConnector');
    const arn = (id: string, name = 'Arn') => ({ 'Fn::GetAtt': [id, name] });
    expect(image.Properties).toMatchObject({
      // 外へ出られるのは、写しを作る間だけ。借りるときは、いつも egress を渡す(TC-114-10)。
      EgressNetworkConnectors: [
        expect.toSatisfy((value) => JSON.stringify(value).includes(':INTERNET_EGRESS')),
      ],
      EnvironmentVariables: [
        { Key: 'PORT', Value: String(BROWSER_PORTS.browser) },
        { Key: 'BROWSER_HOOKS_PORT', Value: String(BROWSER_PORTS.hooks) },
        { Key: 'BROWSER_REVISION', Value: '1' },
      ],
      Hooks: {
        Port: BROWSER_PORTS.hooks,
        MicrovmImageHooks: { Ready: 'ENABLED', Validate: 'ENABLED' },
        MicrovmHooks: { Run: 'ENABLED' },
      },
    });
    expect(BROWSER_PORTS.browser).not.toBe(BROWSER_PORTS.hooks);
    // 番号を増やせば、材料が同じでも作り直す。秘密の番号とは分け、急ぐときに待たせない。
    const revisions = (more: Env) =>
      JSON.stringify(
        only('AWS::Lambda::MicrovmImage', build(more)).Properties.EnvironmentVariables,
      );
    expect(revisions({ BROWSER_REVISION: '2' })).toContain('"Value":"2"');
    expect(revisions({ SETTINGS_REVISION: '2' })).not.toContain('"Value":"2"');
    // 外へ出る道も、名前を調べる道も、内側の近道も付けない。
    expect(only('AWS::EC2::VPC').Properties).toMatchObject({
      ...{ EnableDnsSupport: false, EnableDnsHostnames: false },
    });
    const parts = all().flatMap(([, { Type }]) => (Type.startsWith('AWS::EC2::') ? [Type] : []));
    expect([...new Set(parts)].sort()).toEqual([
      ...['AWS::EC2::SecurityGroup', 'AWS::EC2::Subnet', 'AWS::EC2::VPC'],
    ]);
    const closed = only('AWS::EC2::SecurityGroup').Properties;
    expect(closed.SecurityGroupIngress).toBeUndefined();
    expect(closed.SecurityGroupEgress).toEqual([
      { IpProtocol: 'icmp', FromPort: 252, ToPort: 86, CidrIp: '255.255.255.255/32' },
    ]);

    const about = (name: string) => allowed(name).filter((line) => line.startsWith('lambda:'));
    for (const name of ['web', 'sweep', 'command']) expect(about(name), name).toEqual([]);
    const lent = about('jobs').filter((line) => !line.startsWith('lambda:PassNetworkConnector '));
    for (const line of lent) expect(line).toContain(JSON.stringify(arn(image.id, 'ImageArn')));
    const passed = about('jobs').filter((line) => !lent.includes(line));
    expect(passed).toHaveLength(2);
    expect(passed.join()).toContain(JSON.stringify(arn(egress.id)));
    expect(passed.join()).toContain('aws-network-connector:HTTP_INGRESS');
    // 外へ出られる道を渡して借りることは、できない。
    expect(passed.join()).not.toContain('INTERNET_EGRESS');
  });

  test('TC-114-15 写しの材料に、鍵の入った設定や、使わないものを入れない', () => {
    const { CodeArtifact } = only('AWS::Lambda::MicrovmImage').Properties as {
      CodeArtifact: { Uri: { 'Fn::Sub': string } };
    };
    const hash = /([0-9a-f]{64})\.zip$/.exec(CodeArtifact.Uri['Fn::Sub'])?.[1] ?? 'none';
    const packed = readdirSync(join(folder, 'out-1', `asset.${hash}`), {
      ...{ recursive: true, withFileTypes: true },
    });
    const names = packed
      .filter((entry) => entry.isFile())
      .map(({ parentPath, name }) => join(parentPath, name).split(`asset.${hash}/`)[1]);
    expect(names.sort()).toEqual([
      ...['Dockerfile', 'apps/b/package.json', 'package.json', 'packages/a/src/index.ts'],
      ...['pnpm-lock.yaml', 'pnpm-workspace.yaml'],
    ]);
  });

  test('TC-115-12 接続元ごとの上限は、費用がかかるので、置くか置かないかを必ず選んでもらう', () => {
    const rule = only('AWS::WAFv2::WebACL').Properties.Rules;
    expect(rule).toMatchObject([
      {
        Action: { Block: {} },
        Statement: { RateBasedStatement: { AggregateKeyType: 'IP', Limit: 2000 } },
      },
    ]);
    const front = (from = stacks) =>
      only('AWS::CloudFront::Distribution', from).Properties.DistributionConfig;
    expect(front()).toHaveProperty('WebACLId');

    const without = build({ REQUESTS_PER_ADDRESS: 'none' });
    expect(ofType('AWS::WAFv2::WebACL', without)).toEqual([]);
    expect(front(without)).not.toHaveProperty('WebACLId');
    expect(() => readPlan(written({ REQUESTS_PER_ADDRESS: '' }))).toThrow('REQUESTS_PER_ADDRESS');
  });

  test('TC-115-13 メールを別の会社から送るなら、Amazon SES の支度をしない', () => {
    expect(lambda('web').Properties).toMatchObject({
      Environment: { Variables: { SMTP_HOST: 'email-smtp.ap-northeast-1.amazonaws.com' } },
    });
    const other = build({ SMTP_HOST: 'smtp.example.com' });
    expect(ofType('AWS::SES::EmailIdentity', other)).toEqual([]);
    expect(ofType('AWS::IAM::User', other)).toEqual([]);
    const identity = only('AWS::SES::EmailIdentity');
    expect(identity.Properties.EmailIdentity).toBe('example.com');
    const { PolicyDocument, Users } = only('AWS::IAM::ManagedPolicy').Properties;
    expect(PolicyDocument).toMatchObject({
      Statement: [{ Effect: 'Allow', Action: 'ses:SendRawEmail' }],
    });
    expect(JSON.stringify(PolicyDocument)).toContain(`{"Ref":"${identity.id}"}`);
    expect(Users).toEqual([{ Ref: only('AWS::IAM::User').id }]);
    // 送る支度は東京にしかしない。
    const elsewhere = { SMTP_HOST: 'email-smtp.us-east-1.amazonaws.com' };
    expect(() => readPlan(written(elsewhere))).toThrow('SMTP_HOST');
  });

  test('TC-115-14 秘密の中身を替えたら、関数と CloudFront を一緒に置き直せる', () => {
    const next = build({ SETTINGS_REVISION: '2' });
    for (const name of ['web', 'jobs', 'sweep', 'command'])
      expect(lambda(name, next).Properties.Environment, name).not.toEqual(
        lambda(name).Properties.Environment,
      );
    const front = (from = stacks) => only('AWS::CloudFront::Distribution', from).Properties;
    expect(front(next)).not.toEqual(front());
    // 秘密そのものを作り直すと、足した鍵が消える。
    expect(only('AWS::SecretsManager::Secret', next)).toEqual(only('AWS::SecretsManager::Secret'));
  });

  test('TC-161-29 送金の鍵と振込の控えは、振込の関数だけが使える。外からは呼べない', () => {
    const on = build(PAYOUT);
    const about = (name: string) =>
      allowed(name, on).filter((line) => /ssm:|PayoutBook/.test(line));
    for (const name of ['web', 'jobs', 'sweep', 'command']) {
      expect(about(name), name).toEqual([]);
      const given = JSON.stringify(lambda(name, on).Properties.Environment);
      for (const word of ['PAYOUT', 'REFUND_DAY_LIMIT', 'LOSS_', PAYOUT_KEY_PARAMETER])
        expect(given, `${name} ${word}`).not.toContain(word);
    }
    const mine = about('payout');
    // 消す許しがないので、止めた記録を、関数に入り込んでも消せない。
    expect(mine.map((line) => line.split(' ')[0]).sort()).toEqual([
      ...['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'ssm:GetParameter'],
    ]);
    const [key] = mine.filter((line) => line.startsWith('ssm:'));
    expect(key).toContain(`:parameter${PAYOUT_KEY_PARAMETER}`);
    for (const line of allowed('payout', on)) expect(line).not.toMatch(/ "\*"$/);

    const { id, Properties } = lambda('payout', on);
    expect(Properties).toMatchObject({
      ReservedConcurrentExecutions: 1,
      Environment: { Variables: { ...PAYOUT, PAYOUT_KEY_PARAMETER } },
    });
    // つまずいたときは、続けてやり直さず、次の日に続きから動く。
    const again = ofType('AWS::Lambda::EventInvokeConfig', on).map((each) => each.Properties);
    expect(again).toMatchObject([{ FunctionName: { Ref: id }, MaximumRetryAttempts: 0 }]);
    for (const type of ['AWS::Lambda::Url', 'AWS::Lambda::Permission'])
      expect(JSON.stringify(ofType(type, on)), type).not.toContain(id);
    expect(named('AWS::DynamoDB::Table', 'PayoutBook', on).Properties).toMatchObject({
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      DeletionProtectionEnabled: true,
    });
  });

  test('TC-161-30 承認の画面は、サーバーとつながない別のまとまりに置く', () => {
    const { HubApprove: approve = {} } = stacks;
    const from = { approve };
    const [front] = ofType('AWS::CloudFront::Distribution', from);
    const { DistributionConfig: config } = front?.Properties as {
      DistributionConfig: { Aliases: string[]; Origins: unknown[]; DefaultCacheBehavior: object };
    };
    expect(config.Aliases).toEqual(['approve.example.com']);
    expect(config.Origins).toHaveLength(1);
    expect(config.DefaultCacheBehavior).toMatchObject({
      ...{ AllowedMethods: ['GET', 'HEAD'], ViewerProtocolPolicy: 'redirect-to-https' },
    });
    const [bucket] = ofType('AWS::S3::Bucket', from);
    expect(bucket?.Properties.PublicAccessBlockConfiguration).toEqual({
      ...{ BlockPublicAcls: true, BlockPublicPolicy: true },
      ...{ IgnorePublicAcls: true, RestrictPublicBuckets: true },
    });
    // サーバーのまとまりの部品を1つも使わず、サーバーの関数も、この倉庫に触れない。
    expect(JSON.stringify(approve)).not.toContain('Fn::GetStackOutput');
    for (const name of ['web', 'jobs', 'sweep', 'command', 'payout'])
      for (const line of allowed(name).filter((one) => /s3:|cloudfront:/.test(one)))
        // 触れるのは、画面の写真と、AI に渡す説明の倉庫だけ。
        expect(
          ['Pictures', 'Guides'].some((one) => line.includes(named('AWS::S3::Bucket', one).id)),
          `${name} ${line}`,
        ).toBe(true);

    const [headers] = ofType('AWS::CloudFront::ResponseHeadersPolicy', from);
    const text = JSON.stringify(headers?.Properties);
    expect(text).toContain(APPROVE_HEADERS['content-security-policy']);
    // 画面の側の決まりがゆるんだときも、ここで気付く。
    for (const rule of [
      ...["default-src 'none'", "script-src 'self'", "base-uri 'none'"],
      ...["form-action 'none'", "frame-ancestors 'none'"],
    ])
      expect(APPROVE_HEADERS['content-security-policy'].split('; ')).toContain(rule);
    expect(text).toContain('"FrameOption":"DENY"');
    const placed = ofType('Custom::CDKBucketDeployment', from).map(({ Properties }) => Properties);
    expect(placed).toHaveLength(3);
    // 署名を持って戻る先は、サービスの住所に決めてある。
    const html = readdirSync(join(folder, 'out-1'), { recursive: true, withFileTypes: true })
      .filter(({ name, parentPath }) => name === 'index.html' && !parentPath.includes('built'))
      .map(({ parentPath, name }) => readFileSync(join(parentPath, name), 'utf8'));
    expect(html).toEqual([expect.stringContaining('data-service="https://hub.example.com"')]);
  });

  test('TC-161-31 振込は、承認する人と上限がすべて決まるまで動かさない', () => {
    const state = (from: Record<string, Template>) =>
      named('AWS::Scheduler::Schedule', 'Payout', from).Properties.State;
    expect(state(stacks)).toBe('DISABLED');
    const on = build(PAYOUT);
    expect(state(on)).toBe('ENABLED');
    expect(named('AWS::Scheduler::Schedule', 'Payout', on).Properties).toMatchObject({
      ...{ ScheduleExpression: 'cron(12 12 * * ? *)' },
      ScheduleExpressionTimezone: 'Asia/Tokyo',
    });
    for (const name of Object.keys(PAYOUT))
      expect(() => readPlan(written({ ...PAYOUT, [name]: '' })), name).toThrow(name);
    expect(() => readPlan(written({ ...PAYOUT, PAYOUT_APPROVERS: 'x' }))).toThrow(
      'PAYOUT_APPROVERS',
    );
    // 0 では何も返せない。承認のない損の上限が全部より大きいのも、書き間違い。
    for (const limit of ['1.5', '0', '1'])
      expect(() => readPlan(written({ ...PAYOUT, LOSS_LIMIT: limit })), limit).toThrow('LOSS_');
    // 書き忘れなら、黙って止めたまま置かず、どちらかを選んでもらう。
    expect(() => readPlan(written({ PAYOUT_APPROVERS: '' }))).toThrow('PAYOUT_APPROVERS');
    expect(readPlan(written()).payout).toBeNull();
  });
});
