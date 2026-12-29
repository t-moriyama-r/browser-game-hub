/** ここへは、誰もつながらない。ファイルを渡す仕組みを通らない通信(WebSocket、WebRTC など)の行き先にする。 */
const DEAD_END = 'http://127.0.0.1:9';

/** 他人のゲームを開くブラウザの立ち上げ方。鍵や設定の入った環境変数は渡さない。 */
export const LAUNCH_OPTIONS = {
  headless: true,
  env: { PATH: '/usr/bin:/bin', LANG: 'ja_JP.UTF-8' },
  args: [
    '--host-resolver-rules=MAP * ~NOTFOUND',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-features=WebRtcHideLocalIpsWithMdns,OptimizationHints,MediaRouter',
    '--no-first-run',
    // 自動で動かしている印を出さない。確認のときだけ正しく動くゲームを、作りにくくする。
    '--disable-blink-features=AutomationControlled',
  ],
  proxy: { server: DEAD_END, bypass: '<-loopback>' },
};

/** ブラウザの入れ物につなぐときの、合言葉のヘッダー。 */
export const BROWSER_SECRET_HEADER = 'x-browser-secret';
