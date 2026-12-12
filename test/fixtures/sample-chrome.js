"use strict";
// Writes a made-up Chrome folder for an invented person, so history reading can
// be tested without anyone's real history.
const fs = require("node:fs");
const path = require("node:path");

const DAY = 86_400, EPOCH = 11_644_473_600;

// [address, page title, days it shows up on (counting back from today), visits per day, search words]
const days = (count, from = 0, step = 1) => Array.from({ length: count }, (_, index) => from + index * step);
const MAYA = [
  ["https://www.figma.com/file/1", "Checkout redesign – Figma", days(58), 6],
  ["https://www.strava.com/training", "Training Log | Strava", days(43, 1, 2), 3],
  ["https://www.google.com/search?q=1", "flights to lisbon - Google Search", days(14, 0, 2), 2, "flights to lisbon"],
  ["https://travel.state.gov/renew", "Renew your passport online", days(4, 2, 5), 1],
  ["https://www.zillow.com/homes", "Homes for sale in Beacon", [3], 22],
  ["https://www.google.com/search?q=2", "sourdough starter - Google Search", [5], 1, "sourdough starter"],
  ["https://mail.google.com/mail/u/0", "Inbox (4) - maya@example.com - Gmail", days(70), 5, "doctor's note"],
  ["https://app.slack.com/client", "team-design | Slack", days(55), 5],
  ["https://secure.chase.com/accounts", "Accounts - chase.com", days(11, 0, 3), 2],
  ["https://www.firstvalleybank.com/", "First Valley Bank", days(6, 0, 4), 1],
  ["https://patient.cityhealth.org/results", "Your test results", days(2, 4, 3), 1],
  ["https://www.linkedin.com/messaging/thread/1", "Messaging | LinkedIn", days(5, 0, 3), 1],
  ["https://www.linkedin.com/jobs", "Design Manager jobs | LinkedIn", days(13, 0, 2), 2],
  ["http://localhost:3000/", "Private project", days(20), 2],
  ["https://oldhobby.example/", "Old hobby", [95, 100, 120], 4],
];
const SAM = [["https://www.espn.com/", "ESPN", days(40), 5]];

function writeHistory(file, pages, now) {
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(file);
  database.exec(`CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT);
    CREATE TABLE visits(id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, visit_duration INTEGER, transition INTEGER);
    CREATE TABLE keyword_search_terms(keyword_id INTEGER, url_id INTEGER, term TEXT); CREATE TABLE padding(junk TEXT); BEGIN;`);
  database.prepare("INSERT INTO padding VALUES (?)").run("x".repeat(200_000));
  const addUrl = database.prepare("INSERT INTO urls VALUES (?, ?, ?)");
  const addVisit = database.prepare("INSERT INTO visits(url, visit_time, visit_duration, transition) VALUES (?, ?, ?, ?)");
  const addTerm = database.prepare("INSERT INTO keyword_search_terms VALUES (1, ?, ?)");
  pages.forEach(([url, title, ago, perDay, term], index) => {
    addUrl.run(index + 1, url, title);
    if (term) addTerm.run(index + 1, term);
    for (const day of ago) {
      const noon = new Date(now - day * DAY * 1000); noon.setHours(12, 0, 0, 0);
      for (let visit = 0; visit < perDay; visit++) {
        const seconds = Math.floor(Math.min(noon.getTime() + visit * 60_000, now) / 1000);
        addVisit.run(index + 1, BigInt(seconds + EPOCH) * 1_000_000n, 60_000_000, 0);
      }
    }
  });
  database.exec("COMMIT");
  database.close();
}

function makeSample(folder, { now = Date.now(), maya = MAYA } = {}) {
  for (const name of ["Default", "Profile 1", "Profile 2"]) fs.mkdirSync(path.join(folder, name), { recursive: true });
  fs.writeFileSync(path.join(folder, "Local State"), JSON.stringify({ profile: { info_cache: {
    Default: { gaia_name: "Maya Torres", user_name: "maya@example.com", name: "Maya" },
    "Profile 1": { gaia_name: "Sam Torres", user_name: "sam@example.com", name: "Sam" },
    "Profile 2": { name: "Never used" },
    "../Profile 1": { name: "Not a folder here" },
  } } }));
  writeHistory(path.join(folder, "Default", "History"), maya, now);
  writeHistory(path.join(folder, "Profile 1", "History"), SAM, now);
}

module.exports = { makeSample };
