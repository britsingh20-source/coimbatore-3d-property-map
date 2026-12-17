import { sendPush } from "./push.js";
/**
 * Olivetree Interiors — Closing Desk API (Cloudflare Worker + D1)
 *
 * Secrets (set by the GitHub deploy workflow):
 *   CRM_PIN       PIN shared with Bright + telecaller (header X-Pin)
 *   INGEST_KEY    key for WhatsApp webhooks (?key=...)
 *   META_TOKEN    optional — Page access token, to pull Meta Instant-Form leads
 *   META_PAGE_ID  optional — Facebook Page id that owns the lead forms
 *
 * Routes
 *   GET  /leads                 all leads                         (PIN)
 *   POST /leads   {lead}        create / update one lead          (PIN)
 *   POST /leads/import {leads}  bulk add, dedupe by phone         (PIN)
 *   DELETE /leads/:id                                             (PIN)
 *   POST /ingest?key=..         WhatsApp webhook (Evolution API or WhatsApp Cloud API) or
 *                               generic {name, phone, message, source}
 *   GET  /ingest                WhatsApp Cloud API verify (hub.challenge)
 *   POST /meta/pull             run the Meta lead-form pull now   (PIN)
 * Cron: every 30 min pulls new Meta lead-form leads (if META_TOKEN set).
 */

// PIN and webhook key live in env secrets, or (if not set) in the D1 settings table.
async function setting(env, key) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  return r ? r.value : "";
}
async function crmPin(env) { return env.CRM_PIN || (await setting(env, "pin")); }
async function ingestKey(env) { return env.INGEST_KEY || (await setting(env, "ingest_key")); }

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,X-Pin",
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", ...CORS } });

const normPhone = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.length > 10 && d.startsWith("91")) d = d.slice(2);
  if (d.length > 10 && d.startsWith("0")) d = d.replace(/^0+/, "");
  return d.slice(-10);
};
const nowIso = () => new Date().toISOString();
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const uid = () => "L" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function getLeadByPhone(db, phone) {
  const r = await db.prepare("SELECT data FROM leads WHERE phone=?").bind(phone).first();
  return r ? JSON.parse(r.data) : null;
}
async function saveLead(db, lead) {
  lead.updatedAt = nowIso();
  await db
    .prepare("INSERT INTO leads(id,phone,data,updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET phone=excluded.phone,data=excluded.data,updated_at=excluded.updated_at")
    .bind(lead.id, lead.phone || null, JSON.stringify(lead), lead.updatedAt)
    .run();
  return lead;
}

/** Add an inbound inquiry, or note a new message on an existing lead. */
async function upsertInbound(db, { name, phone, message, source, adTitle }) {
  phone = normPhone(phone);
  if (phone.length !== 10) return { skipped: "bad phone" };
  const at = nowIso();
  const existing = await getLeadByPhone(db, phone);
  if (existing) {
    existing.history = existing.history || [];
    existing.history.push({ at, by: "WhatsApp", outcome: "Customer messaged", summary: (message || "").slice(0, 300) });
    existing.lastInbound = at;
    if (["Lost", "Not Reachable"].includes(existing.stage)) existing.stage = "Contacted";
    existing.nextFollowUp = todayIST(); // they came back — call today
    existing.flag = "Messaged again";
    await saveLead(db, existing);
    return { updated: existing.id };
  }
  const lead = {
    id: uid(), name: name || "", phone, source: source || "WhatsApp",
    adTitle: adTitle || "", firstMessage: (message || "").slice(0, 500),
    createdAt: at, stage: "New", nextFollowUp: todayIST(), attempts: 0,
    history: [{ at, by: source || "WhatsApp", outcome: "New inquiry", summary: (message || "").slice(0, 300) }],
  };
  await saveLead(db, lead);
  return { created: lead.id };
}

/** Pull Instant-Form leads from every lead form on the Page. */
async function pullMeta(env) {
  if (!env.META_TOKEN || !env.META_PAGE_ID) return { ok: false, error: "META_TOKEN / META_PAGE_ID not set" };
  const G = "https://graph.facebook.com/v21.0/";
  const forms = await (await fetch(`${G}${env.META_PAGE_ID}/leadgen_forms?fields=id,name&limit=100&access_token=${env.META_TOKEN}`)).json();
  if (forms.error) return { ok: false, error: forms.error.message };
  let added = 0;
  const since = Math.floor(Date.now() / 1000) - 3 * 86400;
  for (const f of forms.data || []) {
    const filt = encodeURIComponent(JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: since }]));
    const res = await (await fetch(`${G}${f.id}/leads?fields=id,created_time,field_data,ad_name&filtering=${filt}&limit=200&access_token=${env.META_TOKEN}`)).json();
    for (const l of res.data || []) {
      const seen = await env.DB.prepare("SELECT 1 FROM seen_meta_leads WHERE meta_id=?").bind(l.id).first();
      if (seen) continue;
      const fd = {};
      (l.field_data || []).forEach((x) => (fd[x.name] = (x.values || [])[0]));
      const phone = fd.phone_number || fd.phone || fd.mobile || "";
      const name = fd.full_name || fd.name || "";
      const extra = Object.entries(fd).filter(([k]) => !/phone|name|email/i.test(k)).map(([k, v]) => `${k}: ${v}`).join(" · ");
      await upsertInbound(env.DB, { name, phone, message: `Meta form "${f.name}". ${extra}`, source: "Meta Lead Form", adTitle: l.ad_name || f.name });
      await env.DB.prepare("INSERT OR IGNORE INTO seen_meta_leads(meta_id) VALUES(?)").bind(l.id).run();
      added++;
    }
  }
  return { ok: true, added };
}

/** Parse Evolution API (Baileys) or WhatsApp Cloud API webhook bodies. */
function parseWebhook(b) {
  const out = [];
  // Evolution API: { event: "messages.upsert", data: {...} }
  if (b && b.event && b.data) {
    const arr = Array.isArray(b.data) ? b.data : [b.data];
    for (const d of arr) {
      const k = d.key || {};
      if (k.fromMe || !k.remoteJid || !k.remoteJid.endsWith("@s.whatsapp.net")) continue;
      const m = d.message || {};
      const text = m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text) || (m.imageMessage && m.imageMessage.caption) || "";
      const ctx = (m.extendedTextMessage && m.extendedTextMessage.contextInfo) || {};
      const ad = ctx.externalAdReply;
      out.push({ name: d.pushName || "", phone: k.remoteJid.split("@")[0], message: text, source: ad ? "Meta Ad (WhatsApp)" : "WhatsApp", adTitle: ad ? ad.title || "" : "" });
    }
    return out;
  }
  // WhatsApp Cloud API
  if (b && b.entry) {
    for (const e of b.entry) for (const c of e.changes || []) {
      const v = c.value || {};
      const names = {};
      (v.contacts || []).forEach((x) => (names[x.wa_id] = x.profile && x.profile.name));
      for (const m of v.messages || []) {
        const ad = m.referral && m.referral.source_type === "ad";
        out.push({ name: names[m.from] || "", phone: m.from, message: (m.text && m.text.body) || `[${m.type}]`, source: ad ? "Meta Ad (WhatsApp)" : "WhatsApp", adTitle: ad ? m.referral.headline || "" : "" });
      }
    }
    return out;
  }
  // Generic
  if (b && b.phone) out.push({ name: b.name, phone: b.phone, message: b.message, source: b.source || "Manual", adTitle: b.adTitle });
  return out;
}

async function checkPin(req, env) {
  const ip = req.headers.get("CF-Connecting-IP") || "x";
  const now = Date.now();
  const f = await env.DB.prepare("SELECT n,until FROM pin_fails WHERE ip=?").bind(ip).first();
  if (f && f.until > now) return "locked";
  const want = await crmPin(env);
  if (want && req.headers.get("X-Pin") === want) {
    if (f) await env.DB.prepare("DELETE FROM pin_fails WHERE ip=?").bind(ip).run();
    return "ok";
  }
  const n = (f ? f.n : 0) + 1;
  await env.DB.prepare("INSERT INTO pin_fails(ip,n,until) VALUES(?,?,?) ON CONFLICT(ip) DO UPDATE SET n=excluded.n,until=excluded.until")
    .bind(ip, n >= 8 ? 0 : n, n >= 8 ? now + 15 * 60e3 : 0).run();
  return "pin";
}

export default {
  async fetch(req, env) {
    try { return await handle(req, env); }
    catch (e) {
      const msg = String(e && e.message || e);
      const limit = /limit|exceeded/i.test(msg);
      return json({ ok: false, error: limit ? "db_limit" : "server", message: msg.slice(0, 200) }, 503);
    }
  },
  async scheduled(event, env, ctx) {
    const m = istParts().min;
    if (m % 30 === 0) ctx.waitUntil(pullMeta(env).catch(() => {}));
    if (m % 15 === 0) ctx.waitUntil(syncAudience(env).catch(() => {}));
    ctx.waitUntil(runSchedule(env).catch(() => {}));
    if (m >= 10 * 60 && m <= 21 * 60 && m % 15 === 0) ctx.waitUntil(visitChecks(env, m).catch(() => {}));
  },
};


/* ---------- voice note: Sarvam speech-to-text (translate) + Sarvam-105B extraction ---------- */
const VOICE_SYS = `You fill an interior-design CRM from a telecaller's spoken call note (already translated to English).
Today is {TODAY} ({WEEKDAY}). Resolve relative days ("Sunday", "tomorrow", "next week") to real dates AFTER today unless they clearly say "today".
Reply with ONLY one JSON object, no other text. Use exactly these keys. Use "" for anything NOT clearly said — never guess.
Pick values ONLY from the allowed lists:
outcome: Interested | Call back later | Site visit fixed | Not interested now | No answer | Switched off / busy | Wrong number
propertyType: Apartment | Villa | Independent house | Commercial / office
bhk: 1 BHK | 2 BHK | 3 BHK | 4 BHK+ | Not a home
handover: Already living | Keys ready | Within 1 month | 1–3 months | 3–6 months | 6+ months / not sure
scope: Full home | Kitchen + wardrobes | Kitchen only | Wardrobes only | 1–2 items only
budget: Below 3 L | 3–5 L | 5–8 L | 8–12 L | 12 L+ | Not told
decision: Decides alone | With spouse | Whole family | Someone else decides
others: Only us | Talking to 1–2 others | Comparing many
lostReason: Budget too high | Already gave to someone | Doing it themselves | Plan dropped / postponed | Location too far
area: Coimbatore | Rest of Tamil Nadu | Outside Tamil Nadu   (Coimbatore city and suburbs = Coimbatore)
areaName: area / locality name
visitDate: YYYY-MM-DD only if a site visit was agreed
visitTime: HH:MM 24-hour if a time was said
callbackDate: YYYY-MM-DD if they asked to be called later
mood: Hot | Warm | Cold. Hot = site visit agreed, or keys ready/living there with clear interest; Warm = interested but later or unsure; Cold = not interested, very far away in time, or not reachable.
objections: list of short strings, e.g. "price", "timing", "comparing other companies", "trust"
constructionStage: Plot / not started | Structure | Brickwork | Plastering | Flooring / tiles | Painting | Ready / keys
salutation: Madam | Sir   (from how the customer is referred to; "" if unclear)
summary: one or two short English sentences for the call history
whatsapp: a short, warm WhatsApp message (max 70 words, simple English) from Olivetree Interiors to the customer, sent right after this call.
  Start "Hi {name} Madam," or "Hi {name} Sir," (Indian style, name first; just "Hi Madam," if no name). Thank them for their interior enquiry, mention their area, size and property type,
  repeat what they told us (e.g. building stage, key date) and the agreed next step (site visit date/time, or when to call us, or when we will call).
  Use \n line breaks: greeting line, blank line, message, blank line, then "Thanks & regards," / "Olivetree Interiors" / "📞 81110 24877" on separate lines.
  Write dates like "Sunday, 20 Dec" and times like "11 AM". No emojis except the phone. Never mention prices, discounts or links.`;

async function voiceNote(req, env) {
  const key = env.SARVAM_KEY || (await setting(env, "sarvam_key"));
  if (!key) return { ok: false, error: "Sarvam key not set" };
  const form = await req.formData();
  const audio = form.get("audio");
  if (!audio || !audio.size) return { ok: false, error: "no audio" };
  const fd = new FormData();
  const base = (audio.type || "audio/mp4").split(";")[0].trim();
  const clean = new Blob([await audio.arrayBuffer()], { type: base });
  fd.append("file", clean, audio.name || (base.includes("webm") ? "note.webm" : "note.m4a"));
  fd.append("model", "saaras:v3");
  fd.append("mode", "translate");
  const sttRes = await fetch("https://api.sarvam.ai/speech-to-text", { method: "POST", headers: { "api-subscription-key": key }, body: fd });
  const stt = await sttRes.json().catch(() => ({}));
  const transcript = stt.transcript || "";
  if (!transcript) return { ok: false, error: "Could not hear the note. " + JSON.stringify(stt).slice(0, 200) };

  const ist = new Date(Date.now() + 5.5 * 3600e3);
  const sys = VOICE_SYS.replace("{TODAY}", ist.toISOString().slice(0, 10))
    .replace("{WEEKDAY}", ist.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }));
  const chatRes = await fetch("https://api.sarvam.ai/v1/chat/completions", {
    method: "POST",
    headers: { "api-subscription-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "sarvam-105b", temperature: 0.1, max_tokens: 1600, reasoning_effort: null,
      messages: [{ role: "system", content: sys }, { role: "user", content: `Customer name in CRM: ${form.get("name") || "unknown"}\nTelecaller's note: ${transcript}` }] }),
  });
  const chat = await chatRes.json().catch(() => ({}));
  const text = (((chat.choices || [])[0] || {}).message || {}).content || "";
  let fields = {};
  try { fields = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch (e) {}
  if (fields.whatsapp) fields.whatsapp = tidyMsg(String(fields.whatsapp).replace(/https?:\/\/\S+/g, ""));
  return { ok: true, transcript, fields };
}

/* ---------- morning WhatsApp touches: one personal message per lead, cached per day ---------- */
const TOUCH_SYS = `You write short WhatsApp follow-up messages from Olivetree Interiors (interior designers in Coimbatore) to customers who enquired earlier.
Today is {TODAY}. Write ONE message per customer below. Rules:
- Greeting: "Hi {name} Madam," / "Hi {name} Sir," (Indian style, name first). If no salutation is given: "Hi {name},".
- 2–3 short sentences, max 55 words, simple friendly English, written TO the customer (we = Olivetree Interiors).
- Mention their own details (area, BHK, property type, building stage, key date, what they told us last time) so it feels personal.
- End with ONE easy question or next step that fits their stage, for example:
  site visit booked -> remind and confirm the date/time; keys ready, no visit yet -> offer a free site visit this week;
  building still under construction -> ask how the work is going and say we can visit once it reaches the stage they mentioned;
  quote sent -> ask if they had a chance to go through the design/quote and if any changes are needed;
  far away / not sure -> a light check-in, no pressure.
- NEVER mention prices, amounts, budgets or discounts. NEVER invent links, offers or facts.
- Links: only if "Reel links" are given below, you may add ONE of them on its own line as "See our recent work: <link>". Otherwise no links at all.
- Write dates like "Sunday, 20 Dec" and times like "11 AM" — never 2026-12-20 or 11:00.
- Vary the wording between customers.
- Finish with two lines: "Olivetree Interiors" and "📞 81110 24877".
Reply with ONLY a JSON array: [{"id": "...", "message": "..."}] — same ids, same order. Use \n for line breaks.`;

function tidyMsg(m) {
  m = m.replace(/\s*(Thanks & regards,?)\s*/i, "\n\n$1\n").replace(/\s*Olivetree Interiors\s*📞\s*/g, "\nOlivetree Interiors\n📞 ").replace(/\n{3,}/g, "\n\n").trim();
  if (!/\n\nThanks & regards/.test(m)) m = m.replace(/\n?Olivetree Interiors\n📞/, "\n\nOlivetree Interiors\n📞");
  return m;
}

async function drafts(req, env) {
  const { leads = [] } = await req.json();
  const ist = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const cacheKey = ist + ":" + leads.map((l) => l.id).join(",");
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS touches (k TEXT PRIMARY KEY, data TEXT NOT NULL)").run();
  const hit = await env.DB.prepare("SELECT data FROM touches WHERE k=?").bind(cacheKey).first();
  if (hit) return { ok: true, drafts: JSON.parse(hit.data), cached: true };
  const key = env.SARVAM_KEY || (await setting(env, "sarvam_key"));
  if (!key || !leads.length) return { ok: false, error: "no key or leads" };
  const reels = (await setting(env, "reels")) || "";
  const sys = TOUCH_SYS.replace("{TODAY}", ist);
  const user = (reels ? `Reel links:\n${reels}\n\n` : "") + "Customers:\n" + JSON.stringify(leads);
  const res = await fetch("https://api.sarvam.ai/v1/chat/completions", {
    method: "POST",
    headers: { "api-subscription-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "sarvam-105b", temperature: 0.6, max_tokens: 6000, reasoning_effort: null,
      messages: [{ role: "system", content: sys }, { role: "user", content: user }] }),
  });
  const d = await res.json().catch(() => ({}));
  const text = (((d.choices || [])[0] || {}).message || {}).content || "";
  let arr = [];
  try { arr = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1)); } catch (e) {}
  if (!Array.isArray(arr) || !arr.length) {
    try { const o = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); arr = Array.isArray(o) ? o : o.messages || o.drafts || (o.id ? [o] : []); } catch (e) {}
  }
  if (!Array.isArray(arr)) arr = [];
  if (!arr.length && leads.length === 1 && text.trim() && !text.includes('"id"')) arr = [{ id: leads[0].id, message: text.trim() }];
  if (!arr.length) return { ok: false, error: "ai_parse", raw: text.slice(0, 300), finish: ((d.choices || [])[0] || {}).finish_reason || d.error };
  const allowed = reels.split(/\s+/).filter(Boolean);
  arr = (arr || []).filter((x) => x && x.id && x.message).map((x) => ({ id: x.id,
    message: tidyMsg(String(x.message).replace(/https?:\/\/\S+/g, (u) => (allowed.includes(u) ? u : "")).replace(/See our recent work:\s*(\n|$)/g, "")) }));
  if (arr.length) await env.DB.prepare("INSERT OR REPLACE INTO touches(k,data) VALUES(?,?)").bind(cacheKey, JSON.stringify(arr)).run();
  return { ok: !!arr.length, drafts: arr };
}

/* ---------- calling sessions + push reminders ---------- */
const SESS = [
  { k: "M", name: "Morning", s: 11 * 60, e: 12 * 60 + 30, label: "11:00–12:30" },
  { k: "A", name: "Afternoon", s: 14 * 60 + 30, e: 16 * 60 + 30, label: "2:30–4:30" },
  { k: "E", name: "Evening", s: 19 * 60 + 15, e: 20 * 60 + 50, label: "7:15–8:50" },
];
const CALL_OUTCOMES = ["Interested", "Call back later", "Site visit fixed", "Not interested now", "No answer", "Switched off / busy", "Wrong number"];
const istParts = (d = new Date()) => { const t = new Date(d.getTime() + 5.5 * 3600e3); return { day: t.toISOString().slice(0, 10), min: t.getUTCHours() * 60 + t.getUTCMinutes() }; };
const sessIndex = (min) => SESS.findIndex((x) => min >= x.s && min < x.e);
const sessOrderAt = (min) => { // index of the session this minute belongs to for "already handled" checks (time between sessions counts as the previous one)
  let i = -1; SESS.forEach((x, j) => { if (min >= x.s) i = j; }); return i; };

function pendingCalls(leads, now) {
  const cur = sessOrderAt(now.min);
  return leads.filter((l) => {
    if (["Won", "Lost"].includes(l.stage)) return false;
    const due = l.stage === "New" || (l.nextFollowUp && l.nextFollowUp <= now.day);
    if (!due) return false;
    if (!l.lastContact) return true;
    const lc = istParts(new Date(l.lastContact));
    if (lc.day !== now.day) return true;
    return sessOrderAt(lc.min) < cur; // tried in an earlier session today (e.g. no answer) -> try again now
  }).sort((a, b) => (a.stage === "New" ? 0 : 1) - (b.stage === "New" ? 0 : 1) || String(a.nextFollowUp || "").localeCompare(String(b.nextFollowUp || "")));
}
function callsDoneToday(leads, day) {
  let n = 0, visits = 0;
  for (const l of leads) for (const h of l.history || []) {
    if (!h.at || !CALL_OUTCOMES.includes(h.outcome)) continue;
    if (istParts(new Date(h.at)).day !== day) continue;
    n++; if (h.outcome === "Site visit fixed") visits++;
  }
  return { n, visits };
}

/** Decide what (if anything) to announce at this minute. */
function sessionEvent(min) {
  if (min === 7 * 60) return { type: "wa" };
  if (min === 10 * 60 || min === 17 * 60) return { type: "owed" };
  for (let i = 0; i < SESS.length; i++) {
    const x = SESS[i];
    if (min >= x.s && min < x.e && (min - x.s) % 30 === 0) return { type: min === x.s ? "start" : "nudge", i };
    if (min === x.e) return { type: i === SESS.length - 1 ? "dayend" : "end", i };
  }
  return null;
}

async function notifyAll(env, data) {
  const vapid = JSON.parse((await setting(env, "vapid")) || "null");
  if (!vapid) return { sent: 0, error: "no vapid" };
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, who TEXT, created TEXT)").run();
  const subs = (await env.DB.prepare("SELECT * FROM subs").all()).results;
  let sent = 0; const codes = [];
  for (const sub of subs) {
    try {
      const code = await sendPush(sub, data, vapid); codes.push(code);
      if (code === 404 || code === 410) await env.DB.prepare("DELETE FROM subs WHERE endpoint=?").bind(sub.endpoint).run();
      else if (code < 300) sent++;
    } catch (e) { codes.push(String(e).slice(0, 60)); }
  }
  return { sent, codes };
}

/* Work we owe customers (same rules as closing.html owed()) */
function owedList(leads, day) {
  const add = (n, from) => { const d = new Date(from + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const QUOTED = ["Quote Sent", "Negotiation", "Won"], out = [];
  for (const l of leads) {
    if (["Won", "Lost"].includes(l.stage)) continue;
    const dv = l.dv || {}, name = l.name || l.phone;
    if (l.stage === "Site Visit Fixed" && l.visitDate && l.visitDate < day) out.push({ name, t: "visit date passed — mark done or reschedule", due: l.visitDate });
    if (l.nextFollowUp && l.nextFollowUp > add(7, day)) continue;
    if (!(l.stage === "Site Visit Done" || dv.visitDone)) continue;
    const vd = dv.visitDone || (l.history || []).filter((h) => /site visit done/i.test(h.outcome || "")).map((h) => istParts(new Date(h.at)).day).sort().pop() || l.visitDate || day;
    if (!dv.quoteSent && !QUOTED.includes(l.stage)) out.push({ name, t: dv.quoteReady ? "quote READY, not sent" : "quote due", due: add(2, vd), ready: !!dv.quoteReady });
    if (!dv.d3Sent && !dv.d3Skip) out.push({ name, t: dv.d3Ready ? "3D READY, not sent" : "3D due", due: add(4, vd), ready: !!dv.d3Ready });
  }
  return out.sort((a, b) => (b.ready ? 1 : 0) - (a.ready ? 1 : 0) || a.due.localeCompare(b.due));
}

/* Site-visit check: 1 hour after each visit time, ask "Was the visit done?"; at 7 PM list any still unconfirmed */
async function visitChecks(env, m) {
  const now = istParts();
  const leads = (await env.DB.prepare("SELECT data FROM leads").all()).results.map((r) => JSON.parse(r.data));
  const todays = leads.filter((l) => l.stage === "Site Visit Fixed" && l.visitDate === now.day);
  if (!todays.length) return null;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS touches (k TEXT PRIMARY KEY, data TEXT NOT NULL)").run();
  const url = "./closing.html";
  for (const l of todays) {
    if (!l.visitTime) continue;
    const [h, mi] = l.visitTime.split(":").map(Number);
    if (now.min < h * 60 + (mi || 0) + 60) continue;
    const k = `vc:${l.id}:${now.day}`;
    if (await env.DB.prepare("SELECT k FROM touches WHERE k=?").bind(k).first()) continue;
    await env.DB.prepare("INSERT OR REPLACE INTO touches(k,data) VALUES(?,?)").bind(k, "1").run();
    await notifyAll(env, { title: `🏠 Was the site visit with ${l.name || l.phone} done?`, body: `Visit was at ${l.visitTime}${l.areaName ? " · " + l.areaName : ""}. Tap: ✅ Done or 📅 Reschedule.`, url: url + "#vc=" + encodeURIComponent(l.id), tag: "vc-" + l.id });
  }
  if (m === 19 * 60) {
    const names = todays.map((l) => `${l.name || l.phone}${l.areaName ? " (" + l.areaName + ")" : ""}`);
    return notifyAll(env, { title: `🏠 ${todays.length} site visit${todays.length > 1 ? "s" : ""} today not confirmed`, body: names.slice(0, 4).join(", ") + ". Done or reschedule?", url, tag: "vc-day" });
  }
  return null;
}

async function runSchedule(env, force) {
  const now = istParts();
  const ev = force ? { type: force.type, i: force.i ?? Math.max(0, sessOrderAt(now.min)) } : sessionEvent(now.min);
  if (!ev) return null;
  const leads = (await env.DB.prepare("SELECT data FROM leads").all()).results.map((r) => JSON.parse(r.data));
  const pend = pendingCalls(leads, now);
  const first = pend[0] ? `${pend[0].name || pend[0].phone}${pend[0].stage === "New" ? " (new lead)" : ""}` : "";
  const url = "./closing.html";
  if (ev.type === "wa") {
    return notifyAll(env, { title: "💬 Morning WhatsApp is ready", body: "Your hot & warm customers are waiting for today's message. Tap to send.", url: url + "#wa", tag: "wa" });
  }
  if (ev.type === "owed") {
    const rows = owedList(leads, now.day);
    const urgent = rows.filter((r) => r.ready || r.due <= now.day);
    if (!urgent.length) return null;
    const top = urgent.slice(0, 3).map((r) => `${r.ready ? "🟠" : "🔴"} ${r.name}: ${r.t}`).join("\n");
    return notifyAll(env, { title: `📦 ${urgent.length} customer${urgent.length > 1 ? "s are" : " is"} waiting on us`, body: top, url, tag: "owed" });
  }
  const x = SESS[ev.i];
  if (ev.type === "start" || ev.type === "nudge") {
    if (!pend.length) return ev.type === "start" ? notifyAll(env, { title: `📞 ${x.name} session (${x.label})`, body: "No calls pending — great work! Use the time for WhatsApp follow-ups.", url, tag: "sess" }) : null;
    const t = ev.type === "start" ? `📞 ${x.name} calling session — ${pend.length} calls` : `⏰ ${pend.length} calls still pending (${x.name})`;
    return notifyAll(env, { title: t, body: `Till ${x.label.split("–")[1]}. Next: ${first}. Tap to start.`, url, tag: "sess" });
  }
  if (ev.type === "end") {
    if (!pend.length) return null;
    const nx = SESS[ev.i + 1];
    return notifyAll(env, { title: `⏭ ${pend.length} calls moved to ${nx.name.toLowerCase()} session`, body: `${nx.name} session starts at ${nx.label.split("–")[0]}. First: ${first}.`, url, tag: "sess" });
  }
  if (ev.type === "dayend") {
    const done = callsDoneToday(leads, now.day);
    return notifyAll(env, { title: "📊 Today's calling summary", body: `${done.n} calls done · ${done.visits} site visits fixed · ${pend.length} calls move to tomorrow 11 AM.`, url, tag: "sum" });
  }
}

/* ---------- Meta Custom Audience sync: every new CRM number is added (hashed) to the audience the ads use ---------- */
async function sha256hex(t) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function syncAudience(env, limit = 200) {
  const token = env.META_ADS_TOKEN || (await setting(env, "meta_ads_token"));
  const aud = await setting(env, "meta_audience_id");
  if (!token || !aud) return { ok: false, error: "meta_ads_token / meta_audience_id not set" };
  const rows = (await env.DB.prepare("SELECT data FROM leads").all()).results.map((r) => JSON.parse(r.data))
    .filter((l) => l.phone && l.phone.length === 10 && !l.audienceSynced).slice(0, limit);
  if (!rows.length) return { ok: true, added: 0 };
  const data = [];
  for (const l of rows) data.push([await sha256hex("91" + l.phone)]);
  const res = await fetch(`https://graph.facebook.com/v21.0/${aud}/users`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ access_token: token, payload: { schema: ["PHONE"], data } }),
  });
  const d = await res.json().catch(() => ({}));
  if (d.error) return { ok: false, error: d.error.message };
  const at = nowIso();
  for (const l of rows) { l.audienceSynced = at; await saveLead(env.DB, l); }
  return { ok: true, added: rows.length, received: d.num_received, invalid: d.num_invalid_entries };
}

async function handle(req, env) {
  {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "");
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

    // ---- public webhook ----
    if (p === "/ingest") {
      if (req.method === "GET") {
        const k = await ingestKey(env);
        if (k && url.searchParams.get("hub.verify_token") === k) return new Response(url.searchParams.get("hub.challenge") || "");
        return new Response("forbidden", { status: 403 });
      }
      const ik = await ingestKey(env);
      if (!ik || url.searchParams.get("key") !== ik) return json({ ok: false, error: "key" }, 403);
      let body = {};
      try { body = await req.json(); } catch (e) {}
      const items = parseWebhook(body);
      const results = [];
      for (const it of items) results.push(await upsertInbound(env.DB, it));
      return json({ ok: true, results });
    }
    if (p === "/reels/sync" && req.method === "POST") {
      const ik = await ingestKey(env);
      if (!ik || url.searchParams.get("key") !== ik) return json({ ok: false, error: "key" }, 403);
      const { reels = [] } = await req.json().catch(() => ({}));
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS reels (permalink TEXT PRIMARY KEY, caption TEXT, ts TEXT)").run();
      let n = 0;
      for (const r of reels) {
        if (!r.permalink || !/instagram\.com\/reel\//.test(r.permalink)) continue;
        await env.DB.prepare("INSERT INTO reels(permalink,caption,ts) VALUES(?,?,?) ON CONFLICT(permalink) DO UPDATE SET caption=excluded.caption, ts=excluded.ts")
          .bind(r.permalink.split("?")[0], String(r.caption || "").slice(0, 600), r.timestamp || r.ts || "").run();
        n++;
      }
      return json({ ok: true, saved: n });
    }
    if (p === "" || p === "/") return json({ ok: true, app: "olivetree-closing-desk" });

    // ---- PIN-protected ----
    const auth = await checkPin(req, env);
    if (auth !== "ok") return json({ ok: false, error: auth }, 401);

    if (p === "/leads" && req.method === "GET") {
      const r = await env.DB.prepare("SELECT data FROM leads").all();
      return json({ ok: true, today: todayIST(), leads: r.results.map((x) => JSON.parse(x.data)) });
    }
    if (p === "/leads" && req.method === "POST") {
      const { lead } = await req.json();
      if (!lead) return json({ ok: false, error: "no lead" }, 400);
      lead.phone = normPhone(lead.phone);
      if (lead._new) { // created on the phone while the server was down
        delete lead._new;
        const dup = lead.phone && (await getLeadByPhone(env.DB, lead.phone));
        if (dup && dup.id !== lead.id) return json({ ok: false, error: "duplicate", lead: dup }, 409);
      }
      if (!lead.id) {
        const dup = lead.phone && (await getLeadByPhone(env.DB, lead.phone));
        if (dup) return json({ ok: false, error: "duplicate", lead: dup }, 409);
        lead.id = uid();
        lead.createdAt = lead.createdAt || nowIso();
      }
      try { return json({ ok: true, lead: await saveLead(env.DB, lead) }); }
      catch (e) { return json({ ok: false, error: String(e) }, 400); }
    }
    if (p === "/leads/import" && req.method === "POST") {
      const { leads } = await req.json();
      let added = 0, merged = 0;
      for (const l of leads || []) {
        l.phone = normPhone(l.phone);
        if (l.phone.length !== 10) continue;
        const ex = await getLeadByPhone(env.DB, l.phone);
        if (ex) {
          if (l.notes) { ex.notes = [ex.notes, l.notes].filter(Boolean).join("\n"); }
          for (const k of Object.keys(l)) if (!ex[k] && l[k]) ex[k] = l[k];
          await saveLead(env.DB, ex); merged++;
        } else {
          l.id = uid(); l.createdAt = l.createdAt || nowIso(); l.stage = l.stage || "New";
          l.history = l.history || [{ at: nowIso(), by: "Import", outcome: "Imported", summary: l.notes || "" }];
          await saveLead(env.DB, l); added++;
        }
      }
      return json({ ok: true, added, merged });
    }
    if (p.startsWith("/leads/") && req.method === "DELETE") {
      await env.DB.prepare("DELETE FROM leads WHERE id=?").bind(decodeURIComponent(p.slice(7))).run();
      return json({ ok: true });
    }
    if (p === "/meta/pull" && req.method === "POST") return json(await pullMeta(env));
    if (p === "/meta/audience" && req.method === "POST") return json(await syncAudience(env));
    if (p === "/meta/audience" && req.method === "GET") {
      const aud = await setting(env, "meta_audience_id");
      const r = (await env.DB.prepare("SELECT data FROM leads").all()).results.map((x) => JSON.parse(x.data));
      return json({ ok: true, audience: aud, synced: r.filter((l) => l.audienceSynced).length, waiting: r.filter((l) => !l.audienceSynced && l.phone).length });
    }
    if (p === "/voice" && req.method === "POST") return json(await voiceNote(req, env));
    if (p === "/push/key") return json({ ok: true, key: (JSON.parse((await setting(env, "vapid")) || "{}")).pub || "" });
    if (p === "/push/subscribe" && req.method === "POST") {
      const { sub, who } = await req.json();
      if (!sub || !sub.endpoint || !sub.keys) return json({ ok: false, error: "bad sub" }, 400);
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, who TEXT, created TEXT)").run();
      await env.DB.prepare("INSERT OR REPLACE INTO subs(endpoint,p256dh,auth,who,created) VALUES(?,?,?,?,?)").bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, who || "", nowIso()).run();
      return json({ ok: true });
    }
    if (p === "/push/test" && req.method === "POST") {
      const r = await notifyAll(env, { title: "🔔 Olivetree reminders are on", body: "You'll get calling-session reminders at 11:00, 2:30 and 7:15, and the WhatsApp list at 7 AM.", url: "./closing.html", tag: "test" });
      return json({ ok: true, ...r });
    }
    if (p === "/push/run" && req.method === "POST") { const b = await req.json().catch(() => ({})); return json({ ok: true, result: await runSchedule(env, b) }); }
    if (p === "/session" ) { const now = istParts(); const leads = (await env.DB.prepare("SELECT data FROM leads").all()).results.map((r) => JSON.parse(r.data)); return json({ ok: true, now, pending: pendingCalls(leads, now).length, done: callsDoneToday(leads, now.day) }); }
    if (p === "/drafts" && req.method === "POST") return json(await drafts(req, env));
    if (p === "/reels" && req.method === "GET") {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS reels (permalink TEXT PRIMARY KEY, caption TEXT, ts TEXT)").run();
      const r = await env.DB.prepare("SELECT permalink, caption, ts FROM reels ORDER BY ts DESC LIMIT 200").all();
      return json({ ok: true, reels: r.results });
    }
    if (p === "/settings" && req.method === "GET") return json({ ok: true, reels: await setting(env, "reels") });
    if (p === "/settings" && req.method === "POST") {
      const b = await req.json();
      if (typeof b.reels === "string") await env.DB.prepare("INSERT INTO settings(key,value) VALUES('reels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(b.reels.slice(0, 3000)).run();
      return json({ ok: true });
    }
    return json({ ok: false, error: "not found" }, 404);
  }
}
