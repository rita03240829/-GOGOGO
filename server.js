// 頂埔→三峽 即時公車（TDX 代理）。需 Node 18+，不需安裝套件。
// 啟動：TDX_ID=你的ClientID TDX_SECRET=你的ClientSecret node server.js
const http = require('http'), fs = require('fs'), path = require('path');
const { TDX_ID, TDX_SECRET, PORT = 3000 } = process.env;
const BASE = 'https://tdx.transportdata.tw/api/basic/v2/Bus';
const CITY = 'NewTaipei';
const ROUTES = ['705', '706', '812'];

let token = null, tokenExp = 0;
async function getToken() {
  if (token && Date.now() < tokenExp) return token;
  const r = await fetch('https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: TDX_ID, client_secret: TDX_SECRET })
  });
  if (!r.ok) throw new Error('取得 token 失敗 ' + r.status);
  const j = await r.json();
  token = j.access_token; tokenExp = Date.now() + (j.expires_in - 300) * 1000;
  return token;
}
async function tdx(p) {
  const r = await fetch(`${BASE}/${p}${p.includes('?') ? '&' : '?'}$format=JSON`, { headers: { authorization: 'Bearer ' + await getToken() } });
  if (!r.ok) throw new Error(`TDX ${r.status} ${p}`);
  return r.json();
}
const nm = o => (o && (o.Zh_tw || o.Zh)) || '';

// 站序每小時快取一次；即時資料快取 15 秒（多人同時開也不會超過 TDX 呼叫上限）
const cache = {};
async function cached(key, ttl, fn) {
  const c = cache[key];
  if (c && Date.now() - c.t < ttl) return c.v;
  const v = await fn(); cache[key] = { t: Date.now(), v }; return v;
}

async function section(route, pick, key) {
  const dir = pick.Direction;
  const f = `$filter=Direction eq ${dir}`;
  const [near, eta] = await Promise.all([
    cached('near' + route + dir, 15e3, () => tdx(`RealTimeNearStop/City/${CITY}/${encodeURIComponent(route)}?${f}`)),
    cached('eta' + route + dir, 15e3, () => tdx(`EstimatedTimeOfArrival/City/${CITY}/${encodeURIComponent(route)}?${f}`))
  ]);
  const etaRows = eta.filter(e => e.Direction === dir);
  const etaBySeq = {};
  etaRows.forEach(e => { (etaBySeq[e.StopSequence] = etaBySeq[e.StopSequence] || []).push(e); });
  const stops = pick.Stops.map(s => {
    const e = (etaBySeq[s.StopSequence] || []).sort((a, b) => (a.EstimateTime ?? 1e9) - (b.EstimateTime ?? 1e9))[0];
    return { seq: s.StopSequence, uid: s.StopUID, name: nm(s.StopName), eta: e ? e.EstimateTime ?? null : null, status: e ? e.StopStatus : null };
  });
  const seqOf = {}, seqByUid = {};
  stops.forEach(s => { seqOf[s.name] = s.seq; seqByUid[s.uid] = s.seq; });
  const buses = [];
  near.filter(b => b.Direction === dir && b.PlateNumb && b.PlateNumb !== '-1').forEach(b => {
    const seq = seqByUid[b.StopUID] ?? seqOf[nm(b.StopName)] ?? b.StopSequence;
    buses.push({ plate: b.PlateNumb, seq, name: nm(b.StopName), arriving: b.A2EventType === 1, src: 'near' });
  });
  const have = new Set(buses.map(b => b.plate)), nextByPlate = {};
  etaRows.forEach(e => {
    if (!e.PlateNumb || e.PlateNumb === '-1' || e.EstimateTime == null || have.has(e.PlateNumb)) return;
    if (!nextByPlate[e.PlateNumb] || e.StopSequence < nextByPlate[e.PlateNumb].StopSequence) nextByPlate[e.PlateNumb] = e;
  });
  Object.entries(nextByPlate).forEach(([plate, e]) => {
    const st = stops.find(x => x.seq === Math.max(stops[0].seq, e.StopSequence - 1)) || stops[0];
    buses.push({ plate, seq: st.seq, name: st.name, arriving: false, src: 'eta' });
  });
  return { key, direction: dir, from: stops[0].name, to: stops[stops.length - 1].name, stops, buses,
    debug: { nearDir: near.filter(b => b.Direction === dir).length, etaDir: etaRows.length } };
}

async function build(route) {
  const sor = await cached('sor' + route, 3600e3, () => tdx(`StopOfRoute/City/${CITY}/${encodeURIComponent(route)}`));
  const longest = list => list.reduce((m, x) => (!m || x.Stops.length > m.Stops.length ? x : m), null);
  const idx = (s, k) => s.Stops.map(x => nm(x.StopName)).findIndex(n => n.includes(k));
  const lastIdx = (s, k) => s.Stops.map(x => nm(x.StopName).includes(k)).lastIndexOf(true);
  // 去程：經過頂埔、之後到三峽
  const goCand = sor.filter(s => idx(s, '頂埔') >= 0 && lastIdx(s, '三峽') > idx(s, '頂埔'));
  const go = longest(goCand) || longest(sor.filter(s => s.Direction === 0));
  // 返程：同路線的另一個方向（完整站牌）
  const backCand = sor.filter(s => go && s.Direction !== go.Direction);
  const back = longest(backCand.filter(s => idx(s, '三峽') >= 0 && lastIdx(s, '頂埔') > idx(s, '三峽'))) || longest(backCand);
  if (!go) throw new Error(route + ' 查無站牌資料');
  const dirs = [await section(route, go, 'go')];
  if (back) dirs.push(await section(route, back, 'back'));
  return { route, updated: new Date().toISOString(), dirs };
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/route') {
    const route = u.searchParams.get('r');
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (!ROUTES.includes(route)) { res.statusCode = 400; return res.end('{"error":"bad route"}'); }
    try { res.end(JSON.stringify(await build(route))); }
    catch (e) { res.statusCode = 502; res.end(JSON.stringify({ error: e.message })); }
    return;
  }
  const file = path.join(__dirname, 'public', u.pathname === '/' ? 'index.html' : u.pathname);
  if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file)) { res.statusCode = 404; return res.end('404'); }
  res.setHeader('content-type', file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain');
  fs.createReadStream(file).pipe(res);
}).listen(PORT, () => console.log('http://localhost:' + PORT));
