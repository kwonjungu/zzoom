'use strict';
// 교사 동의, 반 만들기, 학생 개인 코드, 입장, 좌석 관리(설계서 5-1, 5-2, 5-3, 6장, 10장). 작업 줄 B.
//
//   POST   /teacher/session                      구글 로그인 교사: 동의 여부와 내 반 목록
//   POST   /teacher/consent  {ver, name}         개인정보 수집 동의 기록(판 번호, 시각, 화면 이름)
//   DELETE /teacher                              탈퇴: 내 반(반, 권한 문서, 좌석)과 코드 색인, 동의 기록 지움
//   GET    /rooms                                내 반 목록
//   POST   /rooms            {name, seats}       반 만들기. 학생 코드 원문은 이 응답에서 한 번만
//   POST   /rooms/:rid/teacher                   그 반의 교사 반 토큰
//   POST   /rooms/:rid/seats/:no/reissue         코드 새로 뽑기(ver 올림, sid 그대로, 막힘 없음)
//   POST   /rooms/:rid/seats/:no/reassign        번호 넘기기(ver 올림, sid 새로, 별명 지움)
//   POST   /rooms/:rid/seats/:no/kick            바로 내보내기(ver 올림, 그 코드 24시간 막음)
//   POST   /rooms/:rid/seats/:no/unblock         막힘 일찍 풀기
//   POST   /join             {code, nick?}       학생 입장(개인 코드), 출입증과 반 토큰(진행 수업이 있으면 수업 토큰)
//   POST   /refresh                              학생 토큰 새로 받기(X-Class-Pass)
//
// 권한 문서 class_rooms/{rid}/access/now: 이 모듈은 seats 만 트랜잭션으로 바꾼다. liveLid 는 수업 모듈(줄 C) 몫.
const express = require('express');
const U = require('./shared/util');
const { K, incrEx } = require('./shared/redis');
const { claimsFor } = require('./shared/tokens');
const { wrap, accessPath, CONSENT_VER } = require('./auth');   // 동의 판 번호는 auth.js 한 곳에 둔다(ownRoom 도 확인, 감사 F6)
const MAX_STUDENTS = 30;          // 교사 계정당 학생 칸 합계(사용자 결정)
const BLOCK_MS = 24 * 3600000;    // 퇴장 막힘 24시간(사용자 결정)
const RATE = { joinGoodIpPerMin: 400, joinBadIpPerMin: 30, joinDevicePerMin: 10, teacherPerMin: 60, refreshPerMin: 10 };
const NAME_MAX = 30, NICK_MAX = 10, TEACHER_NAME_MAX = 20;

const roomPath = rid => `class_rooms/${rid}`;
const seatPath = (rid, no) => `class_rooms/${rid}/seats/${no}`;
const teacherPath = uid => `class_teachers/${uid}`;
// 반의 번호별 코드 HMAC(탈퇴, 코드 새로 뽑기 때 옛 색인을 지우려고). 키 이름은 shared/redis K 에 없어 여기서 만든다(보고에 적음).
const roomCodesKey = rid => K.roomCodes(rid);
const seatLockKey = (rid, no) => `class:lock:${rid}:${no}`;
const teacherLockKey = uid => `class:lock:teacher:${U.sha256('t:' + uid).slice(0, 24)}`;   // 반 만들기 잠금(감사 2차 N7)   // 좌석 바꾸기 잠금(감사 F2: 새로 뽑기를 겹쳐 누르면 옛 코드가 살아남음)
// 맞춤 토큰 uid 를 고정한다(감사 F10: 토큰마다 새 uid 면 Firebase 인증 사용자가 쌓임). 번호나 별명은 넣지 않는다
const tokenUid = seed => 'cl_' + U.sha256('uid:' + seed).slice(0, 20);

// 학년도 끝(한국 시각 2월 말 23:59:59)까지 남은 초. 3월부터 다음 해 2월까지를 한 학년도로 본다.
function schoolYearEnd(nowMs) {
    const k = new Date(nowMs + 9 * 3600000);
    const y = k.getUTCMonth() >= 2 ? k.getUTCFullYear() + 1 : k.getUTCFullYear();
    return Date.UTC(y, 2, 1) - 9 * 3600000 - 1000;   // 3월 1일 0시(KST) 1초 전
}
// 요청자 IP(감사 F9, 2차 N4). Vercel 에서는 Vercel 이 덮어쓰는 x-real-ip, x-vercel-forwarded-for 만 믿는다.
// X-Forwarded-For 는 요청자가 왼쪽에 값을 끼워 넣을 수 있어 쓰지 않는다. Vercel 밖(로컬, 시험)에서는 소켓 주소.
function clientIp(req, env = process.env) {
    if (env.VERCEL) {
        const v = String(req.get('x-real-ip') || req.get('x-vercel-forwarded-for') || '').split(',')[0].trim();
        if (v) return v;
    }
    return req.socket?.remoteAddress || 'unknown';
}

// 교사 탈퇴(화면의 탈퇴 단추, 그리고 1년 동안 쓰지 않은 교사 정리 — 감사 3차 L3 가 함께 쓴다)
// 반마다: 코드 색인 지움, 권한 문서의 모든 좌석 ver 올림(들어와 있던 학생 바로 끊김), 반을 주인 없음과 deleting 으로,
// 반과 그 반 수업을 정리 대기열에 넣는다(하위 모음은 정리 작업이 지움). 끝으로 동의 기록과 Firebase 인증 기록을 지운다.
const AUTH_RETRY_KEY = 'class:authretry';   // 인증 기록 삭제를 다시 시도할 교사 uid(해시: uid → 남긴 시각)
async function withdrawTeacher({ fb, redis, now = Date.now }, uid) {
    const rs = await fb.query('class_rooms', { where: [['owner', '==', uid]] });
    const t = now();
    for (const d of rs) {
        const rid = d.id;
        const codes = (await redis.hgetall(roomCodesKey(rid))) || {};
        for (const h of Object.values(codes)) await redis.del(K.code(String(h)));
        await fb.runTransaction(async tx => {
            const acc = await tx.get(accessPath(rid));
            if (!acc) return;
            const seats = {};
            for (const [no, v] of Object.entries(acc.seats || {})) seats[no] = { ...v, ver: (v.ver || 0) + 1 };
            tx.update(accessPath(rid), { liveLid: '', seats });
        });
        await fb.update(roomPath(rid), { owner: '', status: 'deleting', deletedAt: t });
        const ls = await fb.query('class_lessons', { where: [['rid', '==', rid]], limit: 500 });
        const q = {};
        for (const l of ls) q[l.id] = t;
        q[rid] = t;
        await redis.hset(K.purge, q);
    }
    // Firebase 인증 기록(구글 이메일, 이름, 사진 주소)을 먼저 지운다. 실패하면 class:authretry 에 uid 를 남겨
    // 정리 작업이 다시 지운다(감사 4차 M2: 동의 기록을 먼저 지우면 다음 실행이 그 교사를 다시 찾지 못함).
    let authOk = true;
    try { await fb.deleteAuthUser(uid); }
    catch (e) { authOk = false; await redis.hset(AUTH_RETRY_KEY, { [uid]: t }); console.warn('[class] 인증 기록 삭제 실패, 다시 시도 목록에 남김:', e.code || e.message); }
    if (authOk) await redis.hdel(AUTH_RETRY_KEY, uid);
    await fb.delete(teacherPath(uid));
    return { rooms: rs.length, authDeleted: authOk };
}

function createRouter({ fb, redis, auth, now = Date.now, env = process.env }) {
    const router = express.Router();
    router.use(express.json({ limit: '256kb' }));
    const secret = env.CLASS_CODE_SECRET;
    const codeHash = code => {
        U.check(secret, 503, 'no_code_secret', '서버 설정(CLASS_CODE_SECRET)이 없습니다.');
        return U.hmac(secret, 'code:' + code);
    };
    const needFb = (req, res, next) => fb ? next() : res.status(503).json({ error: 'no_firebase', message: '데이터베이스 연결이 아직 없습니다.' });
    router.use(needFb);
    const minute = () => Math.floor(now() / 60000);
    const retryAfter = () => Math.max(1, Math.ceil((60000 - (now() % 60000)) / 1000));
    async function rateMin(id, bucket, max, res) {
        const n = await incrEx(redis, K.rl(id, bucket, minute()), 61);
        if (n > max) { res.set('Retry-After', String(retryAfter())); U.fail(429, 'rate_limited', '요청이 너무 많아요. 잠시 뒤에 다시 해요.', { retryAfter: retryAfter() }); }
    }

    async function issue(seed, claims) {
        return { token: await fb.createCustomToken(tokenUid(seed), claims), until: claims.until };
    }
    // 좌석 하나를 바꾸는 일(코드 새로 뽑기, 번호 넘기기, 퇴장)은 한 번에 하나만(감사 F2)
    async function withSeatLock(rid, no, fn) {
        const mine = U.rand(12);
        const ok = await redis.set(seatLockKey(rid, no), mine, { nx: true, ex: 10 });
        U.check(ok, 409, 'seat_busy', '그 번호를 바꾸는 중이에요. 잠시 뒤에 다시 해요.');
        try { return await fn(); }
        finally { try { if (String(await redis.get(seatLockKey(rid, no))) === mine) await redis.del(seatLockKey(rid, no)); } catch { /* 10초 뒤 저절로 풀림 */ } }
    }
    // 코드를 새로 만들어 색인에 넣는다(겹치면 다시 뽑기). 원문은 돌려줄 뿐 저장하지 않는다.
    async function mintCode(rid, no) {
        for (let i = 0; i < 8; i++) {
            const code = U.newCode();
            const h = codeHash(code);
            const ok = await redis.set(K.code(h), JSON.stringify({ rid, no }), { nx: true, ex: Math.ceil((schoolYearEnd(now()) - now()) / 1000) + 86400 });
            if (ok) {
                await redis.hset(roomCodesKey(rid), { [String(no)]: h });
                // 다시 읽어 색인에 내 해시가 남았는지 본다. 아니면 내 코드는 색인 밖이라 지운다(감사 F2)
                if (String(await redis.hget(roomCodesKey(rid), String(no))) !== h) { await redis.del(K.code(h)); U.fail(409, 'seat_busy', '그 번호를 바꾸는 중이에요. 다시 해요.'); }
                return code;
            }
        }
        U.fail(503, 'code_collision', '코드를 만들지 못했어요. 다시 해 주세요.');
    }
    async function dropCode(rid, no) {
        const h = await redis.hget(roomCodesKey(rid), String(no));
        if (h) await redis.del(K.code(String(h)));
    }
    async function liveLidOf(rid) {
        const lid = (await fb.get(accessPath(rid)))?.liveLid || '';
        if (!lid) return '';
        const l = await fb.get(`class_lessons/${lid}`);
        if (!l || l.status === 'ended') return '';
        const t = now();
        if (Number(l.closeAt) <= t) { await require('./lessons').closeIfExpired(fb, lid, t); return ''; }
        return lid;
    }
    async function myRooms(uid, { withLive = false } = {}) {
        const rs = await fb.query('class_rooms', { where: [['owner', '==', uid]] });
        const out = rs.map(d => ({ rid: d.id, name: d.data.name, seats: d.data.seats, createdAt: d.data.createdAt, settings: d.data.settings || {} }))
            .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        // 반 목록 화면이 진행 중인 수업으로 바로 들어가게 권한 문서의 liveLid 를 붙인다(화면 줄 H 요청)
        // 3시간 자동 닫기가 지난 수업은 그 자리에서 닫고 '' 로 내보낸다(감사 2차 N1: 끝난 수업 화면에 갇히지 않게)
        if (withLive) for (const r of out) r.liveLid = await liveLidOf(r.rid);
        return out;
    }

    // ---- 교사 ----
    router.post('/teacher/session', auth.teacher(), wrap(async (req, res) => {
        const t = await fb.get(teacherPath(req.teacher.uid));
        const consented = !!t && t.consentVer === CONSENT_VER;
        if (t) await fb.update(teacherPath(req.teacher.uid), { lastLoginAt: now() });
        res.json({ consentVer: CONSENT_VER, consented, name: t?.name || '', rooms: consented ? await myRooms(req.teacher.uid, { withLive: true }) : [], maxStudents: MAX_STUDENTS });
    }));
    router.post('/teacher/consent', auth.teacher(), wrap(async (req, res) => {
        const b = req.body || {};
        U.check(b.ver === CONSENT_VER, 409, 'consent_outdated', '동의 내용이 바뀌었어요. 화면을 새로 고친 뒤 다시 동의해 주세요.', { consentVer: CONSENT_VER });
        U.check(b.agree === true, 400, 'consent_required', '동의해야 반을 만들 수 있어요.');
        const name = U.str(b.name, TEACHER_NAME_MAX);
        U.check(name, 400, 'name_required', '화면에 보일 이름을 적어 주세요.');
        const old = await fb.get(teacherPath(req.teacher.uid));
        await fb.set(teacherPath(req.teacher.uid), { name, consentVer: CONSENT_VER, consentAt: now(), lastLoginAt: now(), createdAt: old?.createdAt || now() });
        res.json({ ok: true, consentVer: CONSENT_VER, name });
    }));
    // 탈퇴(감사 F5): 반은 바로 지우지 않고 주인을 비우고 정리 대기열에 넣는다. 정리 작업(lib/purge.js)이 하위 모음과 수업까지 지운다.
    // 학생 코드는 바로 지워 더는 못 들어오게 하고, 모든 좌석 ver 를 올리고 진행 수업을 비워 읽기도 바로 끊는다.
    router.delete('/teacher', auth.teacher(), wrap(async (req, res) => {
        const out = await withdrawTeacher({ fb, redis, now }, req.teacher.uid);
        res.json({ ok: true, rooms: out.rooms });
    }));

    async function requireConsent(uid) {
        const t = await fb.get(teacherPath(uid));
        U.check(t && t.consentVer === CONSENT_VER, 403, 'consent_required', '개인정보 수집에 동의해야 반을 만들 수 있어요.', { consentVer: CONSENT_VER });
        return t;
    }

    router.get('/rooms', auth.teacher(), wrap(async (req, res) => {
        await requireConsent(req.teacher.uid);
        res.json({ rooms: await myRooms(req.teacher.uid, { withLive: true }) });
    }));

    router.post('/rooms', auth.teacher(), wrap(async (req, res) => {
        const uid = req.teacher.uid, b = req.body || {};
        await rateMin(uid, 'teacher', RATE.teacherPerMin, res);
        await requireConsent(uid);
        const name = U.str(b.name, NAME_MAX);
        U.check(name, 400, 'name_required', '반 이름을 적어 주세요.');
        const seats = Number(b.seats);
        U.check(Number.isInteger(seats) && seats >= 1 && seats <= MAX_STUDENTS, 400, 'seats_range', `학생 수는 1명부터 ${MAX_STUDENTS}명까지예요.`);
        // 같은 교사가 두 화면에서 동시에 만들어도 30명을 넘지 않게 교사 단위 잠금 안에서 세고 만든다(감사 2차 N7)
        const lockKey = teacherLockKey(uid), mine = U.rand(12);
        U.check(await redis.set(lockKey, mine, { nx: true, ex: 15 }), 409, 'room_busy', '반을 만드는 중이에요. 잠시 뒤에 다시 해요.');
        let rid, t;
        try {
            const used = (await myRooms(uid)).reduce((s, r) => s + (r.seats || 0), 0);
            U.check(used + seats <= MAX_STUDENTS, 409, 'student_limit', `학생은 선생님 한 분당 모두 ${MAX_STUDENTS}명까지예요. 지금 ${used}명이 있어요.`, { used, max: MAX_STUDENTS });
            rid = U.newRid(); t = now();
            const accSeats = {};
            for (let no = 1; no <= seats; no++) accSeats[String(no)] = { ver: 1, sid: U.newSid() };
            await fb.set(roomPath(rid), { name, owner: uid, seats, settings: { personalDevices: false }, createdAt: t });
            await fb.set(accessPath(rid), { liveLid: '', seats: accSeats });
        } finally { try { if (String(await redis.get(lockKey)) === mine) await redis.del(lockKey); } catch { /* 15초 뒤 저절로 풀림 */ } }
        await fb.batch(Array.from({ length: seats }, (_, i) => ({ op: 'set', path: seatPath(rid, i + 1), data: { nick: '', lastJoinAt: 0, blockedUntil: 0 } })));
        const codes = [];
        for (let no = 1; no <= seats; no++) codes.push({ no, code: U.showCode(await mintCode(rid, no)) });
        res.status(201).json({ room: { rid, name, seats, settings: { personalDevices: false }, createdAt: t }, codes, note: '코드는 지금 한 번만 보여요. 인쇄해 나눠 주세요.' });
    }));

    router.post('/rooms/:rid/teacher', auth.teacher(), auth.ownRoom(), wrap(async (req, res) => {
        const claims = claimsFor({ role: 'teacher', rid: req.room.rid, now: now() });
        res.json(await issue('teacher:' + req.teacher.uid + ':' + req.room.rid, claims));
    }));

    // 좌석 바꾸기: 권한 문서의 그 번호를 트랜잭션으로(liveLid 는 건드리지 않음)
    async function bumpSeat(rid, no, { newSid = false } = {}) {
        return fb.runTransaction(async tx => {
            const acc = await tx.get(accessPath(rid));
            U.check(acc && acc.seats && acc.seats[String(no)], 404, 'seat_not_found', '그 번호가 없어요.');
            const cur = acc.seats[String(no)];
            const next = { ver: (cur.ver || 0) + 1, sid: newSid ? U.newSid() : cur.sid };
            tx.update(accessPath(rid), { seats: { ...acc.seats, [String(no)]: next } });
            return next;
        });
    }
    const seatParam = req => {
        const no = Number(req.params.no);
        U.check(Number.isInteger(no) && no >= 1 && no <= (req.room.seats || 0), 404, 'seat_not_found', '그 번호가 없어요.');
        return no;
    };
    // 옛 코드를 먼저 지우고(그 뒤로 옛 코드 입장 불가) ver 를 올린다(감사 F3: 거꾸로면 그 틈에 옛 코드로 새 sid 출입증을 받음)
    router.post('/rooms/:rid/seats/:no/reissue', auth.teacher(), auth.ownRoom(), wrap(async (req, res) => {
        const rid = req.room.rid, no = seatParam(req);
        const out = await withSeatLock(rid, no, async () => {
            await dropCode(rid, no);
            const s = await bumpSeat(rid, no);
            const code = await mintCode(rid, no);
            return { no, code: U.showCode(code), ver: s.ver };
        });
        res.json(out);
    }));
    router.post('/rooms/:rid/seats/:no/reassign', auth.teacher(), auth.ownRoom(), wrap(async (req, res) => {
        const rid = req.room.rid, no = seatParam(req);
        const out = await withSeatLock(rid, no, async () => {
            await dropCode(rid, no);
            const s = await bumpSeat(rid, no, { newSid: true });
            await redis.del(K.block(rid, no));
            const code = await mintCode(rid, no);
            await fb.set(seatPath(rid, no), { nick: '', lastJoinAt: 0, blockedUntil: 0 });
            return { no, code: U.showCode(code), ver: s.ver };
        });
        res.json(out);
    }));
    router.post('/rooms/:rid/seats/:no/kick', auth.teacher(), auth.ownRoom(), wrap(async (req, res) => {
        const rid = req.room.rid, no = seatParam(req);
        const out = await withSeatLock(rid, no, async () => {
            const until = now() + BLOCK_MS;
            await redis.set(K.block(rid, no), JSON.stringify({ until }), { ex: Math.ceil(BLOCK_MS / 1000) });
            const s = await bumpSeat(rid, no);   // ver 이 오르면 옛 출입증과 토큰의 읽기와 쓰기가 막힌다
            await fb.update(seatPath(rid, no), { blockedUntil: until });
            return { no, blockedUntil: until, ver: s.ver };
        });
        res.json(out);
    }));
    router.post('/rooms/:rid/seats/:no/unblock', auth.teacher(), auth.ownRoom(), wrap(async (req, res) => {
        const rid = req.room.rid, no = seatParam(req);
        await redis.del(K.block(rid, no));
        await fb.update(seatPath(rid, no), { blockedUntil: 0 });
        res.json({ no, blockedUntil: 0 });
    }));

    // ---- 학생 ----
    // 차례로 기다린다(감사 F11: 먼저 만든 약속이 처리되지 않은 채 실패하면 함수가 죽을 수 있음)
    async function tokensFor(rid, no, sid, ver, liveLid) {
        const room = await issue(sid, claimsFor({ role: 'student', rid, no, sid, ver, now: now() }));
        let lesson = null;
        if (liveLid) {
            const l = await fb.get(`class_lessons/${liveLid}`);
            if (l && l.status !== 'ended' && Number(l.closeAt) > now()) {
                lesson = { lid: liveLid, ...(await issue(sid, claimsFor({ role: 'student', rid, no, sid, ver, lid: liveLid, lessonCloseAt: Number(l.closeAt), now: now() }))) };
            }
        }
        return { room, lesson };
    }

    router.post('/join', wrap(async (req, res) => {
        const b = req.body || {};
        const ip = U.sha256('ip:' + clientIp(req)).slice(0, 24);
        const dev = U.str(req.get('X-Device-Id') || '', 64);
        // 코드를 보기 전에 시도를 먼저 센다(감사 F9: 보고 나서 세면 동시 요청으로 상한을 넘음). 맞는 코드면 한 번 되돌린다
        const badKey = K.rl(ip, 'joinbad', minute());
        const tries = await incrEx(redis, badKey, 61);
        if (tries > RATE.joinBadIpPerMin) { res.set('Retry-After', String(retryAfter())); U.fail(429, 'rate_limited', '코드를 너무 많이 틀렸어요. 잠시 뒤에 다시 해요.', { retryAfter: retryAfter() }); }
        // 기기 머리가 없으면 IP 로 센다(머리를 빼서 기기 제한을 피하지 못하게)
        await rateMin(dev ? U.sha256('dev:' + dev).slice(0, 24) : 'ip' + ip, 'joindev', dev ? RATE.joinDevicePerMin : RATE.joinGoodIpPerMin, res);
        const code = U.normCode(b.code);
        const h = U.CODE_RE.test(code) ? codeHash(code) : '';
        const found = h ? U.parseJson(await redis.get(K.code(h))) : null;
        if (!found) U.fail(404, 'code_wrong', '코드를 다시 확인해요.');
        await redis.decr(badKey);
        await rateMin(ip, 'joingood', RATE.joinGoodIpPerMin, res);
        const { rid, no } = found;
        const blocked = U.parseJson(await redis.get(K.block(rid, no)));
        const until = blocked ? Number(blocked.until || 0) : 0;
        U.check(!(until > now()), 403, 'blocked', '선생님이 수업에서 내보냈어요. 정해진 시각 뒤에 다시 들어올 수 있어요.', { until });
        const room = await fb.get(roomPath(rid));
        U.check(room, 404, 'code_wrong', '코드를 다시 확인해요.');
        const acc = await fb.get(accessPath(rid));
        const seat = acc?.seats?.[String(no)];
        U.check(seat, 404, 'code_wrong', '코드를 다시 확인해요.');
        const seatDoc = (await fb.get(seatPath(rid, no))) || {};
        let nick = seatDoc.nick || '';
        if (!nick) {
            nick = U.str(b.nick, NICK_MAX);
            U.check(nick, 409, 'nick_required', '처음이에요. 별명을 적어 주세요(10자까지).', { no });
        }
        const pass = U.rand(24);
        const exp = schoolYearEnd(now());
        const ptKey = K.pt(U.sha256(pass));
        await redis.set(ptKey, JSON.stringify({ rid, no, sid: seat.sid, ver: seat.ver, at: now() }), { ex: Math.max(60, Math.ceil((exp - now()) / 1000)) });
        // 출입증을 만든 뒤 다시 본다(감사 F3, F4): 그 사이 퇴장(막힘)이나 코드 새로 뽑기, 번호 넘기기(코드 지움, ver 바뀜)가 있었으면 무르기
        const blockedNow = U.parseJson(await redis.get(K.block(rid, no)));
        const untilNow = blockedNow ? Number(blockedNow.until || 0) : 0;
        if (untilNow > now()) { await redis.del(ptKey); U.fail(403, 'blocked', '선생님이 수업에서 내보냈어요. 정해진 시각 뒤에 다시 들어올 수 있어요.', { until: untilNow }); }
        const stillCode = await redis.get(K.code(h));
        const acc2 = await fb.get(accessPath(rid));
        const seat2 = acc2?.seats?.[String(no)];
        if (!stillCode || !seat2 || seat2.ver !== seat.ver || seat2.sid !== seat.sid) { await redis.del(ptKey); U.fail(409, 'code_changed', '코드가 방금 바뀌었어요. 새 코드로 다시 들어와요.'); }
        // 좌석 문서(별명)는 다시 확인한 뒤, 권한 문서의 ver 와 sid 가 그대로일 때만 트랜잭션으로 쓴다(감사 3차 L4:
        // 번호 넘기기와 겹치면 새 학생 좌석에 앞 학생 별명이 남던 문제)
        const wrote = await fb.runTransaction(async tx => {
            const a = await tx.get(accessPath(rid));
            const st = a?.seats?.[String(no)];
            if (!st || st.ver !== seat.ver || st.sid !== seat.sid) return false;
            const cur = (await tx.get(seatPath(rid, no))) || {};
            tx.set(seatPath(rid, no), { ...cur, nick: cur.nick || nick, lastJoinAt: now(), blockedUntil: 0 });
            return true;
        });
        if (!wrote) { await redis.del(ptKey); U.fail(409, 'code_changed', '코드가 방금 바뀌었어요. 새 코드로 다시 들어와요.'); }
        const tokens = await tokensFor(rid, no, seat.sid, seat.ver, acc2.liveLid);
        res.json({
            pass, rid, no, nick, roomName: room.name,
            personalDevices: !!room.settings?.personalDevices,   // false 면 화면은 출입증을 sessionStorage 에만 둔다(공용 기기)
            token: tokens.room, lesson: tokens.lesson
        });
    }));

    router.post('/refresh', wrap(async (req, res) => {
        const raw = String(req.get('X-Class-Pass') || '');
        // 비싼 출입증 확인(Redis, Firestore)보다 횟수를 먼저 센다(감사 F10, 2차 N6). 출입증 해시 단위
        await rateMin(U.sha256('pass:' + raw).slice(0, 24), 'refresh', RATE.refreshPerMin, res);
        const s = await auth.checkPass(raw);
        const tokens = await tokensFor(s.rid, s.no, s.sid, s.ver, s.access?.liveLid);
        res.json({ rid: s.rid, no: s.no, token: tokens.room, lesson: tokens.lesson });
    }));

    return router;
}

module.exports = { AUTH_RETRY_KEY, createRouter, withdrawTeacher, CONSENT_VER, MAX_STUDENTS, BLOCK_MS, RATE, schoolYearEnd, roomCodesKey, seatLockKey, teacherLockKey, tokenUid, clientIp };
