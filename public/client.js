// 1:1 영상통화 클라이언트.
// ?room=xxx&mode=baseline|tuned|red|video|prio|redvideo&log=1&label=lte-wifi
// log=1: 1초 지표와 연결 이벤트를 서버의 results/events.jsonl에 보낸다(휴대폰 측정용, bench/from-events.mjs로 변환).
// label: 측정 조건 이름. report 표의 "시나리오" 칸에 들어간다(생략하면 room).
// auto=1: 자동 측정 모드. 휴대폰은 ?auto=1을 열고 시작 버튼을 한 번 누르면, 서버가 정한 회차(방·모드)를 페이지 안에서 바꿔 가며 통화한다(bench/real-auto.mjs).
// baseline: 브라우저 기본값 그대로
// tuned:    나쁜 네트워크 대응(오디오 RED, 영상 프레임 유지 우선, ICE restart)
//           오디오 우선순위 high는 congested에서 RTT만 늘려 뺐다(README 원인 분리 2)
// red:      오디오 RED만 (원인 분리용)
// video:    영상 설정만(contentHint=motion, maintain-framerate, maxBitrate 800kbps) (원인 분리용)
// prio:     오디오 우선순위 high만 (원인 분리용, tuned에는 없음)
// redvideo: red + video, ICE restart 없음 (원인 분리용)
const q = new URLSearchParams(location.search);
const AUTO = q.get('auto') === '1';
const LOG = q.get('log') === '1' || AUTO;
// 방·모드는 자동 모드에서 회차마다 바뀌므로 let이다(applyMode).
let ROOM = q.get('room') || 'demo';
let LABEL = q.get('label') || ROOM;
let SWITCH_AT = Number(q.get('switchAt')) || 0; // 연결 뒤 몇 초에 "와이파이를 끄세요" 안내를 띄울지(네트워크 전환 실험)
let MODE, USE_RED, USE_VIDEO, USE_AUDIO_PRIORITY, USE_ICE_RESTART;
function applyMode(m) {
  MODE = ['tuned', 'red', 'video', 'prio', 'redvideo'].includes(m) ? m : 'baseline';
  USE_RED = ['tuned', 'red', 'redvideo'].includes(MODE);
  USE_VIDEO = ['tuned', 'video', 'redvideo'].includes(MODE);
  USE_AUDIO_PRIORITY = MODE === 'prio';
  USE_ICE_RESTART = MODE === 'tuned';
  window.__mode = MODE;
}
applyMode(q.get('mode'));
const $ = (id) => document.getElementById(id);

let t0 = performance.now();
const samples = [];                 // 1초 단위 지표
const events = [];                  // 연결 상태 변화
window.__samples = samples;
window.__events = events;
const ev = (name, extra = {}) => { const e = { t: Math.round(performance.now() - t0), name, ...extra }; events.push(e); render(); };

let ws, pc, polite = true, local, iceServers = [], role;
const sig = (m) => ws.send(JSON.stringify(m));

async function init() {
  iceServers = (await (await fetch('/api/config')).json()).iceServers;
  local = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: 640, height: 480, frameRate: 30 } });
  $('local').srcObject = local;
}
async function start() { await init(); join(ROOM); }

// getUserMedia가 끝난 뒤에 소켓을 연다. 먼저 열면 open 이벤트를 놓칠 수 있다.
function join(room) {
  const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  sock.onopen = () => sig({ type: 'join', room });
  sock.onmessage = async ({ data }) => {
    if (sock !== ws) return; // 앞 회차 소켓에서 늦게 온 메시지는 버린다
    const m = JSON.parse(data);
    if (m.type === 'joined') { role = m.role; ev('joined', { role: m.role, scenario: m.scenario }); }
    if (m.type === 'ready') { polite = m.polite; createPc(); if (!polite) await makeOffer(); }
    if (m.type === 'sdp') await onSdp(m.sdp);
    if (m.type === 'ice') { try { await pc.addIceCandidate(m.candidate); } catch (e) { console.warn(e); } }
    if (m.type === 'peer-left') ev('peer-left');
  };
}

// 회차를 끝낸다(자동 모드). 남은 기록을 보내고 연결을 닫은 뒤, 다음 회차가 시각 0부터 기록되도록 상태를 비운다.
function leave() {
  flushLog();
  clearTimeout(restartTimer); clearTimeout(switchTimer); switchTimer = undefined;
  if (ws) { ws.onmessage = null; ws.close(); }
  if (pc) { pc.oniceconnectionstatechange = null; pc.ontrack = null; pc.close(); }
  ws = pc = null; role = undefined; polite = true;
  $('remote').srcObject = null;
  samples.length = 0; events.length = 0; sentEvents = 0;
  t0 = performance.now();
}

function createPc() {
  pc = new RTCPeerConnection({ iceServers });
  window.__pc = pc; // 디버깅·벤치마크용
  pc.onicecandidate = (e) => sig({ type: 'ice', candidate: e.candidate });
  pc.ontrack = (e) => {
    if ($('remote').srcObject === e.streams[0]) return;
    $('remote').srcObject = e.streams[0];
    // 재생이 막히면(휴대폰 자동재생 정책 등) 소리가 재생되지 않아 오디오 지표가 비므로 기록해 둔다
    $('remote').play().then(() => ev('remote-playing'), (err) => ev('remote-play-failed', { err: err.name }));
  };
  pc.oniceconnectionstatechange = () => onIceState(pc.iceConnectionState);

  if (USE_VIDEO) local.getVideoTracks()[0].contentHint = 'motion'; // 화질보다 움직임(프레임) 유지
  // offer를 만드는 쪽만 트랜시버를 만든다. 답하는 쪽은 offer로 생긴 트랜시버에 트랙을 붙인다(attachToRemoteTransceivers).
  // 양쪽 다 addTransceiver를 하면 답하는 쪽 트랜시버가 offer와 짝지어지지 않아 영상이 한 방향만 간다.
  if (!polite) for (const track of local.getTracks()) {
    const tr = pc.addTransceiver(track, { streams: [local], direction: 'sendrecv' });
    if (USE_RED && track.kind === 'audio') preferAudioRed(tr);
  }
}

async function attachToRemoteTransceivers() {
  for (const tr of pc.getTransceivers()) {
    const kind = tr.receiver.track.kind;
    if (tr.sender.track) continue;
    const track = local.getTracks().find((t) => t.kind === kind);
    await tr.sender.replaceTrack(track);
    tr.sender.setStreams?.(local);
    tr.direction = 'sendrecv';
    if (USE_RED && kind === 'audio') preferAudioRed(tr);
  }
}

// 오디오 RED: 이전 오디오 프레임을 다음 패킷에 중복으로 실어, 패킷 하나를 잃어도 소리가 끊기지 않게 한다.
function preferAudioRed(tr) {
  const codecs = RTCRtpReceiver.getCapabilities('audio')?.codecs || [];
  const red = codecs.filter((c) => c.mimeType.toLowerCase() === 'audio/red');
  if (!red.length || !tr.setCodecPreferences) return ev('red-unsupported');
  tr.setCodecPreferences([...red, ...codecs.filter((c) => c.mimeType.toLowerCase() !== 'audio/red')]);
}

async function tuneSenders() {
  // 실제로 협상된 오디오 코덱을 남긴다(getStats의 codecId는 RED 안의 opus로 보이기 때문)
  const audioLine = pc.currentRemoteDescription?.sdp.split('\r\n').find((l) => l.startsWith('m=audio'));
  const firstPt = audioLine?.split(' ')[3];
  const rtpmap = pc.currentRemoteDescription?.sdp.match(new RegExp(`a=rtpmap:${firstPt} ([^/\r\n]+)`));
  if (rtpmap) ev('audio-codec', { codec: rtpmap[1] });
  for (const s of pc.getSenders()) {
    if (!s.track) continue;
    if (s.track.kind === 'audio' ? !USE_AUDIO_PRIORITY : !USE_VIDEO) continue;
    const p = s.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    if (s.track.kind === 'audio') {
      p.encodings[0].priority = 'high';          // 대역폭이 모자라면 오디오를 먼저 지킨다
      p.encodings[0].networkPriority = 'high';
    } else {
      p.degradationPreference = 'maintain-framerate'; // 멈추느니 해상도를 낮춘다
      p.encodings[0].maxBitrate = 800_000;           // 640x480에 충분한 상한. 과도한 버스트로 큐가 넘치는 것을 막는다
    }
    try { await s.setParameters(p); ev('params-set', { kind: s.track.kind }); } catch (e) { ev('setParameters-failed', { kind: s.track.kind, err: String(e) }); }
  }
}

async function makeOffer(opts) {
  await pc.setLocalDescription(await pc.createOffer(opts));
  sig({ type: 'sdp', sdp: pc.localDescription });
}
async function onSdp(sdp) {
  await pc.setRemoteDescription(sdp);
  if (sdp.type === 'offer') {
    await attachToRemoteTransceivers();
    await pc.setLocalDescription(await pc.createAnswer());
    sig({ type: 'sdp', sdp: pc.localDescription });
  }
  await tuneSenders();
}

// 연결이 끊기면(네트워크 전환 등) tuned 모드에서는 2초 기다렸다가 ICE restart.
let restartTimer, switchTimer;
function onIceState(s) {
  ev('ice-' + s);
  if (SWITCH_AT && s === 'connected' && !switchTimer) switchTimer = setTimeout(showSwitchPrompt, SWITCH_AT * 1000);
  clearTimeout(restartTimer);
  if (USE_ICE_RESTART && !polite && (s === 'disconnected' || s === 'failed')) {
    restartTimer = setTimeout(() => { ev('ice-restart'); makeOffer({ iceRestart: true }); }, s === 'failed' ? 0 : 2000);
  }
}

// ---- 지표 수집 (1초마다) ----
setInterval(async () => {
  if (!pc) return;
  const r = await pc.getStats();
  const s = { t: Math.round(performance.now() - t0), ice: pc.iceConnectionState };
  r.forEach((x) => {
    if (x.type === 'inbound-rtp' && x.kind === 'video') Object.assign(s, {
      vFps: x.framesPerSecond ?? 0, vFramesDecoded: x.framesDecoded, vFreezeCount: x.freezeCount, vFreezeDur: x.totalFreezesDuration,
      vHeight: x.frameHeight ?? 0, vLost: x.packetsLost, vRecv: x.packetsReceived, vJitter: x.jitter,
      vJbDelay: x.jitterBufferDelay, vJbCount: x.jitterBufferEmittedCount, vNack: x.nackCount, vBytes: x.bytesReceived,
    });
    if (x.type === 'inbound-rtp' && x.kind === 'audio') Object.assign(s, {
      aLost: x.packetsLost, aRecv: x.packetsReceived, aConcealed: x.concealedSamples, aTotal: x.totalSamplesReceived,
      aCodecId: x.codecId,
    });
    if (x.type === 'outbound-rtp' && x.kind === 'video') Object.assign(s, {
      outHeight: x.frameHeight ?? 0, outFps: x.framesPerSecond ?? 0, qlr: x.qualityLimitationReason, outBytes: x.bytesSent,
    });
    if (x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded') Object.assign(s, {
      rtt: x.currentRoundTripTime, availOut: x.availableOutgoingBitrate,
      // host(같은 망) / srflx(STUN으로 뚫은 공인 주소) / relay(TURN 중계). 실기기에서 어떤 길로 붙었는지 기록한다
      lCand: r.get(x.localCandidateId)?.candidateType, rCand: r.get(x.remoteCandidateId)?.candidateType,
    });
  });
  if (s.aCodecId) s.aCodec = r.get(s.aCodecId)?.mimeType;
  samples.push(s);
  render(s);
}, 1000);

// 5초마다, 그리고 페이지를 떠날 때 보낸다. 한 방에 두 피어가 섞이지 않도록 role(A/B)을 붙인다.
let sentEvents = 0;
function flushLog() {
  // device: 자동 모드에서는 휴대폰과 노트북 중 누가 먼저 들어오느냐에 따라 A/B가 바뀌므로 기기를 따로 적는다
  const tag = { room: ROOM, mode: MODE, label: LABEL, role, device: AUTO ? 'phone' : 'pc' };
  const batch = [
    ...samples.splice(0, samples.length).map((x) => ({ kind: 'sample', ...tag, ...x })),
    ...events.slice(sentEvents).map((x) => ({ kind: 'event', ...tag, ...x })),
  ];
  sentEvents = events.length;
  if (batch.length) navigator.sendBeacon('/api/events', batch.map((b) => JSON.stringify(b)).join('\n'));
}
if (LOG) { setInterval(flushLog, 5000); addEventListener('pagehide', flushLog); }

function render(s = samples.at(-1)) {
  $('info').textContent = [
    `room=${ROOM} mode=${MODE}`,
    s ? `ice=${s.ice} rtt=${s.rtt ? Math.round(s.rtt * 1000) + 'ms' : '-'} 수신 ${s.vHeight || 0}p ${s.vFps ?? 0}fps 멈춤 ${s.vFreezeCount ?? 0}회 오디오=${s.aCodec || '-'}` : '',
    ...events.slice(-6).map((e) => `${(e.t / 1000).toFixed(1)}s ${e.name}`),
  ].join('\n');
}

// ---- 자동 측정 모드(?auto=1) ----
// 휴대폰 브라우저는 사람이 누르지 않은 페이지에서 소리 있는 재생을 막을 수 있다. 회차마다 페이지를 옮겼더니 소리가 재생되지 않는
// 회차가 생겨(오디오 지표가 빔), 시작 버튼을 한 번 누르게 하고 회차는 페이지 이동 없이 이 페이지 안에서 바꾼다.
// 서버의 지금 회차(/api/auto)를 2초마다 읽고, 회차 번호(seq)가 바뀌면 앞 통화를 끝내고 새 방에 들어간다. 순서는 bench/real-auto.mjs가 정한다.
function showSwitchPrompt() {
  ev('switch-prompt');
  navigator.vibrate?.([400, 150, 400]);
  const d = document.createElement('div');
  d.textContent = '지금 휴대폰 와이파이를 끄세요';
  d.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#c62828;color:#fff;font-size:28px;font-weight:700;text-align:center;padding:24px';
  d.onclick = () => d.remove();
  document.body.append(d);
  setTimeout(() => d.remove(), 8000);
}

async function keepAwake() { try { await navigator.wakeLock?.request('screen'); } catch {} } // 화면이 꺼지면 카메라와 타이머가 멈춘다

function startAuto() {
  const say = (text) => { $('info').textContent = text; };
  const btn = document.createElement('button');
  btn.id = 'auto-start';
  btn.textContent = '자동 측정 시작';
  btn.style.cssText = 'display:block;width:calc(100% - 16px);margin:8px;padding:24px;font-size:22px;font-weight:700;border:0;border-radius:12px;background:#257de0;color:#fff';
  document.body.prepend(btn);
  say('위 버튼을 한 번 눌러 주세요. 카메라·마이크를 허용하면 회차가 자동으로 진행됩니다. 화면은 켜 둔 채로 두세요.');
  btn.onclick = async () => {
    btn.remove();
    keepAwake();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
    try { await init(); } catch (e) { say('카메라·마이크를 열지 못했습니다: ' + e.name); return; }
    let mySeq = -1, busy = false;
    const poll = async () => {
      if (busy) return; busy = true;
      try {
        const a = await (await fetch('/api/auto?peer=1', { cache: 'no-store' })).json();
        if (a.seq === mySeq) return;
        mySeq = a.seq;
        leave();
        if (a.done) say('자동 측정이 끝났습니다. 이 탭을 닫아도 됩니다.');
        else if (a.room) { ROOM = a.room; LABEL = a.label; SWITCH_AT = a.switchAt || 0; applyMode(a.mode); join(ROOM); }
        else say('다음 회차를 기다리는 중입니다. 화면을 켜 둔 채로 두세요.');
      } catch {} finally { busy = false; }
    };
    poll();
    setInterval(poll, 2000);
  };
}

if (AUTO) startAuto(); else start();
