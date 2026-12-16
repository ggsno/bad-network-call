// run-*.json을 읽어 시나리오 × 모드별 지표 표를 만든다.
// 사용: node bench/report.mjs [results/run-xxx.json]  (생략하면 가장 최근 파일)
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(import.meta.dirname, '..', 'results');
const file = process.argv[2] || path.join(dir, fs.readdirSync(dir).filter((f) => f.startsWith('run-')).sort().pop());
const runs = JSON.parse(fs.readFileSync(file, 'utf8'));

// 한 피어(수신 측)의 측정 구간 지표. 누적 카운터는 측정 시작·끝의 차이로 계산한다.
function peerMetrics(peer, warmupMs) {
  const s = peer.samples.filter((x) => x.vRecv !== undefined);
  const first = s.find((x) => x.t >= warmupMs) || s[0];
  const last = s.at(-1);
  if (!first || !last || last === first) return null;
  const durS = (last.t - first.t) / 1000;
  const win = s.filter((x) => x.t >= first.t);
  const d = (k) => (last[k] ?? 0) - (first[k] ?? 0);
  const connected = peer.events.find((e) => e.name === 'ice-connected');
  const joined = peer.events.find((e) => e.name === 'joined');
  return {
    setupMs: connected && joined ? connected.t - joined.t : null,
    fps: d('vFramesDecoded') / durS,
    freezesPerMin: d('vFreezeCount') / (durS / 60),
    freezePct: (d('vFreezeDur') / durS) * 100,
    height: win.reduce((a, x) => a + (x.vHeight || 0), 0) / win.length,
    vLossPct: (d('vLost') / Math.max(1, d('vLost') + d('vRecv'))) * 100,
    audioConcealPct: (d('aConcealed') / Math.max(1, d('aTotal'))) * 100,
    jbDelayMs: (d('vJbDelay') / Math.max(1, d('vJbCount'))) * 1000,
    rttMs: (win.filter((x) => x.rtt).reduce((a, x) => a + x.rtt, 0) / Math.max(1, win.filter((x) => x.rtt).length)) * 1000,
    kbps: (d('vBytes') * 8) / durS / 1000,
    qlr: [...new Set(win.map((x) => x.qlr).filter(Boolean))].join('/'),
    codec: peer.events.find((e) => e.name === 'audio-codec')?.codec,
    restarts: peer.events.filter((e) => e.name === 'ice-restart').length,
  };
}

const groups = {};
for (const r of runs) {
  const key = `${r.scenario}|${r.mode}`;
  for (const p of r.peers) {
    const m = peerMetrics(p, r.warmupS * 1000);
    if (m) (groups[key] ||= []).push(m);
  }
}

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const fmt = (a, k, digits = 1) => { const v = a.map((x) => x[k]).filter((x) => x != null); return v.length ? `${mean(v).toFixed(digits)} ±${sd(v).toFixed(digits)}` : '-'; };

const cols = [
  ['fps', '수신 fps', 1], ['freezesPerMin', '멈춤/분', 1], ['freezePct', '멈춤 시간 %', 1], ['height', '수신 해상도(p)', 0],
  ['audioConcealPct', '오디오 은닉 %', 2], ['vLossPct', '영상 손실 %', 1], ['jbDelayMs', '지터버퍼 ms', 0], ['rttMs', 'RTT ms', 0],
  ['kbps', '영상 kbps', 0], ['setupMs', '연결 ms', 0],
];
const lines = [];
lines.push(`원본: ${path.basename(file)} · 반복 ${new Set(runs.map((r) => r.rep)).size}회 · 측정 ${runs[0].measureS}초(워밍업 ${runs[0].warmupS}초 제외) · 값은 수신 측 피어별 평균 ±표준편차\n`);
lines.push(`| 시나리오 | 모드 | n | ${cols.map((c) => c[1]).join(' | ')} | 오디오 코덱 | 품질 제한 사유 |`);
lines.push(`|${'---|'.repeat(cols.length + 5)}`);
for (const [key, arr] of Object.entries(groups)) {
  const [sc, mode] = key.split('|');
  lines.push(`| ${sc} | ${mode} | ${arr.length} | ${cols.map(([k, , dg]) => fmt(arr, k, dg)).join(' | ')} | ${[...new Set(arr.map((x) => x.codec))].join('/')} | ${[...new Set(arr.map((x) => x.qlr).join('/').split('/').filter(Boolean))].join('/') || '-'} |`);
}
const md = lines.join('\n');
console.log(md);
fs.writeFileSync(file.replace(/\.json$/, '.md'), md + '\n');
