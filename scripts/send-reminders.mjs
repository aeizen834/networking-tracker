// Weekly "who to reach out to" email.
//
// Runs on a schedule in GitHub Actions (.github/workflows/reminders.yml):
// reads your data from Supabase, runs the same Reach Out logic as the site,
// and emails you the "Do this week" list from your own Gmail.
//
// Settings (GitHub repo secrets, or environment variables when run locally):
//   SUPABASE_SERVICE_ROLE_KEY  Supabase "secret" key. Lets this script read your rows. NEVER put it in .env.
//   GMAIL_ADDRESS              The Gmail account that sends the email.
//   GMAIL_APP_PASSWORD         16-character app password for that account.
//   REMINDER_TO                (optional) Where to send it. Defaults to GMAIL_ADDRESS.
//   SITE_URL                   (optional) Your site, for the links in the email.
// The Supabase URL comes from .env (VITE_SUPABASE_URL), same as the site.
//
// Local test without sending anything:
//   node scripts/send-reminders.mjs --dry-run            (reads Supabase, writes reminder-preview.html)
//   node scripts/send-reminders.mjs --dry-run --seed     (uses src/data/seed.json instead)
// Add --force to send even when no one is due (the Actions "Run workflow" button has a checkbox for this).
import { readFile, writeFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import nodemailer from 'nodemailer';
import { buildProfiles, buildSuggestions, SUGGESTION_GROUPS } from '../src/lib/insights.js';
import { todayISO, formatDate } from '../src/lib/dates.js';

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const USE_SEED = args.has('--seed');
const FORCE = args.has('--force') || process.env.FORCE_SEND === 'true'; // send even when no one is due (for testing)
const THIS_WEEK_MIN_PRIORITY = 60; // same cut-off as "Do this week" on the Reach Out page
const LATER_SHOWN = 5; // how many "When you have time" people to include

try {
  process.loadEnvFile('.env');
} catch {
  /* no .env file; rely on the environment */
}

const env = (name, fallback) => {
  const v = process.env[name]?.trim();
  if (v) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing setting ${name}. See the top of scripts/send-reminders.mjs.`);
};

const SITE_URL = env('SITE_URL', 'https://aeizen834.github.io/networking-tracker/').replace(/\/?$/, '/');

// ---------- load data ----------

async function loadFromSeed() {
  const seed = JSON.parse(await readFile(new URL('../src/data/seed.json', import.meta.url), 'utf8'));
  return { people: seed.people || [], interactions: seed.interactions || [], snoozes: {} };
}

async function loadFromSupabase(ownerEmail) {
  const supabase = createClient(env('VITE_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // The secret key can see every account, so only read the rows that belong to you.
  const { data: list, error: userError } = await supabase.auth.admin.listUsers({ perPage: 1000 });
  if (userError) throw userError;
  const user = list.users.find((u) => u.email?.toLowerCase() === ownerEmail.toLowerCase());
  if (!user) throw new Error(`No site account signs in with ${ownerEmail}. Set REMINDER_TO to the email you sign in with.`);

  const cols = { people: {}, interactions: {}, snoozes: {} };
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('records')
      .select('collection,id,data')
      .eq('user_id', user.id)
      .order('collection')
      .order('id')
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data) if (cols[r.collection]) cols[r.collection][r.id] = r.data;
    if (data.length < 1000) break;
  }
  return {
    people: Object.entries(cols.people).map(([id, p]) => ({ id, ...p })),
    interactions: Object.entries(cols.interactions).map(([id, i]) => ({ id, ...i })),
    snoozes: cols.snoozes,
  };
}

// ---------- build the email ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function renderEmail(thisWeek, later) {
  const laterCount = later.length;
  const laterShown = later.slice(0, LATER_SHOWN);
  const groups = SUGGESTION_GROUPS
    .map((g) => ({ ...g, items: thisWeek.filter((s) => s.kind === g.kind) }))
    .filter((g) => g.items.length);

  const card = (s) => {
    const { person, last } = s.profile;
    const who = [person.role, person.company].filter(Boolean).join(' · ');
    const link = `${SITE_URL}#/people/${encodeURIComponent(person.id)}`;
    const logLink = `${SITE_URL}#/add?person=${encodeURIComponent(person.id)}`;
    return `
      <tr><td style="padding:12px 0;border-top:1px solid #e5e7eb">
        <div style="font-size:16px;font-weight:600"><a href="${link}" style="color:#111827;text-decoration:none">${esc(person.name)}</a></div>
        ${who ? `<div style="color:#6b7280;font-size:13px">${esc(who)}</div>` : ''}
        <div style="margin-top:6px;font-weight:600;font-size:14px">${esc(s.title)}</div>
        <div style="color:#374151;font-size:14px;margin-top:2px">${esc(s.detail)}</div>
        ${last ? `<div style="color:#6b7280;font-size:12px;margin-top:4px">Last: ${esc([last.topic, last.type].filter(Boolean).join(' · '))}, ${esc(formatDate(last.date))}</div>` : ''}
        <div style="margin-top:8px"><a href="${logLink}" style="font-size:13px;color:#2563eb">Log outreach →</a></div>
      </td></tr>`;
  };

  const sections = groups.map((g) => `
    <h2 style="font-size:15px;margin:24px 0 4px;color:#111827">${esc(g.label)} (${g.items.length})</h2>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${g.items.map(card).join('')}</table>`).join('');

  const laterSection = laterShown.length ? `
    <h2 style="font-size:15px;margin:32px 0 4px;color:#111827">When you have time (${laterShown.length === laterCount ? laterCount : `top ${laterShown.length} of ${laterCount}`})</h2>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${laterShown.map(card).join('')}</table>` : '';

  const html = `<!doctype html><html><body style="margin:0;background:#f9fafb">
  <div style="max-width:600px;margin:0 auto;padding:24px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827">
    <h1 style="font-size:20px;margin:0 0 4px">Who to reach out to this week</h1>
    <p style="color:#6b7280;margin:0 0 8px;font-size:14px">${thisWeek.length} ${thisWeek.length === 1 ? 'person' : 'people'} due this week${laterCount ? `, ${laterCount} more when you have time` : ''}.</p>
    ${thisWeek.length ? sections : '<p style="font-size:15px;margin:24px 0">No one is due this week. 🎉</p>'}
    ${laterSection}
    <p style="margin-top:28px;font-size:13px;color:#6b7280">
      <a href="${SITE_URL}#/reach-out" style="color:#2563eb">Open Reach Out</a> to snooze people or see the full list.
      Logging an interaction or snoozing someone takes them off next week's email.
    </p>
  </div></body></html>`;

  const text = [
    'Who to reach out to this week',
    '',
    ...groups.flatMap((g) => [
      `${g.label.toUpperCase()} (${g.items.length})`,
      ...g.items.map((s) => `- ${s.profile.person.name}: ${s.title}. ${s.detail}`),
      '',
    ]),
    ...(laterShown.length
      ? [`WHEN YOU HAVE TIME (${laterShown.length === laterCount ? laterCount : `top ${laterShown.length} of ${laterCount}`})`, ...laterShown.map((s) => `- ${s.profile.person.name}: ${s.title}. ${s.detail}`), '']
      : []),
    `Open Reach Out: ${SITE_URL}#/reach-out`,
  ].join('\n');

  return { html, text };
}

// ---------- main ----------

async function main() {
  const to = USE_SEED ? null : env('REMINDER_TO', env('GMAIL_ADDRESS'));
  const { people, interactions, snoozes } = USE_SEED ? await loadFromSeed() : await loadFromSupabase(to);

  const valid = interactions.filter((i) => i.personId && i.date);
  const t = todayISO();
  const active = buildSuggestions(buildProfiles(people, valid)).filter((s) => {
    const until = snoozes[s.profile.person.id]?.until;
    return !(until && until > t);
  });
  const thisWeek = active.filter((s) => s.priority >= THIS_WEEK_MIN_PRIORITY);
  // "Give it space" people aren't worth a nudge in the email
  const later = active.filter((s) => s.priority < THIS_WEEK_MIN_PRIORITY && s.kind !== 'cooling');

  console.log(`${people.length} people, ${valid.length} interactions -> ${thisWeek.length} to contact this week, ${later.length} later.`);

  if (!thisWeek.length && !later.length && !FORCE) {
    console.log('No one to suggest this week, so no email was sent.');
    return;
  }

  const { html, text } = renderEmail(thisWeek, later);
  const subject = thisWeek.length
    ? `Reach out this week: ${thisWeek.length} ${thisWeek.length === 1 ? 'person' : 'people'}`
    : later.length
      ? `Reach out this week: nothing due, ${later.length} when you have time`
      : 'Reach out this week: all caught up';

  if (DRY_RUN) {
    await writeFile('reminder-preview.html', html);
    console.log(`Dry run: "${subject}" written to reminder-preview.html (not sent).`);
    return;
  }

  const transport = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: env('GMAIL_ADDRESS'), pass: env('GMAIL_APP_PASSWORD').replace(/\s+/g, '') },
  });
  await transport.sendMail({ from: `Network Tracker <${env('GMAIL_ADDRESS')}>`, to, subject, text, html });
  console.log(`Sent "${subject}".`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
