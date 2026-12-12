# 감사 4차 낮음 결함 M1, M2 고침

| 결함 | 고친 곳 | 내용 |
|---|---|---|
| M1 | lib/strokes.js 쪽 지우기 | 옛 세대 선을 한 요청 안에서 500개씩 끝까지 지운다(쪽은 장부 상한 2,000 이라 pageScan 4,000 한 번이면 다 읽힘). more 는 다 못 읽었을 때만 참. 질의는 그대로 같음 조건 하나(색인 시험 통과) |
| M1 | public/lesson.js | 쪽 지우기 응답이 more 면 최대 3번 다시 부른다. 그리는 판서는 지금 세대(epoch)와 같은 선만 거른다. 세대가 바뀌면 다시 그린다 |
| M2 | lib/rooms.js withdrawTeacher | 인증 기록을 먼저 지운다. 실패하면 uid 를 Redis class:authretry 해시에 남기고 동의 기록은 지운다(탈퇴 뜻은 그대로) |
| M2 | lib/purge.js run | 매일 실행 때 class:authretry 의 uid 를 다시 지우고, 성공하면 목록에서 뺀다. 결과에 authRetried |

시험: tests/strokes.test.js 에 옛 선 1,200개 한 번에 지우기, tests/purge.test.js 에 인증 기록 삭제 실패 뒤 다음 실행에서 다시 지우기. 두 시험 모두 고치기 전 코드에서 실패하는 것을 확인했다. 전체 88개 통과, sim30 1,410번 모두 성공.

남은 것: 화면 lesson.js 의 거르기와 다시 부르기는 브라우저로 돌려 보지 못했다(문법 확인만). 커밋하지 않았다.
