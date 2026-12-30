import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

/** 外のサービス(決済会社など)へは、見本の鍵でも送らない。返した関数で元に戻す。 */
export function stayInside(): () => void {
  const { request } = https;
  const refuse = () => {
    throw new Error('テストからは、外へ送りません');
  };
  https.request = refuse;
  syncBuiltinESMExports();
  return () => {
    https.request = request;
    syncBuiltinESMExports();
  };
}
