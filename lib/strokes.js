'use strict';
// 판서 저장(설계서 7-1). 함께 그리기는 class_lessons/{lid}/strokes, 각자 그리기는 class_lessons/{lid}/mine/{sid}/strokes,
// 교사가 띄운 학생 판서의 공개용 사본은 class_lessons/{lid}/shown. 쓰기는 모두 서버가 검사한 뒤 한다.
//
// 선 수 장부(Redis, 원자 Lua): 함께와 각자 장부를 나눈다(D-01-6).
//   K.strokes(lid,'count') 해시: 'all' = 수업 전체, '<scope>/p<page>' = 쪽 개수, '<scope>/p<page>@e' = 그 쪽 지우기 세대
//   K.strokes(lid,'person') 해시: '<scope>/p<page>#<epoch>|<who>' = 사람이 그 쪽에 쓴 선 수(지워도 돌려주지 않음)
//   scope = 'shared' 또는 학생 sid. 상한: 함께 쪽 2,000, 함께 쪽 사람 300, 각자 쪽 300, 수업 전체 2만.
// 쪽 지우기 세대(epoch) 문서: 함께 class_lessons/{lid}/pages/p<page>, 각자 class_lessons/{lid}/mine/{sid}/pages/p<page>
//   (설계서 6장에 없는 경로 — 줄 G 규칙에 더해야 함. 보고서 P1-D.md)
const express = require('express');
const U = require('./shared/util');
const { K, incrEx } = require('./shared/redis');
const S = require('./shapes');
const { check, fail } = U;

// pageScan: 쪽 하나를 읽을 때 상한(쪽 장부 2,000 + 지우기 전 옛 세대 여유). clearBatch: 한 번 묶어 지우는 수(Firestore 일괄 500 상한)
const LIMIT = { sharedPage: 2000, sharedPerson: 300, minePage: 300, lesson: 20000, batch: 20, show: 300, clearBatch: 500, pageScan: 4000 };
const RATE = { strokePerSec: 3 };
const KEEP_SEC = 35 * 86400;   // 장부는 수업 보관(30일)보다 조금 더 남긴다

const KEEP = `redis.call('EXPIRE', KEYS[1], ${KEEP_SEC}) redis.call('EXPIRE', KEYS[2], ${KEEP_SEC})`;
const LUA = {
    // ARGV = 수업 상한, 쪽 상한, 사람 상한(0 이면 안 봄), who, 그다음 [쪽열쇠, epoch, 개수] 반복. 성공하면 새 전체 수, 수업 -1, 쪽 -2, 사람 -3.
    reserve: `-- cl:sc_reserve
local maxAll, maxPage, maxPerson, who = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4]
local function ep(pk) return tonumber(redis.call('HGET', KEYS[1], pk .. '@e') or '0') end
local function cnt(pk) return tonumber(redis.call('HGET', KEYS[1], pk) or '0') end
local all = tonumber(redis.call('HGET', KEYS[1], 'all') or '0')
local total = 0
for i = 5, #ARGV, 3 do
  local pk, e, n = ARGV[i], tonumber(ARGV[i + 1]), tonumber(ARGV[i + 2])
  if e >= ep(pk) then
    if cnt(pk) + n > maxPage then return -2 end
    if maxPerson > 0 and tonumber(redis.call('HGET', KEYS[2], pk .. '#' .. e .. '|' .. who) or '0') + n > maxPerson then return -3 end
    total = total + n
  end
end
if all + total > maxAll then return -1 end
for i = 5, #ARGV, 3 do
  local pk, e, n = ARGV[i], tonumber(ARGV[i + 1]), tonumber(ARGV[i + 2])
  if e >= ep(pk) then
    redis.call('HINCRBY', KEYS[1], pk, n)
    redis.call('HINCRBY', KEYS[2], pk .. '#' .. e .. '|' .. who, n)
    all = all + n
  end
end
redis.call('HSET', KEYS[1], 'all', tostring(all))
${KEEP}
return all`,
    // 되돌리기(저장 실패, 선 하나 지우기). ARGV = who('' 면 사람 몫은 그대로), [쪽열쇠, epoch, 개수] 반복
    release: `-- cl:sc_release
local who = ARGV[1]
for i = 2, #ARGV, 3 do
  local pk, e, n = ARGV[i], tonumber(ARGV[i + 1]), tonumber(ARGV[i + 2])
  if tonumber(redis.call('HGET', KEYS[1], pk .. '@e') or '0') <= e then
    local cur = tonumber(redis.call('HGET', KEYS[1], pk) or '0')
    local d = math.min(n, cur)
    if d > 0 then
      redis.call('HINCRBY', KEYS[1], pk, -d)
      redis.call('HINCRBY', KEYS[1], 'all', -d)
    end
    if who ~= '' then
      local f = pk .. '#' .. e .. '|' .. who
      local pc = tonumber(redis.call('HGET', KEYS[2], f) or '0')
      if pc > 0 then redis.call('HINCRBY', KEYS[2], f, -math.min(n, pc)) end
    end
  end
end
${KEEP}
return 1`,
    // 쪽 지우기. ARGV = 쪽열쇠, 새 epoch. 옛 세대 개수를 전체에서 빼고 사람 몫도 비운다.
    drop: `-- cl:sc_drop
local pk, e = ARGV[1], tonumber(ARGV[2])
local had = 0
if tonumber(redis.call('HGET', KEYS[1], pk .. '@e') or '0') < e then
  had = tonumber(redis.call('HGET', KEYS[1], pk) or '0')
  redis.call('HSET', KEYS[1], pk, '0')
  redis.call('HSET', KEYS[1], pk .. '@e', tostring(e))
  if had ~= 0 then redis.call('HINCRBY', KEYS[1], 'all', -had) end
end
local prefix = pk .. '#'
for _, f in ipairs(redis.call('HKEYS', KEYS[2])) do
  if string.sub(f, 1, #prefix) == prefix then
    local fe = tonumber(string.match(string.sub(f, #prefix + 1), '^(%d+)|'))
    if fe and fe < e then redis.call('HDEL', KEYS[2], f) end
  end
end
${KEEP}
return had`
};

const ledger = lid => [K.strokes(lid, 'count'), K.strokes(lid, 'person')];
const lpath = lid => `class_lessons/${lid}`;
const coll = (lid, scope) => scope === 'shared' ? `${lpath(lid)}/strokes` : `${lpath(lid)}/mine/${scope}/strokes`;
const pagePath = (lid, scope, page) => scope === 'shared' ? `${lpath(lid)}/pages/p${page}` : `${lpath(lid)}/mine/${scope}/pages/p${page}`;
const pk = (scope, page) => `${scope}/p${page}`;

// 학생 출입증 헤더가 있으면 학생, 없으면 교사로 본다.
const isStudentReq = req => !!(req.get('X-Class-Pass') || req.get('X-Test-Student'));

function createRouter({ fb, redis, auth, lessonGuard, now = Date.now }) {
    if (typeof lessonGuard !== 'function') throw new Error('strokes: lessonGuard(fb, lid, rid, now) 가 필요합니다(lib/lessons.js 의 assertLessonWritable).');
    const router = express.Router();
    router.use(express.json({ limit: '256kb' }));
    const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    const studentMw = auth.student(), teacherMw = auth.teacher();
    // 누가 쓰는지 정하고(학생 또는 교사), 수업과 반이 맞는지 확인한다.
    const actor = (req, res, next) => (isStudentReq(req) ? studentMw : teacherMw)(req, res, next);
    async function loadLesson(req) {
        check(U.LID_RE.test(req.params.lid), 404, 'not_found', '수업이 없습니다.');
        const lesson = await fb.get(lpath(req.params.lid));
        check(lesson, 404, 'not_found', '수업이 없습니다.');
        if (req.student) {
            check(req.student.rid === lesson.rid, 403, 'other_room', '다른 반의 수업입니다.');
        } else {
            const room = await fb.get(`class_rooms/${lesson.rid}`);
            check(room && room.owner === req.teacher?.uid, 403, 'not_owner', '내 반의 수업만 쓸 수 있습니다.');
            await require('./lessons').assertConsent(fb, req.teacher.uid);   // 감사 F6
        }
        // 줄 C: 진행 중(live)이고 닫힘 시각 전인지, 반의 진행 수업(liveLid)이 이 수업인지. 아니면 던진다.
        const guarded = await lessonGuard(fb, req.params.lid, lesson.rid, now());
        return guarded && typeof guarded === 'object' ? guarded : lesson;
    }
    const who = req => req.student ? 'n' + req.student.no : 'T';

    // 이 사람이 이 수업에 지금 쓸 수 있는 scope 인지. 교사: shared 만(각자 쪽은 학생 것). 학생: 수업 mode 가 shared 면 shared, mine 이면 자기 sid.
    function scopeFor(req, lesson, wantMine) {
        if (!req.student) { check(!wantMine, 400, 'bad_scope', '교사는 함께 그리기 쪽에만 씁니다.'); return 'shared'; }
        check(!lesson.locks?.draw, 403, 'draw_locked', '선생님이 판서를 잠갔습니다.');
        const mode = lesson.mode === 'mine' ? 'mine' : 'shared';
        check(wantMine === (mode === 'mine'), 409, 'wrong_mode', mode === 'mine' ? '지금은 각자 그리기 시간입니다.' : '지금은 함께 그리기 시간입니다.');
        return mode === 'mine' ? req.student.sid : 'shared';
    }

    // 저장: body {strokes:[...], mine:bool}
    router.post('/lessons/:lid/strokes', actor, wrap(async (req, res) => {
        const lesson = await loadLesson(req);
        const scope = scopeFor(req, lesson, req.body?.mine === true);
        const list = Array.isArray(req.body?.strokes) ? req.body.strokes : null;
        check(list && list.length >= 1 && list.length <= LIMIT.batch, 400, 'bad_strokes', `선은 한 번에 1~${LIMIT.batch}개입니다.`);
        const w = who(req);
        const rlId = req.student ? req.student.sid : 't' + U.sha256(req.teacher.uid).slice(0, 16);
        let n;
        try { n = await incrEx(redis, K.rl(rlId, 'stroke', Math.floor(now() / 1000)), 2); }
        catch { fail(503, 'redis_down', '잠시 판서를 저장할 수 없습니다(저장소 장애).'); }
        check(n <= RATE.strokePerSec, 429, 'rate_limited', '판서 요청이 너무 잦습니다.');
        let clean;
        try { clean = list.map(S.cleanStroke); } catch (e) { if (e instanceof S.StrokeError) fail(400, e.code, e.message); throw e; }

        const per = {};
        for (const s of clean) { const f = `${pk(scope, s.page)}|${s.epoch}`; per[f] = (per[f] || 0) + 1; }
        const pairs = Object.entries(per).flatMap(([f, c]) => [...f.split('|'), String(c)]);
        const shared = scope === 'shared';
        const args = [LIMIT.lesson, shared ? LIMIT.sharedPage : LIMIT.minePage, shared && req.student ? LIMIT.sharedPerson : 0, w, ...pairs].map(String);
        const r = Number(await redis.eval(LUA.reserve, ledger(req.params.lid), args));
        if (r === -3) fail(409, 'stroke_limit_person', `한 사람이 한 쪽에 ${LIMIT.sharedPerson}선까지 쓸 수 있습니다.`);
        if (r === -2) fail(409, 'stroke_limit_page', shared ? `이 쪽에 선이 ${LIMIT.sharedPage}개를 넘었습니다. 선생님이 쪽을 지워야 합니다.` : `내 쪽에는 ${LIMIT.minePage}선까지 쓸 수 있습니다. 쪽을 지우고 다시 그려요.`);
        if (r < 0) fail(409, 'stroke_limit_lesson', `이 수업의 판서가 ${LIMIT.lesson}선을 넘었습니다.`);
        const release = () => redis.eval(LUA.release, ledger(req.params.lid), [w, ...pairs].map(String)).catch(e => console.warn('[class] 판서 예약 되돌리기 실패:', e.message));

        let out, t;
        try {
            const pages = [...new Set(clean.map(s => s.page))];
            out = await fb.runTransaction(async tx => {
                const cur = await tx.get(lpath(req.params.lid));
                check(cur && cur.status === 'live', 409, 'lesson_closed', '진행 중인 수업이 아닙니다.');
                check(!(cur.closeAt && now() >= cur.closeAt), 409, 'lesson_closed', '수업이 닫혔습니다.');
                if (req.student) {
                    check(!cur.locks?.draw, 403, 'draw_locked', '선생님이 판서를 잠갔습니다.');
                    check((cur.mode === 'mine' ? req.student.sid : 'shared') === scope, 409, 'wrong_mode', '판서 방식이 바뀌었습니다.');
                }
                const epochs = {};
                for (const p of pages) epochs[p] = (await tx.get(pagePath(req.params.lid, scope, p)))?.epoch || 0;
                for (const s of clean) check(s.epoch === epochs[s.page], 409, 'stale_epoch', '이 쪽은 이미 지워졌습니다.', { page: s.page, epoch: epochs[s.page] });
                t = now();
                if (!shared) tx.set(`${lpath(req.params.lid)}/mine/${scope}`, { no: req.student ? req.student.no : 0, at: t });   // 정리 작업이 sid 를 찾는 부모 문서(P1-G)
                return clean.map(s => {
                    const id = U.newId('k');
                    tx.set(`${coll(req.params.lid, scope)}/${id}`, { ...s, by: w, at: t });   // 익명: 번호만, 별명 없음
                    return { id, page: s.page };
                });
            });
        } catch (e) { await release(); throw e; }
        res.status(201).json({ scope: shared ? 'shared' : 'mine', strokes: out, at: t });
    }));

    // 선 하나 지우기. ?mine=1 이면 각자 쪽(학생 자기 것). 교사는 함께 쪽의 아무 선이나, ?sid= 로 학생 각자 쪽 선도 지울 수 있다.
    router.delete('/lessons/:lid/strokes/:id', actor, wrap(async (req, res) => {
        const lesson = await loadLesson(req);
        check(U.ID_RE.test(req.params.id), 404, 'not_found', '선이 없습니다.');
        let scope = 'shared';
        if (req.student) scope = scopeFor(req, lesson, req.query.mine === '1');
        else if (req.query.sid) { check(U.SID_RE.test(req.query.sid), 400, 'bad_sid', '학생 기록 값이 올바르지 않습니다.'); scope = req.query.sid; }
        const w = who(req);
        const s = await fb.runTransaction(async tx => {
            const d = await tx.get(`${coll(req.params.lid, scope)}/${req.params.id}`);
            check(d, 404, 'not_found', '선이 없습니다.');
            check(!req.student || d.by === w, 403, 'not_owner', '내 선만 지울 수 있습니다.');
            tx.delete(`${coll(req.params.lid, scope)}/${req.params.id}`);
            return d;
        });
        await redis.eval(LUA.release, ledger(req.params.lid), ['', pk(scope, s.page), String(s.epoch || 0), '1']);
        res.json({ ok: true });
    }));

    // 쪽 지우기: 교사는 함께 쪽(또는 body.sid 학생 쪽), 학생은 자기 각자 쪽만. 새 epoch 를 적고 옛 선을 500개씩 끝까지 지운다.
    router.post('/lessons/:lid/pages/:page/clear', actor, wrap(async (req, res) => {
        const lesson = await loadLesson(req);
        const page = Number(req.params.page);
        check(Number.isInteger(page) && page >= 1 && page <= S.LIMIT.pageMax, 400, 'bad_page', '쪽이 올바르지 않습니다.');
        let scope;
        if (req.student) scope = scopeFor(req, lesson, true);
        else if (req.body?.sid) { check(U.SID_RE.test(req.body.sid), 400, 'bad_sid', '학생 기록 값이 올바르지 않습니다.'); scope = req.body.sid; }
        else scope = 'shared';
        const epoch = await fb.runTransaction(async tx => {
            const p = await tx.get(pagePath(req.params.lid, scope, page));
            const e = (p?.epoch || 0) + 1;
            tx.set(pagePath(req.params.lid, scope, page), { epoch: e, at: now() });
            return e;
        });
        await redis.eval(LUA.drop, ledger(req.params.lid), [pk(scope, page), String(epoch)]);
        // 복합 색인이 필요 없게 같음 조건 하나(page)로만 묻고 epoch 는 코드에서 거른다(감사 3차 D1). 한 쪽 선은 장부 상한(2,000)을 넘지 않는다
        // 옛 세대 선은 이 요청 안에서 500개씩 끝까지 지운다(감사 4차 M1: 500개만 지우고 나머지를 남기면 구독할 때마다 다시 내려받음).
        // 한 쪽은 장부 상한(2,000)을 넘지 않으므로 pageScan(4,000) 한 번이면 다 읽힌다. 다 못 읽었을 때만 more 로 알린다.
        const scanned = await fb.query(coll(req.params.lid, scope), { where: [['page', '==', page]], limit: LIMIT.pageScan });
        const old = scanned.filter(d => (d.data?.epoch || 0) < epoch);
        for (let i = 0; i < old.length; i += LIMIT.clearBatch) await fb.batch(old.slice(i, i + LIMIT.clearBatch).map(d => ({ op: 'delete', path: `${coll(req.params.lid, scope)}/${d.id}` })));
        res.json({ page, epoch, removed: old.length, more: scanned.length === LIMIT.pageScan });
    }));

    // 띄우기(교사): 학생 sid 의 그 쪽 지금 세대 선을 shown 에 사본으로(300개까지). 먼저 옛 사본을 지운다. body {sid, page}
    // 수업 문서의 shownSid 표시는 줄 C(lessons 상태 바꾸기)가 맡는다. 여기서는 사본만 만든다.
    router.post('/lessons/:lid/show', auth.teacher(), wrap(async (req, res) => {
        await loadLesson(req);
        const sid = req.body?.sid, page = Number(req.body?.page);
        check(U.SID_RE.test(String(sid || '')), 400, 'bad_sid', '학생 기록 값이 올바르지 않습니다.');
        check(Number.isInteger(page) && page >= 1 && page <= S.LIMIT.pageMax, 400, 'bad_page', '쪽이 올바르지 않습니다.');
        const epoch = (await fb.get(pagePath(req.params.lid, sid, page)))?.epoch || 0;
        // 같음 조건 하나(page)로만 묻고 epoch 거르기와 at 정렬은 코드에서(감사 3차 D1). 각자 쪽 선은 장부 상한(300)을 넘지 않는다
        const src = (await fb.query(coll(req.params.lid, sid), { where: [['page', '==', page]], limit: LIMIT.pageScan }))
            .filter(d => (d.data?.epoch || 0) === epoch)
            .sort((a, b) => (a.data?.at || 0) - (b.data?.at || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .slice(0, LIMIT.show + 1);
        const truncated = src.length > LIMIT.show;
        const old = await fb.list(`${lpath(req.params.lid)}/shown`, { pageSize: 500 });
        const ops = old.docs.map(d => ({ op: 'delete', path: `${lpath(req.params.lid)}/shown/${d.id}` }));
        const t = now();
        for (const d of src.slice(0, LIMIT.show)) ops.push({ op: 'set', path: `${lpath(req.params.lid)}/shown/${d.id}`, data: { ...d.data, from: sid, shownAt: t } });
        for (let i = 0; i < ops.length; i += 500) await fb.batch(ops.slice(i, i + 500));
        res.json({ sid, page, count: Math.min(src.length, LIMIT.show), truncated });
    }));
    // 띄우기 내리기(교사)
    router.delete('/lessons/:lid/show', auth.teacher(), wrap(async (req, res) => {
        await loadLesson(req);
        const old = await fb.list(`${lpath(req.params.lid)}/shown`, { pageSize: 500 });
        if (old.docs.length) await fb.batch(old.docs.map(d => ({ op: 'delete', path: `${lpath(req.params.lid)}/shown/${d.id}` })));
        res.json({ ok: true, removed: old.docs.length });
    }));

    // ClassError 만 여기서 답하고, 그 밖의 오류는 server.js 의 공통 처리기로 넘긴다(감사 F11: 남의 오류를 '판서' 문구로 바꾸지 않게)
    router.use((err, req, res, next) => {
        if (err instanceof U.ClassError) return res.status(err.status).json({ error: err.code, message: err.message, ...(err.extra || {}) });
        next(err);
    });
    return router;
}

module.exports = { createRouter, LIMIT, LUA, coll, pagePath };
