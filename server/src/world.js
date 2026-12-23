// 같이 돌아다니기 위한 실시간 서버 (Cloudflare Worker + Durable Object)
//
// 하는 일은 딱 하나다. **위치를 옮겨 주는 것.**
// 지도 데이터는 여기 없다 — 그건 GitHub Pages 에 정적 파일로 올라가 있고,
// 이 서버는 "누가 어디에 서 있는지"만 주고받는다. 그래서 아주 작고 싸다.
//
// 왜 Durable Object 인가:
//   보통 서버리스 함수는 요청마다 다른 곳에서 깨어나서 '누가 접속해 있는지'를 기억하지 못한다.
//   Durable Object 는 이름 하나당 전 세계에 딱 하나만 존재하는 객체라서,
//   접속자 목록을 메모리에 그냥 들고 있을 수 있다. 2025-04 부터 무료 플랜에도 포함됐다.
//
// 방을 동네별로 나누지 않고 하나만 쓴다. 사람이 몇 명 수준이라 그게 훨씬 단순하고,
// "지금 누가 어느 동네에 있는지"를 한 곳에서 알 수 있어야 서로를 찾아갈 수 있다.

const TICK_MS = 3000;          // 이 간격으로 "누가 어느 동네에 있나"를 알려 준다
const MAX_NAME = 12;           // 이름 길이 제한 (링크를 아는 사람은 누구나 들어온다)
const IDLE_MS = 45000;         // 이만큼 아무 소식 없으면 끊긴 것으로 본다 (살아 있는 화면은 20초마다 PING 을 보낸다)
const IDLE_OLD_MS = 600000;    // PING 을 모르는 옛 화면은 10분까지 기다린다 (서 있는 사람을 끊지 않으려고)
const SWEEP_MS = 40 * 60000;   // 아무도 안 움직일 때 조용한 연결을 치우러 깨는 간격 (움직이는 사람이 있으면 그때그때 치운다)
const PING = '{"t":"k"}';      // 화면(web/src/net/multiplayer.js)과 글자까지 같아야 한다. 서버를 깨우지 않고 자동으로 답한다
// 돈 상한 (2026-10-31): 주소가 공개돼 있어 누구나 붙을 수 있다. 정상 화면은 초당 8번 이하·한 번에 100바이트 남짓만 보낸다.
const MAX_PEERS = 30;          // 동시 접속 상한
const MAX_PER_IP = 6;          // 같은 인터넷 주소에서 여는 연결 상한 (한 사람이 자리를 다 차지하지 못하게)
const MAX_MSG = 1024;          // 메시지 한 개 크기 상한 (글자 수)
const RATE = 20, BURST = 40;   // 연결마다 초당 20개 (잠깐 몰아 보내기는 40개까지) — 넘으면 끊는다
// 접속 출처: 공개 사이트와 이 PC 로컬 서버(127.0.0.1·localhost)만. 출처 머리말이 없는 접속(시험 도구)은 그대로 받는다.
const ORIGIN_OK = /^(https:\/\/kkm9471\.github\.io|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)$/;

/** 남이 지은 이름을 그대로 화면에 올리면 안 된다. 글자만 남기고 잘라 낸다. */
function cleanName(s) {
  if (typeof s !== 'string') return '손님';
  // 줄바꿈·제어문자·양옆 공백 제거 후 길이 제한
  const t = s.replace(/[\u0000-\u001f\u007f<>&"'\\]/g, '').trim().slice(0, MAX_NAME);
  return t || '손님';
}

/** 좌표는 숫자여야 한다. NaN 하나가 남의 화면을 통째로 망가뜨린다. */
function num(v, lo, hi) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(lo, Math.min(hi, n));
}

/** 연결 수를 셀 주소. IPv6 는 한 집이 뒤쪽을 마음대로 바꾸므로 앞 절반(/64)만 본다.
 *  이 PC 안에서 돌리는 시험(127.0.0.1)과 주소를 모르는 접속은 세지 않는다. */
function ipKey(ip) {
  if (!ip || ip === '127.0.0.1' || ip === '::1') return '';
  if (!ip.includes(':')) return ip;
  const [a, b] = ip.split('::');
  const head = a ? a.split(':') : [], tail = b ? b.split(':') : [];
  const mid = b === undefined ? [] : Array(Math.max(0, 8 - head.length - tail.length)).fill('0');
  return [...head, ...mid, ...tail].slice(0, 4).join(':');
}

// 잠들기(hibernation) 방식: 연결을 state.acceptWebSocket 으로 맡기면, 아무도 말하지 않는 동안
// 연결은 그대로 둔 채 이 객체만 잠들어 요금이 멈춘다. (server.accept() 는 연결이 있는 내내 깨어 있다)
// 잠들면 메모리가 지워지므로 사람 정보는 연결에 붙여 두고(serializeAttachment) 깰 때 되살린다.
// setTimeout·setInterval 은 잠들기를 막으므로 쓰지 않는다. 치우기는 alarm 으로 한다.
export class World {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.peers = new Map();       // ws → {id, name, slug, x, y, z, yaw, st, at, seen, ip}
    this.nextId = 1;
    this.lastWhere = 0;
    for (const ws of state.getWebSockets()) {
      const p = ws.deserializeAttachment();
      if (!p) continue;                             // 거절했거나 이미 정리한 연결
      // 번호는 닫힌 연결 것까지 센다. 곧 올 닫힘 알림이 같은 번호를 받은 새 사람을 지우지 않게
      this.nextId = Math.max(this.nextId, Number(p.id.slice(1)) + 1);
      if (ws.readyState !== 3) this.peers.set(ws, p);   // 완전히 닫힌 것만 뺀다. 애매한 상태는 사람으로 두고, 닫힘 알림이나 45초 정리에 맡긴다
    }
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PING));
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      // 살아 있는지 확인용
      return new Response(JSON.stringify({ ok: true, people: this.peers.size }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    // 같은 화면이 다시 붙은 것이면 그 화면의 옛 연결부터 치운다.
    // 길이 조용히 끊기면 서버는 옛 연결이 죽은 줄 모른다 → 안 치우면 죽은 연결이 아래 상한의 자리를 차지한다
    const q = new URL(request.url).searchParams;
    const key = /^[0-9a-f]{16,32}$/.test(q.get('k') || '') ? q.get('k') : '';
    if (key) for (const [w, p] of [...this.peers]) if (p.key === key) this.remove(w, p, 1000, 'replaced');
    // 가득 찼으면 오래 조용한 연결부터 정리해 보고, 그래도 가득이면 받지 않는다
    if (this.peers.size >= MAX_PEERS) this.sendWhere(true);
    if (this.peers.size >= MAX_PEERS) return new Response('full', { status: 503 });
    const ip = ipKey(request.headers.get('CF-Connecting-IP'));
    if (ip && this.countIp(ip) >= MAX_PER_IP) this.sendWhere(true);
    const many = !!ip && this.countIp(ip) >= MAX_PER_IP;
    // 옛 화면은 닫힘 번호를 몰라 1초마다 다시 두드린다 → 받지 않고 거절한다(그러면 15초까지 늦춰 두드린다)
    if (many && q.get('v') !== '2') return new Response('too many', { status: 429 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    if (many) {
      // 브라우저는 거절된 까닭을 볼 수 없다 → 받아서 번호(4029)로 알려 주고 바로 닫는다. 목록에는 넣지 않는다
      server.close(4029, 'too many from one address');
      return new Response(null, { status: 101, webSocket: client });
    }

    const me = {
      id: 'p' + (this.nextId++), name: '손님', slug: '',
      x: 0, y: 1.68, z: 0, yaw: 0, st: 0, at: false, seen: Date.now(),   // at = 이 동네에서의 위치를 안다
      tok: BURST, tt: Date.now(), ip, key,             // ip 와 key 는 남에게 보내지 않는다
    };
    this.peers.set(server, me);
    server.serializeAttachment(me);
    if (this.peers.size === 1) this.state.storage.setAlarm(Date.now() + SWEEP_MS);

    this.send(server, { t: 'me', id: me.id, v: 2 });     // v: 화면이 새 서버인지 알아보는 표시
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, data) {
    const me = this.peers.get(ws);
    if (!me) return;                                     // 이미 끊은 연결이 남긴 메시지
    // 이진·큰 메시지, 너무 잦은 메시지는 정상 화면이 보내지 않는다 → 끊는다
    const bad = typeof data !== 'string' ? 1003 : data.length > MAX_MSG ? 1009 : !this.allow(me) ? 1008 : 0;
    if (bad) { this.drop(ws, me, bad, 'limit'); return; }
    try { this.onMessage(ws, me, JSON.parse(data)); } catch { /* 깨진 메시지는 무시 */ }
    if (this.peers.has(ws)) ws.serializeAttachment(me);
  }

  webSocketClose(ws) {
    // 닫힘 때문에 잠에서 깨면 이 연결은 이미 '닫는 중'이라 목록에 없다 → 붙여 둔 정보로 보낸다
    const me = this.peers.get(ws) || ws.deserializeAttachment();
    if (me) { this.peers.set(ws, me); this.drop(ws, me); }
    else try { ws.close(1000); } catch { /* 이미 닫힘 */ }
  }

  webSocketError(ws) { this.webSocketClose(ws); }

  /** 아무도 안 움직여도 가끔 깨어 조용한 연결을 치운다. 0명이면 다시 예약하지 않는다 */
  alarm() {
    if (this.sweep()) this.sendWhere(true);
    if (this.peers.size) this.state.storage.setAlarm(Date.now() + SWEEP_MS);
  }

  countIp(ip) {
    let n = 0;
    for (const p of this.peers.values()) if (p.ip === ip) n++;
    return n;
  }

  onMessage(ws, me, m) {
    me.seen = Date.now();
    if (m.t === 'hi') {
      me.name = cleanName(m.name);
      const slug = typeof m.slug === 'string' ? m.slug.slice(0, 40) : '';
      if (slug !== me.slug) me.at = false;
      me.slug = slug;
      if (typeof m.x === 'number') this.setPos(me, m);   // 새 화면은 첫인사에 위치를 같이 보낸다
      // 같은 동네 사람들에게 나를 알리고, 나에게는 그들을 알려 준다
      this.introduce(ws, me);
      this.sendWhere(true);
      return;
    }
    if (m.t === 'place') {
      const next = typeof m.slug === 'string' ? m.slug.slice(0, 40) : '';
      if (next === me.slug) return;
      this.tellOthers(ws, me, { t: 'left', id: me.id });   // 옛 동네에서 사라지고
      me.slug = next;
      me.at = false;                                       // 새 동네에서의 위치는 아직 모른다
      this.introduce(ws, me);                              // 새 동네에 나타난다
      this.sendWhere(true);
      return;
    }
    if (m.t === 'p') {
      this.setPos(me, m);
      // 같은 동네 사람에게만 보낸다. 다른 동네는 서로 다른 세계다.
      const msg = JSON.stringify(this.posOf(me));
      for (const [w, p] of this.peers) {
        if (w !== ws && p.slug === me.slug) this.raw(w, msg);
      }
      this.sendWhere(false);
      return;
    }
  }

  setPos(me, m) {
    me.x = num(m.x, -20000, 20000);
    me.y = num(m.y, -200, 4000);
    me.z = num(m.z, -20000, 20000);
    me.yaw = num(m.yaw, -100, 100);
    me.st = m.st === 2 ? 2 : m.st === 1 ? 1 : 0;
    me.at = true;
  }

  posOf(p) {
    return {
      t: 'p', id: p.id,
      x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2),
      yaw: +p.yaw.toFixed(3), st: p.st,
    };
  }

  /** 같은 동네 사람들과 서로 소개한다. 위치를 알면 같이 보낸다 — 이름만 보내면 원점에 서 있는 것으로 보인다 */
  introduce(ws, me) {
    this.tellOthers(ws, me, { t: 'join', id: me.id, name: me.name });
    if (me.at) this.tellOthers(ws, me, this.posOf(me));
    for (const [w, p] of this.peers) {
      if (w === ws || p.slug !== me.slug) continue;
      this.send(ws, { t: 'join', id: p.id, name: p.name });
      if (p.at) this.send(ws, this.posOf(p));
    }
  }

  /** 연결마다 초당 메시지 수 (토큰 통) */
  allow(me) {
    const now = Date.now();
    me.tok = Math.min(BURST, me.tok + (now - me.tt) / 1000 * RATE);
    me.tt = now;
    if (me.tok < 1) return false;
    me.tok -= 1;
    return true;
  }

  drop(ws, me, code = 1000, why = '') {
    if (!this.remove(ws, me, code, why)) return;
    this.sendWhere(true);
  }

  remove(ws, me, code, why) {
    if (!this.peers.delete(ws)) return false;
    try { ws.serializeAttachment(null); } catch { /* 이미 닫힘 */ }
    try { ws.close(code, why); } catch { /* 이미 닫힘 */ }
    this.tellOthers(ws, me, { t: 'left', id: me.id });
    if (!this.peers.size) this.state.storage.deleteAlarm();   // 아무도 없으면 깰 일도 남기지 않는다
    return true;
  }

  /** 오래 조용한 연결은 정리한다(브라우저가 그냥 죽으면 close 가 안 올 수 있다) */
  sweep() {
    const now = Date.now();
    let n = 0;
    for (const [w, p] of [...this.peers]) {
      const ping = this.state.getWebSocketAutoResponseTimestamp(w);   // PING 은 서버를 안 깨우고 시각만 남긴다
      const seen = Math.max(p.seen, ping ? ping.getTime() : 0);
      if (now - seen > (ping ? IDLE_MS : IDLE_OLD_MS) && this.remove(w, p, 1000, 'idle')) n++;
    }
    return n;
  }

  /** 같은 동네의 다른 사람들에게만 */
  tellOthers(ws, me, obj) {
    const s = JSON.stringify(obj);
    for (const [w, p] of this.peers) {
      if (w !== ws && p.slug === me.slug) this.raw(w, s);
    }
  }

  /** "지금 누가 어느 동네에 있나" — 이게 없으면 서로 영영 못 만난다.
   *  1km² 짜리 동네가 여럿인데 순전히 우연에 맡기면 마주칠 일이 없다. */
  sendWhere(force) {
    const now = Date.now();
    if (!force && now - this.lastWhere < TICK_MS) return;
    this.lastWhere = now;

    this.sweep();

    const list = [];
    for (const p of this.peers.values()) list.push({ id: p.id, name: p.name, slug: p.slug });
    const s = JSON.stringify({ t: 'where', people: list });
    for (const w of this.peers.keys()) this.raw(w, s);
  }

  send(ws, obj) { this.raw(ws, JSON.stringify(obj)); }
  raw(ws, s) { try { ws.send(s); } catch { /* 끊긴 연결 */ } }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response('ok', { headers: cors() });
    }
    if (url.pathname !== '/ws') {
      return new Response('여기는 위치만 주고받는 서버입니다. /ws 로 접속하세요.', {
        status: 404, headers: cors(),
      });
    }
    const origin = request.headers.get('Origin');
    if (origin && !ORIGIN_OK.test(origin)) return new Response('forbidden origin', { status: 403, headers: cors() });
    // 방 이름 하나만 쓴다. 사람이 몇 명 수준이라 나눌 이유가 없다.
    const id = env.WORLD.idFromName('world-v1');
    return env.WORLD.get(id).fetch(request);
  },
};

function cors() {
  return {
    'access-control-allow-origin': '*',
    'content-type': 'text/plain; charset=utf-8',
  };
}
