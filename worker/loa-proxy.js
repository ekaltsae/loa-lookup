// LOA lookup 중계 서버 (Cloudflare Worker)
// - 로스트아크 API 키는 코드에 넣지 않고, Worker 설정의 비밀값 LOA_KEY에 저장합니다.
// - https://ekaltsae.github.io 에서 온 요청만 받습니다.
// - 캐릭터 조회는 누구나 검색할 수 있습니다. API 한도(분당 100회)를 지키려고 7명 외 이름은 분당 횟수를 제한합니다.
// - 전투 분석·숙제 저장은 바로가기 7명, 업적 점수는 7명과 그 원정대만 됩니다.
// - 업적 점수: 공식 전투정보실 페이지에서 캐릭터당 하루 1번 읽어 KV에 저장합니다.
// - 바로가기 7명은 마지막 조회 결과를 KV에 두었다가 /snap/이름 으로 바로 내줍니다(게임 서버를 기다리지 않음).
// - 전투력 기록: 바로가기 7명이 조회될 때 그날(한국 시간) 가장 높은 전투력을 KV에 남기고 /cp 로 내줍니다.
// - 전투분석기: 이미지를 Workers AI(env.AI)로 읽고, 기록은 KV(env.REC)에 저장합니다.
//   기록 저장·삭제는 캐릭터별 4자리 비밀번호로 보호합니다. 이미지는 저장하지 않습니다.

const API = 'https://developer-lostark.game.onstove.com';
const SITE = 'https://ekaltsae.github.io';
const CREW = ['왈왈', '현범', '위잉철컥끼얏호우', '초구', '1격은워로드님', '쿄뵤', '밍삐'];
const MODELS = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/qwen/qwen3.8-27b'];
const AI_PER_DAY = 40;        // 접속 주소(IP)당 하루 이미지 분석 횟수
const MAX_IMAGES = 4;         // 한 번에 올릴 수 있는 이미지 수
const MAX_IMAGE_CHARS = 3_000_000; // data URL 길이 제한(약 2.2MB)
const MAX_RECORDS = 60;       // 캐릭터당 보관 기록 수

const cors = {
  'Access-Control-Allow-Origin': SITE,
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'accept, content-type',
  'Vary': 'Origin'
};

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' }
});

// 같은 요청을 잠깐 기억해 두어 로스트아크 API 호출 수를 줄입니다.
const mem = new Map();
// 붙여넣을 때 앞뒤 공백·줄바꿈·다른 글자가 섞여도 키 부분(xxx.yyy.zzz)만 골라 씁니다.
const keyOf = env => {
  const m = String(env.LOA_KEY || '').match(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  return m ? m[0] : '';
};
async function cached(u, env, ttlSec) {
  const hit = mem.get(u);
  if (hit && Date.now() - hit.t < ttlSec * 1000) return hit;
  const r = await fetch(u, {
    headers: { accept: 'application/json', authorization: 'bearer ' + keyOf(env) }
  });
  const v = { t: Date.now(), status: r.status, body: await r.text() };
  if (r.ok) {
    mem.set(u, v);
    if (mem.size > 300) mem.delete(mem.keys().next().value);
  }
  return v;
}

// 7명 저장본: 내용이 바뀌었을 때만, 최소 10분 간격으로 KV에 씁니다(하루 쓰기 한도 보호).
const kept = new Map();
async function keep(env, kind, name, v) {
  if (!env.REC || v.kept) return;
  v.kept = true;
  const key = `snap:${kind}:${name}`;
  try {
    const h = [...new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(v.body)))].map(b => b.toString(16).padStart(2, '0')).join('');
    let old = kept.get(key);
    if (!old) { const g = await env.REC.getWithMetadata(key, 'stream'); if (g.value) await g.value.cancel(); old = g.metadata; }
    if (old && (old.h === h || Date.now() - old.t < 600000)) { kept.set(key, old); return; }
    const meta = { h, t: Date.now() };
    await env.REC.put(key, v.body, { metadata: meta });
    kept.set(key, meta);
  } catch (e) { /* 저장본은 없어도 조회에는 지장이 없습니다 */ }
}
async function snap(req, env, url) {
  if (req.method !== 'GET') return json({ error: 'method' }, 405);
  let name;
  try { name = decodeURIComponent(url.pathname.slice('/snap/'.length)).normalize('NFC'); } catch (e) { return json({ error: 'path' }, 404); }
  if (!CREW.includes(name) || !env.REC) return json({ error: 'not_allowed' }, 403);
  const [a, s, h] = await Promise.all([env.REC.getWithMetadata(`snap:a:${name}`), env.REC.get(`snap:s:${name}`), env.REC.get(`achv:${name}`)]);
  if (!a.value) return json({ error: 'not_found' }, 404);
  return new Response(`{"t":${(a.metadata && a.metadata.t) || 0},"armory":${a.value},"siblings":${s || '[]'},"ach":${h || 'null'}}`, {
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

// ===== 전투력 기록: 캐릭터마다 [날짜, 전투력, 아이템 레벨]을 하루 한 줄씩 =====
// 기록 기능을 만들기 전에 확인해 둔 값
const CP_SEED = {
  // 왈왈: 본인이 준 전투력 추이 도표(12/24~1/1). 12/31은 사이트에서 확인한 값이 더 높아 그 값을 쓴다(도표는 18045.08)
  '왈왈': [['2026-12-24', 15850.28, 0], ['2026-12-25', 16503.52, 1818.75], ['2026-12-26', 16729.14, 0], ['2026-12-27', 17218.12, 0], ['2026-12-28', 17318, 0], ['2026-12-29', 17456, 0], ['2026-12-30', 17908.48, 1820.31], ['2026-12-31', 18191.35, 0], ['2027-01-01', 18700, 0]],
  // 현범: 본인 전투력 추이 도표(12/25~1/1). 도표에 없는 12/30은 사이트에서 확인한 값
  '현범': [['2026-12-25', 15225.87, 0], ['2026-12-27', 15273.92, 0], ['2026-12-28', 15370.3, 0], ['2026-12-30', 15349.31, 1818.43], ['2026-12-31', 16197.88, 0], ['2027-01-01', 16616.21, 0]],
  '위잉철컥끼얏호우': [['2026-12-30', 20251.62, 1820], ['2026-12-31', 21072.48, 1821.25]],
  '초구': [['2026-12-30', 13990.97, 1814.68], ['2026-12-31', 15054.67, 1817.5]],
  '1격은워로드님': [['2026-12-30', 11384.41, 1807.18], ['2026-12-31', 11384.41, 1807.18]],
  '쿄뵤': [['2026-12-30', 12044.87, 1805.62], ['2026-12-31', 12448.07, 1809.68]],
  '밍삐': [['2026-12-30', 11831.41, 1816.56]]
};
const CP_DAYS = 1100; // 캐릭터당 보관 일수
const kstDay = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
const cpSeen = new Map(); // 이름 → 오늘 저장한 값(같은 값을 다시 쓰지 않음)
let cpSwept = 0;
const cpRead = async (env, name) => (await env.REC.get(`cp:${name}`, 'json')) || [];
async function cpNote(env, name, body) {
  if (!env.REC) return;
  const g = k => { const m = body.match(new RegExp(`"${k}"\\s*:\\s*"([\\d,.]+)"`)); return m ? parseFloat(m[1].replace(/,/g, '')) : 0; };
  const v = g('CombatPower'), lv = g('ItemAvgLevel'), d = kstDay(), seen = cpSeen.get(name);
  if (!(v > 0) || (seen && seen.d === d && seen.v >= v)) return;
  try {
    const list = await cpRead(env, name), last = list[list.length - 1];
    if (last && last[0] === d) {
      if (last[1] >= v) { cpSeen.set(name, { d, v: last[1] }); return; }
      last[1] = v; last[2] = lv;
    } else list.push([d, v, lv]);
    while (list.length > CP_DAYS) list.shift();
    await env.REC.put(`cp:${name}`, JSON.stringify(list));
    cpSeen.set(name, { d, v });
  } catch (e) { /* 기록을 못 남겨도 조회에는 지장이 없습니다 */ }
}
const cpFetch = async (env, name) => { const v = await cached(`${API}/armories/characters/${encodeURIComponent(name)}/profiles`, env, 600); if (v.status === 200) await cpNote(env, name, v.body); };
async function cpLog(req, env, ctx) {
  if (req.method !== 'GET') return json({ error: 'method' }, 405);
  if (!env.REC) return json({ error: 'not_ready' }, 500);
  const d = kstDay(), lists = await Promise.all(CREW.map(n => cpRead(env, n)));
  // 오늘 기록이 없는 캐릭터는 바로 읽고, 나머지는 한 시간에 한 번 뒤에서 읽는다
  const none = CREW.filter((n, i) => !(lists[i].length && lists[i][lists[i].length - 1][0] === d));
  if (none.length && keyOf(env)) { await Promise.all(none.map(n => cpFetch(env, n).catch(() => {}))); await Promise.all(none.map(async n => { lists[CREW.indexOf(n)] = await cpRead(env, n); })); }
  else if (Date.now() - cpSwept > 3600000 && keyOf(env)) { cpSwept = Date.now(); ctx.waitUntil(Promise.all(CREW.map(n => cpFetch(env, n).catch(() => {})))); }
  const log = {};
  CREW.forEach((n, i) => { const m = new Map((CP_SEED[n] || []).map(x => [x[0], x])); for (const x of lists[i]) { const o = m.get(x[0]); if (!o || o[1] <= x[1]) m.set(x[0], x); else if (!o[2]) m.set(x[0], [o[0], o[1], x[2]]); } log[n] = [...m.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1)); });
  return json({ log });
}

// 7명 외 이름을 새로 불러올 때만 셉니다(기억해 둔 응답은 세지 않음). 서버 인스턴스마다 따로 세는 대략적인 제한입니다.
const GUEST_PER_IP = 24, GUEST_TOTAL = 60; // 1분 기준
let win = { t: 0, total: 0, ip: new Map() };
function guestOk(req) {
  const now = Date.now();
  if (now - win.t > 60000) win = { t: now, total: 0, ip: new Map() };
  const ip = req.headers.get('CF-Connecting-IP') || 'x', n = win.ip.get(ip) || 0;
  if (n >= GUEST_PER_IP || win.total >= GUEST_TOTAL) return false;
  win.ip.set(ip, n + 1); win.total++;
  return true;
}

async function allowed(name, env) {
  if (CREW.includes(name)) return true;
  for (const c of CREW) {
    const v = await cached(`${API}/characters/${encodeURIComponent(c)}/siblings`, env, 3600);
    if (v.status !== 200) continue;
    let list = null;
    try { list = JSON.parse(v.body); } catch (e) {}
    if (Array.isArray(list) && list.some(x => x && x.CharacterName === name)) return true;
  }
  return false;
}

// ===== 전투분석기 =====
const PROMPT = `이 이미지는 게임 로스트아크의 '전투 분석기' 화면 캡처입니다. 화면 여러 개가 세로로 이어 붙어 있을 수 있으니 보이는 화면을 모두 읽으세요.
화면 종류: '종합'(맨 위 큰 칸 4개와 '추가 정보' 목록), '공격'(공격 정보: 스킬별 피해 표), '지원'(지원 정보: 스킬별 조력 피해 표), '타임라인'(그래프).
숫자는 계산하거나 단위를 바꾸지 말고 화면에 보이는 글자 그대로 문자열로 옮기세요. 예: "7,246.19억", "467.82만", "2.25조", "2,257,587,687,670", "94.49%", "05 : 51".
아래 JSON 하나로만 답하세요. 설명 문장이나 코드 블록 표시는 쓰지 마세요.
{
  "page": "종합" 또는 "공격" 또는 "지원" 또는 "타임라인" (위쪽 탭 중 밝게 선택된 것),
  "content": "왼쪽 위 콘텐츠·보스 이름 그대로 (예: 죽음의 계율자, 벨가르딘 [나이트메어] 1관문)",
  "recorded_at": "오른쪽 위 기록 정보 날짜·시간 그대로 (예: 2026.12.30 21:04:30)",
  "duration": "'전투 시간' 글자 그대로 (예: 05 : 51). 안 보이면 빈 문자열",
  "role": "support" (맨 위 첫 칸 이름이 '조력 피해량'이면) 또는 "dealer",
  "total_damage": "맨 위 첫 칸 아래쪽 작은 숫자 그대로 (예: 2,257,587,687,670)",
  "dps": "'초당 피해량' 또는 '초당 조력 피해량' 값 그대로 (예: 64.31억)",
  "cards": [ {"label": "맨 위 큰 칸의 이름 그대로 (예: 낙인 유효율)", "value": "그 칸의 큰 값 그대로 (예: 99.97%)"} ],
  "metrics": [ {"label": "추가 정보 목록의 항목 이름 그대로", "value": "값 그대로"} ],
  "skills": [ {"name": "표의 스킬 이름", "damage": "피해량 칸 그대로", "share": "피해량 지분 칸 그대로", "casts": "사용 횟수 칸 그대로", "cooldown_ratio": "쿨타임 비율 칸 그대로", "crit": "치명타 적중률 칸 그대로"} ],
  "assists": [ {"name": "표의 스킬 이름", "assist_damage": "조력 피해량 칸 그대로", "assist_share": "조력 피해량 지분 칸 그대로", "heal_share": "파티 회복 지분 칸 그대로", "shield_share": "피해 감소 지분 칸 그대로"} ]
}
규칙: cards에는 '종합' 화면 맨 위 큰 칸 4개를 왼쪽부터 모두 넣으세요. metrics에는 '종합' 화면의 '추가 정보' 목록만 넣되, 왼쪽 줄과 오른쪽 줄을 모두 위에서부터 빠짐없이 넣으세요. 서포터의 '추가 정보'에는 보통 낙인 가동률, 서포터 공격력 증가 가동률, 서포터 피해 증가 가동률 I, 서포터 피해 증가 가동률 II, 파티 회복량, 피해 감소량, 부위 파괴, 초당 조력 피해량, 1분 조력 피해량, 1분 초당 조력 피해량, 서포터 피해 증가 유효율 II, 받은 피해량, 무력화, 카운터 성공 횟수가 있고, 딜러는 치명타 적중률, 백어택 적중률, 헤드어택 적중률, 초당 피해량 등이 있습니다. 화면에 실제로 보이는 항목만 넣으세요. '공격'·'지원' 표의 칸 값은 metrics에 넣지 마세요.
skills에는 '공격' 표의 줄을, 그리고 '지원' 표에 '사용 횟수' 칸이 있으면 그 줄의 이름과 casts만 넣으세요. assists에는 '지원' 표의 줄을 넣으세요.
화면에 없는 값은 null 또는 빈 배열로 두고 지어내지 마세요. '-'는 null입니다. 표의 줄은 위에서부터 보이는 순서대로 전부 읽으세요.`;

const num = v => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  let s = String(v).replace(/,/g, '').trim();
  let mul = 1;
  if (/조/.test(s)) { mul = 1e12; s = s.replace(/조.*/, ''); }
  else if (/억/.test(s)) { mul = 1e8; s = s.replace(/억.*/, ''); }
  else if (/만/.test(s)) { mul = 1e4; s = s.replace(/만.*/, ''); }
  const n = parseFloat(s.replace(/[^\d.-]/g, ''));
  return isFinite(n) ? Math.round(n * mul * 100) / 100 : null;
};
// '05 : 51' → 351초
const dur = v => { const m = String(v ?? '').match(/(\d+)\s*[:분]\s*(\d+)/); return m ? +m[1] * 60 + +m[2] : null; };
function firstJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}
function clean(o) {
  if (!o || typeof o !== 'object') return null;
  const out = {
    page: ['종합', '공격', '지원', '타임라인'].includes(o.page) ? o.page : '',
    content: String(o.content || '').slice(0, 60),
    recorded_at: String(o.recorded_at || '').slice(0, 30),
    role: o.role === 'support' ? 'support' : 'dealer',
    duration_s: dur(o.duration) ?? num(o.duration_s), total_damage: num(o.total_damage), dps: num(o.dps),
    metrics: [...(Array.isArray(o.cards) ? o.cards.slice(1) : []), ...(Array.isArray(o.metrics) ? o.metrics : [])].slice(0, 40).map(m => ({ label: String(m && m.label || '').slice(0, 40), value: num(m && m.value) })).filter(m => m.label && m.value != null),
    skills: (Array.isArray(o.skills) ? o.skills : []).slice(0, 40).map(k => ({
      name: String(k && k.name || '').slice(0, 40), damage: num(k && k.damage), share: num(k && k.share), casts: num(k && k.casts),
      cooldown_ratio: num(k && k.cooldown_ratio), crit: num(k && k.crit), head: num(k && k.head), back: num(k && k.back)
    })).filter(k => k.name),
    assists: (Array.isArray(o.assists) ? o.assists : []).slice(0, 30).map(k => ({
      name: String(k && k.name || '').slice(0, 40), assist_damage: num(k && k.assist_damage), assist_share: num(k && k.assist_share),
      heal_share: num(k && k.heal_share), shield_share: num(k && k.shield_share)
    })).filter(k => k.name)
  };
  return out;
}
async function readImage(env, dataUrl) {
  let lastErr = '';
  for (const model of MODELS) {
    try {
      const r = await env.AI.run(model, {
        messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url: dataUrl } }] }],
        max_tokens: 2500, temperature: 0
      });
      const text = typeof r === 'string' ? r : (r && (r.response ?? (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content)));
      const parsed = clean(typeof text === 'object' ? text : firstJson(text));
      if (parsed) return { model, data: parsed };
      lastErr = 'parse';
    } catch (e) { lastErr = String(e && e.message || e).slice(0, 200); }
  }
  return { error: lastErr || 'ai' };
}

// 비밀번호: 캐릭터마다 무작위 소금값을 붙여 SHA-256으로 저장. 1시간에 8번 틀리면 잠금
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function hashPin(name, pin, salt) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}:${name}:${pin}`)));
}
async function checkPin(env, name, pin) {
  if (!/^\d{4}$/.test(String(pin || ''))) return { ok: false, error: 'pin_format' };
  const failKey = `fail:${name}`;
  const fails = parseInt(await env.REC.get(failKey) || '0', 10);
  if (fails >= 8) return { ok: false, error: 'pin_locked' };
  const saved = await env.REC.get(`pin:${name}`, 'json');
  if (!saved) {
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    await env.REC.put(`pin:${name}`, JSON.stringify({ salt, hash: await hashPin(name, pin, salt) }));
    return { ok: true, created: true };
  }
  if (await hashPin(name, pin, saved.salt) === saved.hash) return { ok: true };
  await env.REC.put(failKey, String(fails + 1), { expirationTtl: 3600 });
  return { ok: false, error: 'pin_wrong', left: Math.max(0, 7 - fails) };
}
const readRecords = async (env, name) => (await env.REC.get(`rec:${name}`, 'json')) || [];

async function fight(req, env, url) {
  if (!env.REC || !env.AI) return json({ error: 'not_ready' }, 500);
  const parts = url.pathname.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p).normalize('NFC'); } catch (e) { return ''; } });
  const [, action, name, id] = parts; // fight / analyze|records / name / id
  if (!CREW.includes(name)) return json({ error: 'not_allowed' }, 403);

  if (action === 'analyze' && req.method === 'POST' && !id) {
    const ip = req.headers.get('CF-Connecting-IP') || 'x';
    const dayKey = `ai:${ip}:${new Date().toISOString().slice(0, 10)}`;
    const used = parseInt(await env.REC.get(dayKey) || '0', 10);
    let body; try { body = await req.json(); } catch (e) { return json({ error: 'body' }, 400); }
    const images = (Array.isArray(body && body.images) ? body.images : []).filter(x => typeof x === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(x));
    if (!images.length) return json({ error: 'no_image' }, 400);
    if (images.length > MAX_IMAGES) return json({ error: 'too_many' }, 400);
    if (images.some(x => x.length > MAX_IMAGE_CHARS)) return json({ error: 'too_big' }, 413);
    if (used + images.length > AI_PER_DAY) return json({ error: 'daily_limit' }, 429);
    await env.REC.put(dayKey, String(used + images.length), { expirationTtl: 172800 });
    const results = await Promise.all(images.map(img => readImage(env, img)));
    return json({ results });
  }

  if (action === 'records' && !id && req.method === 'GET') return json({ records: await readRecords(env, name), hasPin: !!(await env.REC.get(`pin:${name}`)) });

  if (action === 'records' && !id && req.method === 'POST') {
    let body; try { body = await req.json(); } catch (e) { return json({ error: 'body' }, 400); }
    const p = await checkPin(env, name, body && body.pin);
    if (!p.ok) return json(p, 403);
    const rec = body && body.record;
    if (!rec || typeof rec !== 'object') return json({ error: 'record' }, 400);
    const text = JSON.stringify(rec);
    if (text.length > 60000) return json({ error: 'too_big' }, 413);
    const list = await readRecords(env, name);
    const item = { ...rec, id: crypto.randomUUID(), savedAt: new Date().toISOString() };
    list.push(item);
    while (list.length > MAX_RECORDS) list.shift();
    await env.REC.put(`rec:${name}`, JSON.stringify(list));
    return json({ ok: true, id: item.id, created: !!p.created });
  }

  if (action === 'records' && id && req.method === 'DELETE') {
    let body; try { body = await req.json(); } catch (e) { body = {}; }
    const p = await checkPin(env, name, body && body.pin);
    if (!p.ok) return json(p, 403);
    const list = await readRecords(env, name);
    const next = list.filter(r => r.id !== id);
    if (next.length === list.length) return json({ error: 'not_found' }, 404);
    await env.REC.put(`rec:${name}`, JSON.stringify(next));
    return json({ ok: true });
  }
  return json({ error: 'path' }, 404);
}

// ===== 숙제: 6명 본캐별로 원정대 숙제 설정·체크를 저장 (읽기는 모두, 쓰기는 본캐 비밀번호) =====
async function homework(req, env, url) {
  if (!env.REC) return json({ error: 'not_ready' }, 500);
  if (url.pathname === '/hw' && req.method === 'GET') {
    const owners = {}, pins = {};
    await Promise.all(CREW.map(async n => { const [a, b] = await Promise.all([env.REC.get(`hw:${n}`, 'json'), env.REC.get(`pin:${n}`)]); owners[n] = a; pins[n] = !!b; }));
    return json({ owners, pins });
  }
  let name = '';
  try { name = decodeURIComponent(url.pathname.slice(4)).normalize('NFC'); } catch (e) {}
  if (!CREW.includes(name)) return json({ error: 'not_allowed' }, 403);
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let body; try { body = await req.json(); } catch (e) { return json({ error: 'body' }, 400); }
  const p = await checkPin(env, name, body && body.pin);
  if (!p.ok) return json(p, 403);
  const data = body && body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return json({ error: 'record' }, 400);
  const text = JSON.stringify(data);
  if (text.length > 40000) return json({ error: 'too_big' }, 413);
  await env.REC.put(`hw:${name}`, text);
  return json({ ok: true, created: !!p.created });
}

// 업적 점수: 공식 API에 없어 공식 전투정보실 페이지에서 점수·등급만 읽습니다. 캐릭터당 하루 1번만 읽고 KV에 저장합니다.
const ACHV_TTL = 24 * 3600 * 1000;
async function achv(req, env, url) {
  if (req.method !== 'GET') return json({ error: 'method' }, 405);
  let name;
  try { name = decodeURIComponent(url.pathname.slice('/achv/'.length)).normalize('NFC'); } catch (e) { return json({ error: 'path' }, 404); }
  if (!name || name.includes('/')) return json({ error: 'path' }, 404);
  if (!(await allowed(name, env))) return json({ error: 'not_allowed' }, 403);
  const key = 'achv:' + name;
  let old = null;
  try { old = env.REC ? JSON.parse((await env.REC.get(key)) || 'null') : null; } catch (e) {}
  if (old && Date.now() - old.t < ACHV_TTL) return json(old);
  try {
    const r = await fetch('https://lostark.game.onstove.com/Profile/Character/' + encodeURIComponent(name), {
      headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (loa-lookup; daily cache)' }
    });
    const html = await r.text();
    const m = html.match(/class="achievement"[\s\S]{0,800}?achievementgrade_(\d+)\.png[\s\S]{0,400}?class="title"[^>]*>\s*<font[^>]*>\s*([\d,]+)\s*<\/font>\s*<br\s*\/?>\s*<font[^>]*>\s*([^<]+?)\s*<\/font>/);
    if (!r.ok || !m) return old ? json({ ...old, stale: true }) : json({ error: 'not_found' }, 404);
    const v = { t: Date.now(), score: +m[2].replace(/,/g, ''), no: +m[1], grade: m[3] };
    if (env.REC) await env.REC.put(key, JSON.stringify(v), { expirationTtl: 7 * 24 * 3600 });
    return json(v);
  } catch (e) {
    return old ? json({ ...old, stale: true }) : json({ error: 'fetch' }, 502);
  }
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.headers.get('Origin') !== SITE) return json({ error: 'origin' }, 403);
    const url = new URL(req.url);
    if (url.pathname.startsWith('/fight/')) return fight(req, env, url);
    if (url.pathname === '/hw' || url.pathname.startsWith('/hw/')) return homework(req, env, url);
    if (url.pathname.startsWith('/achv/')) return achv(req, env, url);
    if (url.pathname.startsWith('/snap/')) return snap(req, env, url);
    if (url.pathname === '/cp') return cpLog(req, env, ctx);

    if (req.method !== 'GET') return json({ error: 'method' }, 405);
    if (!keyOf(env)) return json({ error: 'no_key' }, 500);
    const m = url.pathname.match(/^\/(armories\/characters|characters)\/([^/]+)(\/siblings|\/profiles)?$/);
    const ok = m && ((m[1] === 'armories/characters' && (!m[3] || m[3] === '/profiles')) || (m[1] === 'characters' && m[3] === '/siblings'));
    if (!ok) return json({ error: 'path' }, 404);

    let name;
    try { name = decodeURIComponent(m[2]).normalize('NFC'); } catch (e) { return json({ error: 'path' }, 404); }
    if (!/^[가-힣A-Za-z0-9]{1,16}$/.test(name)) return json({ error: 'name' }, 400);
    const u = `${API}/${m[1]}/${encodeURIComponent(name)}${m[3] || ''}`, ttl = m[3] === '/profiles' ? 120 : 30; // 검색하면 바로 최신 장비가 보이도록 짧게 기억한다
    const hit = mem.get(u);
    if (!(hit && Date.now() - hit.t < ttl * 1000) && !CREW.includes(name) && !guestOk(req)) return json({ error: 'busy' }, 429);

    const v = await cached(u, env, ttl);
    if (v.status === 200 && m[3] !== '/profiles' && CREW.includes(name)) ctx.waitUntil(keep(env, m[1] === 'characters' ? 's' : 'a', name, v));
    if (v.status === 200 && m[1] === 'armories/characters' && CREW.includes(name)) ctx.waitUntil(cpNote(env, name, v.body));
    return new Response(v.body, {
      status: v.status,
      headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
};
