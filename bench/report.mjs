// run-*.json을 읽어 시나리오 × 모드별 지표 표를 만든다.
// 사용: node bench/report.mjs [results/run-xxx.json]  (생략하면 가장 최근 파일)
//       BY_ROLE=1 node bench/report.mjs results/real-xxx.json  (받는 쪽 피어별로 나눠서)
import fs from 'node:fs';
import path from 'node:path';
import { groupRuns, fmt } from './metrics.mjs';

const dir = path.join(import.meta.dirname, '..', 'results');
const file = process.argv[2] || path.join(dir, fs.readdirSync(dir).filter((f) => f.startsWith('run-')).sort().pop());
const runs = JSON.parse(fs.readFileSync(file, 'utf8'));

const BY_ROLE = process.env.BY_ROLE === '1'; // 실기기: 받는 쪽 기기(휴대폰/노트북)별로 나눠 본다
const groups = groupRuns(runs, { byRole: BY_ROLE });
// 새 클라이언트(후보 유형 기록)로 잰 결과에만 연결 열을 붙인다. 예전 결과 표는 그대로 둔다.
const hasNet = Object.values(groups).flat().some((m) => m.cand);

const cols = [
  ['fps', '수신 fps', 1], ['freezesPerMin', '멈춤/분', 1], ['freezePct', '멈춤 시간 %', 1], ['height', '수신 해상도(p)', 0],
  ['audioConcealPct', '오디오 은닉 %', 2], ['vLossPct', '영상 손실 %', 1], ['jbDelayMs', '지터버퍼 ms', 0], ['rttMs', 'RTT ms', 0],
  ['kbps', '영상 kbps', 0], ['setupMs', '연결 ms', 0],
  ...(hasNet ? [['drops', 'ICE 끊김', 1], ['recoverMs', '복구 ms', 0], ['unrecovered', '미복구', 1]] : []),
];
const lines = [];
lines.push(`원본: ${path.basename(file)} · 반복 ${new Set(runs.map((r) => r.rep)).size}회 · 측정 ${runs[0].measureS}초(워밍업 ${runs[0].warmupS}초 제외) · 값은 수신 측 피어별 평균 ±표준편차\n`);
lines.push(`| 시나리오 | 모드 | n | ${cols.map((c) => c[1]).join(' | ')} | 오디오 코덱 | 품질 제한 사유 |${hasNet ? ' 후보(내↔상대) |' : ''}`);
lines.push(`|${'---|'.repeat(cols.length + 5 + (hasNet ? 1 : 0))}`);
for (const [key, arr] of Object.entries(groups)) {
  const [sc, mode, role] = key.split('|');
  const who = { phone: '휴대폰', pc: '노트북' }[role] ?? role;
  lines.push(`| ${sc} | ${mode}${role ? ` (${who} 수신)` : ''} | ${arr.length} | ${cols.map(([k, , dg]) => fmt(arr, k, dg)).join(' | ')} | ${[...new Set(arr.map((x) => x.codec))].join('/')} | ${[...new Set(arr.map((x) => x.qlr).join('/').split('/').filter(Boolean))].join('/') || '-'} |${hasNet ? ` ${[...new Set(arr.map((x) => x.cand).join('/').split('/').filter(Boolean))].join('/') || '-'} |` : ''}`);
}
const md = lines.join('\n');
console.log(md);
fs.writeFileSync(file.replace(/\.json$/, BY_ROLE ? '-by-device.md' : '.md'), md + '\n');
