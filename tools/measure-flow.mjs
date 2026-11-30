// 日本語圏リレーの直近24時間の kind 1 流量を数える(読み取りのみ。REQ を投げて EOSE で閉じる)
const RELAYS = ["wss://yabu.me","wss://relay-jp.nostr.wirednet.jp","wss://relay-jp.shino3.net","wss://r.kojira.io","wss://nrelay-jp.c-stellar.net"];
const HOURS = 24, LIMIT = 1000;
const now = Math.floor(Date.now()/1000), end = now - (now % 3600);
const events = new Map(); const perRelay = {}; const capped = {};
function fetchWindow(ws, since, until) {
  return new Promise((resolve) => {
    const sub = "m" + since; let n = 0; let oldest = until;
    const t = setTimeout(() => { ws.removeEventListener("message", on); resolve({ n, oldest, timeout: true }); }, 15000);
    const on = (m) => { let d; try { d = JSON.parse(m.data); } catch { return; }
      if (d[1] !== sub) return;
      if (d[0] === "EVENT") { const e = d[2]; n++; if (e.created_at < oldest) oldest = e.created_at;
        if (!events.has(e.id)) events.set(e.id, { p: e.pubkey, t: e.created_at, len: [...(e.content||"")].length, reply: e.tags.some(x => x[0]==="e"), tags: e.tags.filter(x=>x[0]==="t").length, url: /https?:\/\//.test(e.content||""), relays: 1 }); else events.get(e.id).relays++; }
      else if (d[0] === "EOSE" || d[0] === "CLOSED") { clearTimeout(t); ws.removeEventListener("message", on); try { ws.send(JSON.stringify(["CLOSE", sub])); } catch {} resolve({ n, oldest }); } };
    ws.addEventListener("message", on);
    ws.send(JSON.stringify(["REQ", sub, { kinds: [1], since, until, limit: LIMIT }]));
  });
}
async function run(url) {
  perRelay[url] = 0; capped[url] = 0;
  const ws = new WebSocket(url);
  const ok = await new Promise(r => { ws.addEventListener("open", () => r(true)); ws.addEventListener("error", () => r(false)); setTimeout(() => r(false), 10000); });
  if (!ok) { perRelay[url] = "接続失敗"; return; }
  for (let h = 0; h < HOURS; h++) {
    let since = end - (h+1)*3600, until = end - h*3600 - 1;
    for (let page = 0; page < 6; page++) {
      const r = await fetchWindow(ws, since, until);
      perRelay[url] += r.n;
      if (r.n < LIMIT * 0.95 && r.n < 480) break;       // 上限に当たっていなければ次の時間帯へ
      if (r.n === 0 || r.oldest <= since) break;
      capped[url]++; until = r.oldest - 1;                // 上限に当たったら古い側へ続きを取りに行く
    }
    await new Promise(r => setTimeout(r, 120));
  }
  ws.close();
}
await Promise.all(RELAYS.map(run));
const all = [...events.values()];
const byHour = Array(HOURS).fill(0); for (const e of all) { const h = Math.floor((end-1 - e.t)/3600); if (h>=0 && h<HOURS) byHour[h]++; }
const authors = new Map(); for (const e of all) authors.set(e.p, (authors.get(e.p)||0)+1);
const top = [...authors.values()].sort((a,b)=>b-a);
const lens = all.map(e=>e.len).sort((a,b)=>a-b); const sum = lens.reduce((a,b)=>a+b,0);
const q = p => lens[Math.floor(lens.length*p)] ?? 0;
console.log(JSON.stringify({ window_end_utc: new Date(end*1000).toISOString(), hours: HOURS, per_relay_received: perRelay, paged_windows: capped,
  unique_kind1: all.length, unique_authors: authors.size, per_hour_min: Math.min(...byHour), per_hour_max: Math.max(...byHour), per_hour_latest_first: byHour,
  chars_total: sum, chars_avg: Math.round(sum/all.length), chars_p50: q(0.5), chars_p90: q(0.9), chars_p99: q(0.99),
  replies: all.filter(e=>e.reply).length, with_hashtag: all.filter(e=>e.tags>0).length, with_url: all.filter(e=>e.url).length,
  top10_authors_posts: top.slice(0,10), top10_share: +(top.slice(0,10).reduce((a,b)=>a+b,0)/all.length).toFixed(3), authors_1post: top.filter(x=>x===1).length,
  seen_on_1_relay: all.filter(e=>e.relays===1).length }, null, 1));
