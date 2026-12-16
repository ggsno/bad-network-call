// 1:1 영상통화 클라이언트.
// ?room=xxx&mode=baseline|tuned|red|video|prio|redvideo&log=1
// baseline: 브라우저 기본값 그대로
// tuned:    나쁜 네트워크 대응(오디오 RED, 영상 프레임 유지 우선, ICE restart)
//           오디오 우선순위 high는 congested에서 RTT만 늘려 뺐다(README 원인 분리 2)
// red:      오디오 RED만 (원인 분리용)
// video:    영상 설정만(contentHint=motion, maintain-framerate, maxBitrate 800kbps) (원인 분리용)
// prio:     오디오 우선순위 high만 (원인 분리용, tuned에는 없음)
// redvideo: red + video, ICE restart 없음 (원인 분리용)
const q = new URLSearchParams(location.search);
const ROOM = q.get('room') || 'demo';
const MODE = ['tuned', 'red', 'video', 'prio', 'redvideo'].includes(q.get('mode')) ? q.get('mode') : 'baseline';
const USE_RED = ['tuned', 'red', 'redvideo'].includes(MODE);
const USE_VIDEO = ['tuned', 'video', 'redvideo'].includes(MODE);
const USE_AUDIO_PRIORITY = MODE === 'prio';
const USE_ICE_RESTART = MODE === 'tuned';
const LOG = q.get('log') === '1';
const $ = (id) => document.getElementById(id);

const t0 = performance.now();
const samples = [];                 // 1초 단위 지표
const events = [];                  // 연결 상태 변화
window.__samples = samples;
window.__events = events;
window.__mode = MODE;
const ev = (name, extra = {}) => { const e = { t: Math.round(performance.now() - t0), name, ...extra }; events.push(e); render(); };

let ws, pc, polite = true, local, iceServers = [];
const sig = (m) => ws.send(JSON.stringify(m));

async function start() {
  iceServers = (await (await fetch('/api/config')).json()).iceServers;
  local = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: 640, height: 480, frameRate: 30 } });
  $('local').srcObject = local;
  // getUserMedia가 끝난 뒤에 소켓을 연다. 먼저 열면 open 이벤트를 놓칠 수 있다.
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  ws.onopen = () => sig({ type: 'join', room: ROOM });
  ws.onmessage = async ({ data }) => {
    const m = JSON.parse(data);
    if (m.type === 'joined') ev('joined', { role: m.role, scenario: m.scenario });
    if (m.type === 'ready') { polite = m.polite; createPc(); if (!polite) await makeOffer(); }
    if (m.type === 'sdp') await onSdp(m.sdp);
    if (m.type === 'ice') { try { await pc.addIceCandidate(m.candidate); } catch (e) { console.warn(e); } }
    if (m.type === 'peer-left') ev('peer-left');
  };
}

function createPc() {
  pc = new RTCPeerConnection({ iceServers });
  window.__pc = pc; // 디버깅·벤치마크용
  pc.onicecandidate = (e) => sig({ type: 'ice', candidate: e.candidate });
  pc.ontrack = (e) => { $('remote').srcObject = e.streams[0]; };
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
let restartTimer;
function onIceState(s) {
  ev('ice-' + s);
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
    });
  });
  if (s.aCodecId) s.aCodec = r.get(s.aCodecId)?.mimeType;
  samples.push(s);
  render(s);
}, 1000);

if (LOG) setInterval(() => {
  const batch = samples.splice(0, samples.length).map((x) => ({ room: ROOM, mode: MODE, ...x }));
  if (batch.length) navigator.sendBeacon('/api/events', batch.map((b) => JSON.stringify(b)).join('\n'));
}, 5000);

function render(s = samples.at(-1)) {
  $('info').textContent = [
    `room=${ROOM} mode=${MODE}`,
    s ? `ice=${s.ice} rtt=${s.rtt ? Math.round(s.rtt * 1000) + 'ms' : '-'} 수신 ${s.vHeight || 0}p ${s.vFps ?? 0}fps 멈춤 ${s.vFreezeCount ?? 0}회 오디오=${s.aCodec || '-'}` : '',
    ...events.slice(-6).map((e) => `${(e.t / 1000).toFixed(1)}s ${e.name}`),
  ].join('\n');
}

start();
