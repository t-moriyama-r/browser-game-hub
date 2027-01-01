import { join } from 'node:path';
import { App, CfnOutput, Stack, Tags, type AppProps, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { ApproveStack } from './approve.ts';
import { Bell, watchHub, watchRequests } from './alarms.ts';
import { DisposableBrowser } from './browser.ts';
import { Data } from './data.ts';
import { EdgeStack } from './edge.ts';
import { Front, makeGuides } from './front.ts';
import { Functions, LONGEST_RUN, makeCommand, Payout } from './functions.ts';
import { Mail } from './mail.ts';
import { REGION, type Plan } from './plan.ts';

/** CloudFront の証明書と数字は、ここにしか置けない。 */
const VIRGINIA = 'us-east-1';

export interface BuildOptions {
  plan: Plan;
  /** `build-lambda` で作ったフォルダ。 */
  appDir: string;
  /** リポジトリの一番上。ブラウザの機械の写しを、ここの Dockerfile から作る。 */
  sourceDir: string;
  account?: string | undefined;
  app?: AppProps;
}

type HubStackProps = StackProps & { plan: Plan; appDir: string };

/** 先に置くもの。なくすと戻せないものと、メールの支度と、運営の人が呼ぶ関数。 */
class DataStack extends Stack {
  readonly data: Data;

  constructor(scope: Construct, id: string, { plan, appDir, ...props }: HubStackProps) {
    super(scope, id, props);
    this.data = new Data(this, 'Data', plan.limits, LONGEST_RUN);
    const { data } = this;
    // 送る人の鍵を秘密に入れてからでないと、migrate も動かない。
    if (plan.mailDomain !== null) new Mail(this, 'Mail', plan.mailDomain);
    const { functionName } = makeCommand(this, {
      appDir,
      data,
      settings: plan.settings,
      revision: plan.revision,
    });
    new CfnOutput(this, 'SettingsSecret', { value: data.secret.secretName });
    new CfnOutput(this, 'CommandFunction', { value: functionName });
  }
}

/** 画面と API、裏の仕事、配信網、警報。 */
class ServiceStack extends Stack {
  readonly distributionId: string;

  constructor(
    scope: Construct,
    id: string,
    {
      plan,
      appDir,
      sourceDir,
      edge,
      data,
      ...props
    }: HubStackProps & {
      sourceDir: string;
      edge: EdgeStack;
      data: Data;
    },
  ) {
    super(scope, id, props);
    const { limits, settings, revision } = plan;
    const guides = makeGuides(this);
    const functions = new Functions(this, 'Functions', {
      ...{ appDir, data, limits, guides },
      settings,
      revision,
    });
    new Payout(this, 'Payouts', {
      ...{ appDir, data, settings, revision },
      payout: plan.payout,
    });
    new DisposableBrowser(this, 'Browser', {
      ...{ sourceDir, revision: plan.browserRevision },
    }).lendTo(functions.jobs);
    const front = new Front(this, 'Front', {
      hosts: plan.hosts,
      certificate: edge.certificate,
      webAclArn: edge.webAclArn,
      url: functions.url,
      secret: data.secret,
      guides,
      revision,
      builtDir: join(appDir, 'built'),
    });
    // 新しい画面が読みに来る前に、部品を置いておく。
    functions.web.node.addDependency(...front.files);
    watchHub(new Bell(this, 'Alarms', plan.alarmEmail), { data, functions, plan });
    this.distributionId = front.distribution.distributionId;
    new CfnOutput(this, 'PointHostsHere', { value: front.distribution.distributionDomainName });
  }
}

/** 置き場所のひとそろい。作るだけなら、AWS には触らない。 */
export function buildApp({ plan, appDir, sourceDir, account, app: props }: BuildOptions): App {
  const app = new App(props);
  // かんたん設定のデータベースは、しるし(タグ)が1つもないと作れない。
  Tags.of(app).add('Project', 'browser-game-hub');
  const placed = (region: string): StackProps => ({
    env: { region, ...(account === undefined ? {} : { account }) },
    crossRegionReferences: true,
  });
  const edge = new EdgeStack(app, 'HubEdge', { ...placed(VIRGINIA), plan });
  const { data } = new DataStack(app, 'HubData', {
    ...{ ...placed(REGION), plan, appDir },
    // 間違えて消すと、残したデータベースにつながる道がなくなる。
    terminationProtection: true,
  });
  const hub = new ServiceStack(app, 'Hub', {
    ...placed(REGION),
    ...{ plan, appDir, sourceDir, edge, data },
  });
  // サーバーとは別のまとまりにして、承認の画面だけを置き直せるようにする。
  new ApproveStack(app, 'HubApprove', { ...placed(VIRGINIA), plan, appDir });
  const watch = new Stack(app, 'HubWatch', placed(VIRGINIA));
  watchRequests(
    new Bell(watch, 'Alarms', plan.alarmEmail),
    hub.distributionId,
    plan.limits.requestsPerMinute,
  );
  return app;
}
