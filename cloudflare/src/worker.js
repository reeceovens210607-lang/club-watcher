// Club Watcher, Cloudflare edition: checks the Fixr pages where the house's
// nights are posted every minute, around the clock, and sends phone alerts.
// Alert wording matches club_watcher.py exactly, so the laptop, GitHub and
// this copy can tell when one of the others has already sent an alert.

// every: check this page every N minutes. The free plan allows ~10ms of CPU a
// run and each request costs ~1ms, so the pages where the house's nights never
// appear are checked less often.
const SOURCES = [
  { club: "Timepiece", url: "https://fixr.co/organiser/timepiece", every: 1, pick: (pp) => pp.data.data },
  { club: "Timepiece", url: "https://fixr.co/venue/2783", every: 1, pick: (pp) => pp.venue.events },
  { club: "Fever", url: "https://fixr.co/venue/28528", every: 1, pick: (pp) => pp.venue.events },
  { club: "Cavern", url: "https://fixr.co/venue/1107", every: 1, pick: (pp) => pp.venue.events },
  { club: "Fever", url: "https://fixr.co/venue/2379", every: 5, pick: (pp) => pp.venue.events },
];

// Ticket-by-ticket details cost a request per event, so they're fetched every
// minute only for house nights and brand-new events; other events every
// DETAIL_EVERY minutes, or sooner if the page summary shows a change.
const DETAIL_EVERY = 5;

// Keep in sync with MAIN_NIGHTS in club_watcher.py
export const TIMEPIECE_ORGANISER = 5486166; // fixr.co/organiser/timepiece
const MAIN_NIGHTS = [
  ["Fever", "Mon", ["LOGIC"], "LOGIC", null],
  // Name only: societies also hire Cavern on Tuesdays (e.g. a surf club social)
  ["Cavern", null, ["CAVERN TUESDAY"], "Cavern Tuesday", null],
  // TP nights must be run by Timepiece itself: societies hire the club and call
  // their socials things like "Timepiece Wednesday", but those aren't public
  ["Timepiece", "Wed", ["LEGENDS", "AU WEDNESDAY"], "TP Wednesday", TIMEPIECE_ORGANISER],
  ["Timepiece", "Fri", ["SKETCH"], "SKETCH", TIMEPIECE_ORGANISER],
  ["Timepiece", "Sat", ["SATURDAY"], "TP Saturday", TIMEPIECE_ORGANISER],
];

// Promoters who post the general-release ticket code on their Instagram story
// (Fixr organiser id -> handle), used when *every* ticket needs a code - that's
// Cavern Tuesday; LOGIC only codes its rep tickets. Keep in sync with
// INSTAGRAM in club_watcher.py.
const INSTAGRAM = { 525: "4playuk" }; // 4Play

const CATCH_UP_AFTER_HOURS = 6;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/128.0 Safari/537.36";

// ------------------------------------------------------------------ helpers --

export async function fetchText(url, accept = "text/html") {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Accept: accept, "Accept-Language": "en-GB" },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

function nextData(page) {
  const m = page.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("page layout changed (no __NEXT_DATA__)");
  return JSON.parse(m[1]).props.pageProps;
}

// UK time, formatted exactly like Python's "%a %d %b %H:%M" (so "Sep", not "Sept")
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// `day` is the night an event belongs to: one starting at 00:30 Wednesday is
// Tuesday night. Must match night_of() in club_watcher.py.
export function ukParts(unixSecs) {
  return { when: ukDate(unixSecs).when, day: ukDate(unixSecs - 6 * 3600).day };
}

function ukDate(unixSecs) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "numeric", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(unixSecs * 1000));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const day = DAYS[new Date(Date.UTC(+p.year, +p.month - 1, +p.day)).getUTCDay()];
  return { day, when: `${day} ${p.day} ${MONTHS[+p.month - 1]} ${p.hour}:${p.minute}` };
}

// Societies hire the clubs for members-only socials, which nobody here wants
// alerts for. At TP only Timepiece's own events count; elsewhere it goes by the
// organiser's name. Must match is_society() in club_watcher.py.
function isSociety(ev) {
  if (!ev.organiser) return false;
  if (ev.club === "Timepiece") return ev.organiser !== TIMEPIECE_ORGANISER;
  return /\bclub\b|societ|soc\b|\b[ar]fc\b/i.test(ev.organiserName || "");
}

export function mainNight(club, ev) {
  const name = ev.name.toUpperCase();
  for (const [nClub, day, words, label, organiser] of MAIN_NIGHTS) {
    if (organiser && ev.organiser !== organiser) continue;
    if (nClub === club && ((day && ev.day === day) || words.some((w) => name.includes(w)))) return label;
  }
  return null;
}

// ---------------------------------------------------------------- scraping --

// "drops 1pm today" from listings that say e.g. "TICKETS DROP 1PM TODAY".
// Must match drop_note() in club_watcher.py.
function dropNote(description) {
  const m = (description || "").match(
    /drops?\s+(?:at\s+)?(\d{1,2}(?::\d{2})?\s*[ap]m)(\s+(?:today|tomorrow))?/i);
  if (!m) return null;
  return "drops " + m[1].toLowerCase().replace(/\s+/g, "") +
    (m[2] ? " " + m[2].trim().toLowerCase() : "");
}

export async function eventDetails(id) {
  const d = JSON.parse(
    await fetchText(`https://api.fixr.co/api/v2/app/event/${id}`, "application/json"));
  const tickets = {};
  const raw = d.tickets || [];
  const needsCode = raw.length > 0 && raw.every((t) => t.promo_code_required);
  for (const t of raw) {
    const status = t.expired ? "off_sale" : t.sold_out ? "sold_out"
      : t.not_yet_valid ? "not_yet" : "available";
    const name = t.name + (t.promo_code_required ? " (code needed)" : "");
    tickets[String(t.id)] = { name, status };
  }
  return {
    tickets, drop: dropNote(d.description), organiser: d.sales_account?.id ?? null,
    organiserName: d.sales_account?.name ?? null,
    code: needsCode ? INSTAGRAM[d.sales_account?.id] || null : null,
  };
}

async function scrapeAll(log, minute, known) {
  const events = {}; // "fixr:<id>" -> event (first source to list it names the club)
  for (const src of SOURCES) {
    if (minute % src.every) continue;
    try {
      const raw = src.pick(nextData(await fetchText(src.url)));
      for (const e of raw) {
        const key = `fixr:${e.id}`;
        if (events[key]) continue;
        const { day, when } = ukParts(e.openTime);
        const ev = {
          club: src.club, name: e.name, when, day, openTime: e.openTime,
          url: `https://fixr.co/event/${e.routingPart}`,
          sig: `${e.soldOut}|${e.groupIsSoldOut}|${e.cheapestTicket?.id}|${e.cheapestTicket?.price}`,
        };
        const prev = known[key];
        // Each event gets its turn in a different minute, spreading the load
        // (prev.organiser is unset on events saved before organisers were tracked)
        const fresh = !prev || prev.organiser === undefined ||
          mainNight(ev.club, { ...ev, organiser: prev.organiser }) ||
          (minute + e.id) % DETAIL_EVERY === 0 || prev.sig !== ev.sig;
        Object.assign(ev, fresh ? await eventDetails(e.id)
          : {
            tickets: prev.tickets, drop: prev.drop ?? null, code: prev.code ?? null,
            organiser: prev.organiser, organiserName: prev.organiserName ?? null,
          });
        events[key] = ev;
      }
    } catch (ex) {
      log(`couldn't check ${src.club} (${src.url}): ${ex.message}`);
    }
  }
  return events;
}

// ----------------------------------------------------------- notifications --

// ntfy blocks Cloudflare's shared addresses once other people's messages use up
// their daily allowance, so the alert is handed to a GitHub workflow
// (.github/workflows/alert.yml), which sends it from GitHub and also skips it
// if the laptop or the GitHub checker has already sent the same one.
const ALERT_WORKFLOW =
  "https://api.github.com/repos/reeceovens210607-lang/club-watcher/actions/workflows/alert.yml/dispatches";

export async function notify(env, log, title, message, url, main, code) {
  title = title.replace(/[^\x00-\x7F]/g, "");
  log(`ALERT ${main ? "[MAIN NIGHT] " : ""}${title} - ${message}`);
  if (!env.GH_TOKEN) return;
  const r = await fetch(ALERT_WORKFLOW, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json",
      "User-Agent": "club-watcher", "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: { title, message, url: url || "", main_night: String(main), code: code || "" },
    }),
  });
  if (!r.ok) log(`phone alert failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
}

// ------------------------------------------------------------- change check --

// The fast TP checker (fast.js) and this one both leave "sent" notes, so
// whichever spots something first alerts and the other stays quiet.
const SENT_TTL = 3 * 86400;
export const wasSent = async (env, k) => (await env.STATE.get(`sent:${k}`)) !== null;
export async function markSent(env, keys) {
  for (const k of keys) await env.STATE.put(`sent:${k}`, "1", { expirationTtl: SENT_TTL });
}

export function who(ev) {
  const label = mainNight(ev.club, ev);
  return { label, main: label !== null, name: label ? `${label} (${ev.club} ${ev.day})` : ev.club };
}

export function codeNote(ev) {
  return ev.code ? ` - code on @${ev.code} Instagram story` : "";
}

// Alerts a brand-new event (unless already alerted) and notes its on-sale tickets as sent
export async function alertNewEvent(env, log, key, ev) {
  if (await wasSent(env, `${key}:new`)) return;
  const w = who(ev);
  const onSale = Object.entries(ev.tickets).filter(([, t]) => t.status === "available");
  await notify(env, log, `${w.name}: new event!`,
    `${ev.name} (${ev.when})` + (onSale.length
      ? ` - ${onSale.length} ticket type(s) on sale NOW`
      : ev.drop ? ` - not on sale yet (${ev.drop})`
      : " - not on sale yet, you'll get another alert when it is") + codeNote(ev),
    ev.url, w.main, ev.code);
  await markSent(env, [`${key}:new`, ...onSale.map(([tid]) => `${key}:t:${tid}`)]);
}

// Alerts tickets going on sale, skipping any already alerted
export async function alertLive(env, log, key, ev, tids) {
  const fresh = [];
  for (const tid of tids) if (!(await wasSent(env, `${key}:t:${tid}`))) fresh.push(tid);
  if (!fresh.length) return;
  const w = who(ev);
  await notify(env, log, `${w.name}: tickets live!`,
    `${ev.name} (${ev.when}) - ${fresh.map((t) => ev.tickets[t].name).join("; ")}${codeNote(ev)}`,
    ev.url, w.main, ev.code);
  await markSent(env, fresh.map((t) => `${key}:t:${t}`));
}

async function compare(env, log, old, now, quiet) {
  for (const [key, ev] of Object.entries(now)) {
    if (isSociety(ev)) continue;
    const prev = old[key];
    if (!prev) {
      if (!quiet) await alertNewEvent(env, log, key, ev);
      continue;
    }
    if (quiet) continue;
    const live = [], back = [];
    for (const [tid, t] of Object.entries(ev.tickets)) {
      const before = prev.tickets[tid]?.status;
      if (t.status === before || t.status !== "available") continue;
      (before === "sold_out" ? back : live).push(tid);
    }
    if (live.length) await alertLive(env, log, key, ev, live);
    if (back.length) {
      const w = who(ev);
      await notify(env, log, `${w.name}: tickets back!`,
        `${ev.name} (${ev.when}) - ${back.map((t) => ev.tickets[t].name).join("; ")}${codeNote(ev)}`,
        ev.url, w.main, ev.code);
    }
  }
}

async function run(env, scheduledTime) {
  const lines = [];
  const log = (m) => { lines.push(m); console.log(m); };

  const saved = JSON.parse((await env.STATE.get("state")) || "null");
  const minute = Math.floor(scheduledTime / 60000);
  const events = await scrapeAll(log, minute, saved?.events || {});
  if (!Object.keys(events).length) return lines; // every source failed; try next minute

  const nowSecs = Date.now() / 1000;
  if (!saved) {
    log(`started watching: ${Object.keys(events).length} upcoming event(s)`);
  } else {
    const stale = nowSecs - saved.lastCheck > CATCH_UP_AFTER_HOURS * 3600;
    if (stale) log("last check was a long time ago - catching up quietly");
    await compare(env, log, saved.events, events, stale);
  }

  // Keep events that vanished briefly (so a relist isn't "new"), until a day after they start
  const merged = { ...(saved?.events || {}) };
  for (const [k, v] of Object.entries(merged)) {
    if (!events[k] && v.openTime < nowSecs - 86400) delete merged[k];
  }
  Object.assign(merged, events);

  // KV allows 1,000 writes a day on the free plan, so only save when something
  // changed, or every 3 hours so the catch-up check knows we're still running
  const changed = JSON.stringify(merged) !== JSON.stringify(saved?.events);
  if (changed || !saved || nowSecs - saved.lastCheck > 3 * 3600) {
    await env.STATE.put("state", JSON.stringify({ events: merged, lastCheck: nowSecs }));
  }
  return lines;
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(run(env, controller.scheduledTime));
  },
};
