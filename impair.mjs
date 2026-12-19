// 사용자 공간 UDP 손상 프록시.
// 두 피어 사이에 끼어서 손실·지연·지터·대역폭 제한을 건다. 큐 상태는 방향별로 따로, 설정값은 지금 양방향 같다.
// netem(tc)을 쓸 수 없는 환경(컨테이너, macOS 없이 CI 등)에서도 같은 조건을 재현하려고 만들었다.
// 동작 원리와 손으로 계산한 예제: docs/how-it-works.md
import dgram from 'node:dgram';

export const SCENARIOS = {
  clean:     { lossPct: 0, delayMs: 20,  jitterMs: 0,  rateKbps: 0,    queueMs: 0 },
  mobile3g:  { lossPct: 1, delayMs: 150, jitterMs: 30, rateKbps: 700,  queueMs: 400 },
  lossy5:    { lossPct: 5, delayMs: 100, jitterMs: 10, rateKbps: 0,    queueMs: 0 },
  congested: { lossPct: 0, delayMs: 100, jitterMs: 10, rateKbps: 400,  queueMs: 300 },
};

// 한 방향의 링크(나쁜 도로 한 줄). 패킷마다 "버릴지, 버리지 않으면 몇 ms 뒤에 내보낼지"를 정한다.
// 소켓은 모른다. 통과시킬 때 deliver 콜백만 부르고, 버리면 부르지 않는다(테스트에서 mock 함수로 바꿀 수 있다).
//
// 처리 순서: 손실 → 대역폭(직렬화 지연 + drop-tail 큐) → 전파 지연 + 지터 → 순서 유지 → 예약
// - 직렬화 지연: 패킷을 선로에 올리는 시간 = 크기(bit) / 대역폭. kbps는 1ms에 보내는 bit 수와 같다.
//   예) 1000바이트, 400kbps → 8000bit / 400 = 20ms
// - busyUntil: 링크가 앞 패킷을 다 보내는 시각. 새 패킷은 max(도착 시각, busyUntil)에 보내기 시작한다.
// - queueMs: "도착한 패킷이 몇 ms까지 기다릴 수 있나". 기다릴 시간(start - now)이 넘으면 꼬리부터 버린다(drop-tail).
//   버린 패킷은 busyUntil을 늘리지 않는다. 늘리면 실제로 보내지도 않은 패킷이 뒤 패킷을 막는다.
//   rateKbps > 0인데 queueMs = 0이면 링크가 비어 있을 때 온 패킷만 통과한다(설정 실수에 주의).
// - 전파 지연: 크기와 상관없이 선로를 지나는 시간(delayMs). 지터는 ±jitterMs 균등분포.
// - lastDeliver: 지터 때문에 뒤 패킷이 앞 패킷을 추월하지 않게 막는다. 대가로 추월하려던 패킷이 앞 패킷 시각에 몰려 나간다.
//   그래서 이 프록시는 순서 바꿈(reordering)을 재현하지 않는다.
// - getCfg는 패킷마다 부른다. 시나리오를 바꾸면(/api/scenario) 통화 중에도 다음 패킷부터 적용된다.
//
// clock: 시간·난수·타이머를 바꿔 끼우는 자리(테스트용). node:test의 mock.timers는 setTimeout·Date는
// 움직이지만 performance.now()는 움직이지 않으므로(Node 24에서 확인), 테스트에서는 now를 직접 넘긴다.
export class Link {
  constructor(getCfg, clock = {}) {
    this.getCfg = getCfg;
    this.now = clock.now ?? (() => performance.now());
    this.random = clock.random ?? Math.random;
    this.schedule = clock.schedule ?? setTimeout;
    this.busyUntil = 0;     // 링크가 마지막 패킷 전송을 끝내는 시각
    this.lastDeliver = 0;   // 순서 뒤바뀜 방지용
    this.stats = { in: 0, dropLoss: 0, dropQueue: 0, out: 0 }; // 항상 in = dropLoss + dropQueue + out + (아직 대기 중)
  }
  send(buf, deliver) {
    const c = this.getCfg();
    const now = this.now();
    this.stats.in++;
    if (c.lossPct > 0 && this.random() * 100 < c.lossPct) { this.stats.dropLoss++; return; }
    let leave = now;
    if (c.rateKbps > 0) {
      const start = Math.max(now, this.busyUntil);
      if (start - now > c.queueMs) { this.stats.dropQueue++; return; } // 큐가 꽉 참
      leave = start + (buf.length * 8) / c.rateKbps; // kbps → bits/ms
      this.busyUntil = leave;
    }
    const jitter = c.jitterMs ? (this.random() * 2 - 1) * c.jitterMs : 0;
    let at = Math.max(leave + c.delayMs + jitter, this.lastDeliver);
    this.lastDeliver = at;
    const wait = at - now;
    const go = () => { this.stats.out++; try { deliver(buf); } catch {} }; // 방이 닫힌 뒤 늦게 도착한 패킷은 버린다
    wait <= 0.5 ? go() : this.schedule(go, wait);
  }
}

// 방 하나당 프록시 한 쌍. 예) sock.A = 5000번, sock.B = 6000번
//
//   A ──▶ 6000(sock.B) ──[links.AtoB]──▶ 5000(sock.A)에서 출발 ──▶ B   B 눈에는 "A(5000)가 보냈다"
//   A ◀── 6000(sock.B)에서 출발 ◀──[links.BtoA]── 5000(sock.A) ◀── B   A 눈에는 "B(6000)가 보냈다"
//
// 신호 서버가 후보 포트를 바꿔 넘기므로 A는 "B는 6000", B는 "A는 5000"이라고 믿는다(server.mjs).
// sock.A는 "A인 척"하는 소켓이다. B가 보낸 패킷을 받고, B에게 보낼 때 출발지가 된다.
// A에게 보낼 때 sock.B를 쓰는 이유: ICE는 응답이 "요청을 보낸 그 주소"에서 와야 연결 확인을 성공으로 친다.
// A가 6000으로 STUN 요청을 보냈는데 응답이 5000에서 오면 처음 보는 주소라 연결 확인이 실패하고 통화가 붙지 않는다.
//
// 두 Link는 큐 상태(busyUntil 등)와 stats를 따로 갖지만 getCfg는 같은 것을 받는다. 방향별로 다른 조건을 걸려면
// getter를 두 개 받도록 바꿔야 한다(아직 안 함).
export class RoomProxy {
  constructor(getCfg) {
    this.real = { A: null, B: null }; // 신호 서버가 후보에서 뽑아 둔 진짜 주소
    this.links = { AtoB: new Link(getCfg), BtoA: new Link(getCfg) };
    this.sock = { A: dgram.createSocket('udp4'), B: dgram.createSocket('udp4') };
    this.sock.A.on('message', (buf) => {        // B → A
      const a = this.real.A; if (!a) return;
      this.links.BtoA.send(buf, (out) => this.sock.B.send(out, a.port, a.ip));
    });
    this.sock.B.on('message', (buf) => {        // A → B
      const b = this.real.B; if (!b) return;
      this.links.AtoB.send(buf, (out) => this.sock.A.send(out, b.port, b.ip));
    });
  }
  async listen() {
    await Promise.all(['A', 'B'].map((k) => new Promise((r) => this.sock[k].bind(0, '0.0.0.0', r))));
    return { A: this.sock.A.address().port, B: this.sock.B.address().port };
  }
  close() { for (const s of Object.values(this.sock)) try { s.close(); } catch {} }
}
