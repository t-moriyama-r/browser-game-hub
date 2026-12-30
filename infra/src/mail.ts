import { CfnOutput } from 'aws-cdk-lib';
import { ManagedPolicy, PolicyStatement, User } from 'aws-cdk-lib/aws-iam';
import { EmailIdentity, Identity } from 'aws-cdk-lib/aws-ses';
import { Construct } from 'constructs';

/** Amazon SES から送る支度。DNS に書く値は、作ったあとに出る。 */
export class Mail extends Construct {
  constructor(scope: Construct, id: string, domain: string) {
    super(scope, id);
    // 手順書に書いてある名前のまま、置いたあとの画面に出す。
    const show = (name: string, value: string) => {
      new CfnOutput(this, name, { value }).overrideLogicalId(name);
    };
    const identity = new EmailIdentity(this, 'Domain', { identity: Identity.domain(domain) });
    identity.dkimRecords.forEach(({ name, value }, i) => {
      show(`Dkim${i + 1}`, `${name} CNAME ${value}`);
    });
    // SMTP の合言葉は、この人の鍵から AWS の画面で作り、秘密に入れる。ここでは作らない。
    const user = new User(this, 'Sender');
    new ManagedPolicy(this, 'MaySend', {
      users: [user],
      statements: [
        new PolicyStatement({
          actions: ['ses:SendRawEmail'],
          resources: [identity.emailIdentityArn],
        }),
      ],
    });
    show('SenderName', user.userName);
  }
}
