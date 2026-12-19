// 휴대폰 자동 측정. 휴대폰은 https://<터널>/?auto=1 을 열어 두기만 하면 된다.
// 이 스크립트가 노트북 쪽 피어(Chrome 창, 실제 카메라)를 띄우고, 회차마다 서버의 /api/auto를 바꿔 휴대폰을 같은 방으로 부른다.
// baseline·tuned를 번갈아(홀수 회차 baseline 먼저, 짝수 회차 tuned 먼저) 같은 길이로 재고, 끝나면 변환·report까지 돌린다.
//
// 사용: node bench/real-auto.mjs [반복=3] [측정초=60]
//   LABEL=wifi-lte     report 표의 시나리오 이름
//   SWITCH_AT=20       연결 뒤 20초에 휴대폰에 "와이파이를 끄세요" 안내(네트워크 전환 실험)
//   FAKE=1             노트북 쪽을 가짜 카메라·마이크로(창 없이) 띄운다
//   MODES=baseline,tuned
// 서버는 PROXY=0으로 떠 있어야 한다(docs/real-device.md).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const BASE = process.env.BASE || 'http://localhost:8080';
const REPS = Number(process.argv[2] || 3);
const MEASURE_S = Number(process.argv[3] || 60);
const WARMUP_S = 5;
const LABEL = process.env.LABEL || 'wifi-lte';
const SWITCH_AT = Number(process.env.SWITCH_AT) || 0;
const FAKE = process.env.FAKE === '1';
const MODES = process.env.MODES?.split(',') || ['baseline', 'tuned'];
const CHROME = process.env.CHROME || {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: '/usr/bin/google-chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform];
const root = path.join(import.meta.dirname, '..');
const EVENTS = path.join(root, 'results', 'events.jsonl');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const setAuto = (state) => fetch(`${BASE}/api/auto`, { method: 'POST', body: JSON.stringify(state) });
const getAuto = async () => (await fetch(`${BASE}/api/auto`)).json();

const cfg = await (await fetch(`${BASE}/api/config`)).json().catch(() => null);
if (!cfg?.iceServers?.length) console.log('경고: STUN 설정이 없다. PROXY=0 ICE_SERVERS=... npm start 로 띄웠는지 확인');

// 이번 측정의 기록만 따로 떼어 내려고, 시작 시점의 파일 크기를 기억한다.
const startOffset = fs.existsSync(EVENTS) ? fs.statSync(EVENTS).size : 0;

await setAuto({ label: LABEL }); // 대기 상태
console.log(`휴대폰에서 <터널 주소>/?auto=1 을 열어 주세요. 기다리는 중...`);
for (;;) {
  const a = await getAuto();
  if (a.peerSeenAgoMs !== null && a.peerSeenAgoMs < 5000) break;
  await sleep(1000);
}
console.log('휴대폰 연결됨. 시작합니다.');

const ARGS = [
  '--use-fake-ui-for-media-stream', // 카메라 허용 창을 자동으로 승인(노트북 쪽만)
  '--autoplay-policy=no-user-gesture-required',
  ...(FAKE ? ['--use-fake-device-for-media-stream'] : []),
];
// macOS는 카메라 권한을 "누가 띄웠나"로 판단한다. 이 스크립트가 Chrome을 직접 띄우면 터미널(또는 Claude 앱)이
// 띄운 것으로 보여 카메라 프레임이 나오지 않았다(송신 0바이트). 그래서 macOS에서는 open으로 Chrome을 따로 실행하고 CDP로 붙는다.
let browser, killChrome = async () => {};
if (process.platform === 'darwin' && !FAKE) {
  const port = 9333;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bnc-chrome-'));
  execFileSync('open', ['-na', 'Google Chrome', '--args', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', ...ARGS, 'about:blank']);
  for (let i = 0; i < 30 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null); }
  if (!browser) throw new Error('Chrome에 연결하지 못했다(원격 디버깅 포트 9333)');
  killChrome = async () => { try { await (await browser.newBrowserCDPSession()).send('Browser.close'); } catch {} };
} else {
  browser = await chromium.launch({ executablePath: CHROME, headless: FAKE, args: ARGS });
  killChrome = () => browser.close();
}

const plan = [];
for (let r = 1; r <= REPS; r++) for (const mode of (r % 2 ? MODES : [...MODES].reverse())) plan.push({ r, mode });

const stamp = Date.now().toString(36);
for (const [i, { r, mode }] of plan.entries()) {
  const room = `${LABEL}-${stamp}-r${r}-${mode}`;
  await setAuto({ room, mode, label: LABEL, switchAt: SWITCH_AT || undefined });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/?room=${room}&mode=${mode}&log=1&label=${encodeURIComponent(LABEL)}`); // 전환 안내는 휴대폰에만
  process.stdout.write(`[${i + 1}/${plan.length}] ${room} 연결 대기... `);
  const ok = await page.waitForFunction(() => window.__events.some((e) => e.name === 'ice-connected'), null, { timeout: 45_000 }).then(() => true, () => false);
  if (!ok) {
    console.log('45초 안에 연결되지 않아 건너뜀(휴대폰 화면, 네트워크, TURN 필요 여부 확인)');
  } else {
    console.log(`연결됨. ${WARMUP_S + MEASURE_S}초 측정`);
    await sleep(5000);
    // 노트북 카메라 영상이 실제로 나가는지 확인한다. 안 나가면 휴대폰 쪽 지표가 전부 무의미하므로 멈춘다.
    const sent = await page.evaluate(async () => { // log=1이면 __samples는 5초마다 비워지므로 getStats를 직접 본다
      let b = 0; (await window.__pc.getStats()).forEach((x) => { if (x.type === 'outbound-rtp' && x.kind === 'video') b += x.bytesSent; }); return b;
    }).catch(() => 0);
    if (!sent) {
      console.log('노트북 영상이 나가지 않는다(outBytes 0). 카메라 권한이나 다른 앱의 카메라 사용을 확인하고 다시 실행한다.');
      await setAuto({ label: LABEL });
      await killChrome();
      process.exit(1);
    }
    await sleep((WARMUP_S + MEASURE_S) * 1000 - 5000);
  }
  await page.close({ runBeforeUnload: true }); // pagehide에서 남은 기록을 보낸다
  await ctx.close();
  await sleep(1500);
}
await setAuto({ done: true, label: LABEL });
await killChrome();
await sleep(3000); // 휴대폰이 마지막 기록을 보낼 시간

// 이번 측정분만 떼어 내 변환하고 표를 만든다.
const fd = fs.openSync(EVENTS, 'r');
const len = fs.fstatSync(fd).size - startOffset;
const buf = Buffer.alloc(Math.max(0, len));
fs.readSync(fd, buf, 0, buf.length, startOffset);
fs.closeSync(fd);
const part = path.join(root, 'results', `events-auto-${Date.now()}.jsonl`);
fs.writeFileSync(part, buf);
console.log('이번 측정 기록:', path.relative(root, part));
const conv = execFileSync('node', [path.join(root, 'bench', 'from-events.mjs'), part, String(WARMUP_S)], { encoding: 'utf8' });
console.log(conv);
const out = conv.match(/saved (.+\.json)/)?.[1];
if (out) console.log(execFileSync('node', [path.join(root, 'bench', 'report.mjs'), out], { encoding: 'utf8' }));
