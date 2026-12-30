import { Fn, IgnoreMode, Stack } from 'aws-cdk-lib';
import { CfnSecurityGroup, CfnSubnet, CfnVPC } from 'aws-cdk-lib/aws-ec2';
import { Effect, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  CfnMicrovmImage,
  CfnNetworkConnector,
  type Function as LambdaFunction,
} from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { BROWSER_PORTS } from '@game-api/server';
import { Construct } from 'constructs';

/** AWS が用意する土台。x86 で動くのは、版3から。古い版が使えなくなる前に、新しい版の番号に替える。 */
const BASE = { name: 'al2023-1', version: '3' };
/** 写しの材料。リポジトリの一番上からは、ここに書いたものだけを送る。 */
const SOURCES = ['Dockerfile', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
const FOLDERS = ['packages', 'apps'];
const ON = 'ENABLED';

/**
 * 品を確かめるブラウザの、機械の写しと、外へ出られない道。
 * 確認のたびに、写しから新しい機械が始まり、終わったら機械ごと捨てられる。動いていない間、機械の費用はかからない。
 */
export class DisposableBrowser extends Construct {
  readonly #image: CfnMicrovmImage;
  readonly #egress: CfnNetworkConnector;

  constructor(
    scope: Construct,
    id: string,
    { sourceDir, revision }: { sourceDir: string; revision: string },
  ) {
    super(scope, id);
    this.#egress = this.#deadEnd();

    const source = new Asset(this, 'Source', {
      path: sourceDir,
      ignoreMode: IgnoreMode.DOCKER,
      exclude: [
        '*',
        ...SOURCES.map((name) => `!${name}`),
        ...FOLDERS.map((name) => `!${name}/**`),
        ...['**/node_modules', '**/dist', '**/.env*', '**/*.log', '**/*.pem', '**/*.key'],
      ],
    });
    const logs = new LogGroup(this, 'BuildLogs', { retention: RetentionDays.THREE_MONTHS });
    const builder = new Role(this, 'Builder', { assumedBy: lambda });
    source.grantRead(builder);
    logs.grantWrite(builder);
    // もう作ってあっても、AWS はこの許しを確かめる。
    logs.grant(builder, 'logs:CreateLogGroup');

    this.#image = new CfnMicrovmImage(this, 'Image', {
      name: `${Stack.of(this).stackName}-browser`,
      description: 'A browser that opens one game and is thrown away',
      baseImageArn: `arn:${Stack.of(this).partition}:lambda:${Stack.of(this).region}:aws:microvm-image:${BASE.name}`,
      baseImageVersion: BASE.version,
      codeArtifact: { uri: source.s3ObjectUrl },
      buildRoleArn: builder.roleArn,
      cpuConfigurations: [{ architecture: 'X86_64' }],
      // 足りなければ、AWS が4倍まで自動で増やす。
      resources: [{ minimumMemoryInMiB: 2048 }],
      // Chromium が、ゲームを自分の中に閉じ込めるときに使う。機械の外には効かない。
      additionalOsCapabilities: ['ALL'],
      // これは、写しを作る間だけの道。Chromium や部品を取ってくる。借りるときの道は、毎回 #egress を渡す。
      egressNetworkConnectors: [managedConnector(this, 'INTERNET_EGRESS')],
      environmentVariables: [
        { key: 'PORT', value: String(BROWSER_PORTS.browser) },
        { key: 'BROWSER_HOOKS_PORT', value: String(BROWSER_PORTS.hooks) },
        // 材料が同じでも、この数を変えれば写しを作り直し、新しい Chromium になる。
        { key: 'SETTINGS_REVISION', value: revision },
      ],
      hooks: {
        port: BROWSER_PORTS.hooks,
        microvmImageHooks: {
          ...{ ready: ON, readyTimeoutInSeconds: 300 },
          // 守りを切らずにブラウザを立ち上げられなければ、写しを作るところで止まる。
          ...{ validate: ON, validateTimeoutInSeconds: 300 },
        },
        microvmHooks: { run: ON, runTimeoutInSeconds: 30 },
      },
      logging: { cloudWatch: { logGroup: logs.logGroupName } },
    });
    // 許しが付く前に作り始めると、材料を読めない。
    this.#image.node.addDependency(builder);
  }

  /** インターネットにも、ほかの部品にもつながらない道。置いておくだけの費用はかからない。 */
  #deadEnd(): CfnNetworkConnector {
    // 通り道(インターネットゲートウェイ、NAT、エンドポイント)を1つも付けないので、行き先は自分の中だけになる。
    const { attrVpcId: vpcId } = new CfnVPC(this, 'Nowhere', {
      cidrBlock: '10.0.0.0/24',
      // 名前を調べる依頼に紛れて、中のものを外へ送ることもできないようにする。
      ...{ enableDnsSupport: false, enableDnsHostnames: false },
    });
    const subnets = ['10.0.0.0/26', '10.0.0.64/26'].map(
      (cidrBlock, i) =>
        new CfnSubnet(this, `Closed${i + 1}`, {
          ...{ vpcId, cidrBlock, availabilityZone: Fn.select(i, Fn.getAzs()) },
        }),
    );
    const closed = new CfnSecurityGroup(this, 'Closed', {
      vpcId,
      groupDescription: 'Lets nothing in or out',
      // 何も書かないと、AWS はすべて出られるようにする。どこにも当たらない1行を書いて、それを防ぐ。
      securityGroupEgress: [
        { ipProtocol: 'icmp', fromPort: 252, toPort: 86, cidrIp: '255.255.255.255/32' },
      ],
    });
    const operator = new Role(this, 'Operator', { assumedBy: lambda });
    const { partition, region, account } = Stack.of(this);
    const ec2 = (type: string) => `arn:${partition}:ec2:${region}:${account}:${type}/*`;
    operator.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ec2:CreateNetworkInterface'],
        resources: ['network-interface', 'subnet', 'security-group'].map(ec2),
      }),
    );
    operator.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ec2:CreateTags'],
        resources: [ec2('network-interface')],
        conditions: {
          StringEquals: {
            'ec2:ManagedResourceOperator': 'network-connectors.lambda.amazonaws.com',
          },
        },
      }),
    );
    const connector = new CfnNetworkConnector(this, 'Egress', {
      operatorRole: operator.roleArn,
      configuration: {
        vpcEgressConfiguration: {
          subnetIds: subnets.map(({ attrSubnetId }) => attrSubnetId),
          securityGroupIds: [closed.attrGroupId],
          networkProtocol: 'IPv4',
          associatedComputeResourceTypes: ['MicroVm'],
        },
      },
    });
    connector.node.addDependency(operator);
    return connector;
  }

  /** この写しから機械を借りて、捨てることだけを許す。 */
  lendTo(renter: LambdaFunction): void {
    renter.addEnvironment('BROWSER_IMAGE', this.#image.attrImageArn);
    renter.addEnvironment('BROWSER_EGRESS', this.#egress.attrArn);
    renter.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['RunMicrovm', 'GetMicrovm', 'CreateMicrovmAuthToken', 'TerminateMicrovm'].map(
          (name) => `lambda:${name}`,
        ),
        resources: [this.#image.attrImageArn],
      }),
    );
    renter.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['lambda:PassNetworkConnector'],
        resources: [this.#egress.attrArn, managedConnector(this, 'HTTP_INGRESS')],
      }),
    );
  }
}

const lambda = new ServicePrincipal('lambda.amazonaws.com');

/** AWS が用意している道。 */
const managedConnector = (scope: Construct, name: 'INTERNET_EGRESS' | 'HTTP_INGRESS') => {
  const { partition, region } = Stack.of(scope);
  return `arn:${partition}:lambda:${region}:aws:network-connector:aws-network-connector:${name}`;
};
