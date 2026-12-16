// 헤드리스 Chrome 두 개로 통화를 열고, 시나리오 × 모드마다 지표를 모은다.
// 사용: node bench/run.mjs [반복횟수] [측정초]
// 서버가 먼저 떠 있어야 한다(npm start).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { SCENARIOS } from '../impair.mjs';

const BASE = process.env.BASE || 'http://localhost:8080';
const REPS = Number(process.argv[2] || 1);
const MEASURE_S = Number(process.argv[3] || 30);
const WARMUP_S = 5;
const MODES = process.env.MODES?.split(',') || ['baseline', 'tuned']; // 예: MODES=baseline,tuned,red,video
const ONLY = process.env.SCENARIOS?.split(',');
const scenarios = Object.keys(SCENARIOS).filter((s) => !ONLY || ONLY.includes(s));
const DEFAULT_CHROME = {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: '/usr/bin/google-chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform];
const CHROME = process.env.CHROME || DEFAULT_CHROME;

const browser = await chromium.launch({
  executablePath: CHROME,
  args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=WebRtcHideLocalIpsWithMdns', // 실제 IP 후보가 나와야 프록시로 돌릴 수 있다
  ],
});

const out = path.join(import.meta.dirname, '..', 'results', `run-${Date.now()}.json`);
const runs = [];
for (let rep = 0; rep < REPS; rep++) {
  for (const scenario of scenarios) {
    for (const mode of MODES) {
      await fetch(`${BASE}/api/scenario?name=${scenario}`);
      const room = `${scenario}-${mode}-${rep}-${Date.now()}`;
      const ctxs = await Promise.all([browser.newContext(), browser.newContext()]);
      const pages = await Promise.all(ctxs.map((c) => c.newPage()));
      for (const p of pages) await p.goto(`${BASE}/?room=${room}&mode=${mode}`);
      await new Promise((r) => setTimeout(r, (WARMUP_S + MEASURE_S) * 1000));
      const peers = await Promise.all(pages.map((p) => p.evaluate(() => ({ samples: window.__samples, events: window.__events }))));
      const proxy = await (await fetch(`${BASE}/api/proxy-stats`)).json();
      await Promise.all(ctxs.map((c) => c.close()));
      runs.push({ rep, scenario, mode, warmupS: WARMUP_S, measureS: MEASURE_S, peers, proxy: proxy[room] });
      console.log(`[${rep}] ${scenario.padEnd(10)} ${mode.padEnd(8)} done`);
      fs.writeFileSync(out, JSON.stringify(runs));
    }
  }
}
await browser.close();
console.log('saved', out);
