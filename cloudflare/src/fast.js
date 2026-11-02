// Fast TP checker: reads Timepiece's own Fixr feed every 15 seconds (it
// refreshes every 15s, so faster gains nothing). It alerts new TP nights,
// and for the house's TP nights it watches "not on sale yet" tickets until
// they go on sale. Runs as its own worker so it can't slow the main one down;
// both leave "sent" notes so each alert only goes out once.

import {
  fetchText, ukParts, eventDetails, mainNight, alertNewEvent, alertLive, TIMEPIECE_ORGANISER,
} from "./worker.js";

const FEED = `https://api.fixr.co/api/v2/app/organiser/${TIMEPIECE_ORGANISER}/event`;
const CHECK_EVERY_SECS = 15;
const WAITING_CHECK_EVERY_SECS = 10;
const STATE_KEY = "fast_state";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function checkOnce(env, log, st, feed) {
  let changed = false;
  for (const e of feed.data || []) {
    const key = `fixr:${e.id}`;
    const { day, when } = ukParts(e.open_time);
    const base = {
      club: "Timepiece", organiser: TIMEPIECE_ORGANISER, name: e.name, when, day, openTime: e.open_time,
      url: `https://fixr.co/event/${e.routing_part}`,
    };
    const known = st.known[key];

    if (!known) {
      // First run: just remember what's already there
      if (!st.ready) {
        st.known[key] = { openTime: e.open_time, waiting: false };
        changed = true;
        continue;
      }
      const ev = { ...base, ...(await eventDetails(e.id)) };
      await alertNewEvent(env, log, key, ev);
      const onSale = Object.values(ev.tickets).some((t) => t.status === "available");
      // A house night that isn't on sale yet gets watched every 15s until it is
      st.known[key] = { openTime: e.open_time, waiting: !onSale && mainNight("Timepiece", base) !== null };
      changed = true;
    } else if (known.waiting) {
      const ev = { ...base, ...(await eventDetails(e.id)) };
      const live = Object.entries(ev.tickets).filter(([, t]) => t.status === "available").map(([t]) => t);
      if (live.length) {
        await alertLive(env, log, key, ev, live);
        known.waiting = false;
        changed = true;
      }
    }
  }
  st.ready = true;
  return changed;
}

async function run(env) {
  const log = (m) => console.log(m);
  const st = JSON.parse((await env.STATE.get(STATE_KEY)) || "null") || { known: {}, ready: false };
  let changed = !st.ready;
  const start = Date.now();
  // While a house night is waiting to go on sale, check its tickets every 10s
  // and read the feed just once a minute, to stay inside the free CPU limit
  const waiting = Object.values(st.known).some((k) => k.waiting);
  const every = waiting ? WAITING_CHECK_EVERY_SECS : CHECK_EVERY_SECS;
  let feed;
  for (let i = 0; i < 60 / every; i++) {
    if (i) await sleep(Math.max(0, start + i * every * 1000 - Date.now()));
    try {
      if (!feed || !waiting) feed = JSON.parse(await fetchText(FEED, "application/json"));
      changed = (await checkOnce(env, log, st, feed)) || changed;
    } catch (ex) {
      log(`couldn't check TP feed: ${ex.message}`);
    }
  }
  // Forget events a day after they start
  const now = Date.now() / 1000;
  for (const [k, v] of Object.entries(st.known)) {
    if (v.openTime < now - 86400) { delete st.known[k]; changed = true; }
  }
  if (changed) await env.STATE.put(STATE_KEY, JSON.stringify(st));
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(run(env));
  },
};
