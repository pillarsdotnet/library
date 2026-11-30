// The privacy policy and terms of service, served in front of the sign-in gate.
//
// WHY THEY LIVE HERE. Google will not move an OAuth app from Testing to
// Published without a privacy policy link and a terms of service link, and
// both have to be reachable without signing in - which is why these mount
// alongside the wishlist, before requireAuth, rather than inside the app.
//
// WHY THEY ARE CODE AND NOT STATIC FILES. public/ is served with the gate in
// front of everything except the manifest and its icons (see UNGATED_FILES in
// server.js), so a static page would need adding to that set and would still
// not pick up BASE. A route is the simpler of the two.
//
// KEEP THE TEXT TRUE. It describes what the app actually stores - an email
// address, which libraries it belongs to, and nothing else - and it is the
// kind of page that quietly rots into a lie after a schema change. If the
// users or library_users tables grow a column that holds something about a
// person, this file is part of that change.

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The maintainer address. Already public: it is the Maintainer field of the
// Debian packages and the developer contact on the Google consent screen.
const CONTACT = 'pillarsdotnet@gmail.com';

// Changed only when the text changes, and shown on both pages. A policy with
// no date is a policy nobody can tell has been revised.
const EFFECTIVE = '30 November 2026';

function page(title, base, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #faf8f5; --fg: #1d1b20; --muted: #6b6570; --accent: #6d4aa8; --line: #d9d3dd; --card: #ffffff; }
  @media (prefers-color-scheme: dark) { :root { --bg: #16131c; --fg: #ece6f0; --muted: #a39cab; --accent: #b39ddb; --line: #3a3342; --card: #201c28; } }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.6 system-ui, sans-serif; padding: 24px 16px 56px; }
  main { max-width: 680px; margin: 0 auto; }
  h1 { font-size: 1.5rem; margin: 0 0 4px; }
  h2 { font-size: 1.05rem; margin: 28px 0 6px; }
  p, li { margin: 0 0 10px; }
  ul { padding-left: 22px; }
  .date { color: var(--muted); font-size: 0.9rem; margin: 0 0 24px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; margin: 0 0 20px; }
  a { color: var(--accent); }
  footer { margin-top: 36px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.9rem; }
</style>
</head><body><main>
${body}
<footer>
  <a href="${esc(base)}/privacy">Privacy</a> &middot;
  <a href="${esc(base)}/terms">Terms</a> &middot;
  <a href="${esc(base)}/">Home Library</a>
</footer>
</main></body></html>`;
}

const privacyBody = () => `
<h1>Privacy policy</h1>
<p class="date">Home Library &middot; effective ${esc(EFFECTIVE)}</p>

<div class="card">
  <p><strong>The short version.</strong> This is a private library catalogue for
  a household and the people it invites. It asks Google who you are so it can
  let you in, keeps your email address so it can recognise you next time, and
  does nothing else with it. There is no advertising, no analytics, and nothing
  is sold or shared.</p>
</div>

<h2>What is collected, and from where</h2>
<ul>
  <li><strong>Your email address</strong>, from Google, when you sign in. This
  is the only thing taken from your Google account. The app does not request or
  receive your contacts, calendar, files, or anything else.</li>
  <li><strong>Which libraries you may use</strong>, recorded when somebody
  invites you.</li>
  <li><strong>When your account was created.</strong></li>
  <li><strong>Open Library credentials, only if you choose to add them</strong>,
  so that contributions you make can be sent under your own account there. They
  are stored to be used for that and nothing else, and you can remove them.</li>
</ul>
<p>That is the whole list. It is not a summary of a longer one.</p>

<h2>What is not collected</h2>
<p>No name, no profile picture, no phone number, no address, no payment
details. No advertising or analytics trackers of any kind, first party or
third party. No attempt to identify you across other sites.</p>

<h2>Cookies</h2>
<p>Two, both strictly necessary:</p>
<ul>
  <li><code>hl_session</code> &mdash; a signed cookie that keeps you signed in.
  It expires after a period of not being used.</li>
  <li><code>hl_oauth</code> &mdash; a short-lived cookie used only while you are
  signing in, so that you return to the page you started from.</li>
</ul>
<p>Neither is used for tracking, and there are no others.</p>

<h2>Google user data</h2>
<p>The app's use of information received from Google APIs follows the
<a href="https://developers.google.com/terms/api-services-user-data-policy"
rel="noopener">Google API Services User Data Policy</a>, including its Limited
Use requirements. Your email address is used to authenticate you and to decide
which library you may see &mdash; nothing else. It is not transferred to anyone
except as needed to run the service, is not used for advertising, and is not
read by any human for any purpose other than resolving a problem you have
reported or a security investigation.</p>

<h2>Where it is kept, and for how long</h2>
<p>On a privately operated server, in a single database file, with an hourly
copy to a second machine so that a failure costs at most an hour. It is kept
while you have access. If your access is removed, your record can be deleted on
request; removing your membership of a library ends your access immediately
regardless.</p>

<h2>Who else sees it</h2>
<p>Nobody. There are no third-party processors, no hosting provider with
database access, and no analytics service. Looking up a book does send the
title or ISBN you typed to book metadata services such as Open Library and
Google Books; those requests carry nothing about you.</p>

<h2>Your choices</h2>
<ul>
  <li><strong>See what is held about you</strong> &mdash; ask, and you will be
  told exactly what the rows say.</li>
  <li><strong>Delete it</strong> &mdash; ask, and the record is removed.</li>
  <li><strong>Revoke access</strong> &mdash; at any time, in your
  <a href="https://myaccount.google.com/permissions" rel="noopener">Google
  account permissions</a>. The app keeps no password and cannot sign you in
  without Google.</li>
</ul>

<h2>Children</h2>
<p>The service is not directed at children and collects nothing from anyone it
has not been given access to.</p>

<h2>Changes</h2>
<p>If this policy changes, the effective date above changes with it. A change
that affects what is collected will be mentioned on the sign-in page.</p>

<h2>Contact</h2>
<p><a href="mailto:${esc(CONTACT)}">${esc(CONTACT)}</a></p>
`;

const termsBody = () => `
<h1>Terms of service</h1>
<p class="date">Home Library &middot; effective ${esc(EFFECTIVE)}</p>

<div class="card">
  <p><strong>The short version.</strong> This is somebody's house catalogue, run
  as a favour, for people who were invited. It is free, it comes with no
  promises, and access can be withdrawn. Be reasonable with it.</p>
</div>

<h2>Who may use it</h2>
<p>Only people who have been invited to a library. There is no public sign-up.
Your access is yours: do not share it, and do not sign in on behalf of somebody
else.</p>

<h2>What it costs</h2>
<p>Nothing. There is no payment, no subscription and no trial.</p>

<h2>What you can expect</h2>
<p>Reasonable care and nothing more. The service runs on a private machine, may
be unavailable without notice, and may lose recent changes if something fails
between backups. It is provided <strong>as is</strong>, without warranty of any
kind. Keep your own copy of anything you cannot afford to lose.</p>

<h2>What is expected of you</h2>
<ul>
  <li>Do not try to reach libraries you were not invited to, or other people's
  records.</li>
  <li>Do not attempt to disrupt the service or probe it for weaknesses without
  being asked to.</li>
  <li>Do not use it to store anything unlawful.</li>
  <li>Do not automate bulk requests against it; it is one small server.</li>
</ul>

<h2>The records you add</h2>
<p>Book records, shelves and notes you enter stay the property of whoever owns
that library, and the library owner decides who may see them. Contributions you
choose to send onward to Open Library are governed by that project's terms, and
are sent under your own credentials if you have supplied them.</p>

<h2>Book information from elsewhere</h2>
<p>Titles, authors, covers and other details may come from Open Library, Google
Books or similar services. Their accuracy is not guaranteed and their own terms
apply to that material.</p>

<h2>Ending access</h2>
<p>You can stop using the service at any time, and revoke its access to your
Google account in your
<a href="https://myaccount.google.com/permissions" rel="noopener">account
permissions</a>. Your access here can be withdrawn at any time, for any
reason, usually because somebody no longer needs it.</p>

<h2>Liability</h2>
<p>To the extent the law allows, the operator is not liable for any loss
arising from use of the service, including lost data or unavailability. Nothing
here is intended to exclude a liability that cannot lawfully be excluded.</p>

<h2>Changes</h2>
<p>These terms may change; the effective date above changes with them.
Continuing to use the service after a change means accepting it.</p>

<h2>Contact</h2>
<p><a href="mailto:${esc(CONTACT)}">${esc(CONTACT)}</a></p>
`;

export function mountLegal(router, base = '') {
  router.get('/privacy', (_req, res) => {
    // Cached for a day: these change a few times a year, and Google refetches
    // them when reviewing the consent screen.
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('html').send(page('Privacy policy — Home Library', base, privacyBody()));
  });

  router.get('/terms', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('html').send(page('Terms of service — Home Library', base, termsBody()));
  });
}

export { CONTACT, EFFECTIVE };
