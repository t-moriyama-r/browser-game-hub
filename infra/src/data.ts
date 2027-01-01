import { ArnFormat, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { CfnDBCluster } from 'aws-cdk-lib/aws-rds';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import type { Limits } from './plan.ts';

/** かんたん設定(express configuration)のクラスターに、初めからある人とデータベース。 */
const OWNER = 'postgres';
/** サーバーがふだん使う人。migrate が作り、台帳の書き換えや、表の形の変更は許さない。 */
const SERVER = 'hub_server';
/** 消す操作をしても残す。初めて作る途中で失敗したときは片付けるが、削除の保護が付いたものは手で消す。 */
const KEEP = RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE;
/** 列に置いておける、いちばん長い時間。 */
const KEPT = Duration.days(14);

/** なくすと戻せないもの。まとめて消す操作をしても、ここにあるものは残る。 */
export class Data extends Construct {
  readonly database: CfnDBCluster;
  /** 入る人ごとの接続先と、その人としてだけ入ってよい、という許し。 */
  readonly logins: Record<'server' | 'owner', { url: string; mayConnect: PolicyStatement }>;
  readonly marks: Table;
  /** 振込の控え。読み書きできるのは、振込の関数だけにする。 */
  readonly payoutBook: Table;
  /** 使えなかった品の画面の写真。ゲームの有料の絵も写るので、外からは開けない。 */
  readonly pictures: Bucket;
  readonly secret: Secret;
  readonly jobs: Queue;
  readonly checks: Queue;
  readonly failed: Queue;

  constructor(scope: Construct, id: string, limits: Limits, longestRun: Duration) {
    super(scope, id);
    // 閉じたネットワークの中に置かない。外へ出る道(NAT)と、秘密や列への道に、使わなくても毎月の費用がかかる。
    // 入れるのは、AWS の鍵で作った15分だけの鍵を持つ人だけで、合言葉では入れない。
    this.database = new CfnDBCluster(this, 'Database', {
      engine: 'aurora-postgresql',
      withExpressConfiguration: true,
      serverlessV2ScalingConfiguration: {
        minCapacity: 0,
        maxCapacity: limits.database,
        // 選べるうちで、いちばん短い。
        secondsUntilAutoPause: 300,
      },
      backupRetentionPeriod: limits.backupDays,
      copyTagsToSnapshot: true,
      deletionProtection: true,
    });
    this.database.applyRemovalPolicy(KEEP);
    const login = (user: string) => ({
      url: `postgres://${user}@${this.database.attrEndpointAddress}:5432/postgres?sslmode=verify-full`,
      mayConnect: new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['rds-db:connect'],
        resources: [
          Stack.of(this).formatArn({
            service: 'rds-db',
            resource: 'dbuser',
            resourceName: `${this.database.attrDbClusterResourceId}/${user}`,
            arnFormat: ArnFormat.COLON_RESOURCE_NAME,
          }),
        ],
      }),
    });
    this.logins = { server: login(SERVER), owner: login(OWNER) };

    this.marks = new Table(this, 'Marks', {
      partitionKey: { name: 'subject', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expires',
      // 印がなくなると、返金した品の証明が延びてしまう。
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: KEEP,
    });

    this.payoutBook = new Table(this, 'PayoutBook', {
      partitionKey: { name: 'group', type: AttributeType.STRING },
      sortKey: { name: 'id', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      // なくなると、前に振り込んだ注文を見分けられない。
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: KEEP,
    });

    this.pictures = new Bucket(this, 'Pictures', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // 前の版を残すと、消した写真が消えない。
      versioned: false,
      lifecycleRules: [
        { id: 'waiting', prefix: 'waiting/', expiration: Duration.days(1) },
        // 札は、申し立てや異議が続いている間だけ、見回りが外す。
        {
          ...{ id: 'kept', prefix: 'kept/', tagFilters: { expires: 'yes' } },
          expiration: Duration.days(180),
        },
        // 札を戻しそこねても、写真がいつまでも残らないようにする。
        { id: 'longest', prefix: 'kept/', expiration: Duration.days(730) },
      ],
      removalPolicy: KEEP,
    });

    // 作るときに決まるのは PROXY_SECRET だけ。残りは、本人が AWS の画面で足す。
    // この書き方を変えると中身が作り直され、足した鍵が消える。
    this.secret = new Secret(this, 'Settings', {
      description: 'Settings of the hub (JSON). Add the other keys by hand; keep PROXY_SECRET.',
      generateSecretString: {
        secretStringTemplate: '{}',
        generateStringKey: 'PROXY_SECRET',
        passwordLength: 64,
        excludePunctuation: true,
      },
      removalPolicy: KEEP,
    });

    const common = {
      retentionPeriod: KEPT,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      removalPolicy: KEEP,
    };
    this.failed = new Queue(this, 'Failed', common);
    const queue = (name: string) =>
      new Queue(this, name, {
        ...common,
        // 動いている間に、同じ仕事をもう一度渡さない。
        visibilityTimeout: longestRun.plus(Duration.minutes(1)),
        deadLetterQueue: { queue: this.failed, maxReceiveCount: 10 },
      });
    this.jobs = queue('Jobs');
    this.checks = queue('Checks');
  }
}
