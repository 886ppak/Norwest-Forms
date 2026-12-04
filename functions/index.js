// Norwest Forms - Help tab issue reports.
//
// The app (no login, static GitHub Pages site) writes a report straight
// into Firestore: up to 3 screenshots as helpReports/{id}/shots/{n}
// (already shrunk to ~150KB JPEGs on the phone), then the report itself
// as helpReports/{id}. firestore.rules only lets a client CREATE
// well-shaped documents there - never read, list, update or delete.
//
// When the report document lands, deliverHelpReport (below) runs with
// admin access and:
//   1. archives it to Nextcloud: a folder per report holding report.txt
//      and the screenshots, plus a read-only public share link
//   2. posts it to a Discord channel (message + screenshots + the link)
//   3. deletes the screenshot copies from Firestore and marks the report
//      delivered, so Firestore only ever holds the small text record
//
// Same Firestore -> function -> Nextcloud hand-off as the myslewer app's
// Lift Library, minus Firebase Storage (screenshots are small enough to
// ride in Firestore, which avoids a bucket, storage rules, and the
// bucket/database region mismatch myslewer had to work around).
//
// Secrets (Discord webhook URL, Nextcloud app password) live in Secret
// Manager, NEVER in the app or this repo: anyone holding a Discord
// webhook URL can post as it or delete it. Non-secret Nextcloud settings
// come from functions/.env (gitignored; see .env.example).

const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineString, defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');

initializeApp();

const NEXTCLOUD_DOMAIN = defineString('NEXTCLOUD_DOMAIN');
const NEXTCLOUD_USERNAME = defineString('NEXTCLOUD_USERNAME');
const NEXTCLOUD_REPORTS_PATH = defineString('NEXTCLOUD_REPORTS_PATH', { default: '/PWA/Norwest-forms' });
const NEXTCLOUD_APP_PASSWORD = defineSecret('NEXTCLOUD_APP_PASSWORD');
const DISCORD_WEBHOOK_URL = defineSecret('DISCORD_WEBHOOK_URL');

// Must match the Firestore database's location (australia-southeast1) -
// a Firestore trigger can only run in its database's region.
const REGION = 'australia-southeast1';

// Spam guard: the app has no login, so anyone who finds the page could
// script reports. Past this many in an hour, further reports are kept in
// Firestore (status "throttled") but NOT pushed to Discord/Nextcloud.
const MAX_REPORTS_PER_HOUR = 15;

const CATEGORY_LABELS = {
  jobnumbers: 'Job numbers',
  pdf: 'PDF / sending',
  looks: 'Something looks wrong',
  idea: 'Idea / request',
  other: 'Other',
};

// ---- Nextcloud (WebDAV + OCS share API), ported from myslewer ----------
function ncAuthHeader() {
  const basic = Buffer.from(`${NEXTCLOUD_USERNAME.value()}:${NEXTCLOUD_APP_PASSWORD.value()}`).toString('base64');
  return `Basic ${basic}`;
}
function ncDavUrl(davPath) {
  const encoded = davPath.split('/').map(encodeURIComponent).join('/');
  return `${NEXTCLOUD_DOMAIN.value()}/remote.php/dav/files/${encodeURIComponent(NEXTCLOUD_USERNAME.value())}${encoded}`;
}
// Does a file already exist? (HEAD on WebDAV: 200 yes, 404 no.)
async function ncFileExists(davPath) {
  const res = await fetch(ncDavUrl(davPath), { method: 'HEAD', headers: { Authorization: ncAuthHeader() } });
  return res.status === 200;
}
// MKCOL on a folder that already exists returns 405 - that's fine.
async function ncEnsureFolder(davPath) {
  const res = await fetch(ncDavUrl(davPath), { method: 'MKCOL', headers: { Authorization: ncAuthHeader() } });
  if (res.status !== 201 && res.status !== 405) throw new Error(`MKCOL ${davPath} failed: ${res.status}`);
}
async function ncUpload(davPath, bytes, contentType) {
  const res = await fetch(ncDavUrl(davPath), {
    method: 'PUT',
    headers: { Authorization: ncAuthHeader(), 'Content-Type': contentType || 'application/octet-stream' },
    body: bytes,
  });
  if (res.status !== 201 && res.status !== 204) throw new Error(`PUT ${davPath} failed: ${res.status}`);
}
// shareType 3 = public link, permissions 1 = read-only
async function ncCreatePublicShareUrl(davPath) {
  const res = await fetch(`${NEXTCLOUD_DOMAIN.value()}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json`, {
    method: 'POST',
    headers: { Authorization: ncAuthHeader(), 'OCS-APIRequest': 'true', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ path: davPath, shareType: '3', permissions: '1' }).toString(),
  });
  if (!res.ok) throw new Error(`OCS share for ${davPath} failed: ${res.status}`);
  const url = (await res.json())?.ocs?.data?.url;
  if (!url) throw new Error(`OCS share for ${davPath} returned no url`);
  return url;
}

// ---- helpers ----------------------------------------------------------
// Perth time (AWST, UTC+8, no daylight saving) for folder names/messages
function perth(date) {
  const d = new Date(date.getTime() + 8 * 3600e3);
  return { day: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) };
}
// folder-name safe: no slashes or control characters
function safe(s) {
  return String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}
function reportText(r, id, when) {
  return [
    `Norwest Forms issue report ${r.ref || id}`,
    `When:     ${when.day} ${when.time} AWST`,
    `Type:     ${CATEGORY_LABELS[r.category] || r.category}`,
    `Name:     ${r.name || '(not given)'}`,
    `Contact:  ${r.contact || '(not given)'}`,
    `Company:  ${r.company || '?'}   Form: ${r.formTab || '?'}   App: ${r.appVersion || '?'}`,
    `Job nos:  ${r.jobNumbers || '?'}`,
    `Device:   ${r.device || '?'}`,
    `Screenshots: ${r.shotCount || 0}`,
    '',
    'What happened:',
    r.message || '',
    '',
  ].join('\n');
}

async function postToDiscord(r, id, when, shots, shareUrl) {
  const fields = [
    { name: 'Type', value: CATEGORY_LABELS[r.category] || String(r.category), inline: true },
    { name: 'Company', value: r.company || '?', inline: true },
    { name: 'Form', value: r.formTab || '?', inline: true },
    { name: 'Name', value: r.name || '(not given)', inline: true },
    { name: 'Contact', value: r.contact || '(not given)', inline: true },
    { name: 'App', value: r.appVersion || '?', inline: true },
    { name: 'Job numbers', value: (r.jobNumbers || '?').slice(0, 200), inline: false },
    { name: 'Device', value: (r.device || '?').slice(0, 300), inline: false },
  ];
  if (shareUrl) fields.push({ name: 'Nextcloud', value: shareUrl, inline: false });
  const payload = {
    content: `🛠️ New Norwest Forms report **#${r.ref || id}**`,
    // never let a report ping @everyone / @here / roles
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `${CATEGORY_LABELS[r.category] || 'Report'} — ${when.day} ${when.time} AWST`,
      description: (r.message || '(no message)').slice(0, 3900),
      color: 0xe8622c,
      fields,
      ...(shots.length ? { image: { url: 'attachment://shot-1.jpg' } } : {}),
    }],
    attachments: shots.map((s, i) => ({ id: i, filename: `shot-${i + 1}.jpg` })),
  };
  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  shots.forEach((s, i) => form.append(`files[${i}]`, new Blob([s.bytes], { type: 'image/jpeg' }), `shot-${i + 1}.jpg`));
  const res = await fetch(DISCORD_WEBHOOK_URL.value(), { method: 'POST', body: form });
  if (!res.ok) throw new Error(`Discord webhook failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
}

// ---- the trigger --------------------------------------------------------
exports.deliverHelpReport = onDocumentCreated(
  {
    document: 'helpReports/{reportId}',
    region: REGION,
    secrets: [NEXTCLOUD_APP_PASSWORD, DISCORD_WEBHOOK_URL],
    memory: '512MiB',
    timeoutSeconds: 120,
    retry: false,
  },
  async (event) => {
    const db = getFirestore();
    const id = event.params.reportId;
    const ref = db.collection('helpReports').doc(id);
    const r = event.data?.data();
    if (!r) return;

    const shotsSnap = await ref.collection('shots').get();
    const deleteShots = () => Promise.all(shotsSnap.docs.map(d => d.ref.delete()));

    // spam guard
    const hourAgo = Timestamp.fromMillis(Date.now() - 3600e3);
    const recent = await db.collection('helpReports').where('createdAt', '>', hourAgo).count().get();
    if (recent.data().count > MAX_REPORTS_PER_HOUR) {
      await deleteShots();
      await ref.update({ status: 'throttled', handledAt: FieldValue.serverTimestamp() });
      console.warn(`Report ${id} throttled: ${recent.data().count} reports in the last hour`);
      return;
    }

    const shots = shotsSnap.docs
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map(d => ({ bytes: Buffer.from(String(d.get('data') || ''), 'base64') }))
      .filter(s => s.bytes.length > 0);

    const when = perth(r.createdAt?.toDate ? r.createdAt.toDate() : new Date());
    const errors = [];

    // 1. Nextcloud archive
    let shareUrl = null;
    try {
      const base = NEXTCLOUD_REPORTS_PATH.value().replace(/\/+$/, '');
      const folder = `${base}/${when.day} #${safe(r.ref || id)} ${safe(CATEGORY_LABELS[r.category] || r.category)}`;
      // create each level (e.g. /PWA then /PWA/Norwest-forms) - MKCOL can't
      // make a folder whose parent doesn't exist yet
      let level = '';
      for (const part of base.split('/').filter(Boolean)) { level += '/' + part; await ncEnsureFolder(level); }
      await ncEnsureFolder(folder);
      await ncUpload(`${folder}/report.txt`, Buffer.from(reportText(r, id, when), 'utf8'), 'text/plain; charset=utf-8');
      for (let i = 0; i < shots.length; i++) await ncUpload(`${folder}/shot-${i + 1}.jpg`, shots[i].bytes, 'image/jpeg');
      shareUrl = await ncCreatePublicShareUrl(folder);
    } catch (err) {
      errors.push(`nextcloud: ${err.message}`);
      console.error(`Report ${id} Nextcloud archive failed:`, err.message);
    }

    // 2. Discord
    try {
      await postToDiscord(r, id, when, shots, shareUrl);
    } catch (err) {
      errors.push(`discord: ${err.message}`);
      console.error(`Report ${id} Discord post failed:`, err.message);
    }

    // 3. Keep the screenshots in Firestore only if BOTH destinations failed,
    // so nothing is lost; otherwise drop them and keep the text record.
    const delivered = errors.length < 2;
    if (delivered) await deleteShots();
    await ref.update({
      status: delivered ? (errors.length ? 'partial' : 'delivered') : 'failed',
      nextcloudUrl: shareUrl || null,
      errors,
      handledAt: FieldValue.serverTimestamp(),
    });
  }
);

// Screenshots are written before their report. If a phone drops out in
// between (or someone scripts junk), orphan screenshot docs are left with
// no report. Daily, delete any screenshot more than a day old whose
// report doesn't exist.
exports.cleanupOrphanHelpShots = onSchedule(
  { schedule: 'every day 03:00', timeZone: 'Australia/Perth', region: REGION },
  async () => {
    const db = getFirestore();
    const dayAgo = Date.now() - 24 * 3600e3;
    const shots = await db.collectionGroup('shots').get();
    let removed = 0;
    for (const doc of shots.docs) {
      const parent = doc.ref.parent.parent;
      if (!parent || parent.parent.id !== 'helpReports') continue;
      if (doc.createTime.toMillis() > dayAgo) continue;
      const p = await parent.get();
      if (p.exists && p.get('status') === 'failed') continue; // kept on purpose
      if (!p.exists || p.get('status')) { await doc.ref.delete(); removed++; }
    }
    console.log(`Help shots cleanup: removed ${removed} orphan screenshot(s).`);
  }
);

// ---- Usage log -> Nextcloud (long-term history) --------------------------
// Firestore keeps the usage log (submissions/) with NO expiry since
// 2026-11-06 - the owner chose to keep everything until logging is switched
// off - and the admin dashboard reads it live from there. This weekly
// archive (Sunday 11:00 Perth) is therefore a backup and a spreadsheet-
// friendly copy rather than the only long-term record. It writes each
// month's rows to Nextcloud:
//   <NEXTCLOUD_REPORTS_PATH>/Usage/usage-YYYY-MM.csv
// Only the current and previous Perth month are rewritten (whole file each
// time - WebDAV has no append), so older months' files are never touched.
// Medical claims stay anonymous (no name is ever logged for them).

// Perth date parts for a JS Date (AWST, UTC+8, no daylight saving)
function perthParts(date) {
  const d = new Date(date.getTime() + 8 * 3600e3);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, iso: d.toISOString(), dow: d.getUTCDay(), hour: d.getUTCHours(), d };
}
// Timesheets are for the week ending Sunday, due Monday 10am Perth. A
// submission belongs to the week ending the Sunday BEFORE its Monday
// (Tue..Mon window); Monday from 10:00 counts as late. Same rule as
// tools/usage-stats.mjs.
function payWeek(date) {
  const p = perthParts(date);
  const e = new Date(p.d); e.setUTCDate(e.getUTCDate() - 1);
  e.setUTCDate(e.getUTCDate() + ((7 - e.getUTCDay()) % 7));
  return { weekEnding: e.toISOString().slice(0, 10), late: p.dow === 1 && p.hour >= 10 };
}
function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function usageCsv(rows) {
  const header = ['perth_time', 'week_ending', 'late', 'form', 'company', 'name', 'ip'];
  const lines = rows.map(r => [r.perthTime, r.weekEnding, r.late ? 'yes' : '', r.formType, r.company, r.name, r.ip].map(csvCell).join(','));
  return [header.join(','), ...lines].join('\r\n') + '\r\n';
}

async function exportUsage() {
  const db = getFirestore();
  const now = perthParts(new Date());
  const prev = now.m === 1 ? { y: now.y - 1, m: 12 } : { y: now.y, m: now.m - 1 };
  // start of the previous Perth month, as a real instant (Perth midnight = 16:00Z the day before)
  const since = new Date(Date.UTC(prev.y, prev.m - 1, 1) - 8 * 3600e3);
  const snap = await db.collection('submissions').where('submittedAt', '>=', Timestamp.fromDate(since)).get();

  const months = {};
  [prev, { y: now.y, m: now.m }].forEach(k => { months[`${k.y}-${String(k.m).padStart(2, '0')}`] = []; });
  snap.docs.forEach(doc => {
    const r = doc.data();
    if (r.company === 'TEST') return; // Oct 2026 rules-check record
    const at = r.submittedAt?.toDate ? r.submittedAt.toDate() : null;
    if (!at) return;
    const p = perthParts(at);
    const key = `${p.y}-${String(p.m).padStart(2, '0')}`;
    if (!months[key]) return;
    const w = payWeek(at);
    months[key].push({
      at, perthTime: p.iso.slice(0, 16).replace('T', ' '), weekEnding: w.weekEnding, late: w.late,
      formType: r.formType || '', company: r.company || '', name: (r.name || '').trim(), ip: r.ip || '',
    });
  });

  const base = NEXTCLOUD_REPORTS_PATH.value().replace(/\/+$/, '');
  const dir = `${base}/Usage`;
  let level = '';
  for (const part of dir.split('/').filter(Boolean)) { level += '/' + part; await ncEnsureFolder(level); }
  const written = [];
  for (const [key, rows] of Object.entries(months)) {
    rows.sort((a, b) => a.at - b.at);
    await ncUpload(`${dir}/usage-${key}.csv`, Buffer.from(usageCsv(rows), 'utf8'), 'text/csv; charset=utf-8');
    written.push(`${key}: ${rows.length} row(s)`);
  }
  console.log(`Usage export to Nextcloud: ${written.join(', ')}`);
  return written;
}

exports.exportUsageToNextcloud = onSchedule(
  { schedule: '0 11 * * 0', timeZone: 'Australia/Perth', region: REGION, secrets: [NEXTCLOUD_APP_PASSWORD], timeoutSeconds: 120 },
  async () => { await exportUsage(); }
);

// ---- Daily archive: Firestore detail -> Nextcloud, before TTL deletes it --
// Both collections keep detail 90 days in Firestore (expireAt + TTL) and the
// owner's dashboard reads that window. This runs daily and, for every month
// that still has rows, rewrites that month's full-detail CSV in Nextcloud and
// a small permanent monthly-totals file. Old detail therefore survives in
// Nextcloud for good, and the dashboard's "older months" are read from those
// totals (owner chose monthly totals over full old detail, 6 Nov 2026).
//
// WHY DAILY AND NOT ONCE A MONTH: TTL deletion is neither instant nor exact,
// so a monthly-only job could lose rows if a single run failed. This always
// re-exports a month that still has rows in Firestore and only stops touching
// a month once Firestore has nothing left in it - by then its file is
// complete. A failed run therefore self-heals the next day.
//
// Files (in NEXTCLOUD_REPORTS_PATH/Usage):
//   logs-submissions-YYYY-MM.csv  full detail, one row per submission
//   logs-usage-YYYY-MM.csv        full detail, one row per usage event
//   totals-YYYY-MM.csv            permanent aggregate: per-day counts, plus
//                                 per-person/per-form totals for submissions
const ARCHIVE_MONTHS_BACK = 4;   // a 90-day TTL can only reach ~4 months

// Perth month key ("2026-11") for a Date, and the last n month keys, newest first
function perthMonthKey(date) {
  const p = perthParts(date);
  return `${p.y}-${String(p.m).padStart(2, '0')}`;
}
function monthKeysBack(n) {
  const now = perthParts(new Date());
  const out = [];
  for (let i = 0; i < n; i++) {
    let y = now.y, m = now.m - i;
    while (m < 1) { m += 12; y -= 1; }
    out.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  return out;
}

// Aggregate one month into metric,item,value rows - the shape the dashboard
// reads for months older than its live 90-day window.
function monthlyTotals(subRows, evRows) {
  const rows = [['metric', 'item', 'value']];
  const subDays = {}, formCount = {}, personDays = {}, companyCount = {};
  let late = 0;
  subRows.forEach(r => {
    const day = r.perthTime.slice(0, 10);
    subDays[day] = (subDays[day] || 0) + 1;
    formCount[r.formType] = (formCount[r.formType] || 0) + 1;
    if (r.company) companyCount[r.company] = (companyCount[r.company] || 0) + 1;
    if (r.name) personDays[r.name.toLowerCase()] = (personDays[r.name.toLowerCase()] || 0) + 1;
    if (r.late) late += 1;
  });
  const openDays = {}, impDays = {}, devices = new Set(), impDevices = new Set(), dlDevices = new Set();
  let opens = 0, imports = 0, jobs = 0, viaShare = 0, downloads = 0, museJobs = 0;
  const dlForms = {};
  evRows.forEach(r => {
    const day = r.perthTime.slice(0, 10);
    if (r.kind === 'open') {
      opens += 1; openDays[day] = (openDays[day] || 0) + 1;
      if (r.device) devices.add(r.device);
    } else if (r.kind === 'download') {
      // a PDF saved without submitting: counted separately from sent forms
      downloads += 1; if (r.device) dlDevices.add(r.device);
      dlForms[r.formType || '?'] = (dlForms[r.formType || '?'] || 0) + 1;
    } else if (r.kind === 'muse') {
      // jobs Muse put in front of a phone this month (counts only, no names)
      museJobs += Number(r.jobs) || 0;
    } else if (r.kind === 'calimport') {
      imports += 1; impDays[day] = (impDays[day] || 0) + 1;
      jobs += Number(r.jobs) || 0;
      if (r.via === 'share') viaShare += 1;
      if (r.device) impDevices.add(r.device);
    }
  });
  rows.push(['submissions_total', '', subRows.length]);
  rows.push(['submissions_late', '', late]);
  rows.push(['submission_people', '', Object.keys(personDays).length]);
  Object.entries(formCount).sort().forEach(([k, n]) => rows.push(['submission_form', k, n]));
  Object.entries(companyCount).sort().forEach(([k, n]) => rows.push(['submission_company', k, n]));
  rows.push(['app_opens', '', opens]);
  rows.push(['app_devices', '', devices.size]);
  rows.push(['pdf_downloads', '', downloads]);
  rows.push(['pdf_download_devices', '', dlDevices.size]);
  Object.entries(dlForms).sort().forEach(([k, n]) => rows.push(['pdf_download_form', k, n]));
  rows.push(['cal_imports', '', imports]);
  rows.push(['muse_jobs', '', museJobs]);
  rows.push(['cal_import_devices', '', impDevices.size]);
  rows.push(['cal_import_jobs', '', jobs]);
  rows.push(['cal_import_shared_in', '', viaShare]);
  rows.push(['cal_import_pasted', '', imports - viaShare]);
  Object.entries(openDays).sort().forEach(([d, n]) => rows.push(['opens_day', d, n]));
  Object.entries(impDays).sort().forEach(([d, n]) => rows.push(['imports_day', d, n]));
  Object.entries(subDays).sort().forEach(([d, n]) => rows.push(['submissions_day', d, n]));
  return rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

async function archiveUsageDaily() {
  const db = getFirestore();
  const base = NEXTCLOUD_REPORTS_PATH.value().replace(/\/+$/, '');
  const dir = `${base}/Usage`;
  let level = '';
  for (const part of dir.split('/').filter(Boolean)) { level += '/' + part; await ncEnsureFolder(level); }

  const months = monthKeysBack(ARCHIVE_MONTHS_BACK);
  const earliest = months[months.length - 1] + '-01';
  // Perth midnight on the 1st of the oldest month we care about
  const since = Timestamp.fromDate(new Date(`${earliest}T00:00:00+08:00`));

  const subsSnap = await db.collection('submissions').where('submittedAt', '>=', since).get();
  const eventsSnap = await db.collection('usageEvents').where('at', '>=', since).get();

  const subRows = {}, evRows = {};
  months.forEach(k => { subRows[k] = []; evRows[k] = []; });

  subsSnap.forEach(doc => {
    const r = doc.data();
    if (r.company === 'TEST') return;                       // Oct 2026 rules-check record
    const at = r.submittedAt?.toDate ? r.submittedAt.toDate() : null;
    if (!at) return;
    const key = perthMonthKey(at);
    if (!subRows[key]) return;
    const w = payWeek(at);
    const p = perthParts(at);
    subRows[key].push({
      at, perthTime: p.iso.slice(0, 16).replace('T', ' '), weekEnding: w.weekEnding, late: w.late,
      formType: r.formType || '', company: r.company || '', name: (r.name || '').trim(), ip: r.ip || '',
    });
  });
  eventsSnap.forEach(doc => {
    const r = doc.data();
    const at = r.at?.toDate ? r.at.toDate() : null;
    if (!at) return;
    const key = perthMonthKey(at);
    if (!evRows[key]) return;
    evRows[key].push({
      at, perthTime: perthParts(at).iso.slice(0, 16).replace('T', ' '),
      formType: r.formType || '', name: r.name || '',
      kind: r.kind || '', device: r.device || '', appVersion: r.appVersion || '',
      installed: r.inst ? 'yes' : 'no', via: r.via || '',
      jobs: r.jobs == null ? '' : r.jobs, company: r.company || '',
    });
  });

  // Write a detail log, but never let it shrink. Records start expiring 90
  // days after they are written, so a month's file is at its fullest just
  // before that; a later run would hand us a subset and quietly throw detail
  // away. Keeping the longest version means the archive ends up with the
  // complete month.
  const writeDetail = async (name, header, lines) => {
    const davPath = `${dir}/${name}`;
    const existing = await ncDownload(davPath);
    const existingRows = existing ? existing.trim().split(/\r?\n/).length - 1 : -1;
    if (lines.length < existingRows) {
      written.push(`${name} kept: ${existingRows} rows (had ${lines.length})`);
      return;
    }
    const csv = [header.join(','), ...lines].join('\r\n') + '\r\n';
    await ncUpload(davPath, Buffer.from(csv, 'utf8'), 'text/csv; charset=utf-8');
    written.push(`${name}: ${lines.length}`);
  };

  const written = [];
  for (const key of months) {
    if (subRows[key].length) {
      subRows[key].sort((a, b) => a.at - b.at);
      const header = ['perth_time', 'week_ending', 'late', 'form', 'company', 'name', 'ip'];
      const lines = subRows[key].map(r => [r.perthTime, r.weekEnding, r.late ? 'yes' : '', r.formType, r.company, r.name, r.ip].map(csvCell).join(','));
      await writeDetail(`logs-submissions-${key}.csv`, header, lines);
    }
    if (evRows[key].length) {
      evRows[key].sort((a, b) => a.at - b.at);
      const header = ['perth_time', 'kind', 'device', 'app_version', 'installed', 'via', 'jobs', 'company', 'form', 'name'];
      const lines = evRows[key].map(r => [r.perthTime, r.kind, r.device, r.appVersion, r.installed, r.via, r.jobs, r.company, r.formType, r.name].map(csvCell).join(','));
      await writeDetail(`logs-usage-${key}.csv`, header, lines);
    }
    // Permanent monthly totals, rewritten from whatever detail is still in
    // Firestore. Once a month has fully expired the file must NOT be rewritten
    // with zeros - that would wipe the long-term record the dashboard reads.
    // So an empty month is only written when there is nothing there yet
    // (months from before the app was used).
    const monthHasRows = subRows[key].length || evRows[key].length;
    if (monthHasRows || !(await ncFileExists(`${dir}/totals-${key}.csv`))) {
      await ncUpload(`${dir}/totals-${key}.csv`, Buffer.from(monthlyTotals(subRows[key], evRows[key]), 'utf8'), 'text/csv; charset=utf-8');
      written.push(`totals-${key}${monthHasRows ? '' : ' (empty)'}`);
    } else {
      // No records left for this month (expired, or never had any); leave the
      // permanent totals exactly as they are.
      written.push(`totals-${key} kept`);
    }
  }
  console.log('Daily usage archive: ' + written.join(', '));
  return written;
}

exports.archiveUsageDaily = onSchedule(
  { schedule: '30 2 * * *', timeZone: 'Australia/Perth', region: REGION, secrets: [NEXTCLOUD_APP_PASSWORD], timeoutSeconds: 300 },
  async () => { await archiveUsageDaily(); }
);

// ---- Admin dashboard: "Sign in with passkey" --------------------------
// Same approach as the myslewer app's passkeySignIn, so no paid Firebase
// add-on (custom OIDC providers would need the Identity Platform upgrade):
// admin.html sends the owner to the homelab's Authentik (app
// norwest-admin - a PUBLIC OIDC client, PKCE, no client secret anywhere,
// straight to the passkey prompt, and only the owner's two Authentik
// accounts are allowed in). Authentik sends them back to admin.html with
// ?code=, which posts code + code_verifier here. We swap those for the
// account's email, check it's an admin email, and hand back a one-time
// Firebase email sign-in link that admin.html completes on the spot with
// signInWithEmailLink - nothing is actually emailed. firestore.rules
// (isAdmin) stays the real gate: the link only proves the email.
const { onRequest } = require('firebase-functions/v2/https');
const { getAuth } = require('firebase-admin/auth');
// Overridable only so the emulator tests can point at a stand-in.
const AUTHENTIK_URL = defineString('AUTHENTIK_URL', { default: 'https://net.15buzza.au' });
const ADMIN_PAGE_URL = defineString('ADMIN_PAGE_URL', { default: 'https://886ppak.github.io/Norwest-Forms/admin.html' });
const AUTHENTIK_ADMIN_CLIENT_ID = 'fPLJ239vZGyR5IlHTCH7uFwOIp5msCE8AwsVtSyB';
// Keep in step with isAdmin() in firestore.rules.
const ADMIN_EMAILS = ['myslewer@gmail.com', '15buzza@gmail.com'];

exports.adminPasskeySignIn = onRequest(
  { region: REGION, invoker: 'public' },
  async (req, res) => {
    const origin = new URL(ADMIN_PAGE_URL.value()).origin;
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'POST');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Max-Age', '3600');
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const { code, codeVerifier } = req.body || {};
    if (typeof code !== 'string' || typeof codeVerifier !== 'string' || code.length > 512 || codeVerifier.length > 256) {
      res.status(400).json({ error: 'Bad request' });
      return;
    }
    let email;
    try {
      const tr = await fetch(`${AUTHENTIK_URL.value()}/application/o/token/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: codeVerifier,
          redirect_uri: ADMIN_PAGE_URL.value(), client_id: AUTHENTIK_ADMIN_CLIENT_ID }),
      });
      const tj = await tr.json().catch(() => ({}));
      if (!tr.ok || !tj.access_token) {
        res.status(401).json({ error: 'That sign-in didn’t go through - try again.' });
        return;
      }
      const ur = await fetch(`${AUTHENTIK_URL.value()}/application/o/userinfo/`, { headers: { Authorization: `Bearer ${tj.access_token}` } });
      const info = await ur.json();
      email = String(info.email || '').trim().toLowerCase();
    } catch (e) {
      console.error('adminPasskeySignIn: Authentik exchange failed', e);
      res.status(502).json({ error: 'Could not reach the sign-in server - try again shortly.' });
      return;
    }
    if (!ADMIN_EMAILS.includes(email)) {
      console.warn(`adminPasskeySignIn refused for ${email || '(no email)'}`);
      res.status(403).json({ error: 'That account can’t see the dashboard.' });
      return;
    }
    const link = await getAuth().generateSignInWithEmailLink(email, { url: ADMIN_PAGE_URL.value(), handleCodeInApp: true });
    console.log(`Admin passkey sign-in for ${email}`);
    res.json({ email, link });
  }
);

// ---- archived monthly totals, read back by the dashboard ----------------
// admin.html is a static public page, so it cannot hold the Nextcloud app
// password. This hands it the permanent monthly-totals files from the Usage
// folder once it proves who it is: a Firebase ID token whose email is an
// admin. The dashboard uses these for months older than its live 90-day
// window, so "all time" keeps meaning all time instead of "all 90 days".
// Detail (per person, per day) stays in the live window by design - the
// archive carries monthly totals only.
const ARCHIVE_MONTHS_SHOWN = 24;

async function ncDownload(davPath) {
  const res = await fetch(ncDavUrl(davPath), { headers: { Authorization: ncAuthHeader() } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${davPath} failed: ${res.status}`);
  return res.text();
}

// Minimal CSV split - company names are NCH/NWP today, but csvCell could
// quote them, so handle quotes rather than assuming no commas.
function csvSplit(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') { q = true; } else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

function parseTotalsCsv(text) {
  const map = {};
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [metric, item, value] = csvSplit(line);
    if (!metric || metric === 'metric') continue;              // header
    const key = item ? `${metric}|${item}` : metric;
    map[key] = Number(value) || 0;
  }
  return map;
}

exports.usageArchive = onRequest(
  { region: REGION, invoker: 'public', secrets: [NEXTCLOUD_APP_PASSWORD], timeoutSeconds: 60 },
  async (req, res) => {
    const origin = new URL(ADMIN_PAGE_URL.value()).origin;
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET');
      res.set('Access-Control-Allow-Headers', 'Authorization');
      res.set('Access-Control-Max-Age', '3600');
      res.status(204).send('');
      return;
    }
    if (req.method !== 'GET') { res.status(405).send('Method Not Allowed'); return; }

    const auth = String(req.get('Authorization') || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) { res.status(401).json({ error: 'Sign in first' }); return; }
    let email;
    try {
      email = String((await getAuth().verifyIdToken(token)).email || '').toLowerCase();
    } catch (e) {
      res.status(401).json({ error: 'Sign in again' });
      return;
    }
    if (!ADMIN_EMAILS.includes(email)) { res.status(403).json({ error: 'Not an admin account' }); return; }

    const dir = `${NEXTCLOUD_REPORTS_PATH.value().replace(/\/+$/, '')}/Usage`;
    const months = [];
    try {
      for (const key of monthKeysBack(ARCHIVE_MONTHS_SHOWN)) {
        const csv = await ncDownload(`${dir}/totals-${key}.csv`);
        if (!csv) continue;                       // month never archived (app unused)
        const t = parseTotalsCsv(csv);
        const m = {
          month: key,
          opens: t.app_opens || 0,
          imports: t.cal_imports || 0,
          jobs: t.cal_import_jobs || 0,
          submissions: t.submissions_total || 0,
          people: t.submission_people || 0,
          devices: t.app_devices || 0,
        };
        // The archiver writes a file for every month it looks back over, so
        // months before the app was used exist but are all zeros. Skip those
        // rather than showing a row of noughts.
        if (m.opens || m.imports || m.submissions) months.push(m);
      }
    } catch (e) {
      console.error('usageArchive: read failed', e);
      res.status(502).json({ error: 'Could not read the archive' });
      return;
    }
    res.json({ months });
  }
);

// ---- NCH Forms sign-in + calendar sync (v1.53) -------------------------
// Sign-in: passkey on signin.15buzza.au (Authentik app norwest-forms, public PKCE, no secret).
// nchPasskeySignIn swaps the code for the account's email and hands back a signed session
// token (HMAC, 90 days). The phone never gets a Firebase login; it only carries this token,
// which the calendar functions verify. Calendar data lives in Firestore nchUsers/{email}
// (admin SDK only; firestore.rules deny everything else to clients).
// Set the secret once before deploying:  firebase functions:secrets:set NCH_SESSION_SECRET
const { createHmac, timingSafeEqual, randomBytes, createHash } = require('crypto');
const NCH_AUTH_URL = defineString('NCH_AUTH_URL', { default: 'https://signin.15buzza.au' });
const NCH_PAGE_URL = defineString('NCH_PAGE_URL', { default: 'https://886ppak.github.io/Norwest-Forms/' });
const NCH_CLIENT_ID = 'FwUq7HZ6147XZ6hjOl6G37Z0MQJWPJ0EQPRRcNJt';
const NCH_SESSION_SECRET = defineSecret('NCH_SESSION_SECRET');
const NCH_SESSION_DAYS = 90;
// The five calendar stores the phone keeps in localStorage. Nothing else is synced.
const NCH_STORES = ['norwestCalJobs', 'norwestCalRoster', 'norwestCalOvr', 'norwestCalLeave', 'norwestCalName', 'norwestProfile'];

function nchSign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', NCH_SESSION_SECRET.value()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function nchVerify(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const want = createHmac('sha256', NCH_SESSION_SECRET.value()).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const p = JSON.parse(Buffer.from(body, 'base64url').toString());
  return p.exp && Date.now() < p.exp ? p : null;
}
function nchCors(req, res) {
  res.set('Access-Control-Allow-Origin', new URL(NCH_PAGE_URL.value()).origin);
  res.set('Vary', 'Origin');
  if (req.method !== 'OPTIONS') return false;
  res.set('Access-Control-Allow-Methods', 'POST, GET');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Max-Age', '3600');
  res.status(204).send('');
  return true;
}
function nchEmailFrom(req) {
  const m = (req.get('Authorization') || '').match(/^Bearer (.+)$/);
  const p = m && nchVerify(m[1]);
  return p ? p.email : null;
}
function nchDoc(email) {
  return getFirestore().collection('nchUsers').doc(email);
}

exports.nchPasskeySignIn = onRequest(
  { region: REGION, invoker: 'public', secrets: [NCH_SESSION_SECRET] },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const { code, codeVerifier } = req.body || {};
    if (typeof code !== 'string' || typeof codeVerifier !== 'string' || code.length > 512 || codeVerifier.length > 256) {
      res.status(400).json({ error: 'Bad request' });
      return;
    }
    let info;
    try {
      const base = NCH_AUTH_URL.value();
      const tr = await fetch(`${base}/application/o/token/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: codeVerifier,
          redirect_uri: NCH_PAGE_URL.value(), client_id: NCH_CLIENT_ID }),
      });
      const tj = await tr.json().catch(() => ({}));
      if (!tr.ok || !tj.access_token) {
        res.status(401).json({ error: 'That sign-in didn’t go through. Try again.' });
        return;
      }
      const ur = await fetch(`${base}/application/o/userinfo/`, { headers: { Authorization: `Bearer ${tj.access_token}` } });
      info = await ur.json();
    } catch (e) {
      console.error('nchPasskeySignIn: Authentik exchange failed', e);
      res.status(502).json({ error: 'Could not reach the sign-in server. Try again shortly.' });
      return;
    }
    const email = String(info.email || info.preferred_username || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(403).json({ error: 'No email on that account.' });
      return;
    }
    const name = String(info.name || '').trim().slice(0, 120);
    const token = nchSign({ email, exp: Date.now() + NCH_SESSION_DAYS * 86400000 });
    res.json({ token, email, name });
  }
);

exports.nchCalendarGet = onRequest(
  { region: REGION, invoker: 'public', secrets: [NCH_SESSION_SECRET] },
  async (req, res) => {
    if (nchCors(req, res)) return;
    const email = nchEmailFrom(req);
    if (!email) { res.status(401).json({ error: 'Sign in again.' }); return; }
    const [snap, gsnap] = await Promise.all([nchDoc(email).get(), gmailDoc(email).get()]);
    const data = snap.exists ? snap.data() : {};
    const g = gsnap.exists ? gsnap.data() : null;
    // Gmail summary for the phone: the jobs only, never the token or the processed ids.
    const gmail = g ? { connected: true, status: g.status || 'ok', jobs: g.jobs || [] } : { connected: false, status: 'none', jobs: [] };
    res.json({ stores: data.stores || {}, gmail });
  }
);

// Per-store merge: a store is replaced only when the incoming copy is newer than the stored one.
exports.nchCalendarPut = onRequest(
  { region: REGION, invoker: 'public', secrets: [NCH_SESSION_SECRET] },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const email = nchEmailFrom(req);
    if (!email) { res.status(401).json({ error: 'Sign in again.' }); return; }
    const incoming = (req.body && req.body.stores) || {};
    const clean = {};
    for (const key of NCH_STORES) {
      const item = incoming[key];
      if (!item) continue;
      const value = item.value === null ? null : String(item.value);
      if (value !== null && value.length > 400000) { res.status(413).json({ error: 'Too much data in one store.' }); return; }
      clean[key] = { value, updatedAt: Number(item.updatedAt) || 0 };
    }
    const ref = nchDoc(email);
    const merged = await getFirestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const stores = (snap.exists && snap.data().stores) || {};
      for (const [key, item] of Object.entries(clean)) {
        const cur = stores[key];
        if (!cur || item.updatedAt > (cur.updatedAt || 0)) stores[key] = item;
      }
      tx.set(ref, { stores, email, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return stores;
    });
    res.json({ stores: merged });
  }
);

// Daily copy of every signed-in calendar to Nextcloud: <REPORTS_PATH>/Calendars/<email>.json
exports.nchCalendarBackup = onSchedule(
  { schedule: '15 3 * * *', timeZone: 'Australia/Perth', region: REGION, secrets: [NEXTCLOUD_APP_PASSWORD], timeoutSeconds: 300 },
  async () => {
    const base = NEXTCLOUD_REPORTS_PATH.value().replace(/\/+$/, '');
    const dir = `${base}/Calendars`;
    await ncEnsureFolder(dir);
    const docs = await getFirestore().collection('nchUsers').get();
    let n = 0;
    for (const d of docs.docs) {
      const payload = { email: d.id, exportedAt: new Date().toISOString(), stores: d.data().stores || {} };
      await ncUpload(`${dir}/${d.id}.json`, Buffer.from(JSON.stringify(payload, null, 2)), 'application/json');
      n++;
    }
    console.log(`nchCalendarBackup wrote ${n} calendar(s)`);
  }
);

// ===== Gmail job import (multi-user, Google Testing mode) =====
// Each signed-in NCH user can connect their own Gmail (read-only). The hourly
// scan reads their mobilisation emails, keeps only their own job rows, and
// stores them in nchGmail/{email}. nchCalendarGet hands them to the phone.
// Logic lives in gmail-core.js (tested offline). Set secrets before deploying:
//   firebase functions:secrets:set GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GMAIL_TOKEN_KEY
const gmailCore = require('./gmail-core.js');
const GOOGLE_CLIENT_ID = defineSecret('GOOGLE_CLIENT_ID');
const GOOGLE_CLIENT_SECRET = defineSecret('GOOGLE_CLIENT_SECRET');
const GMAIL_TOKEN_KEY = defineSecret('GMAIL_TOKEN_KEY');
const NCH_GMAIL_CALLBACK_URL = defineString('NCH_GMAIL_CALLBACK_URL', {
  default: `https://${REGION}-norwest-forms.cloudfunctions.net/nchGmailCallback`,
});
const NCH_GMAIL_QUERY = defineString('NCH_GMAIL_QUERY', {
  default: 'newer_than:120d (subject:mobilisation OR subject:"travel confirmation" OR subject:mobe)',
});
const GMAIL_SECRETS = [NCH_SESSION_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_TOKEN_KEY];
// Only these accounts may connect Gmail for now (owner only). Widen when ready.
const GMAIL_ALLOWED = ['myslewer@gmail.com', 'aiden.tunupopo@gmail.com'];

function gmailDoc(email) {
  return getFirestore().collection('nchGmail').doc(email);
}

// The name to look for on the email: the one the person set in their profile on the phone.
function nchNameFrom(data) {
  const stores = (data && data.stores) || {};
  try {
    const p = stores.norwestProfile && JSON.parse(stores.norwestProfile.value || '{}');
    if (p && p.name) return String(p.name).trim();
  } catch (e) { /* fall through */ }
  const raw = stores.norwestCalName && stores.norwestCalName.value;
  if (!raw) return '';
  try { const v = JSON.parse(raw); return typeof v === 'string' ? v.trim() : ''; }
  catch (e) { return String(raw).trim(); }
}

// Step 1: the phone asks for a Google sign-in link. Returns the URL to open.
exports.nchGmailStart = onRequest(
  { region: REGION, invoker: 'public', secrets: GMAIL_SECRETS },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const email = nchEmailFrom(req);
    if (!email) { res.status(401).json({ error: 'Sign in again.' }); return; }
    if (!GMAIL_ALLOWED.includes(email)) { res.status(403).json({ error: 'Gmail import is not open to your account yet.' }); return; }
    const state = nchSign({ purpose: 'gmail', email, nonce: randomBytes(12).toString('base64url'), exp: Date.now() + 10 * 60000 });
    const url = gmailCore.buildAuthUrl({
      clientId: GOOGLE_CLIENT_ID.value(), redirectUri: NCH_GMAIL_CALLBACK_URL.value(), state,
    });
    res.json({ url });
  }
);

// Step 2: Google sends the person back here with a code. Exchange it and store the refresh token encrypted.
exports.nchGmailCallback = onRequest(
  { region: REGION, invoker: 'public', secrets: GMAIL_SECRETS },
  async (req, res) => {
    const back = (q) => res.redirect(302, NCH_PAGE_URL.value() + '?gmail=' + q);
    const st = nchVerify(String(req.query.state || ''));
    if (!st || st.purpose !== 'gmail' || !st.email) { res.status(400).send('That link has expired. Start again from the app.'); return; }
    if (req.query.error) { back('denied'); return; }
    const x = await gmailCore.exchangeCode({
      code: String(req.query.code || ''), clientId: GOOGLE_CLIENT_ID.value(), clientSecret: GOOGLE_CLIENT_SECRET.value(),
      redirectUri: NCH_GMAIL_CALLBACK_URL.value(), fetchFn: fetch,
    });
    if (!x.ok) { back(x.reason === 'invalid_grant' ? 'retry' : 'failed'); return; }
    await gmailDoc(st.email).set({
      email: st.email,
      refreshTokenBlob: gmailCore.encryptToken(x.refreshToken, GMAIL_TOKEN_KEY.value()),
      status: 'ok',
      connectedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    back('connected');
  }
);

// Disconnect: revoke at Google, delete the token and every Gmail-derived job.
// Remove one imported job for good: stored as dismissed so the weekly scan never adds it back.
exports.nchGmailDismiss = onRequest(
  { region: REGION, invoker: 'public', secrets: GMAIL_SECRETS },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const email = nchEmailFrom(req);
    if (!email) { res.status(401).json({ error: 'Sign in again.' }); return; }
    if (!GMAIL_ALLOWED.includes(email)) { res.status(403).json({ error: 'Gmail import is not open to your account yet.' }); return; }
    const key = req.body && req.body.key;
    if (typeof key !== 'string' || key.length < 3 || key.length > 300) { res.status(400).json({ error: 'Bad job key.' }); return; }
    const ref = gmailDoc(email);
    await getFirestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() : {};
      const dismissed = Array.from(new Set([...(data.dismissed || []), key])).slice(-500);
      const jobs = (data.jobs || []).filter(j => gmailCore.jobIdentity(j) !== key);
      tx.set(ref, { dismissed, jobs }, { merge: true });
    });
    res.json({ ok: true });
  }
);

exports.nchGmailDisconnect = onRequest(
  { region: REGION, invoker: 'public', secrets: GMAIL_SECRETS },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const email = nchEmailFrom(req);
    if (!email) { res.status(401).json({ error: 'Sign in again.' }); return; }
    const ref = gmailDoc(email);
    const snap = await ref.get();
    if (snap.exists && snap.data().refreshTokenBlob) {
      try {
        await gmailCore.revokeToken(gmailCore.decryptToken(snap.data().refreshTokenBlob, GMAIL_TOKEN_KEY.value()), fetch);
      } catch (e) { /* still delete locally */ }
    }
    await ref.delete();
    res.json({ ok: true });
  }
);

// Weekly (Sun 03:17 Perth, before timesheets are done): every connected account, read its mail, keep its own rows. Errors are per account.
// Owner's "Check Gmail now" (v2.1): the same scan as the weekly one, for this account only, at most once an hour.
exports.nchGmailCheckNow = onRequest(
  { region: REGION, invoker: 'public', secrets: GMAIL_SECRETS, timeoutSeconds: 300, memory: '512MiB' },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const email = nchEmailFrom(req);
    if (!email) { res.status(401).json({ error: 'Sign in again.' }); return; }
    const ref = gmailDoc(email);
    const doc = await ref.get();
    const data = doc.exists ? doc.data() : {};
    if (!data.refreshTokenBlob) { res.status(400).json({ error: 'Gmail is not connected.' }); return; }
    const last = data.manualCheckAt ? data.manualCheckAt.toMillis() : 0;
    if (Date.now() - last < 60 * 60 * 1000) {
      res.status(429).json({ error: 'Gmail was checked in the last hour. Try again later.' });
      return;
    }
    await ref.set({ manualCheckAt: Timestamp.now() }, { merge: true });
    try {
      const userSnap = await getFirestore().collection('nchUsers').doc(email).get();
      const name = nchNameFrom(userSnap.exists ? userSnap.data() : {});
      const r = await gmailCore.scanAccount(
        { refreshTokenBlob: data.refreshTokenBlob, name, processedIds: data.processedIds || [], jobs: data.jobs || [], dismissed: data.dismissed || [] },
        { fetchFn: fetch, clientId: GOOGLE_CLIENT_ID.value(), clientSecret: GOOGLE_CLIENT_SECRET.value(),
          tokenKeySecret: GMAIL_TOKEN_KEY.value(), query: NCH_GMAIL_QUERY.value() }
      );
      await ref.set({
        status: r.status,
        lastRunAt: FieldValue.serverTimestamp(),
        lastError: r.lastError || FieldValue.delete(),
        processedIds: r.processedIds,
        jobs: r.jobs,
      }, { merge: true });
      res.json({ ok: true, status: r.status, jobs: (r.jobs || []).length });
    } catch (e) {
      console.error('nchGmailCheckNow failed', String(e && e.message || e).slice(0, 120));
      await ref.set({ status: 'error', lastRunAt: FieldValue.serverTimestamp(), lastError: 'scan failed' }, { merge: true });
      res.status(500).json({ error: 'Gmail check failed. Try again later.' });
    }
  }
);

exports.nchGmailScan = onSchedule(
  { schedule: '17 3 * * 0', timeZone: 'Australia/Perth', region: REGION, secrets: GMAIL_SECRETS, timeoutSeconds: 540, memory: '512MiB' },
  async () => {
    const db = getFirestore();
    const accounts = await db.collection('nchGmail').get();
    for (const doc of accounts.docs) {
      const email = doc.id;
      const data = doc.data();
      if (!data.refreshTokenBlob) continue;
      try {
        const userSnap = await db.collection('nchUsers').doc(email).get();
        const name = nchNameFrom(userSnap.exists ? userSnap.data() : {});
        const r = await gmailCore.scanAccount(
          { refreshTokenBlob: data.refreshTokenBlob, name, processedIds: data.processedIds || [], jobs: data.jobs || [], dismissed: data.dismissed || [] },
          { fetchFn: fetch, clientId: GOOGLE_CLIENT_ID.value(), clientSecret: GOOGLE_CLIENT_SECRET.value(),
            tokenKeySecret: GMAIL_TOKEN_KEY.value(), query: NCH_GMAIL_QUERY.value() }
        );
        await doc.ref.set({
          status: r.status,
          lastRunAt: FieldValue.serverTimestamp(),
          lastError: r.lastError || FieldValue.delete(),
          processedIds: r.processedIds,
          jobs: r.jobs,
        }, { merge: true });
      } catch (e) {
        // Log the error type only: never message text or emails.
        console.error('nchGmailScan: one account failed', String(e && e.message || e).slice(0, 120));
        await doc.ref.set({ status: 'error', lastRunAt: FieldValue.serverTimestamp(), lastError: 'scan failed' }, { merge: true });
      }
    }
  }
);

// ===== Job sharing (P2P), device-based: no login. See share-core.js for the rules. =====
// Collections (no client access; the rules deny by default, these functions use the admin SDK):
//   nchDevices/{installId}  { name, lastOpenedMs, pushToken? }
//   sharedJobs/{offerId}    { jobNumber, vd, site, shift, mob, demob, sdDate, sdText, cls, matchKind,
//                             targetInstallId, status: pending|accepted|dismissed, cutoffMs, expireAt, createdAt }
// The sharer's email text is read in memory and never stored.
const shareCore = require('./share-core.js');
const webpush = require('web-push');
const VAPID_PRIVATE = defineSecret('VAPID_PRIVATE_KEY');
const VAPID_PUBLIC = 'BOfgnMupq0feSrZ-O2ZSKQHv0tgX-tADp_u3alXyCMMAll8FhKkJEtf1ndLqqM_mXLt8AJ1jkSVU6G5uL3x5m3I';
const VAPID_SUBJECT = 'https://886ppak.github.io/Norwest-Forms/';
const { calParseEmailFuzzy: parseEmailFuzzy, calParseAllRows } = require('./calparser.js');

function shareId(v) { return typeof v === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(v) ? v : null; }
function shareName(v) { return String(v == null ? '' : v).trim().slice(0, 80); }

// Offers a phone that registers late: any job row still in the pool (kept 14 days after demob)
// whose crew name matches this phone's name gets a pending offer, same as a live share would make.
async function backfillPool(db, installId, name, now) {
  const { nameScore, classify } = require('./name-match.js');
  const snap = await db.collection('sharedPool').where('expireAt', '>', Timestamp.fromMillis(now)).get();
  let added = 0;
  for (const doc of snap.docs) {
    const r = doc.data();
    const kind = classify(nameScore(name, r.crewName));
    if (!kind || !r.demob || !shareCore.isOfferable({ endDate: r.demob }, now)) continue;
    const oid = shareCore.offerId(r.jobNumber, installId);
    const ref = db.collection('sharedJobs').doc(oid);
    const wrote = await db.runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (cur.exists) return false;          // already offered, accepted or dismissed
      tx.set(ref, {
        jobNumber: r.jobNumber, vd: r.vd || '', site: r.site || '', cls: r.cls || '', shift: r.shift || '',
        mob: r.mob, first: r.first || '', last: r.last || '', demob: r.demob, sdDate: r.sdDate || '', sdText: r.sdText || '',
        travelIn: r.travelIn || '', travelOut: r.travelOut || '', accom: r.accom || '',
        matchKind: kind, matchedName: String(r.crewName || '').slice(0, 80), targetInstallId: installId, status: 'pending',
        cutoffMs: shareCore.cutoffMs(r.demob), expireAt: Timestamp.fromMillis(shareCore.poolExpiryMs(r.demob)),
        createdAt: FieldValue.serverTimestamp(), fromPool: true,
      });
      return true;
    });
    if (wrote) added++;
  }
  return added;
}

exports.nchDeviceTouch = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5 },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const id = shareId((req.body || {}).installId);
    const name = shareName((req.body || {}).name);
    if (!id || !name) { res.status(400).json({ error: 'Bad request' }); return; }
    // Which account this phone is signed in as (optional). Lets account-scoped features reach
    // every phone of an account without changing the device-keyed offer path. '' = signed out.
    const account = String((req.body || {}).account || '').trim().toLowerCase().slice(0, 120);
    if (account && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) { res.status(400).json({ error: 'Bad request' }); return; }
    const db = getFirestore();
    const ref = db.collection('nchDevices').doc(id);
    const before = await ref.get();
    const now = Date.now();
    // Only set `account` when the phone sent one: a signed-out phone must not clear it by
    // accident, and an empty string is not a valid value to store.
    const touch = { name, lastOpenedMs: now };
    if (account) touch.account = account;
    await ref.set(touch, { merge: true });
    let museLastMs = 0;   // when Muse last checked in for this phone (account or device pairing)
    // New phone, or the name changed: check the pool for jobs shared before this phone registered (v1.101).
    if (!before.exists || (before.data() || {}).poolName !== name) {
      try {
        await backfillPool(db, id, name, now);
        await ref.set({ poolName: name }, { merge: true });
      } catch (e) { console.error('backfill failed', e && e.message); }
    }
    try {
      const dev = (await ref.get()).data() || {};
      museLastMs = Number(dev.museLastMs) || 0;
      if (account === MUSE_TEST_EMAIL) {
        const acc = (await nchDoc(MUSE_TEST_EMAIL).get()).data() || {};
        museLastMs = Math.max(museLastMs, Number(acc.museLastMs) || 0);
      }
    } catch (e) { console.error('muse last read failed', String(e && e.message || e).slice(0, 120)); }
    res.json({ ok: true, museLastMs });
  }
);

// The sharer sends the email text. Every other registered phone whose name matches
// (exact or close) gets a pending offer, unless the job's cut-off has passed.
// Keep the job rows for 14 days after each job's demob, so people who register later still get them (v1.101).
// Shared by pasted/shared emails (nchJobShare) and Muse, so every route feeds the same pool.
// Only the parsed rows are kept, never the email.
async function poolWrite(db, text, subject, now) {
  try {
    for (const j of calParseAllRows(text, subject)) {
      if (!j.demob || !shareCore.isOfferable({ endDate: j.demob }, now)) continue;
      const jobNumber = j.vd || `${j.site || 'job'}-${j.mob}`;
      const pid = require('crypto').createHash('sha1').update(`${j.crewName}|${jobNumber}|${j.mob}|${j.demob}`).digest('hex').slice(0, 32);
      await db.collection('sharedPool').doc(pid).set({
        crewName: j.crewName, jobNumber, vd: j.vd || '', site: j.site || '', cls: j.cls || '', shift: j.shift || '',
        mob: j.mob, first: j.first || '', last: j.last || '', demob: j.demob, sdDate: j.sdDate || '', sdText: j.sdText || '',
        travelIn: j.travelIn || '', travelOut: j.travelOut || '', accom: j.accom || '',
        expireAt: Timestamp.fromMillis(shareCore.poolExpiryMs(j.demob)), addedAt: now,
      }, { merge: true });
    }
  } catch (e) { console.error('pool write failed', e && e.message); }
}

exports.nchJobShare = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5, timeoutSeconds: 60, secrets: [VAPID_PRIVATE] },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const body = req.body || {};
    const sharer = shareId(body.installId);
    const name = shareName(body.name);
    const text = typeof body.emailText === 'string' ? body.emailText : '';
    if (!sharer || !name || !text || text.length > 300000) { res.status(400).json({ error: 'Bad request' }); return; }
    const now = Date.now();
    const db = getFirestore();
    await db.collection('nchDevices').doc(sharer).set({ name, lastOpenedMs: now }, { merge: true });

    await poolWrite(db, text, String(body.subject || '').slice(0, 200), now);

    const emailMs = emailDateMs(text);
    const shareRecv = emailMs != null ? emailMs : now;
    const shareGot = emailMs != null ? 'email' : 'arrival';
    const devices = await db.collection('nchDevices').get();
    let offered = 0, suggested = 0;
    for (const d of devices.docs) {
      if (d.id === sharer) continue;
      const dname = shareName(d.data().name);
      if (!dname) continue;
      const r = parseEmailFuzzy(text, dname, String(body.subject || '').slice(0, 200));
      if (!r.jobs) continue;
      for (const j of r.jobs) {
        if (!j.demob || !shareCore.isOfferable({ endDate: j.demob }, now)) continue;
        const res1 = await offerForPhone(db, d.id, j, 'share', shareRecv, shareGot);
        if (res1.outcome === 'same' || res1.outcome === 'skip' || res1.outcome === 'older') continue;
        if (j.matchKind === 'suggest') suggested++; else offered++;
        if (res1.outcome === 'updated') continue;
        // Alert the phone if it has allowed alerts. The offer is already stored; a failed alert changes nothing.
        const jobNumber = j.vd || `${j.site || 'job'}-${j.mob}`;
        if (d.data().push) await sendOfferAlert(d.id, d.data().push, jobNumber, res1.id, j.matchKind, j.matchedName);
      }
    }
    res.json({ offered, suggested });
  }
);

// Web Push alert for one new offer. Dead subscriptions (404/410) are removed.
async function sendOfferAlert(installId, sub, jobNumber, offerId, kind, matchedName) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE.value());
    await webpush.sendNotification(sub, JSON.stringify({
      title: kind === 'suggest' ? 'Is this you? Job numbers offered' : 'Job numbers offered to you',
      body: kind === 'suggest'
        ? 'The email says "' + (matchedName || '') + '". Check job ' + jobNumber + ' in the app before accepting.'
        : 'Tap to see and accept job ' + jobNumber + '. Nothing is added until you accept.',
      url: './?offers=1',
      offerId, installId, kind: kind || 'match',
    }), { TTL: 86400 });
  } catch (e) {
    const code = e && e.statusCode;
    if (code === 404 || code === 410) {
      await getFirestore().collection('nchDevices').doc(installId).set({ push: FieldValue.delete() }, { merge: true });
    } else {
      console.error('sendOfferAlert failed', code || String(e && e.message || e).slice(0, 120));
    }
  }
}

// A phone registers its Web Push subscription so it can be alerted about new offers.
exports.nchPushSubscribe = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5 },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const body = req.body || {};
    const id = shareId(body.installId);
    const sub = body.subscription || {};
    const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint : '';
    const p256dh = sub.keys && typeof sub.keys.p256dh === 'string' ? sub.keys.p256dh : '';
    const auth = sub.keys && typeof sub.keys.auth === 'string' ? sub.keys.auth : '';
    if (!id || !/^https:\/\/[^\s]{10,2000}$/.test(endpoint) || !p256dh || !auth || p256dh.length > 200 || auth.length > 100) {
      res.status(400).json({ error: 'Bad request' });
      return;
    }
    await getFirestore().collection('nchDevices').doc(id).set(
      { push: { endpoint, keys: { p256dh, auth } }, pushAt: Date.now() }, { merge: true });
    res.json({ ok: true });
  }
);

// The phone asks for its pending offers. Only offers whose cut-off has not passed.
exports.nchOffersGet = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5 },
  async (req, res) => {
    if (nchCors(req, res)) return;
    const id = shareId(req.query.installId);
    if (!id) { res.status(400).json({ error: 'Bad request' }); return; }
    const now = Date.now();
    const db = getFirestore().collection('sharedJobs');
    const [pendingSnap, acceptedSnap] = await Promise.all([
      db.where('targetInstallId', '==', id).where('status', '==', 'pending').get(),
      db.where('targetInstallId', '==', id).where('status', '==', 'accepted').get(),
    ]);
    const clean = ({ targetInstallId, createdAt, expireAt, cutoffMs, answeredAt, ...rest }, d) =>
      Object.assign({ id: d.id }, rest, { cutoffMs });
    const offers = pendingSnap.docs.map(d => clean(d.data(), d)).filter(o => o.cutoffMs > now);
    // Accepted from a notification but not yet put on the phone's calendar.
    // Only while the job's submission cut-off has not passed: a lapsed job is never sent to a phone.
    const added = acceptedSnap.docs.filter(d => !d.data().calendarAt && d.data().cutoffMs > now).map(d => clean(d.data(), d));
    res.json({ offers, accepted: added });
  }
);

// Accept or dismiss one offer. Accept is the only way a job reaches the phone's calendar (the phone adds it).
exports.nchOfferAnswer = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5 },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const body = req.body || {};
    const id = shareId(body.installId);
    const oid = typeof body.offerId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(body.offerId) ? body.offerId : null;
    const action = body.action === 'accept' ? 'accepted' : body.action === 'dismiss' ? 'dismissed'
      : body.action === 'added' ? 'added' : null;
    if (!id || !oid || !action) { res.status(400).json({ error: 'Bad request' }); return; }
    const ref = getFirestore().collection('sharedJobs').doc(oid);
    const result = await getFirestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().targetInstallId !== id) return { code: 404 };
      const o = snap.data();
      // A change offer's row becomes the base row once accepted, so later emails compare against it.
      const baseRef = o.kind === 'change' && o.baseId ? getFirestore().collection('sharedJobs').doc(o.baseId) : null;
      const baseSnap = baseRef ? await tx.get(baseRef) : null;
      if (action === 'added') {
        // The phone has put an accepted job on its calendar. Stops it being sent again.
        if (o.status !== 'accepted') return { code: 409 };
        tx.update(ref, { calendarAt: FieldValue.serverTimestamp() });
        return { code: 200, status: 'added' };
      }
      if (o.status !== 'pending') return { code: 200, status: o.status };
      if (Date.now() >= o.cutoffMs) return { code: 410 };
      tx.update(ref, { status: action, answeredAt: FieldValue.serverTimestamp() });
      if (action === 'accepted' && baseSnap && baseSnap.exists && baseSnap.data().status === 'accepted') {
        tx.update(baseRef, Object.assign(museRow(o), { fp: o.fp, receivedMs: typeof o.receivedMs === 'number' ? o.receivedMs : 0 }));
      }
      return { code: 200, status: action, counted: action === 'accepted', vd: o.vd || '', source: o.source === 'muse' ? 'muse' : 'share' };
    });
    if (result.code === 409) { res.status(409).json({ error: 'Not accepted' }); return; }
    if (result.code === 404) { res.status(404).json({ error: 'Not found' }); return; }
    if (result.code === 410) { res.status(410).json({ error: 'Past the submission cut-off.' }); return; }
    if (result.counted) {
      // Usage: a job accepted onto a calendar from the share (Muse or a crew share). Counts, no names.
      try {
        await getFirestore().collection('usageEvents').add({
          kind: 'offerAccept', at: Timestamp.fromMillis(Date.now()), expireAt: Timestamp.fromMillis(Date.now() + 90 * 86400000),
          vd: String(result.vd).slice(0, 20), source: result.source, jobs: 1,
        });
      } catch (e) { console.error('offer accept usage failed', String(e && e.message || e).slice(0, 120)); }
    }
    res.json({ status: result.status });
  }
);

// Daily clean-up: pool rows past their expiry, and phone registrations idle for 60 days.
exports.nchShareCleanup = onSchedule(
  { schedule: '10 4 * * *', timeZone: 'Australia/Perth', region: REGION, timeoutSeconds: 300 },
  async () => {
    const db = getFirestore();
    const now = Date.now();
    const old = await db.collection('sharedJobs').where('expireAt', '<', Timestamp.fromMillis(now)).limit(500).get();
    for (const d of old.docs) await d.ref.delete();
    const oldPool = await db.collection('sharedPool').where('expireAt', '<', Timestamp.fromMillis(now)).limit(500).get();
    for (const d of oldPool.docs) await d.ref.delete();
    const devs = await db.collection('nchDevices').get();
    const stale = shareCore.staleDeviceIds(devs.docs.map(d => ({ id: d.id, lastOpenedMs: d.data().lastOpenedMs })), now);
    for (const id of stale) await db.collection('nchDevices').doc(id).delete();
    console.log(`nchShareCleanup: removed ${old.size} pool row(s), ${stale.length} idle phone(s)`);
  }
);

// ---- Admin: which people have job alerts on (v1.100). Owner-only; returns names and a yes/no, no phone ids. ----
// nchDevices/{installId} has name, and a push field only while alerts are on (deleted when turned off).
exports.nchAlertsAdmin = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 3 },
  async (req, res) => {
    const origin = new URL(ADMIN_PAGE_URL.value()).origin;
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET');
      res.set('Access-Control-Allow-Headers', 'Authorization');
      res.set('Access-Control-Max-Age', '3600');
      res.status(204).send('');
      return;
    }
    if (req.method !== 'GET') { res.status(405).send('Method Not Allowed'); return; }
    const auth = String(req.get('Authorization') || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) { res.status(401).json({ error: 'Sign in first' }); return; }
    let email;
    try {
      email = String((await getAuth().verifyIdToken(token)).email || '').toLowerCase();
    } catch (e) {
      res.status(401).json({ error: 'Sign in again' });
      return;
    }
    if (!ADMIN_EMAILS.includes(email)) { res.status(403).json({ error: 'Not an admin account' }); return; }
    const snap = await getFirestore().collection('nchDevices').get();
    const people = snap.docs.map(d => {
      const x = d.data() || {};
      return { name: String(x.name || '').slice(0, 80), alerts: !!x.push };
    }).filter(p => p.name);
    res.json({ people });
  }
);

// ---- Admin: send one general message to ONE phone that has alerts on. Owner-only.
// Matches a single nchDevices row by name (exactly one, with a push subscription), then sends only to it.
// Refuses if zero or more than one phone matches, so nothing goes to a crowd by accident.
exports.nchPushToDevice = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 3, timeoutSeconds: 60, secrets: [VAPID_PRIVATE] },
  async (req, res) => {
    const origin = new URL(ADMIN_PAGE_URL.value()).origin;
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'POST');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.set('Access-Control-Max-Age', '3600');
      res.status(204).send('');
      return;
    }
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const auth = String(req.get('Authorization') || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) { res.status(401).json({ error: 'Sign in first' }); return; }
    let email;
    try {
      email = String((await getAuth().verifyIdToken(token)).email || '').toLowerCase();
    } catch (e) {
      res.status(401).json({ error: 'Sign in again' });
      return;
    }
    if (!ADMIN_EMAILS.includes(email)) { res.status(403).json({ error: 'Not an admin account' }); return; }

    const body = req.body || {};
    const who = String(body.name || '').trim().toLowerCase();
    const title = String(body.title || '').trim().slice(0, 80);
    const text = String(body.body || '').trim().slice(0, 400);
    if (!who || !title || !text) { res.status(400).json({ error: 'Need a name, a title and a message' }); return; }

    const snap = await getFirestore().collection('nchDevices').get();
    const hits = snap.docs.filter(d => {
      const x = d.data() || {};
      return x.push && String(x.name || '').trim().toLowerCase() === who;
    });
    if (hits.length !== 1) {
      res.status(409).json({
        error: hits.length ? hits.length + ' phones match this name, so nothing was sent' : 'No phone with alerts on has that name',
        matches: hits.length,
      });
      return;
    }
    const dev = hits[0];
    try {
      webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE.value());
      await webpush.sendNotification(dev.data().push, JSON.stringify({
        title, body: text, url: './', kind: 'notice',
      }), { TTL: 86400 });
      console.log('nchPushToDevice: sent 1');
      res.json({ sent: 1 });
    } catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) {
        await dev.ref.set({ push: FieldValue.delete() }, { merge: true });
        res.status(410).json({ error: 'That phone\'s alert link has expired. It has to turn job alerts on again.' });
        return;
      }
      console.error('nchPushToDevice failed', code || String(e && e.message || e).slice(0, 120));
      res.status(502).json({ error: 'The push service did not accept it (' + (code || 'error') + ')' });
    }
  }
);

// A flagged parse, logged so the parser can be refined. Minimal fields only: no names, no email text.
// Kept 90 days. Written only through the Admin SDK, so the rules keep clients out.
exports.nchParseReview = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 3 },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const b = req.body || {};
    const id = shareId(b.installId);
    const str = (v, n) => String(v == null ? '' : v).slice(0, n);
    const pick = o => (o && typeof o === 'object') ? {
      mob: str(o.mob, 12), first: str(o.first, 12), last: str(o.last, 12), demob: str(o.demob, 12), shift: str(o.shift, 4),
      sd: str(o.sd, 12), sdText: str(o.sdText, 200), vd: str(o.vd, 20), site: str(o.site, 40) } : null;
    const orig = pick(b.orig), fin = pick(b.final);
    // Second pass on the server (phones, emails, card numbers). The phone already removed names.
    const email = str(b.emailText, 60000).replace(/\bRH\s?\d{4,}\b/gi, '[CARD]')
      .replace(/\+?61[\s-]?\d{1,3}[\s-]?\d{3}[\s-]?\d{3,4}|\b0\d[\s-]?\d{4}[\s-]?\d{4}\b|\b04\d{2}[\s-]?\d{3}[\s-]?\d{3}\b/g, '[PHONE]')
      .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[EMAIL]');
    const marks = Array.isArray(b.marks) ? b.marks.slice(0, 20).map(m => str(m, 200)).filter(Boolean) : [];
    const reasons = Array.isArray(b.reasons) ? b.reasons.slice(0, 6).map(r => str(r, 200)) : [];
    if (!id || !orig || !fin || !reasons.length) { res.status(400).json({ error: 'Bad request' }); return; }
    const changed = Object.keys(fin).filter(k => fin[k] !== orig[k]);
    await getFirestore().collection('parseReview').add({
      at: Timestamp.fromMillis(Date.now()), expireAt: Timestamp.fromMillis(Date.now() + 90 * 86400000),
      phone: createHash('sha1').update(id).digest('hex').slice(0, 12),
      via: b.via === 'share' ? 'share' : 'paste', reasons, orig, final: fin, changed, text: email, marks,
      status: changed.length ? 'corrected' : 'as read',
    });
    res.json({ ok: true });
  }
);

// Owner-only: flagged parses from the last 60 days, newest first.
exports.nchParseReviewAdmin = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 3 },
  async (req, res) => {
    const origin = new URL(ADMIN_PAGE_URL.value()).origin;
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET');
      res.set('Access-Control-Allow-Headers', 'Authorization');
      res.set('Access-Control-Max-Age', '3600');
      res.status(204).send('');
      return;
    }
    if (req.method !== 'GET') { res.status(405).send('Method Not Allowed'); return; }
    const auth = String(req.get('Authorization') || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) { res.status(401).json({ error: 'Sign in first' }); return; }
    let email;
    try {
      email = String((await getAuth().verifyIdToken(token)).email || '').toLowerCase();
    } catch (e) { res.status(401).json({ error: 'Sign in again' }); return; }
    if (!ADMIN_EMAILS.includes(email)) { res.status(403).json({ error: 'Not an admin account' }); return; }
    const since = Timestamp.fromMillis(Date.now() - 60 * 86400000);
    const snap = await getFirestore().collection('parseReview').where('at', '>=', since).orderBy('at', 'desc').limit(300).get();
    const rows = snap.docs.map(d => {
      const x = d.data();
      return { at: x.at && x.at.toMillis ? x.at.toMillis() : 0, via: x.via, phone: x.phone, reasons: x.reasons || [],
        orig: x.orig || {}, final: x.final || {}, changed: x.changed || [], status: x.status, text: x.text || '', marks: x.marks || [] };
    });
    res.json({ rows });
  }
);

// Muse reports a check with no new emails too, so the app can show it is connected.
// Body: { code }. Same pairing rules as nchMuseJob.
exports.nchMusePing = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 3 },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const cr = museCodeFromReq(req);
    const code = cr.code;
    if (!museCodeOk(code)) { museLogReject(cr); res.status(400).json({ error: 'Bad request', reason: museRejectReason(code) }); return; }
    const hash = museCodeHash(code);
    const fresh = (x) => x && typeof x.musePairedAt === 'number' && Date.now() - x.musePairedAt < MUSE_PAIR_DAYS * 86400000;
    const acc = nchDoc(MUSE_TEST_EMAIL);
    const accData = (await acc.get()).data() || {};
    if (fresh(accData) && accData.museCodeHash === hash) {
      await acc.set({ museLastMs: Date.now() }, { merge: true });
      res.json({ ok: true }); return;
    }
    const devSnap = await getFirestore().collection('nchDevices').where('museCodeHash', '==', hash).limit(1).get();
    if (!devSnap.empty && fresh(devSnap.docs[0].data())) {
      await devSnap.docs[0].ref.set({ museLastMs: Date.now() }, { merge: true });
      res.json({ ok: true }); return;
    }
    res.status(401).json({ error: 'Not paired' });
  }
);

// Owner-only: each Muse job's date history per person, with the email's received time.
exports.nchMuseHistory = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 3 },
  async (req, res) => {
    const origin = new URL(ADMIN_PAGE_URL.value()).origin;
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET');
      res.set('Access-Control-Allow-Headers', 'Authorization');
      res.set('Access-Control-Max-Age', '3600');
      res.status(204).send('');
      return;
    }
    if (req.method !== 'GET') { res.status(405).send('Method Not Allowed'); return; }
    const auth = String(req.get('Authorization') || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) { res.status(401).json({ error: 'Sign in first' }); return; }
    let email;
    try {
      email = String((await getAuth().verifyIdToken(token)).email || '').toLowerCase();
    } catch (e) { res.status(401).json({ error: 'Sign in again' }); return; }
    if (!ADMIN_EMAILS.includes(email)) { res.status(403).json({ error: 'Not an admin account' }); return; }
    const snap = await getFirestore().collection('sharedJobs').where('source', '==', 'muse').limit(500).get();
    const groups = {};
    snap.docs.forEach(d => {
      const x = d.data() || {};
      if (x.kind === 'change' || !Array.isArray(x.history) || !x.history.length) return;
      const key = (x.vd || x.jobNumber || d.id) + '|' + String(x.matchedName || '');
      const g = groups[key] || (groups[key] = { vd: String(x.vd || ''), site: String(x.site || ''), who: String(x.matchedName || '').slice(0, 80), history: [] });
      g.history = g.history.concat(x.history.map(h => ({ at: h.at, got: h.got || 'arrival', mob: h.mob, first: h.first, last: h.last,
        demob: h.demob, shift: h.shift, sdDate: h.sdDate, sdText: h.sdText, cls: h.cls, travelIn: h.travelIn, travelOut: h.travelOut, accom: h.accom })));
    });
    const jobs = Object.values(groups).map(g => {
      g.history.sort((a, b) => (a.at || 0) - (b.at || 0));
      return g;
    }).sort((a, b) => ((b.history[b.history.length - 1] || {}).at || 0) - ((a.history[a.history.length - 1] || {}).at || 0));
    res.json({ jobs: jobs.slice(0, 100) });
  }
);

// ===== Allow Muse (TEST ONLY, Aiden only) =====
// Muse is given a pairing code once, in chat. The server stores only its SHA-256 hex, and it
// lives on the ACCOUNT (nchUsers/{email}), not on one phone:
//   museCodeHash: string    SHA-256 hex of the pairing code (never the plain code)
//   museEmail:    string    the test account this pairing belongs to
//   musePairedAt: number    epoch ms; the pairing expires MUSE_PAIR_DAYS later
//   museFailed:   number    failed nchMuseJob attempts since the last success
// Revoke deletes all four. Pairing once covers every phone signed in as that account; phones
// report their account on nchDevices/{installId}.account via nchDeviceTouch.
// Muse creates PENDING sharedJobs offers, exactly like nchJobShare, so the phone's offersSync /
// Accept / nchOfferAnswer path is unchanged. Nothing Muse sends can reach the calendar without
// Aiden tapping Accept.
// NOTE: nchUsers/{email} also carries { stores, email, updatedAt }; every write here uses
// merge:true so calendar sync (nchCalendarPut) and pairing never overwrite each other.
// Keep MUSE_TEST_EMAIL in step with MUSE_TEST_EMAIL in index.html.
const MUSE_TEST_EMAIL = 'aiden.tunupopo@gmail.com';
const MUSE_PAIR_DAYS = 90;
const MUSE_MAX_FAILED = 5;

function museCodeHash(code) {
  return createHash('sha256').update(code).digest('hex');
}
// Same shape the phone generates: nchRandom(18) is 24 base64url characters.
function museCodeOk(v) {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(v);
}
// The pairing code arrives in the X-Muse-Pairing-Code header (where Muse's credential swap puts it)
// or in the JSON body. The header wins when present. The value is never logged, only its shape.
function museCodeFromReq(req) {
  const header = req.get('X-Muse-Pairing-Code');
  const useHeader = typeof header === 'string' && header.length > 0;
  return { code: useHeader ? header : (req.body || {}).code, source: useHeader ? 'header' : 'body' };
}
function museRejectReason(code) {
  if (typeof code !== 'string' || !code) return 'missing-code';
  if (code.startsWith('hsurr:')) return 'surrogate-not-swapped';
  return 'bad-format';
}
function museLogReject(cr) {
  const c = typeof cr.code === 'string' ? cr.code : '';
  console.warn('muse code rejected', JSON.stringify({
    source: cr.source, length: c.length, reason: museRejectReason(cr.code),
    shape: c.replace(/[A-Za-z0-9]/g, 'x').slice(0, 12),
  }));
}

// Register (or replace) the pairing hash. Two modes:
//   signed in as the test account -> pairing on nchUsers/{email}  (syncs to every phone of the account)
//   not signed in                 -> pairing on nchDevices/{installId} (this phone only)
// Device pairing is not a weaker credential in practice: nchOffersGet/nchOfferAnswer already trust
// an installId on its own, so possession of a 16-byte random id is the existing device credential.
exports.nchMusePair = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5, secrets: [NCH_SESSION_SECRET] },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const body = req.body || {};
    const hash = body.codeHash;
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
      res.status(400).json({ error: 'Bad request' });
      return;
    }
    const email = nchEmailFrom(req);
    const write = { museCodeHash: hash, musePairedAt: Date.now(), museFailed: 0 };
    if (email === MUSE_TEST_EMAIL) {
      // Account pairing: merge:true keeps `stores` (calendar sync) intact.
      write.museEmail = MUSE_TEST_EMAIL;
      write.museScope = 'account';
      await nchDoc(MUSE_TEST_EMAIL).set(write, { merge: true });
      res.json({ ok: true, scope: 'account' });
      return;
    }
    // Not signed in (or signed in as someone else): pair this phone only.
    const id = shareId(body.installId);
    if (!id) { res.status(400).json({ error: 'Bad request' }); return; }
    write.museEmail = '';
    write.museScope = 'device';
    await getFirestore().collection('nchDevices').doc(id).set(write, { merge: true });
    res.json({ ok: true, scope: 'device' });
  }
);

// Revoke. Revokes whichever pairing this phone can see: the account one (if signed in as the
// test account) and/or this device's own. Both are attempted so a phone can always free itself.
exports.nchMuseRevoke = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5, secrets: [NCH_SESSION_SECRET] },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const body = req.body || {};
    const id = shareId(body.installId);
    const email = nchEmailFrom(req);
    const clear = {
      museCodeHash: FieldValue.delete(), museEmail: FieldValue.delete(),
      musePairedAt: FieldValue.delete(), museFailed: FieldValue.delete(),
      museScope: FieldValue.delete(),
    };
    let revoked = false;
    if (email === MUSE_TEST_EMAIL) {
      try {
        // update(), not set(): revoking an account with no document must not create one.
        await nchDoc(MUSE_TEST_EMAIL).update(clear);
        revoked = true;
      } catch (e) {
        if (!/NOT_FOUND|No document to update/.test(String(e && (e.code || e.message)))) {
          console.error('nchMuseRevoke account failed', String(e && e.message || e).slice(0, 120));
        }
      }
    }
    if (id) {
      try {
        await getFirestore().collection('nchDevices').doc(id).update(clear);
        revoked = true;
      } catch (e) {
        if (!/NOT_FOUND|No document to update/.test(String(e && (e.code || e.message)))) {
          console.error('nchMuseRevoke device failed', String(e && e.message || e).slice(0, 120));
        }
      }
    }
    res.json({ ok: true, revoked });
  }
);

// Muse change handling. Only the phone's own row counts. A job is identified by VD + MOB,
// so a moved MOB is a different job. The fingerprint is a hash of the row fields, so an
// identical email never creates a second offer.
const MUSE_ROW_FIELDS = ['site', 'cls', 'shift', 'mob', 'first', 'last', 'demob', 'sdDate', 'sdText', 'travelIn', 'travelOut', 'accom'];
function museRow(j) {
  const o = {};
  for (const f of MUSE_ROW_FIELDS) o[f] = j[f] == null ? '' : String(j[f]);
  return o;
}
function museFingerprint(row) {
  return createHash('sha1').update(JSON.stringify(MUSE_ROW_FIELDS.map(f => row[f]))).digest('hex').slice(0, 16);
}
function museChanges(from, to) {
  return MUSE_ROW_FIELDS.filter(f => (from[f] || '') !== (to[f] || ''))
    .map(f => ({ field: f, from: from[f] || '', to: to[f] || '' }));
}

// The date an email was sent, if its text says so (a Sent: or Date: line). Perth time unless the line
// names a zone. Null when there is no usable date.
function emailDateMs(text) {
  const m = String(text || '').slice(0, 4000).match(/^\s*(?:Sent|Date)\s*:\s*(.+)$/im);
  if (!m) return null;
  let s = m[1].trim();
  if (!/(GMT|UTC|Z\b|[+-]\d{4})/i.test(s)) s += ' +0800';
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// One job for one phone. VD is the job, so a date change is the same job moved.
// A version replaces the stored one only if it is newer; an older email is ignored.
async function offerForPhone(db, phoneId, j, source, receivedMs, got) {
  const jobKey = j.vd || `${j.site || 'job'}-${j.mob}`;
  const oid = shareCore.offerId(jobKey, phoneId);
  const oref = db.collection('sharedJobs').doc(oid);
  const row = museRow(j);
  const fp = museFingerprint(row);
  const he = Object.assign({ at: receivedMs, got, fp }, row);
  const base = Object.assign({}, row, {
    jobNumber: jobKey, vd: j.vd || '', matchKind: j.matchKind, matchedName: j.matchedName || '',
    targetInstallId: phoneId, source, fp, receivedMs,
    cutoffMs: shareCore.cutoffMs(j.demob),
    expireAt: Timestamp.fromMillis(shareCore.poolExpiryMs(j.demob)),
  });
  return db.runTransaction(async (tx) => {
    const cur = await tx.get(oref);
    if (!cur.exists) {
      tx.set(oref, Object.assign({ status: 'pending', kind: 'new', createdAt: FieldValue.serverTimestamp(), history: [he] }, base));
      return { outcome: 'new', id: oid };
    }
    const c = cur.data();
    if (c.fp === fp) return { outcome: 'same', id: oid };
    if (typeof c.receivedMs === 'number' && receivedMs < c.receivedMs) return { outcome: 'older', id: oid };
    if (c.status === 'pending') {
      tx.update(oref, Object.assign({ updatedAt: FieldValue.serverTimestamp(), history: museAppend(c.history, he) }, base));
      return { outcome: 'updated', id: oid };
    }
    if (c.status !== 'accepted') return { outcome: 'skip', id: oid };   // dismissed: respect it
    const coid = shareCore.offerId(`${jobKey}-${fp}`, phoneId);
    const cref = db.collection('sharedJobs').doc(coid);
    const cc = await tx.get(cref);
    if (cc.exists) return { outcome: 'same', id: coid };
    const changes = museChanges(museRow(c), row);
    tx.update(oref, { history: museAppend(c.history, he) });
    tx.set(cref, Object.assign({ status: 'pending', kind: 'change', baseId: oid, changes, createdAt: FieldValue.serverTimestamp() }, base));
    return { outcome: 'change', id: coid };
  });
}

// Each version of a job's dates, newest last, capped. A version is added only when its row differs.
function museAppend(hist, he) {
  const h = Array.isArray(hist) ? hist.slice(-29) : [];
  if (h.length && h[h.length - 1].fp === he.fp) return h;
  return h.concat([he]);
}

// Muse sends one mobilisation email. No session token: the pairing code is the credential.
// Body: { code, emailText, subject? }   (no installId - the pairing is on the account)
// Returns: { offered, suggested, phones, jobs: [{ vd, site, mob, demob }] } - never the email text.
exports.nchMuseJob = onRequest(
  { region: REGION, invoker: 'public', maxInstances: 5, timeoutSeconds: 60, secrets: [VAPID_PRIVATE] },
  async (req, res) => {
    if (nchCors(req, res)) return;
    if (req.method !== 'POST') { res.status(405).send('Method Not Allowed'); return; }
    const body = req.body || {};
    const cr = museCodeFromReq(req);
    const code = cr.code;
    const text = typeof body.emailText === 'string' ? body.emailText : '';
    const subject = String(body.subject || '').slice(0, 200);
    if (!museCodeOk(code) || !text || text.length > 300000) {
      if (!museCodeOk(code)) museLogReject(cr);
      res.status(400).json({ error: 'Bad request', reason: museCodeOk(code) ? 'bad-body' : museRejectReason(code) });
      return;
    }
    const db = getFirestore();
    // A pairing can live in two places now. Check the account first (an account pairing covers
    // every phone signed in as it), then this device. Muse sends no installId, so a device-only
    // pairing is found by scanning nchDevices for a live museCodeHash and matching the code.
    const pairFresh = (x) => x && typeof x.museCodeHash === 'string'
      && typeof x.musePairedAt === 'number'
      && Date.now() - x.musePairedAt < MUSE_PAIR_DAYS * 86400000;
    const codeMatches = (stored) => {
      const a = Buffer.from(museCodeHash(code));
      const b = Buffer.from(stored);
      return a.length === b.length && timingSafeEqual(a, b);
    };

    const accRef = nchDoc(MUSE_TEST_EMAIL);
    const accSnap = await accRef.get();
    const accData = accSnap.exists ? accSnap.data() : null;
    let accPaired = pairFresh(accData);

    // Which phones should receive offers, and which doc holds the pairing we matched.
    let pairRef = null, pairData = null, phones = [];

    if (accPaired && (accData.museFailed || 0) >= MUSE_MAX_FAILED) {
      res.status(429).json({ error: 'Pairing locked - tap Allow Muse again.' });
      return;
    }
    if (accPaired && codeMatches(accData.museCodeHash)) {
      pairRef = accRef; pairData = accData;
      const devs = await db.collection('nchDevices').where('account', '==', MUSE_TEST_EMAIL).limit(20).get();
      phones = devs.docs.map(dd => ({ id: dd.id, data: dd.data() }));
    } else {
      // Fall back to a device pairing. Bounded scan: pairings are few and short-lived.
      const devSnap = await db.collection('nchDevices').limit(500).get();
      for (const dd of devSnap.docs) {
        const x = dd.data();
        if (!pairFresh(x)) continue;
        if ((x.museFailed || 0) >= MUSE_MAX_FAILED) continue;
        if (!codeMatches(x.museCodeHash)) continue;
        pairRef = dd.ref; pairData = x;
        phones = [{ id: dd.id, data: x }];
        break;
      }
    }

    if (!pairRef) {
      // Count the failure against whichever pairing exists, so bad codes cannot be probed freely.
      if (accPaired) {
        await accRef.set({ museFailed: Math.min(MUSE_MAX_FAILED, (accData.museFailed || 0) + 1) }, { merge: true });
      }
      res.status(401).json({ error: 'Not paired' });
      return;
    }
    if (!phones.length) {
      res.status(409).json({ error: 'No phone registered yet - open the app once.' });
      return;
    }
    // Everyone named on the email who is on the app gets their own offer, not only the paired phone(s).
    // Same rule as a pasted email shared to the crew: each person's own rows, alerts for those who have them.
    const known = new Set(phones.map(p => p.id));
    const allDevs = await db.collection('nchDevices').limit(500).get();
    for (const d of allDevs.docs) {
      if (known.has(d.id)) continue;
      const x = d.data() || {};
      if (!shareName(x.name)) continue;
      phones.push({ id: d.id, data: x });
    }
    const now = Date.now();
    let offered = 0, suggested = 0, reached = 0;
    await poolWrite(db, text, subject, now);
    // When Gmail received the email (Muse sends receivedAt). Falls back to arrival time, marked as such.
    let receivedMs = now, got = 'arrival';
    if (body.receivedAt != null) {
      const t = typeof body.receivedAt === 'number' ? body.receivedAt : Date.parse(String(body.receivedAt));
      if (Number.isFinite(t) && t <= now + 86400000 && t > now - 400 * 86400000) { receivedMs = t; got = 'email'; }
    }
    if (got === 'arrival') {
      const em = emailDateMs(text);
      if (em != null && em <= now + 86400000 && em > now - 400 * 86400000) { receivedMs = em; got = 'email'; }
    }
    const jobs = [];
    for (const dev of phones) {
      // parseEmailFuzzy matches on the name this phone registered.
      const name = shareName(dev.data.name);
      if (!name) continue;
      const r = parseEmailFuzzy(text, name, subject);
      if (!r.jobs) continue;
      reached++;
      let phoneCount = 0;
      for (const j of r.jobs) {
        if (!j.demob || !shareCore.isOfferable({ endDate: j.demob }, now)) continue;
        const res1 = await offerForPhone(db, dev.id, j, 'muse', receivedMs, got);
        if (res1.outcome === 'same' || res1.outcome === 'skip' || res1.outcome === 'older') continue;
        phoneCount++;
        if (j.matchKind === 'suggest') suggested++; else offered++;
        const jobNumber = j.vd || `${j.site || 'job'}-${j.mob}`;
        if (!jobs.some(x => x.vd === (j.vd || '') && x.demob === j.demob)) {
          jobs.push({ vd: j.vd || '', site: j.site || '', mob: j.mob, demob: j.demob, outcome: res1.outcome });
        }
        // Alert only for a new offer or a changed one. A refreshed pending offer stays quiet.
        if (res1.outcome === 'updated') continue;
        const pd = dev.data.push;
        if (pd) await sendOfferAlert(dev.id, pd, jobNumber, res1.id, j.matchKind, j.matchedName);
      }
      // Usage: one count per phone that got something new from Muse. Counts jobs, not names.
      if (phoneCount) {
        try {
          await db.collection('usageEvents').add({
            kind: 'muse', at: Timestamp.fromMillis(now), expireAt: Timestamp.fromMillis(now + 90 * 86400000),
            jobs: phoneCount, phone: createHash('sha1').update(dev.id).digest('hex').slice(0, 12),
          });
        } catch (e) { console.error('muse usage failed', String(e && e.message || e).slice(0, 120)); }
      }
    }
    // A good call clears the bad-code counter on whichever pairing matched.
    if ((pairData.museFailed || 0) !== 0) await pairRef.set({ museFailed: 0 }, { merge: true });
    await pairRef.set({ museLastMs: now }, { merge: true }).catch(() => {});
    res.json({ offered, suggested, phones: reached, scope: pairData.museScope || 'account', jobs });
  }
);
