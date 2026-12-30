import { CfnOutput } from 'aws-cdk-lib';
import { ManagedPolicy, PolicyStatement, User } from 'aws-cdk-lib/aws-iam';
import { EmailIdentity, Identity } from 'aws-cdk-lib/aws-ses';
import { Construct } from 'constructs';

/** Amazon SES から送る支度。DNS に書く値は、作ったあとに出る。 */
export class Mail extends Construct {
  constructor(scope: Construct, id: string, domain: string) {
    super(scope, id);
    const identity = new EmailIdentity(this, 'Domain', { identity: Identity.domain(domain) });
    identity.dkimRecords.forEach(({ name, value }, i) => {
      new CfnOutput(this, `Dkim${i + 1}`, { value: `${name} CNAME ${value}` });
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
    new CfnOutput(this, 'SenderName', { value: user.userName });
  }
}
