# CLAUDE.md

AI 에이전트(Claude Code 등)가 이 저장소에서 작업할 때 지키는 규칙.

## 먼저 읽기
- `SPEC.md`가 목표·범위·지표의 기준이다. 범위 밖 기능(매칭, 로그인, 결제)을 추가하지 않는다.

## 측정 규칙
- 개선을 넣거나 바꾸면 **반드시 같은 시나리오로 baseline과 tuned를 다시 측정**하고 결과 파일 이름을 커밋 메시지에 적는다.
- 측정 중에는 `public/` 파일을 고치지 않는다. 벤치마크는 실행마다 페이지를 새로 불러오므로 결과가 섞인다.
- 결과를 요약할 때 표준편차보다 작은 차이를 "개선"이라고 쓰지 않는다. 반복 횟수(n)를 같이 적는다.
- 나빠졌거나 차이가 없는 개선은 숨기지 말고 README의 결과 해석에 적은 뒤 되돌릴지 결정한다.
- 수치는 `bench/report.mjs` 출력만 옮긴다. 직접 계산하거나 반올림을 바꾸지 않는다. 그림은 `bench/chart.mjs`로만 만든다(같은 `metrics.mjs` 계산).

## 코드 규칙
- 손상 프록시(`impair.mjs`)를 바꾸면 `/api/proxy-stats`의 실제 손실률이 설정값과 맞는지 확인한다.
- 신호 서버에서 ICE 후보를 거르는 조건을 바꾸면, 미디어가 프록시를 우회하지 않는지 proxy-stats의 패킷 수로 확인한다.
- getStats 필드는 브라우저마다 다르다. 없는 필드는 `undefined`로 두고 0으로 지어내지 않는다.
- 손상 프록시의 실제 손실률은 이항분포로 판단한다. 설정값에서 ±2 표준편차(√(np(1−p))) 밖이면 버그를 의심한다(docs/how-it-works.md 5절).
- `Link`의 계산을 바꾸면 `npm test`(docs/how-it-works.md 4절의 손계산 예제)가 통과하는지 확인한다. 의도해서 값이 바뀌면 예제와 테스트를 같이 고친다.
- 테스트를 새로 쓰면, 고친 버그를 일부러 되살려 테스트가 실패하는지 한 번 확인한다.
- 브라우저·프로토콜 동작에 대한 주장("X는 WebRTC에 안 걸린다" 등)은 공식 문서나 직접 측정으로 확인한 뒤에 README에 쓴다. 확인 못 했으면 "추정"이라고 적는다.

## 확인 명령
```
npm test                           # impair.mjs·bench/metrics.mjs를 바꾸면 반드시
npm start                          # 서버
SCENARIOS=lossy5 node bench/run.mjs 1 8   # 빠른 확인
node bench/run.mjs 3 25 && npm run report  # 본 측정
node bench/chart.mjs                       # README 그림 갱신(결과 파일이 바뀌면)
node bench/from-events.mjs && node bench/report.mjs results/real-<시각>.json  # 휴대폰 수동 측정 변환
LABEL=wifi-lte node bench/real-auto.mjs 3 60  # 휴대폰 자동 측정(PROXY=0 서버 + 터널, 휴대폰은 ?auto=1)
```
