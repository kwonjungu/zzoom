# P1 감사 5차

- 대상: feat/phase1 b386a79(fix(phase1): 감사 4차 M1, M2). 48682c3 뒤로 caf7bb9(rules/publish.js), b386a79 두 커밋.
- 돌린 것: `node --test tests/*.test.js` 88개 모두 통과. `node rules/merge.js` 쭘 부분 보존 같음(1,480자), 합본 6,863자. `node scripts/sim30.js` 서버 호출 1,410번 모두 성공, 429 와 그 밖 0. rules/check.js, rules/publish.js 는 돌리지 않았다.

## 판정: PASS

중간 이상 결함은 찾지 못했다. M1, M2 는 고쳐졌다. 새로 찾은 것은 낮음 두 가지와, 예전부터 있던 낮음 하나의 남은 부분이다.

## M1, M2 다시 확인

| 결함 | 판정 | 근거 |
|---|---|---|
| M1 쪽 지우기가 옛 선을 500개만 지움 | 고쳐짐 | lib/strokes.js:226-230. 같음 조건 하나(page)로 4,000개까지 읽고 epoch 가 지금보다 작은 선을 500개씩 끝까지 지운다. 질의 모양은 그대로라 복합 색인이 필요 없다. gcp.js:121 의 batch 500 상한과 clearBatch 500 이 맞는다. more 는 4,000개를 다 채워 읽었을 때만 참이고, 화면(public/lesson.js:85-92)이 그때만 세 번까지 다시 부른다. tests/strokes.test.js:182 의 1,200개 시험 통과. 화면의 epoch 거르기(lesson.js:102)는 draw.js:82 가 이미 같은 거르기를 하므로 겹치지만 해는 없다 |
| M2 인증 기록 삭제 실패 뒤 다시 시도할 길이 없음 | 고쳐짐 | lib/rooms.js:79-86 인증 기록을 먼저 지우고, 실패하면 Redis `class:authretry` 해시에 uid 를 남긴 뒤 동의 기록을 지운다. lib/purge.js:185-192 매일 실행이 그 uid 를 다시 지우고 성공하면 목록에서 뺀다. gcp.js:199-203 은 없는 사용자를 성공으로 보므로 이미 지워진 uid 가 목록에 영영 남지 않는다. 키는 class: 접두사. tests/purge.test.js:153 통과. 다만 아래 N1 의 빈틈이 새로 생겼다 |

## 새로 찾은 것

### N1 (낮음, 계정) 다시 시도 목록에 남은 교사가 그 사이 다시 동의하면 다음 정리에서 인증 기록이 지워진다

- 위치: lib/purge.js:188-191, lib/rooms.js:162-170(/teacher/consent), lib/rooms.js:156-160(/teacher/session)
- 장면: 교사 탈퇴(또는 1년 미사용 정리) 때 인증 기록 삭제가 일시 장애로 실패해 uid 가 `class:authretry` 에 남는다. 인증 기록이 살아 있으므로 그 교사가 같은 구글 계정으로 다시 로그인하면 같은 uid 를 받고, 다시 동의하고 반을 만든다. 다음 매일 정리가 목록의 uid 를 보고 인증 기록을 지운다. 교사가 다음에 로그인하면 Firebase 가 새 uid 를 만들어 동의를 다시 받고, 전날 만든 반은 옛 uid 주인이라 보이지 않는다(학년 끝 정리 때까지 붕 뜬다). 인증 삭제 실패와 하루 안의 재가입이 겹쳐야 해서 드물다.
- 고칠 방법: 다시 시도 고리에서 `class_teachers/{uid}` 문서가 있으면 지우지 말고 목록에서만 뺀다. 또는 /teacher/consent 에서 `redis.hdel(AUTH_RETRY_KEY, uid)` 를 부른다. 앞쪽이 한 곳만 고치면 된다. 시험은 실패 뒤 동의, 정리 실행, 인증 기록이 남는지 보는 것으로 더한다.

### N2 (낮음, 비용) 쪽 지우기가 지울 선을 내용까지 통째로 읽는다

- 위치: lib/strokes.js:226, lib/shared/gcp.js:125-137
- 장면: 함께 쪽에 선이 2,000개 가까이 있으면 지우기 한 번이 점 배열까지 든 문서 2,000개를 읽는다(문서마다 수 KB 면 수 MB). Firestore 읽기 비용은 같지만 함수 메모리와 시간이 늘고, 전송이 느린 날 한 번의 runQuery 가 호출 시간 상한에 가까워질 수 있다. 실패하면 세대와 장부는 이미 올라간 뒤라 500 이 나고 옛 선은 남는다(다음 지우기나 30일 정리가 치운다). 기능이 멈추지는 않는다.
- 고칠 방법: query 에 `select` 선택 항목을 더해 `epoch` 와 문서 이름만 받는다(structuredQuery.select.fields = [{fieldPath:'epoch'}]). 가짜 저장소는 무시해도 되게 선택 항목으로 둔다.

### 기존 L(감사 1차 F8 의 남은 부분) 각자 쪽 세대를 화면이 모른다

- 위치: public/lesson.js:39, 51, 116-120, 132, public/draw.js:82
- 장면: 규칙은 학생 본인에게 `mine/{sid}/pages` 읽기를 허락하지만(rules/firestore.class.rules:96) 화면은 함께 쪽 세대만 구독한다. 학생이 각자 쪽을 지운 뒤 새로 고치거나 다른 쪽에 갔다 돌아오면 epoch 가 0 이 되어 지운 뒤 새로 그린 자기 선이 화면에 하나도 안 보이고, 첫 선은 stale_epoch 로 거절된 뒤에야 맞춰진다(그 첫 선은 다시 보내지 않는다). 교사가 함께 쪽을 지운 뒤 각자 그리기로 바뀌면 함께 쪽 세대가 그대로 넘어가 같은 일이 생긴다. 이번 변경이 만든 것이 아니라 draw.js 의 거르기 때문에 전부터 있던 일이다.
- 고칠 방법: mine 일 때도 `class_lessons/${lid}/mine/${sid}/pages/p${page}` 를 watchDoc 하고, 모드가 바뀔 때 epoch 를 0 으로 되돌린 뒤 그 구독으로 맞춘다. stale_epoch 를 받으면 render() 도 부른다.

## 그 밖에 본 것(문제 없음)

- rules/publish.js: 운영 규칙이 AIroom 원본과 다르면 멈추고, release 는 cloud.firestore/zzoom 하나만 바꾸며 되돌리기 판을 출력한다. 토큰을 출력하지 않는다. kwon DB 와 Storage 는 건드리지 않는다. 경로가 이 PC 에 묶여 있지만 수동 도구라 괜찮다.
- 운영에서만 나는 문제: 새 질의는 같음 조건 하나라 색인이 필요 없다. 쪽 지우기 묶음은 500개 이하, 트랜잭션은 세대 문서 하나를 읽고 쓴다(읽기 먼저). Upstash hgetall 은 빈 해시에서 null 을 줄 수 있어 `|| {}` 로 받는다. 새 Lua 인자 없음. 요청 몸은 바뀐 곳이 없다.
- 교사 인증과 주인 확인, 학생 출입증 ver, sid, 막힘, 다른 반이나 수업 쓰기, 닫기와 3시간 자동 닫기, 원래 코드를 저장하거나 남기지 않는 것, class_ 와 class: 만 쓰는 것은 이번 변경이 건드리지 않았고 4차 판정 그대로다. 로그에는 uid 를 남기지 않고 오류 코드만 남긴다(rooms.js:83, purge.js:191).
- 작은 정리 거리: `class:authretry` 는 lib/shared/redis.js 의 K 에 넣으면 "키 이름은 K 에서만 만든다" 는 약속에 맞는다.
