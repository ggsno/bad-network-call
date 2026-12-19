// 신호 서버 + 정적 파일 + 지표 수집 + 네트워크 시나리오 전환.
// 모든 미디어가 손상 프록시를 지나가도록, 피어가 보낸 ICE 후보의 포트를 프록시 포트로 바꿔서 상대에게 넘긴다.
//
// 길은 두 개다.
// - 신호 경로: A ⇄ 이 서버(WebSocket) ⇄ B. SDP와 ICE 후보가 오간다. 손상 프록시를 지나지 않는다.
// - 미디어 경로: A ⇄ impair.mjs(UDP) ⇄ B. STUN 연결 확인, DTLS, 영상·소리(SRTP)가 오간다. 손상은 여기에만 걸린다.
// 후보를 그대로 넘기면 두 브라우저가 서로의 진짜 포트로 직접 보내서 프록시를 우회한다. 그래서 신호 경로에서 후보를 고친다.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { RoomProxy, SCENARIOS } from './impair.mjs';

const PORT = Number(process.env.PORT || 8080);
const PUBLIC = path.join(import.meta.dirname, 'public');
const LOG = path.join(import.meta.dirname, 'results', 'events.jsonl');
const PROXY = process.env.PROXY !== '0'; // PROXY=0이면 후보를 그대로 넘김(실제 네트워크·netem 테스트용)

let scenario = process.env.SCENARIO || 'clean';
// 객체가 아니라 getter를 넘긴다. /api/scenario가 변수 scenario를 바꾸면 통화 중인 Link도 다음 패킷부터 새 조건을 쓴다.
const cfg = () => SCENARIOS[scenario];
const rooms = new Map(); // room -> { peers: {A, B}, proxy, ports }
let auto = { seq: 0 };    // 자동 측정 회차: { room, mode, label, switchAt, done, seq }
let autoPeerSeen = 0;     // 휴대폰 페이지가 마지막으로 회차를 물어본 시각

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/scenario') {
    const name = url.searchParams.get('name');
    if (name && !SCENARIOS[name]) { res.writeHead(400).end('unknown scenario'); return; }
    if (name) scenario = name;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ scenario, ...cfg() }));
    return;
  }
  if (url.pathname === '/api/config') {
    // 실제 네트워크 테스트용 STUN/TURN. 예: ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"}]'
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ iceServers: PROXY ? [] : JSON.parse(process.env.ICE_SERVERS || '[]') }));
    return;
  }
  if (url.pathname === '/api/events' && req.method === 'POST') {
    let body = ''; for await (const c of req) body += c;
    fs.appendFile(LOG, body.trim() + '\n', () => {});
    res.writeHead(204).end();
    return;
  }
  if (url.pathname === '/api/auto') {
    // 휴대폰 자동 측정(bench/real-auto.mjs)의 지금 회차. 휴대폰 페이지(?auto=1)가 2초마다 읽고, 회차가 바뀌면 그 방으로 옮겨 간다.
    // 쓰기(POST)는 이 기기의 스크립트만 한다. 터널(cloudflared)로 들어온 요청에는 cf-connecting-ip 헤더가 붙으므로 거절한다.
    if (req.method === 'POST') {
      if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) { res.writeHead(403).end(); return; }
      let body = ''; for await (const c of req) body += c;
      auto = { ...JSON.parse(body || '{}'), seq: auto.seq + 1 };
      res.writeHead(204).end();
      return;
    }
    if (url.searchParams.get('peer') === '1') autoPeerSeen = Date.now();
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ ...auto, peerSeenAgoMs: autoPeerSeen ? Date.now() - autoPeerSeen : null }));
    return;
  }
  if (url.pathname === '/api/proxy-stats') {
    const out = {};
    for (const [id, r] of rooms) if (r.proxy) out[id] = { AtoB: r.proxy.links.AtoB.stats, BtoA: r.proxy.links.BtoA.stats };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    return;
  }
  const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
  // no-store: 휴대폰이 예전 client.js를 캐시해 두고 쓰지 않도록
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

// "candidate:1 1 udp 2122260223 192.0.2.2 54321 typ host ..." 형식
function parseCandidate(s) {
  const p = s.replace(/^candidate:/, '').split(' ');
  return { component: p[1], protocol: p[2].toLowerCase(), ip: p[4], port: Number(p[5]), type: p[7], parts: p };
}

const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  let room, me;
  const send = (to, msg) => to && to.readyState === 1 && to.send(JSON.stringify(msg));

  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'join') {
      room = String(msg.room);
      if (!rooms.has(room)) rooms.set(room, { peers: {}, proxy: null, ports: null });
      const r = rooms.get(room);
      me = r.peers.A ? (r.peers.B ? null : 'B') : 'A';
      if (!me) { send(ws, { type: 'full' }); ws.close(); return; }
      r.peers[me] = ws;
      if (PROXY && !r.proxy) { r.proxy = new RoomProxy(cfg); r.ports = await r.proxy.listen(); }
      send(ws, { type: 'joined', role: me, scenario });
      if (r.peers.A && r.peers.B) {
        send(r.peers.A, { type: 'ready', polite: false }); // A가 offer를 만든다
        send(r.peers.B, { type: 'ready', polite: true });
      }
      return;
    }
    const r = rooms.get(room); if (!r) return;
    const other = r.peers[me === 'A' ? 'B' : 'A'];

    if (msg.type === 'sdp' && PROXY) {
      // SDP 안에 후보가 섞여 들어오면 프록시를 우회하므로 지운다(후보는 trickle로만 받는다)
      msg.sdp = { ...msg.sdp, sdp: msg.sdp.sdp.split('\r\n').filter((l) => !l.startsWith('a=candidate')).join('\r\n') };
    }
    if (msg.type === 'ice' && PROXY && msg.candidate?.candidate) {
      const c = parseCandidate(msg.candidate.candidate);
      // UDP·IPv4·host·RTP 후보 하나만 쓴다. 나머지는 프록시를 우회할 수 있어 버린다.
      // ICE restart 뒤에는 ufrag가 바뀌므로 새 후보를 다시 받는다.
      const ufrag = c.parts[c.parts.indexOf('ufrag') + 1];
      if (c.protocol !== 'udp' || c.type !== 'host' || c.component !== '1' || c.ip.includes(':')) return;
      if (r.proxy.real[me] && r.proxy.real[me].ufrag === ufrag) return;
      r.proxy.real[me] = { ip: c.ip, port: c.port, ufrag }; // 진짜 주소는 프록시가 전달할 때 쓰도록 기억한다
      // 상대에게는 "나인 척하는" 프록시 포트를 알려준다. 예) A의 "... 192.168.0.10 54321 typ host"를 B는 "... 5000 typ host"로 받는다.
      // IP는 그대로 둔다. 브라우저 둘과 프록시(0.0.0.0에서 대기)가 같은 기기에 있어서 가능하다. 기기가 나뉘면 IP도 바꿔야 한다.
      c.parts[5] = String(r.ports[me]);
      msg.candidate = { ...msg.candidate, candidate: 'candidate:' + c.parts.join(' ') };
    }
    send(other, msg);
  });

  ws.on('close', () => {
    const r = rooms.get(room); if (!r || !me) return;
    delete r.peers[me];
    send(r.peers.A || r.peers.B, { type: 'peer-left' });
    if (!r.peers.A && !r.peers.B) { r.proxy?.close(); rooms.delete(room); }
  });
});

fs.mkdirSync(path.dirname(LOG), { recursive: true });
server.listen(PORT, () => console.log(`http://localhost:${PORT}  scenario=${scenario} proxy=${PROXY}`));
