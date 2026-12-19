# SPEC — 나쁜 네트워크에서도 버티는 1:1 영상통화

## 문제
글로벌 1:1 영상통화 서비스의 사용자 상당수는 느리거나 불안정한 모바일 네트워크에서 통화한다.
이런 환경의 품질 문제(영상 멈춤, 소리 끊김, 연결 실패)는 개발자의 와이파이에서는 재현되지 않는다.
Chrome 개발자 도구의 네트워크 쓰로틀링은 124부터 WebRTC에도 지연·대역폭·패킷 손실을 걸 수 있지만, 지터·방향별 조건이 없고 Chrome 밖(앱 통화)에는 쓸 수 없다(docs/results.md의 "개발자 도구 쓰로틀링과 비교").

## 목표
1. 나쁜 네트워크 조건을 **반복 가능하게** 재현한다.
2. 조건별 통화 품질을 **숫자로** 측정한다.
3. 개선을 적용하고 **같은 조건에서 전후를 비교**한다. 효과가 없거나 나빠진 개선은 되돌린다.

## 범위 밖
- 매칭, 로그인, 결제, 모더레이션 (품질 측정에 필요 없음)
- SFU·다자간 통화 (1:1 P2P만)
- 공개 서비스로 열기 (모르는 사람끼리 연결하려면 신고·차단·모더레이션이 먼저 필요)

## 구성
- `server.mjs` — 정적 파일, WebSocket 신호, 지표 수집(`/api/events`), 시나리오 전환(`/api/scenario`)
- `impair.mjs` — 사용자 공간 UDP 손상 프록시. 손실·지연·지터·대역폭(drop-tail 큐). 큐 상태는 방향별, 설정값은 양방향 같음
  - 신호 서버가 ICE 후보의 포트를 프록시 포트로 바꿔 상대에게 넘겨서, 모든 미디어가 프록시를 지나게 한다
  - 방마다 "A인 척", "B인 척"하는 소켓 두 개. ICE의 대칭 응답 규칙 때문에 A에게는 A가 B라고 믿는 소켓에서 보낸다
  - UDP·IPv4·host 후보 하나만 쓰고 나머지는 버린다(우회 방지). SDP 안의 후보도 지운다
  - `Link`는 시간·난수·타이머를 주입받을 수 있다(단위 테스트용, 기본값은 실제 함수)
- `public/client.js` — 통화 화면. `baseline`(브라우저 기본값) / `tuned`(RED + 영상 설정 + ICE restart) / `red`(오디오 RED만) / `video`(영상 설정만) / `prio`(오디오 우선순위만) / `redvideo`(RED + 영상 설정) 모드. 1초마다 `getStats()` 수집
- `bench/run.mjs` — 헤드리스 Chrome 두 개(가짜 카메라·마이크)로 시나리오 × 모드 × 반복 실행
- `bench/report.mjs` — 수신 측 지표 표(평균 ±표준편차). 계산은 `bench/metrics.mjs`
- `bench/chart.mjs` — README 결과 그림(`docs/results-chart.svg`). report와 같은 계산을 쓴다
- `bench/from-events.mjs` — 휴대폰에서 `?log=1`로 모은 기록을 report 입력 형식으로 바꾼다(docs/real-device.md)
- `bench/real-auto.mjs` — 휴대폰 자동 측정. 휴대폰은 `?auto=1`만 열어 두고, 스크립트가 회차(`/api/auto`)를 진행한 뒤 변환·report까지 돌린다
- `bench/cdp-check.mjs` — 프록시 없이 개발자 도구와 같은 CDP 쓰로틀링을 걸어, WebRTC에 어디까지 적용되는지 확인(`PROXY=0` 서버 필요)
- `test/` — `Link` 계산(손계산 예제)과 지표 계산(재생 0, peer-left, ICE 끊김) 단위 테스트. `npm test`, GitHub Actions에서도 실행
- `docs/results.md` — 전체 결과 표와 해석, `docs/real-device.md` — 휴대폰·실제 네트워크 측정 방법
- `docs/how-it-works.md` — 신호·미디어 경로, NAT·STUN, 포트 바꿔치기, `Link` 손계산 예제, 손실률 검증 방법

## 시나리오 (`impair.mjs`의 SCENARIOS, 양방향 동일)
| 이름 | 손실 | 지연 | 지터 | 대역폭 | 큐 |
|---|---|---|---|---|---|
| clean | 0% | 20ms | 0 | 무제한 | - |
| mobile3g | 1% | 150ms | ±30ms | 700kbps | 400ms |
| lossy5 | 5% | 100ms | ±10ms | 무제한 | - |
| congested | 0% | 100ms | ±10ms | 400kbps | 300ms |

## 지표 (수신 측, 워밍업 5초 제외)
- 영상: 수신 fps, 멈춤 횟수/분(`freezeCount`), 멈춤 시간 비율(`totalFreezesDuration`), 수신 해상도, 손실률, 지터버퍼 지연
- 오디오: 은닉 샘플 비율(`concealedSamples / totalSamplesReceived`) — 손실을 메우려고 지어낸 소리의 비율
- 연결: 연결 수립 시간, RTT, ICE restart 횟수. 실기기에서는 후보 유형(host/srflx/relay), ICE 끊김 횟수·복구 시간
- 송신 측 품질 제한 사유(`qualityLimitationReason`: cpu / bandwidth / none)

## 개선(tuned) 가설과 판정
| 개선 | 가설 | 확인할 지표 | 판정 (docs/results.md) |
|---|---|---|---|
| 오디오 RED(중복 전송) | 패킷을 잃어도 다음 패킷의 중복분으로 복원해 소리 끊김이 준다 | 오디오 은닉 % | **유지.** lossy5 4.33 ±0.55 → 0.21 ±0.11% (n 6) |
| ~~오디오 우선순위 high~~ (tuned에서 제거, `prio` 모드로만 남김) | 대역폭이 모자랄 때 오디오를 먼저 지킨다 | congested·mobile3g의 오디오 은닉 % | **제거.** congested RTT 258 ±6 → 313 ±4ms, 오디오 이득 없음 |
| 영상 `maintain-framerate` + `contentHint=motion` | 멈추느니 해상도를 낮춘다 | 멈춤/분, 수신 fps, 해상도 | 벤치마크에서는 차이 없음. 실기기에서 원인 분리 예정 |
| 영상 maxBitrate 800kbps | 버스트로 큐가 넘치는 것을 막는다 | congested의 손실·멈춤 | 벤치마크에서는 차이 없음. 실기기 tuned에서 지터버퍼 107 → 38ms(원인 분리 전) |
| ICE restart(끊김 2초 뒤) | 네트워크 전환 뒤 통화를 살린다 | 이 벤치마크에서는 측정 안 함 | 미검증 → 실기기 테스트 필요 |

## 알려진 한계
- 한 대의 2코어 컨테이너에서 브라우저 두 개를 돌린다. CPU가 결과에 끼어들 수 있어 `qualityLimitationReason`을 같이 기록한다.
- Chrome 가짜 카메라 영상은 움직임이 단순해 실제 얼굴 영상보다 비트레이트가 낮다.
- 프록시는 Node `setTimeout` 기반이라 ms 단위 정밀도. netem과 똑같지 않다. 순서 바꿈은 재현하지 않는다(앞 패킷보다 먼저 내보내지 않음).
- 손실·지연을 방향별로 다르게 걸 수 없다. 두 방향 `Link`가 같은 설정 getter를 받는다.
- 따라서 결과는 "방향"을 보는 용도다. 실제 휴대폰·LTE에서 다시 확인해야 한다.
