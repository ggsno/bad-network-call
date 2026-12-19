# bad-network-call

[![test](https://github.com/ggsno/bad-network-call/actions/workflows/test.yml/badge.svg)](https://github.com/ggsno/bad-network-call/actions/workflows/test.yml)

나쁜 네트워크(패킷 손실, 지연, 좁은 대역폭)를 **반복 가능하게 재현**해서, 1:1 WebRTC 영상통화의 품질 개선이 정말 효과가 있는지 **숫자로 확인**하는 실험 환경.

![결과 요약](docs/results-chart.svg)

## 무엇을 알아냈나
1. **오디오 RED(중복 전송)는 남겼다.** 손실 5%에서 오디오 은닉 비율(손실을 메우려 지어낸 소리)이 4.33 ±0.55% → 0.21 ±0.11%로 줄었다.
2. **함께 넣은 오디오 우선순위 high는 뺐다.** 좁은 대역폭에서 소리는 지켜 주지 못하고 RTT만 258 ±6 → 313 ±4ms로 늘렸다.
3. **처음 추정은 틀렸다.** "RED 중복 전송이 큐를 채워 지연이 늘었다"고 생각했지만, 설정을 하나씩 켜는 모드로 나눠 재 보니 RED만으로는 RTT가 늘지 않았다.
4. **영상 설정은 벤치마크에서 효과가 없었지만, 실제 망에서는 차이가 보였다.** 휴대폰(LTE) ↔ 노트북(와이파이) 실측에서 tuned는 영상 비트레이트가 800kbps 상한에 묶였고, fps·해상도는 그대로인 채 지터버퍼 지연이 107 ±17 → 38 ±4ms로 줄었다(n 6). RED와 영상 설정 중 무엇 덕분인지는 아직 나누지 않았다. 그래서 영상 설정을 빼지 않고 `video` 모드로 실기기에서 다시 잰다.

1~3은 헤드리스 Chrome 두 개와 손상 프록시, 4는 실제 휴대폰과 LTE로 잰 값이다(n 6, 평균 ±표준편차). 전체 표와 해석은 [docs/results.md](docs/results.md)에 있다.

## 왜 만들었나
불안정한 모바일 네트워크의 통화 품질 문제는 개발자 와이파이에서 재현되지 않는다. Chrome 개발자 도구도 124부터 WebRTC에 쓰로틀링을 걸 수 있지만, 직접 재 보니 한계가 있었다([비교](docs/results.md#개발자-도구-쓰로틀링과-비교-2026-12-16-resultscdp-1797401384301md)).
- 지터를 설정할 수 없다.
- 손실만 걸면 에러 없이 무시된다.
- 지연 200ms를 걸었는데 RTT가 802ms로 나왔다.
- Chrome 밖(앱 통화)에서는 쓸 수 없다.

그래서 조건을 그대로 반복하고, 실제로 버린 패킷 수까지 셀 수 있는 손상 프록시를 직접 만들었다.

## 구조

```
신호 경로    브라우저 A ──WebSocket──▶ server.mjs ──WebSocket──▶ 브라우저 B    SDP, ICE 후보(포트를 바꿔서 넘김)
미디어 경로  브라우저 A ────UDP────▶ impair.mjs ────UDP────▶ 브라우저 B         손실 · 지연 · 지터 · 대역폭(drop-tail 큐)
```

- **사용자 공간 UDP 프록시:** 커널 netem을 못 쓰는 환경(컨테이너, macOS)에서도 돌아가도록 Node `dgram`으로 만들었다.
- **후보 포트 바꿔치기:** 신호 서버가 ICE 후보의 포트를 프록시 포트로 바꿔 넘긴다. 두 브라우저는 서로에게 보낸다고 믿지만 실제로는 프록시를 지난다.
- **대칭 응답:** ICE는 응답이 요청을 보낸 그 주소에서 와야 연결을 인정한다. 그래서 프록시는 "A인 척", "B인 척"하는 소켓 두 개로 방향을 맞춘다.
- **우회 방지:** host 후보 하나만 남기고, 측정마다 `/api/proxy-stats` 패킷 수로 미디어가 프록시를 지났는지 확인한다.

왜 이렇게 생겼는지(NAT·STUN, 큐 계산 예제)는 [docs/how-it-works.md](docs/how-it-works.md)에 정리했다.

## 일하는 방식
코드는 Claude Code와 함께 썼다. 나는 무엇을 잴지 정하고 결과가 맞는지 확인하는 데 시간을 썼다.
- **에이전트 규칙을 저장소에 둔다([CLAUDE.md](CLAUDE.md)).** 개선을 바꾸면 같은 시나리오로 baseline과 다시 잰다. 표준편차보다 작은 차이는 개선이라 쓰지 않는다. 수치는 `report.mjs` 출력만 옮긴다.
- **주장은 측정으로 확인한다.** 처음에 README에 "개발자 도구 쓰로틀링은 WebRTC에 안 걸린다"고 썼는데, CDP로 직접 재 보고 고쳤다(`bench/cdp-check.mjs`).
- **프록시 자체를 검증한다.** 실제 손실률이 설정과 맞는지 이항분포로 확인했다(5% 설정 → 4.60~5.44%, |z| < 1.5). 큐·지연 계산은 손으로 먼저 풀고([how-it-works.md](docs/how-it-works.md) 4절), 그 값을 단위 테스트의 기대값으로 썼다(`npm test`, 14개). 테스트 코드는 Claude Code가 썼고, 일부러 버그 3개를 넣어 테스트가 실패하는지 확인했다.
- **측정 중 버그도 숫자로 잡았다.** 휴대폰 자동재생 차단(소리 재생 0이 은닉 0%로 계산될 뻔함), macOS 카메라 0바이트, 상대가 나간 뒤 구간 섞임. 세 가지 모두 고치고 회귀 테스트를 넣었다.

## 실행

```bash
npm install
npm test                                   # 단위 테스트(Link 계산, 지표 계산)
npm start                                  # http://localhost:8080
node bench/run.mjs 3 25 && npm run report  # 시나리오 4 × 모드 2 × 3회, 약 13분
node bench/chart.mjs                       # 위 그림 다시 그리기
```

- 브라우저로 직접 보기: 탭 두 개에서 `http://localhost:8080/?room=test&mode=tuned`
- 모드: `baseline`, `tuned`(RED + 영상 설정 + ICE restart), 원인 분리용 `red`·`video`·`prio`·`redvideo`. 예: `SCENARIOS=congested MODES=baseline,prio node bench/run.mjs 3 25`
- 시나리오: clean / mobile3g / lossy5 / congested. 통화 중 전환: `curl 'localhost:8080/api/scenario?name=lossy5'`
- 휴대폰·실제 LTE에서 재기: 휴대폰은 `?auto=1` 주소만 열어 두고 `node bench/real-auto.mjs 3 60` ([docs/real-device.md](docs/real-device.md))

## 한계와 다음 단계
- 실기기 측정은 한 장소, 좋은 LTE에서 한 번(3회 반복)뿐이다. 신호가 약한 곳과 통화 중 네트워크 전환(ICE restart 검증)은 아직 재지 않았다([docs/real-device.md](docs/real-device.md)).
- 반복 3회는 적다. 멈춤처럼 드문 지표는 판단하기 어렵다.
- 프록시는 ms 정밀도이고 순서 바꿈을 재현하지 않는다. 설정값은 양방향이 같다.
- 다음: 실기기에서 `video`·`red` 모드로 지터버퍼 감소의 원인 나누기, 손실이 클 때만 RED를 켜는 조건부 RED.

목표·지표·가설은 [SPEC.md](SPEC.md)에 있다.
