'use strict';
// 줄 D: 판서 저장, 도형 검사, 장부 분리, 띄우기 사본
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createFakeFb } = require('./fakes/fake-fb');
const { createFakeRedis } = require('./fakes/fake-redis');
const { createFakeAuth } = require('./fakes/fake-auth');
const S = require('../lib/shapes');
const strokes = require('../lib/strokes');

const RID = 'rabc123def456', LID = 'labc123def456', LID2 = 'lzzz999yyy888';
const SID3 = 's333333333333', SID5 = 's555555555555';

async function setup({ mode = 'shared', locks = {}, guard } = {}) {
    let t = 1_800_000_000_000;
    const now = () => t;
    const fb = createFakeFb({ now }), redis = createFakeRedis();
    fb.docs.set(`class_rooms/${RID}`, { name: '3반', owner: 'u1', seats: 30 });
    fb.docs.set('class_teachers/u1', { name: '선생님', consentVer: require('../lib/rooms').CONSENT_VER });   // 교사 쓰기는 동의 필요(감사 F6)
    fb.docs.set(`class_lessons/${LID}`, { rid: RID, status: 'live', mode, locks, openedAt: t, closeAt: t + 3 * 3600000 });
    fb.docs.set(`class_lessons/${LID2}`, { rid: 'rother0000000', status: 'live', mode: 'shared', locks: {}, openedAt: t, closeAt: t + 3 * 3600000 });
    const lessonGuard = guard || (async (f, lid) => {
        const l = await f.get(`class_lessons/${lid}`);
        if (!l || l.status !== 'live') { const e = new (require('../lib/shared/util').ClassError)(409, 'lesson_closed', '닫힘'); throw e; }
        return l;
    });
    const app = express();
    app.use('/api', strokes.createRouter({ fb, redis, auth: createFakeAuth({ fb }), lessonGuard, now }));
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}/api`;
    const call = async (method, path, { body, teacher, student } = {}) => {
        const h = { 'Content-Type': 'application/json' };
        if (teacher) h['X-Test-Teacher'] = teacher;
        if (student) h['X-Test-Student'] = student;
        const r = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json() };
    };
    return { fb, redis, call, close: () => srv.close(), tick: ms => { t += ms; } };
}
const pen = (page = 1, epoch = 0) => ({ page, epoch, tool: 'pen', color: '#1d1d1f', w: 0.004, pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5] });
const shape = (kind, extra = {}) => ({ page: 1, epoch: 0, tool: 'shape', color: '#2F6FEB', w: 0.004, kind, x1: 0.2, y1: 0.2, x2: 0.6, y2: 0.5, ...extra });
const ST3 = `${RID}:3:${SID3}:1`, ST5 = `${RID}:5:${SID5}:1`;

test('도형 검사: 6종 통과, 잘못된 값 거절', () => {
    for (const k of S.KINDS) assert.ok(S.cleanStroke(shape(k, k === 'poly' ? { n: 6 } : {})));
    const bad = [
        shape('star'), shape('rect', { x2: 1.2 }), shape('poly'), shape('poly', { n: 9 }), shape('tri', { n: 5 }),
        shape('line', { fill: true }), shape('rect', { color: '#123456' }), shape('rect', { x1: 0.6, y1: 0.5 }),
        { ...pen(), pts: [0.1, 0.1] }, { ...pen(), pts: [0.1, 0.1, 2, 0.2, 0.2, 0.5] }, { ...pen(), tool: 'laser' }, { ...pen(), page: 0 },
        { ...shape('rect'), pts: [0, 0, 0, 1, 1, 1] }, { ...pen(), kind: 'rect' }
    ];
    for (const b of bad) assert.throws(() => S.cleanStroke(b), S.StrokeError, JSON.stringify(b));
    // 형광펜은 형광펜 색만
    assert.throws(() => S.cleanStroke({ ...pen(), tool: 'hl' }), S.StrokeError);
    assert.ok(S.cleanStroke({ ...pen(), tool: 'hl', color: '#ffe14d' }));
});

test('도형 계산: 정다각형 꼭짓점 수, 정사각형 정형, 모눈 맞춤, 넓이', () => {
    assert.strictEqual(S.shapePoints(S.cleanStroke(shape('poly', { n: 7 }))).length, 7);
    assert.strictEqual(S.shapePoints(S.cleanStroke(shape('tri'))).length, 3);
    const [x1, y1, x2, y2] = S.constrain('rect', 0.1, 0.1, 0.4, 0.2, 1);
    assert.ok(Math.abs(Math.abs(x2 - x1) - Math.abs(y2 - y1)) < 1e-9);
    const [, , lx, ly] = S.constrain('line', 0, 0, 1, 0.05, 1);
    assert.ok(Math.abs(ly) < 1e-9 && lx > 0.99);   // 15도 단위라 거의 수평은 수평
    assert.deepStrictEqual(S.snap(0.123, 0.876, 10, 1), [0.1, 0.9]);
    const sq = S.cleanStroke(shape('rect', { x1: 0, y1: 0, x2: 0.5, y2: 0.5 }));
    assert.ok(Math.abs(S.shapeArea(sq) - 0.25) < 1e-9);
});

test('함께 그리기: 교사와 학생 저장, 익명 by, 다른 반 수업 거절', async () => {
    const s = await setup();
    try {
        let r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: [pen(), shape('ellipse')] } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.strokes.length, 2);
        r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 201);
        const saved = [...s.fb.docs.entries()].filter(([p]) => p.startsWith(`class_lessons/${LID}/strokes/`)).map(([, d]) => d.by).sort();
        assert.deepStrictEqual(saved, ['T', 'T', 'n3']);
        r = await s.call('POST', `/lessons/${LID2}/strokes`, { student: ST3, body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 403);
        r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u2', body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 403, '남의 반 교사');
        r = await s.call('POST', `/lessons/${LID}/strokes`, { body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 401);
        r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: [shape('hexagon')] } });
        assert.strictEqual(r.status, 400); assert.strictEqual(r.body.error, 'bad_kind');
    } finally { s.close(); }
});

test('각자 그리기: 자기 sid 아래에만, 모드가 다르면 거절, 교사는 각자 쪽에 못 씀', async () => {
    const s = await setup({ mode: 'mine' });
    try {
        let r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { mine: true, strokes: [pen()] } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.ok([...s.fb.docs.keys()].some(p => p.startsWith(`class_lessons/${LID}/mine/${SID3}/strokes/`)));
        r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'wrong_mode');
        r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { mine: true, strokes: [pen()] } });
        assert.strictEqual(r.status, 400);
    } finally { s.close(); }
});

test('판서 잠금, 닫힌 수업(lessonGuard) 거절', async () => {
    let s = await setup({ locks: { draw: true } });
    try {
        let r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'draw_locked');
        r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 201, '교사는 잠금과 무관');
    } finally { s.close(); }
    s = await setup();
    try {
        s.fb.docs.set(`class_lessons/${LID}`, { ...s.fb.docs.get(`class_lessons/${LID}`), status: 'ended' });
        const r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'lesson_closed');
        assert.strictEqual(Number(await s.redis.hget(`class:strokes:${LID}:count`, 'all') || 0), 0, '거절되면 장부 변화 없음');
    } finally { s.close(); }
});

test('장부 분리: 각자 쪽 300 상한은 번호마다 따로, 함께 장부와 섞이지 않음', async () => {
    const s = await setup({ mode: 'mine' });
    try {
        const many = n => Array.from({ length: n }, () => pen());
        // 3번이 300선을 채운다(초당 3번 제한이라 시계를 넘긴다)
        for (let i = 0; i < 15; i++) {
            const r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { mine: true, strokes: many(20) } });
            assert.strictEqual(r.status, 201, `${i} ${JSON.stringify(r.body)}`);
            s.tick(400);
        }
        let r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { mine: true, strokes: [pen()] } });
        assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'stroke_limit_page');
        r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST5, body: { mine: true, strokes: [pen()] } });
        assert.strictEqual(r.status, 201, '5번은 따로 셈');
        assert.strictEqual(await s.redis.hget(`class:strokes:${LID}:count`, `shared/p1`), null);
    } finally { s.close(); }
});

test('함께 쪽: 학생 한 명은 쪽당 300, 교사는 사람 상한 없음', async () => {
    const s = await setup();
    try {
        const many = n => Array.from({ length: n }, () => pen());
        for (let i = 0; i < 15; i++) { await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: many(20) } }); s.tick(400); }
        let r = await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } });
        assert.strictEqual(r.body.error, 'stroke_limit_person');
        for (let i = 0; i < 16; i++) { r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: many(20) } }); s.tick(400); }
        assert.strictEqual(r.status, 201, '교사 320선');
    } finally { s.close(); }
});

test('초당 3번 제한', async () => {
    const s = await setup();
    try {
        const st = [];
        for (let i = 0; i < 4; i++) st.push((await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } })).status);
        assert.deepStrictEqual(st, [201, 201, 201, 429]);
        s.tick(1000);
        assert.strictEqual((await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } })).status, 201);
    } finally { s.close(); }
});

test('쪽 지우기: epoch 올라가고 옛 선 지움, 옛 epoch 저장 거절, 장부 0', async () => {
    const s = await setup();
    try {
        await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: [pen(), pen()] } });
        let r = await s.call('POST', `/lessons/${LID}/pages/1/clear`, { teacher: 'u1', body: {} });
        assert.strictEqual(r.status, 200); assert.strictEqual(r.body.epoch, 1); assert.strictEqual(r.body.removed, 2);
        assert.strictEqual([...s.fb.docs.keys()].filter(p => p.startsWith(`class_lessons/${LID}/strokes/`)).length, 0);
        r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: [pen(1, 0)] } });
        assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'stale_epoch');
        assert.strictEqual(Number(await s.redis.hget(`class:strokes:${LID}:count`, 'all')), 0);
        s.tick(1000);
        r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: [pen(1, 1)] } });
        assert.strictEqual(r.status, 201);
        // 학생은 함께 쪽을 지울 수 없다(모드 shared 에서 mine 쪽 지우기 요청은 wrong_mode)
        r = await s.call('POST', `/lessons/${LID}/pages/1/clear`, { student: ST3, body: {} });
        assert.strictEqual(r.status, 409);
    } finally { s.close(); }
});

test('감사 4차 M1: 함께 쪽에 옛 선이 500개를 넘어도 쪽 지우기 한 번에 모두 지운다', async () => {
    const s = await setup();
    try {
        for (let i = 0; i < 1200; i++) s.fb.docs.set(`class_lessons/${LID}/strokes/kold${String(i).padStart(10, '0')}`, { ...pen(), page: 1, epoch: 0, by: 't', at: 1 });
        const r = await s.call('POST', `/lessons/${LID}/pages/1/clear`, { teacher: 'u1', body: {} });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.removed, 1200);
        assert.strictEqual(r.body.more, false);
        assert.strictEqual([...s.fb.docs.keys()].filter(p => p.startsWith(`class_lessons/${LID}/strokes/`)).length, 0);
    } finally { s.close(); }
});

test('선 하나 지우기: 학생은 자기 선만, 교사는 아무 선이나, 장부 되돌림', async () => {
    const s = await setup();
    try {
        const a = (await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } })).body.strokes[0].id;
        let r = await s.call('DELETE', `/lessons/${LID}/strokes/${a}`, { student: ST5 });
        assert.strictEqual(r.status, 403);
        r = await s.call('DELETE', `/lessons/${LID}/strokes/${a}`, { student: ST3 });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(Number(await s.redis.hget(`class:strokes:${LID}:count`, 'all')), 0);
        s.tick(1000);
        const b = (await s.call('POST', `/lessons/${LID}/strokes`, { student: ST5, body: { strokes: [pen()] } })).body.strokes[0].id;
        r = await s.call('DELETE', `/lessons/${LID}/strokes/${b}`, { teacher: 'u1' });
        assert.strictEqual(r.status, 200);
    } finally { s.close(); }
});

test('띄우기: 지금 세대 선만 shown 에 사본, 다시 띄우면 옛 사본 지움, 학생은 못 띄움', async () => {
    const s = await setup({ mode: 'mine' });
    try {
        await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { mine: true, strokes: [pen(), shape('rect')] } });
        s.tick(1000);
        await s.call('POST', `/lessons/${LID}/strokes`, { student: ST5, body: { mine: true, strokes: [pen()] } });
        let r = await s.call('POST', `/lessons/${LID}/show`, { teacher: 'u1', body: { sid: SID3, page: 1 } });
        assert.strictEqual(r.status, 200); assert.strictEqual(r.body.count, 2);
        const shown = () => [...s.fb.docs.entries()].filter(([p]) => p.startsWith(`class_lessons/${LID}/shown/`)).map(([, d]) => d.from);
        assert.deepStrictEqual(shown(), [SID3, SID3]);
        r = await s.call('POST', `/lessons/${LID}/show`, { teacher: 'u1', body: { sid: SID5, page: 1 } });
        assert.deepStrictEqual(shown(), [SID5]);
        r = await s.call('POST', `/lessons/${LID}/show`, { student: ST3, body: { sid: SID3, page: 1 } });
        assert.strictEqual(r.status, 401, '학생 출입증으로는 교사 미들웨어 통과 못 함');
        r = await s.call('DELETE', `/lessons/${LID}/show`, { teacher: 'u1' });
        assert.deepStrictEqual(shown(), []);
        // 원본 mine 은 그대로
        assert.ok([...s.fb.docs.keys()].some(p => p.startsWith(`class_lessons/${LID}/mine/${SID3}/strokes/`)));
    } finally { s.close(); }
});

test('동의 판 번호가 맞지 않는 교사는 판서를 쓰지 못한다(감사 F6), 학생은 영향 없음', async () => {
    const s = await setup();
    try {
        s.fb.docs.set('class_teachers/u1', { name: '선생님', consentVer: -1 });
        const r = await s.call('POST', `/lessons/${LID}/strokes`, { teacher: 'u1', body: { strokes: [pen()] } });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'consent_required');
        assert.strictEqual((await s.call('POST', `/lessons/${LID}/strokes`, { student: ST3, body: { strokes: [pen()] } })).status, 201);
    } finally { s.close(); }
});

test('감사 3차 D1: 띄우기와 쪽 지우기는 같음 조건 하나로만 묻고, 세대 거르기와 시각 정렬은 코드에서 한다', async () => {
    const s = await setup({ mode: 'mine' });
    try {
        // 복합 색인이 필요한 질의가 오면 실패하는 엄격한 query(운영 Firestore 처럼)
        const orig = s.fb.query.bind(s.fb);
        const seen = [];
        s.fb.query = async (coll, opt = {}) => {
            seen.push(opt);
            const w = opt.where || [];
            assert.ok(w.length <= 1, '같음 조건 하나를 넘는 질의: ' + JSON.stringify(opt));
            assert.ok(!(opt.orderBy && w.length && opt.orderBy[0] !== w[0][0]), '조건과 다른 필드 정렬: ' + JSON.stringify(opt));
            return orig(coll, opt);
        };
        const base = `class_lessons/${LID}/mine/${SID3}/strokes`;
        // 지금 세대(0) 선 둘을 시각이 거꾸로 되게, 옛 세대 선 하나를 섞어 넣는다
        s.fb.docs.set(`${base}/kbbbbbbbb`, { ...pen(), page: 1, epoch: 0, at: 2000, by: 'n3' });
        s.fb.docs.set(`${base}/kaaaaaaaa`, { ...pen(), page: 1, epoch: 0, at: 1000, by: 'n3' });
        s.fb.docs.set(`class_lessons/${LID}/mine/${SID3}/pages/p1`, { epoch: 0 });
        s.fb.docs.set(`${base}/kcccccccc`, { ...pen(), page: 2, epoch: 0, at: 500, by: 'n3' });
        let r = await s.call('POST', `/lessons/${LID}/show`, { teacher: 'u1', body: { sid: SID3, page: 1 } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.count, 2, '다른 쪽 선은 빼고');
        const shownAt = [...s.fb.docs.entries()].filter(([p]) => p.startsWith(`class_lessons/${LID}/shown/`)).map(([, d]) => d.at);
        assert.deepStrictEqual(shownAt.sort((a, b) => a - b), [1000, 2000]);
        // 학생이 자기 1쪽을 지우면 세대 1, 옛 세대(0) 1쪽 선만 지워지고 2쪽 선은 남는다
        r = await s.call('POST', `/lessons/${LID}/pages/1/clear`, { student: ST3, body: {} });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.removed, 2);
        assert.ok(!s.fb.docs.has(`${base}/kaaaaaaaa`) && !s.fb.docs.has(`${base}/kbbbbbbbb`));
        assert.ok(s.fb.docs.has(`${base}/kcccccccc`));
        // 세대 1 에서 다시 띄우면 옛 세대 선은 없다
        r = await s.call('POST', `/lessons/${LID}/show`, { teacher: 'u1', body: { sid: SID3, page: 1 } });
        assert.strictEqual(r.body.count, 0);
        assert.ok(seen.length >= 3);
    } finally { s.close(); }
});
