// bench/metrics.mjs 단위 테스트. 실기기 측정 중에 실제로 겪은 문제 세 가지가 다시 생기지 않는지 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peerMetrics, fmt } from '../bench/metrics.mjs';

// 1초 간격 샘플. 누적 카운터는 초마다 일정하게 늘린다.
function samples(n, per = {}) {
  return Array.from({ length: n }, (_, k) => ({
    t: k * 1000, vRecv: 100 * k, vLost: 0, vFramesDecoded: 30 * k,
    aTotal: (per.aTotal ?? 48000) * k, aConcealed: (per.aConcealed ?? 0) * k,
  }));
}

test('소리를 재생하지 않으면(totalSamplesReceived 0) 오디오 은닉을 0%로 지어내지 않는다', () => {
  // 휴대폰 자동재생 차단으로 실제로 있었던 일. 0%로 계산하면 RED 효과를 부풀린다.
  const m = peerMetrics({ samples: samples(10, { aTotal: 0 }), events: [] }, 0);
  assert.equal(m.audioConcealPct, undefined);
});

test('오디오 은닉 % = 측정 구간의 concealedSamples 증가 / totalSamplesReceived 증가', () => {
  const m = peerMetrics({ samples: samples(10, { aTotal: 1000, aConcealed: 10 }), events: [] }, 0);
  assert.equal(m.audioConcealPct, 1);
});

test('상대가 나간 뒤(peer-left) 샘플은 계산에서 뺀다', () => {
  // 앞 5초는 정상, 그 뒤 5초는 상대가 없어 소리가 전부 은닉으로 채워진 상황
  const s = samples(5, { aTotal: 1000, aConcealed: 0 });
  for (let k = 5; k < 10; k++) s.push({ ...s[4], t: k * 1000, aTotal: s[4].aTotal + 1000 * (k - 4), aConcealed: 1000 * (k - 4) });
  const m = peerMetrics({ samples: s, events: [{ t: 4500, name: 'peer-left' }] }, 0);
  assert.equal(m.audioConcealPct, 0);
});

test('ICE 끊김: 끊긴 횟수, 다시 붙기까지 평균 시간, 끝까지 못 붙은 횟수', () => {
  const events = [
    { t: 100, name: 'ice-connected' },
    { t: 5000, name: 'ice-disconnected' }, { t: 7600, name: 'ice-connected' }, // 2600ms 만에 복구
    { t: 9000, name: 'ice-failed' },                                           // 끝까지 못 붙음
  ];
  const m = peerMetrics({ samples: samples(10), events }, 0);
  assert.deepEqual([m.drops, m.recoverMs, m.unrecovered], [2, 2600, 1]);
});

test('표의 칸: 일부 피어만 값이 있으면 실제 개수를 같이 적는다', () => {
  assert.equal(fmt([{ x: 1 }, { x: 3 }], 'x'), '2.0 ±1.0');
  assert.equal(fmt([{ x: 1 }, { x: undefined }], 'x', 2), '1.00 ±0.00 (n 1)');
  assert.equal(fmt([{ x: undefined }], 'x'), '-');
});
