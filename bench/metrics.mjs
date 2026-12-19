// 수신 측 지표 계산. report.mjs(표)와 chart.mjs(그림)가 같은 계산을 쓰도록 분리했다.

// 한 피어(수신 측)의 측정 구간 지표. 누적 카운터는 측정 시작·끝의 차이로 계산한다.
// 상대가 나간 뒤(peer-left)의 샘플은 통화가 아니므로 뺀다. 실기기 자동 측정에서는 한쪽이 몇 초 늦게 방을 떠난다.
export function peerMetrics(peer, warmupMs) {
  const leftAt = peer.events.find((e) => e.name === 'peer-left')?.t ?? Infinity;
  const s = peer.samples.filter((x) => x.vRecv !== undefined && x.t <= leftAt);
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
    // 소리를 재생하지 않으면(휴대폰 자동재생 차단 등) totalSamplesReceived가 늘지 않는다. 그때는 0%가 아니라 '측정 못 함'이다.
    audioConcealPct: d('aTotal') > 0 ? (d('aConcealed') / d('aTotal')) * 100 : undefined,
    jbDelayMs: (d('vJbDelay') / Math.max(1, d('vJbCount'))) * 1000,
    rttMs: (win.filter((x) => x.rtt).reduce((a, x) => a + x.rtt, 0) / Math.max(1, win.filter((x) => x.rtt).length)) * 1000,
    kbps: (d('vBytes') * 8) / durS / 1000,
    qlr: [...new Set(win.map((x) => x.qlr).filter(Boolean))].join('/'),
    codec: peer.events.find((e) => e.name === 'audio-codec')?.codec,
    restarts: peer.events.filter((e) => e.name === 'ice-restart').length,
    ...iceOutages(peer.events),
    cand: [...new Set(win.filter((x) => x.lCand).map((x) => `${x.lCand}↔${x.rCand ?? '?'}`))].join('/') || undefined,
  };
}

// ICE가 끊긴(disconnected/failed) 횟수와, 다시 붙기까지 걸린 시간의 평균. 끝까지 못 붙은 끊김은 unrecovered로 센다.
function iceOutages(events) {
  let down = null, drops = 0, unrecovered = 0;
  const gaps = [];
  for (const e of events) {
    if ((e.name === 'ice-disconnected' || e.name === 'ice-failed') && down === null) { down = e.t; drops++; }
    if ((e.name === 'ice-connected' || e.name === 'ice-completed') && down !== null) { gaps.push(e.t - down); down = null; }
  }
  if (down !== null) unrecovered++;
  return { drops, unrecovered, recoverMs: gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null };
}

// 시나리오 × 모드별로 피어 지표를 모은다. 키는 "시나리오|모드".
// byRole이면 피어 역할(A/B)별로도 나눈다. 실기기에서는 두 방향의 카메라·네트워크가 달라서 따로 봐야 한다.
export function groupRuns(runs, { byRole = false } = {}) {
  const groups = {};
  for (const r of runs) {
    for (const p of r.peers) {
      const who = p.device ?? p.role; // 기기(phone/pc)를 알면 기기로, 모르면 A/B로 나눈다
      const key = `${r.scenario}|${r.mode}${byRole && who ? `|${who}` : ''}`;
      const m = peerMetrics(p, r.warmupS * 1000);
      if (m) (groups[key] ||= []).push(m);
    }
  }
  return groups;
}

export const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
export const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
export const values = (arr, k) => arr.map((x) => x[k]).filter((x) => x != null);
// 일부 피어만 값이 있으면(예: 소리를 재생하지 못한 피어) 실제 개수를 같이 적는다.
export const fmt = (a, k, digits = 1) => { const v = values(a, k); return v.length ? `${mean(v).toFixed(digits)} ±${sd(v).toFixed(digits)}${v.length < a.length ? ` (n ${v.length})` : ''}` : '-'; };
