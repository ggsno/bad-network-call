// impair.mjs의 Link 단위 테스트. 기대값은 docs/how-it-works.md 4절에서 손으로 계산한 값이다.
// 시간·난수·타이머를 주입해서 진짜 시간을 기다리지 않는다(node:test의 mock.timers는 performance.now()를 움직이지 않는다).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Link } from '../impair.mjs';

const congested = { lossPct: 0, delayMs: 100, jitterMs: 0, rateKbps: 400, queueMs: 300 };

// 가짜 시계: now()는 clock.t를 돌려주고, schedule은 예약만 기록한다. deliver가 불린 시각은 예약 시각으로 본다.
function setup(cfg, randoms = []) {
  const clock = { t: 0 };
  const scheduled = []; // 예약된 도착 시각
  let i = 0;
  const link = new Link(() => cfg, {
    now: () => clock.t,
    random: () => (i < randoms.length ? randoms[i++] : 0.5),
    schedule: (fn, wait) => scheduled.push(clock.t + wait),
  });
  return { link, clock, scheduled };
}
const pkt = (bytes) => Buffer.alloc(bytes);
const noop = () => {};

test('예제 1: 1000바이트 하나는 직렬화 20ms + 지연 100ms = 120ms에 도착', () => {
  const { link, scheduled } = setup(congested);
  link.send(pkt(1000), noop);
  assert.deepEqual(scheduled, [120]);
  assert.equal(link.busyUntil, 20);
});

test('예제 2: 1000바이트 20개를 한꺼번에 넣으면 4개(k=16~19)를 버리고 마지막은 420ms에 도착', () => {
  const { link, scheduled } = setup(congested);
  for (let k = 0; k < 20; k++) link.send(pkt(1000), noop);
  assert.equal(link.stats.dropQueue, 4);
  assert.equal(scheduled.length, 16);
  assert.equal(scheduled.at(-1), 420); // k=15: 기다림 300은 통과(>가 아니라 같음), 자기 직렬화 20ms까지 더한다
  assert.equal(link.busyUntil, 320);   // 버린 패킷은 busyUntil을 늘리지 않는다
});

test('예제 3: 큐가 찬 뒤 t=30에 온 패킷은 기다림 290으로 통과해 440ms에 도착', () => {
  // 버린 패킷까지 busyUntil을 늘리는 코드라면 기다림 370으로 버려진다. 한꺼번에 넣은 20개만 보면 이 차이가 안 보인다.
  const { link, clock, scheduled } = setup(congested);
  for (let k = 0; k < 20; k++) link.send(pkt(1000), noop);
  clock.t = 30;
  link.send(pkt(1000), noop);
  assert.equal(link.stats.dropQueue, 4);
  assert.equal(scheduled.at(-1), 440);
});

test('예제 4: 1200바이트 20개 뒤 t=100에 온 패킷은 busyUntil 312, 436ms에 도착', () => {
  const { link, clock, scheduled } = setup(congested);
  for (let k = 0; k < 20; k++) link.send(pkt(1200), noop);
  assert.equal(link.stats.dropQueue, 7); // 24k ≤ 300 → k=0~12 통과
  assert.equal(link.busyUntil, 312);
  clock.t = 100;
  link.send(pkt(1200), noop);
  assert.equal(scheduled.at(-1), 436);
});

test('예제 5: 지터로 뒤 패킷이 앞 패킷을 추월하지 않는다(둘 다 110ms)', () => {
  const lossy5 = { lossPct: 0, delayMs: 100, jitterMs: 10, rateKbps: 0, queueMs: 0 };
  // random 1 → 지터 +10, random 0 → 지터 −10
  const { link, clock, scheduled } = setup(lossy5, [1, 0]);
  link.send(pkt(100), noop);
  clock.t = 1;
  link.send(pkt(100), noop); // 원래 1 + 100 − 10 = 91ms
  assert.deepEqual(scheduled, [110, 110]);
});

test('예제 6: rateKbps > 0, queueMs 0이면 링크가 비었을 때 온 패킷만 통과', () => {
  const { link, clock, scheduled } = setup({ ...congested, queueMs: 0 });
  link.send(pkt(1000), noop); // 비어 있음 → 통과
  link.send(pkt(1000), noop); // 20ms 기다려야 함 → 버림
  clock.t = 20;
  link.send(pkt(1000), noop); // 다시 비었음(기다림 0, 0 > 0은 거짓) → 통과
  assert.equal(link.stats.dropQueue, 1);
  assert.deepEqual(scheduled, [120, 140]);
});

test('손실: random × 100이 lossPct보다 작을 때만 버린다(경계는 통과)', () => {
  const lossy = { lossPct: 5, delayMs: 0, jitterMs: 0, rateKbps: 0, queueMs: 0 };
  const { link } = setup(lossy, [0.049, 0.05, 0.9]);
  const got = [];
  for (let k = 0; k < 3; k++) link.send(pkt(100), () => got.push(k));
  assert.equal(link.stats.dropLoss, 1); // 4.9 < 5 → 버림, 5.0 < 5 아님 → 통과
  assert.deepEqual(got, [1, 2]);         // 지연 0이면 예약 없이 바로 deliver
});

test('stats: in = dropLoss + dropQueue + 통과(예약 또는 즉시 전달)', () => {
  const cfg = { lossPct: 50, delayMs: 100, jitterMs: 0, rateKbps: 400, queueMs: 40 };
  const randoms = Array.from({ length: 10 }, (_, k) => (k % 2 ? 0.9 : 0.1)); // 짝수 번째는 손실
  const { link, scheduled } = setup(cfg, randoms);
  for (let k = 0; k < 10; k++) link.send(pkt(1000), noop);
  const { in: inn, dropLoss, dropQueue } = link.stats;
  assert.equal(inn, 10);
  assert.equal(dropLoss, 5);
  assert.equal(inn, dropLoss + dropQueue + scheduled.length);
});

test('시나리오를 바꾸면 다음 패킷부터 새 조건이 적용된다(getCfg는 패킷마다 읽는다)', () => {
  let cfg = { lossPct: 0, delayMs: 20, jitterMs: 0, rateKbps: 0, queueMs: 0 };
  const scheduled = [];
  const link = new Link(() => cfg, { now: () => 0, random: () => 0.5, schedule: (fn, w) => scheduled.push(w) });
  link.send(pkt(100), noop);
  cfg = { ...cfg, delayMs: 150 };
  link.send(pkt(100), noop);
  assert.deepEqual(scheduled, [20, 150]);
});
