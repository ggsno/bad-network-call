// 휴대폰 등 실기기에서 ?log=1로 모은 results/events.jsonl을 run.mjs와 같은 형식으로 바꾼다.
// 그다음 report.mjs로 같은 표를 만든다.
// 사용: node bench/from-events.mjs [results/events.jsonl] [워밍업 초=5]
//       node bench/report.mjs results/real-<시각>.json
// 방 이름에서 모드를 뗀 것 = 반복 1회, label = 시나리오, 피어는 role(A/B)로 나눈다.
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(import.meta.dirname, '..', 'results');
const src = process.argv[2] || path.join(dir, 'events.jsonl');
const warmupS = Number(process.argv[3] ?? 5);

const rooms = new Map(); // "room|mode" -> { label, peers: { A: {samples, events}, B: ... } }
let skipped = 0;
for (const line of fs.readFileSync(src, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let x; try { x = JSON.parse(line); } catch { skipped++; continue; }
  if (!x.kind || !x.role) { skipped++; continue; } // role이 없는 예전 형식은 두 피어를 구분할 수 없어 버린다
  const { kind, room, mode, label, role, device, ...rest } = x;
  const key = `${room}|${mode}`;
  if (!rooms.has(key)) rooms.set(key, { room, mode, label, peers: {} });
  const peer = (rooms.get(key).peers[role] ||= { role, device, samples: [], events: [] });
  (kind === 'sample' ? peer.samples : peer.events).push(rest);
}

const runs = [];
for (const r of rooms.values()) {
  const peers = Object.values(r.peers);
  for (const p of peers) {
    p.samples.sort((a, b) => a.t - b.t); p.events.sort((a, b) => a.t - b.t);
    // device 태그가 없는 예전 기록: 휴대폰은 세로 영상(높이 640)을 보내므로 보낸 영상 높이로 추정한다
    if (!p.device) { const h = p.samples.find((x) => x.outHeight)?.outHeight; if (h) { p.device = h >= 600 ? 'phone' : 'pc'; p.deviceGuessed = true; } }
  }
  const spanS = Math.max(...peers.map((p) => ((p.samples.at(-1)?.t ?? 0) - (p.samples[0]?.t ?? 0)) / 1000));
  // 방 이름 끝의 모드를 떼면 같은 회차의 baseline·tuned가 같은 rep로 묶인다(예: r2-baseline, r2-tuned → r2)
  const rep = r.room.endsWith(`-${r.mode}`) ? r.room.slice(0, -(r.mode.length + 1)) : r.room;
  runs.push({ rep, scenario: r.label, mode: r.mode, warmupS, measureS: Math.round(spanS - warmupS), peers, source: path.basename(src) });
  console.log(`${r.room} ${r.mode} label=${r.label} 피어=${peers.map((p) => `${p.role}/${p.device ?? '?'}${p.deviceGuessed ? '(추정)' : ''}(${p.samples.length}초)`).join(',')}`);
}
if (skipped) console.log(`역할 정보가 없거나 깨진 줄 ${skipped}개는 건너뛰었다`);
if (!runs.length) { console.log('변환할 측정이 없다. ?log=1로 통화했는지 확인'); process.exit(1); }

const out = path.join(dir, `real-${Date.now()}.json`);
fs.writeFileSync(out, JSON.stringify(runs));
console.log('saved', out);
