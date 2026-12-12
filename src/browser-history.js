"use strict";

// Reads the last 90 days of one Chrome profile's history, for the signed-in
// shapes.inc app only, after its native host asked the person. It works on a
// copy that is deleted before the reply, opens no network connection, and keeps
// the rows in memory so the app can ask how many days something shows up on.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DAY = 86_400;
const EPOCH = 11_644_473_600; // Chrome counts from 1601, in microseconds
const READ_DAYS = 90;
const SUMMARY_BYTES = 44 * 1024; // the whole reply has to fit in 64 KB
const COPY_PREFIX = "shapes-inc-history-";

// Email, messages, calendars, passwords, money, health and dating. Pages there
// are never read; only their total is kept, so the app can say how many it left out.
// "chase.com" is that site, "mail." a name that starts that way, "bank" a word anywhere in the name.
const PRIVATE = ["mail.", "webmail.", "gmail.", "hotmail.", "outlook.", "proton.me", "icloud.com", "calendar.google.com", "messages.", "whatsapp.com", "messenger.com",
  "telegram.org", "signal.org", "discord.com", "slack.com", "teams.microsoft.com", "teams.live.com", "instagram.com", "snapchat.com",
  "accounts.google.com", "1password.com", "lastpass.com", "bitwarden.com", "dashlane.com", "id.me", "login.gov", "irs.gov",
  "bank", "creditunion", "chase.com", "wellsfargo.com", "citi.com", "capitalone.com", "americanexpress.com", "discover.com", "pnc.com", "sofi.com",
  "ally.com", "hsbc.", "barclays", "revolut.", "monzo.", "chime.com", "mercury.com", "brex.com", "ramp.com", "fidelity.com", "schwab.com",
  "vanguard.com", "etrade.com", "robinhood.com", "coinbase.com", "paypal.com", "venmo.com", "wise.com", "cash.app", "klarna.com", "affirm.com",
  "health", "clinic", "hospital", "medical", "medicine", "pharmacy", "therapy", "patient", "mychart", "kp.org", "webmd.", "medlineplus.",
  "drugs.com", "goodrx.", "zocdoc.", "nhs.uk", "plannedparenthood.", "psychologytoday.", "betterhelp.", "headway.co", "hims.com", "forhers.com", "23andme.",
  "tinder.", "hinge.co", "bumble.", "grindr.", "okcupid."];
const ADULT = ["porn", "xvideos", "xnxx", "xhamster", "redtube", "onlyfans", "chaturbate", "hentai", "nsfw"];
// Inboxes inside sites that are otherwise fine to read.
const INBOX = /^\/(?:messages?|messaging|inbox|mail|direct)(?:\/|$)/;

const isLocal = (host) => !host || /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/.test(host) || host.endsWith(".localhost");
const isPrivate = (host) => [...PRIVATE, ...ADULT].some((part) => part.endsWith(".") ? `.${host}`.includes(`.${part}`)
  : part.includes(".") ? host === part || host.endsWith(`.${part}`) : host.includes(part));

// Whole characters only: half of an emoji cannot be decoded by the app.
const short = (text, length) => [...text].slice(0, length).join("");
function scrub(text) {
  return short(String(text || "").replace(/[\p{Cc}\p{Cs}]/gu, " ").replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "").replace(/https?:\/\/\S+/g, "")
    .replace(/^\(\d+\+?\)\s*/, "").replace(/\d{5,}/g, "").replace(/\s+/g, " ").replace(/^[\s\-|·–]+|[\s\-|·–]+$/g, ""), 80);
}
// Plain words with single spaces, so a phrase only matches whole words.
const plainWords = (text) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

const localDay = (seconds) => Math.floor((seconds - new Date(seconds * 1000).getTimezoneOffset() * 60) / DAY);
const dayName = (day) => new Date(day * DAY * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
// The Mac host escapes every slash when it passes the reply on.
const replyBytes = (text) => Buffer.byteLength(JSON.stringify(text)) + text.split("/").length - 1;

function chromeFolder({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  return platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Google", "Chrome", "User Data")
    : path.join(home, "Library", "Application Support", "Google", "Chrome");
}

// Each section lists its strongest lines first. Drop the weakest line of the
// biggest section until everything fits.
function fitSections(intro, sections, limit = SUMMARY_BYTES) {
  const all = sections.map(({ title, lines }) => ({ title, lines: [...lines], bytes: lines.reduce((sum, line) => sum + replyBytes(line) + 2, 0) }));
  const render = () => [...intro, ...all.map(({ title, lines }) => `\n${title}\n${lines.join("\n")}`)].join("\n");
  let total = replyBytes(render());
  while (total > limit) {
    const biggest = all.reduce((most, section) => section.bytes > most.bytes ? section : most);
    if (!biggest.lines.length) break;
    const freed = replyBytes(biggest.lines.pop()) + 2;
    biggest.bytes -= freed; total -= freed;
  }
  return render();
}

function createBrowserHistory({ chrome = chromeFolder(), temporary = os.tmpdir(), now = Date.now, idleMs = 15 * 60 * 1000 } = {}) {
  let rows = null, active = 0, idle = null;

  function clear() { clearTimeout(idle); idle = null; rows = null; active = 0; }
  function keepForNow() { clearTimeout(idle); idle = setTimeout(clear, idleMs); idle.unref?.(); }

  function profiles() {
    let known;
    try { known = JSON.parse(fs.readFileSync(path.join(chrome, "Local State"), "utf8")).profile.info_cache; } catch { return []; }
    return Object.entries(known || {}).flatMap(([id, info]) => {
      // A profile is one plain folder name directly inside Chrome's own folder.
      if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,99}$/.test(id)) return [];
      let file;
      try { file = fs.lstatSync(path.join(chrome, id, "History")); } catch { return []; }
      if (!file.isFile() || file.size < 100_000) return [];
      return [{ id, name: short(String(info?.gaia_name || info?.name || id), 100), email: short(String(info?.user_name || ""), 200), size: file.size }];
    }).sort((a, b) => b.size - a.size).slice(0, 20).map(({ size, ...profile }) => profile);
  }

  function read(id) {
    clear();
    if (!profiles().some((profile) => profile.id === id)) throw new Error("That Chrome profile isn't on this computer.");
    const { DatabaseSync } = require("node:sqlite"); // Node 22.13 or newer
    // Nothing outlives a read, even one that was cut short by a crash.
    for (const name of fs.readdirSync(temporary)) if (name.startsWith(COPY_PREFIX)) fs.rmSync(path.join(temporary, name), { recursive: true, force: true });
    const copy = fs.mkdtempSync(path.join(temporary, COPY_PREFIX));
    let database;
    try {
      for (const name of ["History", "History-wal", "History-journal"]) {
        const source = path.join(chrome, id, name);
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(copy, name), fs.constants.COPYFILE_FICLONE);
      }
      database = new DatabaseSync(path.join(copy, "History"));
      return summarize(database);
    } catch (error) { clear(); throw error; }
    finally {
      database?.close();
      fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  function summarize(database) {
    const since = (now() / 1000 - READ_DAYS * DAY + EPOCH) * 1_000_000;
    const sites = new Map(), perDay = new Map(), seen = new Set(), hours = Array(24).fill(0), kept = [];
    let visits = 0, withheld = 0;
    const privateHosts = new Map();
    const website = (address) => {
      let url;
      try { url = new URL(address); } catch { return null; }
      const host = url.hostname.replace(/^www\./, "");
      if (url.protocol !== "http:" && url.protocol !== "https:" || isLocal(host)) return null;
      if (!privateHosts.has(host)) privateHosts.set(host, isPrivate(host));
      return { host, private: privateHosts.get(host) || INBOX.test(url.pathname) };
    };
    const pages = database.prepare(`SELECT CAST(v.visit_time / 1000000 AS INTEGER) t, v.visit_duration / 60000000.0 mins, v.transition & 255 kind, u.url url, u.title title
      FROM visits v JOIN urls u ON u.id = v.url WHERE v.visit_time >= ? ORDER BY v.visit_time`);
    for (const visit of pages.iterate(since)) {
      if (visit.kind === 3 || visit.kind === 4) continue; // frames inside a page, not pages
      const site = website(visit.url);
      if (!site) continue;
      if (site.private) { withheld++; continue; }
      const { host } = site;
      const seconds = visit.t - EPOCH, day = localDay(seconds);
      visits++;
      perDay.set(day, (perDay.get(day) || 0) + 1);
      hours[new Date(seconds * 1000).getHours()]++;
      const seenHere = sites.get(host) || { days: new Set(), mins: 0, titles: new Map() };
      sites.set(host, seenHere);
      seenHere.days.add(day);
      seenHere.mins += Math.min(visit.mins || 0, 20);
      const label = scrub(visit.title);
      if (label.length > 3) seenHere.titles.set(label, (seenHere.titles.get(label) || new Set()).add(day));
      const key = `${day}|${host}|${label}`;
      if (!seen.has(key)) { seen.add(key); kept.push({ day, host, label, words: plainWords(label) }); }
    }

    const searches = new Map();
    const terms = database.prepare(`SELECT k.term term, u.url url, CAST(v.visit_time / 1000000 AS INTEGER) t
      FROM keyword_search_terms k JOIN urls u ON u.id = k.url_id JOIN visits v ON v.url = u.id WHERE v.visit_time >= ?`);
    for (const search of terms.iterate(since)) {
      const term = scrub(search.term).toLowerCase(), day = localDay(search.t - EPOCH);
      if (term.length < 3 || website(search.url)?.private !== false || ADULT.some((word) => term.includes(word))) continue;
      const days = searches.get(term) || new Set();
      if (!days.has(day)) kept.push({ day, host: "", label: `searched: ${term}`, words: plainWords(term) });
      searches.set(term, days.add(day));
    }

    if (!perDay.size) throw new Error("That profile has no history yet.");
    const dayList = [...perDay.keys()].sort((a, b) => a - b);
    const first = dayList[0], last = dayList.at(-1), recent = last - 29;
    rows = kept; active = dayList.length; keepForNow();

    const late = (days) => [...days].filter((day) => day >= recent).length;
    const byDays = (a, b) => b[1].days.size - a[1].days.size || b[1].mins - a[1].mins;
    const siteLines = [...sites].filter(([, site]) => site.days.size >= 2).sort(byDays).slice(0, 150).map(([host, site]) => {
      const titles = [...site.titles].sort((a, b) => b[1].size - a[1].size).slice(0, site.days.size >= 10 ? 6 : 3).map(([title]) => title);
      return `${host} | ${site.days.size} days, ${late(site.days)} in last 30 | ${Math.round(site.mins)} min | ${titles.join(" ; ")}`;
    });
    const again = [...sites].flatMap(([host, site]) => [...site.titles].filter(([, days]) => days.size >= 3).map(([title, days]) => [title, host, days.size]))
      .sort((a, b) => b[2] - a[2]).slice(0, 140).map(([title, host, days]) => `${title} [${host}] (${days} days)`);
    const repeated = [...searches].filter(([, days]) => days.size >= 2).sort((a, b) => b[1].size - a[1].size).slice(0, 120).map(([term, days]) => `${term} (${days.size} days)`);
    const once = [...searches].filter(([, days]) => days.size === 1 && [...days][0] >= recent).map(([term]) => term).sort().slice(0, 120);
    const night = hours.slice(0, 5).reduce((sum, count) => sum + count, 0);
    const weekend = dayList.filter((day) => day % 7 === 2 || day % 7 === 3).length; // day 0 was a Thursday

    return {
      visits, days: active, withheld, from: dayName(first), to: dayName(last),
      perDay: dayList.map((day) => [dayName(day), perDay.get(day)]),
      summary: fitSections([
        `Dates: ${dayName(first)} to ${dayName(last)}. Active on ${active} days. ${visits} page visits.`,
        `Rhythm: ${Math.round((night / visits) * 100)}% of visits between midnight and 5 AM; active on ${weekend} weekend days.`,
      ], [
        { title: "SITES (site | days | time | page titles)", lines: siteLines },
        { title: "PAGES THEY KEEP GOING BACK TO", lines: again },
        { title: "SEARCHES MADE ON MORE THAN ONE DAY", lines: repeated },
        { title: "ONE-TIME SEARCHES IN THE LAST 30 DAYS (weak evidence, curiosity only)", lines: once },
      ]),
    };
  }

  // On how many separate days does each guess show up? Null when nothing was read.
  function count(guesses) {
    if (!rows) return null;
    keepForNow();
    const recent = rows.reduce((most, row) => Math.max(most, row.day), 0) - 29;
    return { active, counts: guesses.map(({ sites, phrases }) => {
      const hosts = sites.map((site) => site.toLowerCase().replace(/^www\./, "")).filter((site) => site.includes("."));
      const needles = phrases.map(plainWords).filter((words) => words.length > 5);
      const days = new Set(), samples = new Set();
      for (const row of rows) {
        if (!(row.host && hosts.some((host) => row.host === host || row.host.endsWith(`.${host}`))) && !needles.some((words) => row.words.includes(words))) continue;
        days.add(row.day);
        if (samples.size < 4 && row.label) samples.add(row.label);
      }
      return { days: days.size, recent: [...days].filter((day) => day >= recent).length, samples: [...samples] };
    }) };
  }

  return { profiles, read, count, clear };
}

module.exports = { createBrowserHistory, chromeFolder, fitSections, replyBytes, scrub, SUMMARY_BYTES };
