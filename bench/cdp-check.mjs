// Chrome 개발자 도구의 네트워크 쓰로틀링(CDP Network.emulateNetworkConditions)이 WebRTC 미디어에 실제로 걸리는지 확인한다.
// 손상 프록시 없이 두 브라우저를 바로 연결하고, 양쪽 페이지에 같은 조건을 건다.
// 사용: PROXY=0 npm start  (다른 터미널)  →  node bench/cdp-check.mjs [반복횟수] [측정초]
//       node bench/report.mjs results/cdp-xxx.json
// 개발자 도구 UI의 사용자 지정 쓰로틀링 프로필(Chrome 124+: 패킷 손실·큐 길이·순서 바꿈)도 같은 CDP 명령을 쓴다.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE || 'http://localhost:8080';
const REPS = Number(process.argv[2] || 2);
const MEASURE_S = Number(process.argv[3] || 20);
const WARMUP_S = 5;
const DEFAULT_CHROME = {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: '/usr/bin/google-chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform];
const CHROME = process.env.CHROME || DEFAULT_CHROME;

// latency ms, throughput bytes/s(-1 = 제한 없음), packetLoss %
// 주의: latency 0 + throughput -1이면 쓰로틀링 자체가 꺼진다(Playwright 주석 crbug.com/456324#c9).
const CONDITIONS = {
  none: null,
  'lat200': { latency: 200, downloadThroughput: -1, uploadThroughput: -1 },
  'bw400k': { latency: 0, downloadThroughput: 50_000, uploadThroughput: 50_000 },
  'loss5': { latency: 0, downloadThroughput: -1, uploadThroughput: -1, packetLoss: 5 },
  'loss5+lat1': { latency: 1, downloadThroughput: -1, uploadThroughput: -1, packetLoss: 5 },
};
const ONLY = process.env.CONDITIONS?.split(',');

const config = await (await fetch(`${BASE}/api/config`)).json();
const proxyCheck = await (await fetch(`${BASE}/api/proxy-stats`)).json();
if (Object.keys(proxyCheck).length) console.warn('경고: 손상 프록시가 켜진 서버 같다. PROXY=0 npm start로 띄워야 CDP 효과만 잰다.');

const browser = await chromium.launch({
  executablePath: CHROME,
  args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
  ],
});
const version = browser.version();

const out = path.join(import.meta.dirname, '..', 'results', `cdp-${Date.now()}.json`);
const runs = [];
for (let rep = 0; rep < REPS; rep++) {
  for (const [name, cond] of Object.entries(CONDITIONS)) {
    if (ONLY && !ONLY.includes(name)) continue;
    const room = `cdp-${name}-${rep}-${Date.now()}`;
    const ctxs = await Promise.all([browser.newContext(), browser.newContext()]);
    const pages = await Promise.all(ctxs.map((c) => c.newPage()));
    if (cond) for (let i = 0; i < 2; i++) {
      const cdp = await ctxs[i].newCDPSession(pages[i]);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, ...cond });
    }
    for (const p of pages) await p.goto(`${BASE}/?room=${room}&mode=baseline`);
    await new Promise((r) => setTimeout(r, (WARMUP_S + MEASURE_S) * 1000));
    const peers = await Promise.all(pages.map((p) => p.evaluate(() => ({ samples: window.__samples, events: window.__events }))));
    await Promise.all(ctxs.map((c) => c.close()));
    // report.mjs가 읽는 run.mjs 형식. scenario = CDP 조건 이름, mode = 'cdp'
    runs.push({ rep, scenario: name, mode: 'cdp', warmupS: WARMUP_S, measureS: MEASURE_S, peers, cdp: cond, chrome: version, iceServers: config.iceServers });
    console.log(`[${rep}] ${name.padEnd(11)} done`);
    fs.writeFileSync(out, JSON.stringify(runs));
  }
}
await browser.close();
console.log('Chrome', version, 'saved', out);
