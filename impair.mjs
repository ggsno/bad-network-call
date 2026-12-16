// 사용자 공간 UDP 손상 프록시.
// 두 피어 사이에 끼어서 방향별로 손실·지연·지터·대역폭 제한을 건다.
// netem(tc)을 쓸 수 없는 환경(컨테이너, macOS 없이 CI 등)에서도 같은 조건을 재현하려고 만들었다.
import dgram from 'node:dgram';

export const SCENARIOS = {
  clean:     { lossPct: 0, delayMs: 20,  jitterMs: 0,  rateKbps: 0,    queueMs: 0 },
  mobile3g:  { lossPct: 1, delayMs: 150, jitterMs: 30, rateKbps: 700,  queueMs: 400 },
  lossy5:    { lossPct: 5, delayMs: 100, jitterMs: 10, rateKbps: 0,    queueMs: 0 },
  congested: { lossPct: 0, delayMs: 100, jitterMs: 10, rateKbps: 400,  queueMs: 300 },
};

// 한 방향의 링크. rateKbps > 0이면 직렬화 지연과 drop-tail 큐를 흉내 낸다.
class Link {
  constructor(getCfg) {
    this.getCfg = getCfg;
    this.busyUntil = 0;     // 링크가 마지막 패킷 전송을 끝내는 시각
    this.lastDeliver = 0;   // 순서 뒤바뀜 방지용
    this.stats = { in: 0, dropLoss: 0, dropQueue: 0, out: 0 };
  }
  send(buf, deliver) {
    const c = this.getCfg();
    const now = performance.now();
    this.stats.in++;
    if (c.lossPct > 0 && Math.random() * 100 < c.lossPct) { this.stats.dropLoss++; return; }
    let leave = now;
    if (c.rateKbps > 0) {
      const start = Math.max(now, this.busyUntil);
      if (start - now > c.queueMs) { this.stats.dropQueue++; return; } // 큐가 꽉 참
      leave = start + (buf.length * 8) / c.rateKbps; // kbps → bits/ms
      this.busyUntil = leave;
    }
    const jitter = c.jitterMs ? (Math.random() * 2 - 1) * c.jitterMs : 0;
    let at = Math.max(leave + c.delayMs + jitter, this.lastDeliver);
    this.lastDeliver = at;
    const wait = at - now;
    const go = () => { this.stats.out++; try { deliver(buf); } catch {} }; // 방이 닫힌 뒤 늦게 도착한 패킷은 버린다
    wait <= 0.5 ? go() : setTimeout(go, wait);
  }
}

// 방 하나당 프록시 한 쌍.
// sockFor.A: "A인 척" 하는 소켓 → B가 여기로 보내면 A에게 전달 (보내는 쪽 소켓은 sockFor.B)
export class RoomProxy {
  constructor(getCfg) {
    this.real = { A: null, B: null };
    this.links = { AtoB: new Link(getCfg), BtoA: new Link(getCfg) };
    this.sock = { A: dgram.createSocket('udp4'), B: dgram.createSocket('udp4') };
    this.sock.A.on('message', (m) => {          // B → A
      const a = this.real.A; if (!a) return;
      this.links.BtoA.send(m, (b) => this.sock.B.send(b, a.port, a.ip));
    });
    this.sock.B.on('message', (m) => {          // A → B
      const b = this.real.B; if (!b) return;
      this.links.AtoB.send(m, (x) => this.sock.A.send(x, b.port, b.ip));
    });
  }
  async listen() {
    await Promise.all(['A', 'B'].map((k) => new Promise((r) => this.sock[k].bind(0, '0.0.0.0', r))));
    return { A: this.sock.A.address().port, B: this.sock.B.address().port };
  }
  close() { for (const s of Object.values(this.sock)) try { s.close(); } catch {} }
}
