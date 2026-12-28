// Signing in with Google, and deciding who is let in, to which library.
//
// This app held no accounts for its whole life, and the deployments compensated
// for that outside the app: the public VPS bound nginx to the Tailscale address
// rather than 0.0.0.0, precisely because anyone who could reach the port could
// edit the library. Sign-in is what makes that a choice rather than the only
// safe option.
//
// Four rules shape everything below:
//
//   1. Off unless configured. With no GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
//      there is no identity provider to ask, so the app behaves exactly as it
//      did before — open, on its first library. Failing closed instead would
//      mean a missing variable silently bricks a home server nobody can log in
//      to fix. The startup log says which mode it is in, every time.
//   2. Membership is checked on every request, not once at login. Removing a
//      member ends that person's session on their next click; a session that
//      outlived its permission is the thing membership is for.
//   3. Signing in names a library. A name nobody has taken becomes a new
//      library with the person signing in as its founding member, the owner
//      beside them, and the owner is mailed about it; a taken name admits its
//      members and nobody else.
//   4. One library at a time. The session carries the library it was opened
//      for; using another means signing in to that one.
//
// There are two providers now, and the second one changes rule 3 for itself.
// Signing in with Google means typing the library's name, because Google knows
// nothing about this server. A Forgejo instance does: a person in its
// `<org>:librarians` team is a librarian of `<org>`, so the name is read from
// the token rather than typed, and the team is what admits them. That is the
// whole point of the second provider -- an estate that already decides who is
// who should not need its library membership maintained by hand beside it.
//
// It costs one honesty note, in rule 2's terms. A membership the team granted
// is a real membership, so it outlives the team: dropping somebody from
// `<org>:librarians` stops the NEXT sign-in, not the next click, because
// nothing re-reads the team mid-session. Removing the member still works the
// old way and still takes effect immediately. Where that gap matters, remove
// the member as well as the team.
//
// The OAuth exchange is written out here rather than pulled from a library. It
// is one redirect and one POST, documented identically by Google and by
// Forgejo, and a dependency in the trust path of the login screen is a
// dependency worth not having.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { secret } from './secrets.js';
import {
  normalizeLibraryName, displayName, libraryById, libraryByName, firstLibrary, NAME_MAX,
  findOrCreateUser, userByEmail, isMember, librariesOf, createLibrary, owner, addMember,
} from './accounts.js';
import { mailConfig, sendMail } from './mail.js';

export { sessionSecretIsEphemeral } from './secrets.js';

// The providers, read from the environment on every call rather than captured
// at import: the tests set these variables per case, and a constant frozen at
// import time would make the first test decide the rest.
//
// Each is off unless its own pair of credentials is set, so adding Forgejo to a
// running server is one restart and removing it is one too -- and a server with
// neither configured still behaves as it did before sign-in existed.
//
// `endpoints` are overridable so the tests can point a flow at a stub, the same
// way OPENLIBRARY_BASE does for contributions. Nothing else should set them.
const PROVIDERS = {
  google: {
    id: 'google',
    label: 'Google',
    // Google is asked which account to use, because a shared family machine has
    // several signed in at once.
    prompt: 'select_account',
    scope: 'openid email',
    naming: 'typed',
    clientId: () => process.env.GOOGLE_CLIENT_ID,
    clientSecret: () => process.env.GOOGLE_CLIENT_SECRET,
    authUrl: () => process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: () => process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    // Google publishes its issuer two ways and has done for years; both are its
    // own, so both are accepted.
    issuers: () => ['https://accounts.google.com', 'accounts.google.com'],
    // The legacy path. Google's registered redirect URI predates there being
    // more than one provider, so it keeps the bare callback rather than being
    // re-registered to match the newcomer.
    callbackPath: '/auth/callback',
  },
  forgejo: {
    id: 'forgejo',
    label: 'Forgejo',
    // Not select_account: a Forgejo instance holds one account per person, so
    // asking which to use is a question with one answer.
    prompt: '',
    // `groups` is what the whole provider is for. Without it the token arrives
    // with no teams and every sign-in is refused for naming no library, which
    // looks like a membership problem and is a scope problem.
    scope: 'openid email groups',
    naming: 'claimed',
    clientId: () => process.env.FORGEJO_CLIENT_ID,
    clientSecret: () => process.env.FORGEJO_CLIENT_SECRET,
    authUrl: () => process.env.FORGEJO_AUTH_URL
      || `${forgejoBase()}/login/oauth/authorize`,
    tokenUrl: () => process.env.FORGEJO_TOKEN_URL
      || `${forgejoBase()}/login/oauth/access_token`,
    // Forgejo issues tokens under its own base URL, with no second spelling.
    issuers: () => [forgejoBase()],
    callbackPath: '/auth/callback/forgejo',
  },
};

// The instance to ask. Trailing slashes are stripped because the issuer claim
// carries none, and a configured value with one would fail every comparison
// while looking right in the log.
function forgejoBase() {
  return String(process.env.FORGEJO_URL || '').replace(/\/+$/, '');
}

// The team that makes somebody a librarian. `Bobbalisa:librarians` means the
// `Bobbalisa` library; the suffix is settable so an estate that calls the role
// something else does not have to rename its teams to use this.
const librarianTeam = () => String(process.env.FORGEJO_LIBRARIAN_TEAM || 'librarians').toLowerCase();

function providerConfigured(p) {
  if (!p.clientId() || !p.clientSecret()) return false;
  // A Forgejo provider with no instance to ask is not configured, however many
  // credentials it holds. Checked here rather than at the call site so the
  // login page never offers a button that cannot work.
  if (p.id === 'forgejo' && !forgejoBase()) return false;
  return true;
}

// In the order the login page offers them.
export function configuredProviders() {
  return Object.values(PROVIDERS).filter(providerConfigured);
}

function providerById(id) {
  const p = PROVIDERS[String(id || '')];
  return p && providerConfigured(p) ? p : null;
}

const SESSION_COOKIE = 'hl_session';
const FLOW_COOKIE = 'hl_oauth';
// Who signed in last on this browser, and to which library, so the sign-in form
// can offer it again. Outlives the session on purpose: signing out is when it
// is most wanted.
const LAST_COOKIE = 'hl_last';
const LAST_TTL_MS = 365 * 24 * 3600 * 1000;
const FLOW_TTL_MS = 10 * 60 * 1000;          // long enough to type a password

// How long a session survives *without being used*. It is an idle window, not a
// lifetime: every request that arrives inside it pushes the expiry out again
// (see sessionNeedsRefresh), so somebody who opens the library most weeks is
// never asked to sign in again, and somebody who stops using it is signed out
// ten days later.
const DEFAULT_IDLE_DAYS = 10;

// A day count that cannot quietly become "forever". `Number('10d')` is NaN, and
// NaN survives every comparison an expiry check makes — `NaN < Date.now()` is
// false — so a typo in this variable used to mint sessions that never expired,
// silently and in the direction of less security. Anything that is not a finite
// number is the default instead, and the floor is one day.
function idleDays(raw, fallback = DEFAULT_IDLE_DAYS) {
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  const n = Number(text);
  return Number.isFinite(n) ? Math.max(n, 1) : fallback;
}

export function sessionIdleDays() {
  return idleDays(process.env.SESSION_IDLE_DAYS);
}

const sessionIdleMs = () => sessionIdleDays() * 24 * 3600 * 1000;

/**
 * Is this session close enough to expiry to be worth re-issuing?
 *
 * Re-issuing on every request would put a Set-Cookie on every stylesheet and
 * every cover image for no gain. Refreshing only once the session is past its
 * half-life costs at most one extra header every five days per browser, and
 * still leaves anyone who visits inside the window permanently signed in.
 */
export function sessionNeedsRefresh(session, now = Date.now(), windowMs = sessionIdleMs()) {
  return !!session && typeof session.exp === 'number' && (session.exp - now) < windowMs / 2;
}

// Any provider at all. The gate asks this, so configuring Forgejo alone turns
// sign-in on exactly as configuring Google alone always did.
export function authConfigured() {
  return configuredProviders().length > 0;
}

// ---------------------------------------------------------------------------
// Signed values. Cookies are the only place this app stores anything a browser
// hands back, so they are signed and their signatures compared in constant time.
// ---------------------------------------------------------------------------

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function sign(payload) {
  const body = b64url(JSON.stringify(payload));
  return `${body}.${createHmac('sha256', secret()).update(body).digest('base64url')}`;
}

function unsign(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.', 2);
  const want = createHmac('sha256', secret()).update(body).digest('base64url');
  // Buffers of different lengths make timingSafeEqual throw rather than return
  // false, and a length mismatch is not a secret worth protecting anyway.
  if (mac.length !== want.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  let value;
  try { value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  if (typeof value.exp !== 'number' || value.exp < Date.now()) return null;
  return value;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// `lib` is the library the session was opened for. A session from before
// libraries has none; the gate settles it (see sessionLibrary).
export function sessionFor(email, libraryId) {
  const now = Date.now();
  // `iat` is not read by anything today. It is what an absolute cap on top of
  // the idle window would be written against, so it costs nothing to record.
  return sign({ email: String(email).toLowerCase(), lib: libraryId, iat: now, exp: now + sessionIdleMs() });
}

export function sessionFromRequest(req) {
  return unsign(parseCookies(req.headers?.cookie)[SESSION_COOKIE]);
}

// ---------------------------------------------------------------------------
// The flow.
// ---------------------------------------------------------------------------

// Where Google is told to send the browser back to. It has to match a URI
// registered on the OAuth client character for character, so an explicit
// setting wins; otherwise it is derived from the request, which is what lets
// one image serve two hostnames without a per-host build.
const publicOrigin = (req) => process.env.PUBLIC_ORIGIN || `${req.protocol}://${req.get('host')}`;

// OAUTH_REDIRECT_URI overrides Google's and only Google's. It was set before
// there was a second provider and names the bare callback; applying it to
// Forgejo as well would send both providers to one path, and the second one
// would arrive at a handler validating the first one's audience.
function redirectUri(req, base, provider) {
  if (provider.id === 'google' && process.env.OAUTH_REDIRECT_URI) {
    return process.env.OAUTH_REDIRECT_URI;
  }
  const override = process.env[`${provider.id.toUpperCase()}_REDIRECT_URI`];
  if (override) return override;
  return `${publicOrigin(req)}${base}${provider.callbackPath}`;
}

// Anyone with a Google account can create a library, so the owner hears of
// each one. After the response, never before it: a slow or failing mail server
// must not hold up, or break, somebody's first sign-in.
function tellOwner(library, founder, url) {
  const to = owner()?.email;
  if (!to || !mailConfig()) return;
  const name = displayName(library.name);
  sendMail({
    to,
    subject: `New library: ${name}`,
    text: `${founder} created ${name} and signed in to it.\n\n`
      + `You are a member of it, as of every library on this server. Sign in to it at\n${url}\n`,
  }).catch((e) => console.error(`✉️  could not tell ${to} about ${name}: ${e.message}`));
}

// Only ever bounce back to a path on this site. An open redirect here would
// turn the login link into a way to send somebody anywhere with our name on it.
function safeReturnPath(to, base) {
  const fallback = `${base}/`;
  if (typeof to !== 'string' || !to.startsWith('/') || to.startsWith('//')) return fallback;
  return to;
}

function cookieOptions(req, maxAgeMs) {
  return {
    httpOnly: true,
    sameSite: 'lax',          // the OAuth callback is a top-level GET navigation
    secure: req.secure,       // honours X-Forwarded-Proto when trust proxy is on
    path: '/',
    maxAge: maxAgeMs,
  };
}

// An id_token straight from the provider's own token endpoint arrives over TLS
// from a host we named, so its signature adds nothing this connection has not
// already established, and verifying it would mean fetching and caching a
// rotating JWKS. The claims are still checked: a token for another audience or
// another issuer is not ours to accept, whoever sent it.
//
// The audience is compared against THIS provider's client id, which is what
// stops a token minted for the other one from being accepted here. With one
// provider that check was belt and braces; with two it is the thing keeping
// them apart.
function claimsFromIdToken(idToken, provider) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) return null;
  let claims;
  try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
  if (!claims || typeof claims !== 'object') return null;
  // Forgejo sends a single audience, Google sometimes an array of one.
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(provider.clientId())) return null;
  if (!provider.issuers().includes(claims.iss)) return null;
  if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null;
  // An unverified address is a claim, not an identity: anyone can put somebody
  // else's address on an account they made themselves. Forgejo omits the field
  // rather than sending false, and an absent claim is not a denial -- only an
  // explicit false is.
  if (claims.email_verified === false) return null;
  return typeof claims.email === 'string' ? claims : null;
}

// The libraries a token says this person is a librarian of.
//
// Forgejo's `groups` claim is the organisation's own name once, plus
// `org:team` in lower case for each team joined. Only the second shape is read
// here: bare membership of an organisation says nothing about the library, and
// treating it as if it did would make every member of every organisation a
// librarian of a library named after it.
//
// Returned normalised and de-duplicated, because two teams differing only in
// case are one library.
export function librarianLibraries(claims) {
  const groups = Array.isArray(claims?.groups) ? claims.groups : [];
  const want = `:${librarianTeam()}`;
  const names = [];
  for (const raw of groups) {
    const entry = String(raw || '');
    if (!entry.toLowerCase().endsWith(want)) continue;
    const name = normalizeLibraryName(entry.slice(0, entry.length - want.length));
    if (name && !names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Pages. Sign-in happens before the app has loaded, so these are plain HTML.
// ---------------------------------------------------------------------------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function page(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #faf8f5; --fg: #1d1b20; --muted: #6b6570; --accent: #6d4aa8; --line: #d9d3dd; --err: #b3261e; }
  @media (prefers-color-scheme: dark) { :root { --bg: #16131c; --fg: #ece6f0; --muted: #a39cab; --accent: #b39ddb; --line: #3a3342; --err: #f2b8b5; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg);
         font: 16px/1.5 system-ui, sans-serif; padding: 16px; box-sizing: border-box; }
  main { width: 100%; max-width: 380px; }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
  .hint { color: var(--muted); font-size: 0.9rem; }
  .err { color: var(--err); }
  label { display: block; font-weight: 600; margin: 16px 0 6px; }
  input { width: 100%; box-sizing: border-box; font: inherit; padding: 10px 12px; border: 1px solid var(--line);
          border-radius: 8px; background: transparent; color: inherit; }
  button, a.btn { display: inline-block; margin-top: 16px; font: inherit; font-weight: 600; padding: 10px 16px; border: 0;
           border-radius: 8px; background: var(--accent); color: var(--bg); cursor: pointer; text-decoration: none; }
  ul { padding-left: 1.2em; }
</style></head>
<body><main>${body}</main></body></html>`;
}

function loginPage({ base, to, library = '', email = '', libraries = [], error = '' }) {
  const mine = libraries.length
    ? `<p class="hint">Your libraries: ${libraries.map((l) => esc(l.name)).join(', ')}</p>` : '';
  const typed = configuredProviders().filter((p) => p.naming === 'typed');
  const claimed = configuredProviders().filter((p) => p.naming === 'claimed');

  // The library field belongs to the providers that need it, so it sits inside
  // their form and nowhere else. A provider that reads the library from its own
  // token must not be reachable by a form carrying a required field it ignores:
  // the browser would refuse to submit until the person filled in a box that
  // changes nothing about where they end up.
  const typedForm = typed.length ? `
    <form method="post" action="${esc(base)}/auth/login">
      <input type="hidden" name="to" value="${esc(to)}">
      <input type="hidden" name="provider" value="${esc(typed[0].id)}">
      <label for="library">Library</label>
      <input id="library" name="library" required maxlength="${NAME_MAX}" autocomplete="organization"
             value="${esc(library)}" ${library ? '' : 'autofocus'}>
      <p class="hint">The library to open. A name nobody has used yet starts a new library, with you as its only member.</p>
      ${mine}
      ${email ? `<p class="hint">Last signed in here as ${esc(email)}.</p>` : ''}
      <button type="submit" ${library ? 'autofocus' : ''}>Continue with ${esc(typed[0].label)}</button>
    </form>` : '';

  const claimedForms = claimed.map((prov) => `
    <form method="post" action="${esc(base)}/auth/login">
      <input type="hidden" name="to" value="${esc(to)}">
      <input type="hidden" name="provider" value="${esc(prov.id)}">
      <button type="submit">Continue with ${esc(prov.label)}</button>
      <p class="hint">Opens the library your ${esc(prov.label)} account is a librarian of, without naming it here.</p>
    </form>`).join('');

  return page('Sign in', `
    <h1>📚 Sign in</h1>
    ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
    ${typedForm}
    ${typedForm && claimedForms ? '<p class="hint">or</p>' : ''}
    ${claimedForms}`);
}

// Shown when a token names more than one library. One is opened without
// asking; several is a real question, and here is the only place it can be
// answered, because by now the provider has been and gone.
function choosePage({ base, to, provider, libraries }) {
  return page('Which library?', `
    <h1>Which library?</h1>
    <p>Your ${esc(provider.label)} account is a librarian of several.</p>
    ${libraries.map((name) => `
    <form method="post" action="${esc(base)}/auth/login">
      <input type="hidden" name="to" value="${esc(to)}">
      <input type="hidden" name="provider" value="${esc(provider.id)}">
      <input type="hidden" name="library" value="${esc(name)}">
      <button type="submit">${esc(displayName(name))}</button>
    </form>`).join('')}`);
}

// ---------------------------------------------------------------------------
// Remembering the last sign-in.
// ---------------------------------------------------------------------------

// The remembered sign-in, if this browser has one: { email, library }.
function lastSignIn(req) {
  const v = unsign(parseCookies(req.headers?.cookie)[LAST_COOKIE]);
  return v ? { email: v.email || '', library: v.library || '' } : { email: '', library: '' };
}

/**
 * Mount /auth/login, /auth/callback, /auth/logout and /auth/me on a router.
 *
 * Mounted even when sign-in is switched off, so that /auth/me answers "nobody
 * is signed in and nobody needs to be" rather than 404, which is what lets a
 * client tell the two states apart.
 */
export function mountAuth(router, base = '', doFetch = globalThis.fetch) {
  router.get('/auth/me', (req, res) => {
    if (!authConfigured()) {
      const lib = firstLibrary();
      return res.json({ required: false, email: null, library: { id: lib.id, name: lib.name, display: displayName(lib.name) } });
    }
    const who = signedIn(req);
    if (!who) return res.json({ required: true, email: null, library: null });
    res.json({
      required: true,
      email: who.user.email,
      library: { id: who.library.id, name: who.library.name, display: displayName(who.library.name) },
    });
  });

  // The form. Pre-filled from the last sign-in on this browser, and from
  // ?library= so a link can name one.
  router.get('/auth/login', (req, res) => {
    if (!authConfigured()) return res.redirect(safeReturnPath(req.query.to, base));
    const last = lastSignIn(req);
    const known = last.email ? userByEmail(last.email) : null;
    res.type('html').send(loginPage({
      base,
      to: safeReturnPath(req.query.to, base),
      library: normalizeLibraryName(req.query.library) || last.library,
      email: last.email,
      libraries: known ? librariesOf(known.id) : [],
    }));
  });

  router.post('/auth/login', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    if (!authConfigured()) return res.redirect(safeReturnPath(req.body?.to, base));
    const to = safeReturnPath(req.body?.to, base);

    // An unknown or unconfigured provider is treated as absent rather than as
    // an error: a stale form from before a provider was switched off should ask
    // again, not explain itself. A form from before this field existed names
    // none, and means the typed one, which is what it meant then.
    const provider = providerById(req.body?.provider)
      || configuredProviders().find((p) => p.naming === 'typed')
      || configuredProviders()[0];

    // Only a provider that is told the library needs one here. The other kind
    // reads it from the token, and a name typed for it would be a name the
    // token can contradict -- except when it came from the chooser, which is
    // this app's own page and names a library the token already granted. That
    // one is carried through and checked against the token again on return.
    const library = normalizeLibraryName(req.body?.library);
    if (provider.naming === 'typed' && !library) {
      return res.status(400).type('html').send(loginPage({
        base, to, library: String(req.body?.library ?? '').slice(0, NAME_MAX), email: lastSignIn(req).email,
        error: `A library name is 1 to ${NAME_MAX} characters.`,
      }));
    }

    // PKCE is not required for a client that holds a secret, but it costs one
    // hash and removes a whole class of "somebody else's code" attack.
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const state = randomBytes(16).toString('base64url');

    // The library and the provider ride in the signed flow cookie, not in
    // anything the provider sees. Which provider this is has to survive the
    // round trip: the callback validates the token against one audience and one
    // issuer, and it has to be the pair the flow was started with.
    res.cookie(FLOW_COOKIE, sign({
      state, verifier, to, library, provider: provider.id, exp: Date.now() + FLOW_TTL_MS,
    }), cookieOptions(req, FLOW_TTL_MS));

    const last = lastSignIn(req);
    const url = new URL(provider.authUrl());
    url.search = new URLSearchParams({
      client_id: provider.clientId(),
      redirect_uri: redirectUri(req, base, provider),
      response_type: 'code',
      scope: provider.scope,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      // Ask for an account rather than silently reusing the one the provider
      // happens to be signed in as — a shared family machine has several. The
      // last address used here is offered first. Empty for a provider that
      // holds one account per person, and an empty value is dropped below.
      prompt: provider.prompt,
      ...(last.email ? { login_hint: last.email } : {}),
    }).toString();
    // URLSearchParams keeps an empty value as a bare `prompt=`, which is not
    // the same as not asking: a provider may read it as an unknown mode.
    url.searchParams.delete('prompt');
    if (provider.prompt) url.searchParams.set('prompt', provider.prompt);
    res.redirect(303, url.toString());
  });

  const callback = async (req, res) => {
    if (!authConfigured()) return res.redirect(base || '/');

    const flow = unsign(parseCookies(req.headers.cookie)[FLOW_COOKIE]);
    res.clearCookie(FLOW_COOKIE, { path: '/' });
    if (!flow) return res.status(400).type('text').send('Sign-in took too long — try again.');
    // The state in the URL must match the one in the cookie we set. Mismatched,
    // this is somebody else's login being finished in your browser.
    if (!req.query.state || req.query.state !== flow.state) {
      return res.status(400).type('text').send('Sign-in could not be verified — try again.');
    }
    // Refused or failed at Google's end: back to wherever the person was
    // headed, signed out as they arrived. For a public page — a wishlist,
    // say — that is the page itself, with nothing done on their behalf; a
    // gated one simply asks again.
    if (req.query.error || !req.query.code) return res.redirect(303, safeReturnPath(flow.to, base));

    // The provider the flow was started with, not the route it came back on. A
    // flow naming none is one started before this field existed.
    const provider = providerById(flow.provider)
      || configuredProviders().find((p) => p.naming === 'typed');
    if (!provider) return res.status(400).type('text').send('That sign-in method is no longer available.');

    const typedName = normalizeLibraryName(flow.library);
    if (provider.naming === 'typed' && !typedName) {
      return res.status(400).type('text').send('Sign-in did not say which library — try again.');
    }

    let claims = null;
    try {
      const r = await doFetch(provider.tokenUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: String(req.query.code),
          client_id: provider.clientId(),
          client_secret: provider.clientSecret(),
          redirect_uri: redirectUri(req, base, provider),
          grant_type: 'authorization_code',
          code_verifier: flow.verifier,
        }).toString(),
      });
      if (r.ok) claims = claimsFromIdToken((await r.json()).id_token, provider);
    } catch {
      claims = null;   // network, DNS, TLS: all the same answer to the visitor
    }
    if (!claims) {
      return res.status(502).type('text').send(`Could not complete sign-in with ${provider.label}.`);
    }

    // Which library this sign-in is for, and whether the provider granted it.
    //
    // For a typed provider nothing is granted: the name is whatever was typed,
    // and membership decides, exactly as before. For a claimed one the token
    // names the libraries, and being named IS the grant -- so the name is taken
    // from the token and never from the form, with one exception: the chooser
    // sends a name back, and it is honoured only because it is checked against
    // this same list again here. A name that is not in the token is refused
    // however it arrived.
    let name = typedName;
    let granted = false;
    if (provider.naming === 'claimed') {
      const allowed = librarianLibraries(claims);
      if (!allowed.length) {
        return res.status(403).type('html').send(page('No library', `
          <h1>No library</h1>
          <p>${esc(claims.email)} is not in any <code>&lt;library&gt;:${esc(librarianTeam())}</code> team
            on ${esc(provider.label)}.</p>
          <p class="hint">Ask to be added to that team, or sign in with Google and name the library.</p>
          <a class="btn" href="${esc(base)}/auth/login?to=${encodeURIComponent(safeReturnPath(flow.to, base))}">Back to sign in</a>`));
      }
      if (typedName && allowed.some((n) => n.toLowerCase() === typedName.toLowerCase())) {
        name = typedName;                       // came back from the chooser
      } else if (allowed.length === 1) {
        [name] = allowed;
      } else {
        return res.status(200).type('html').send(choosePage({
          base, to: safeReturnPath(flow.to, base), provider, libraries: allowed,
        }));
      }
      granted = true;
    }

    const user = findOrCreateUser(claims.email);
    let library = libraryByName(name);
    if (!library) {
      // Nobody has this name: it is a new library, and this person founds it.
      // Two people racing for one new name both reach here; the unique index
      // lets one create it, and the other is then an ordinary non-member.
      try {
        library = createLibrary(name, user.id);
        res.on('finish', () => tellOwner(library, user.email, `${publicOrigin(req)}${base}/auth/login`));
      } catch (e) {
        if (!/UNIQUE/i.test(e.message)) throw e;
        library = libraryByName(name);
      }
    }
    // A granted sign-in joins the library it was granted for. This is the one
    // place a membership appears without somebody adding it, and the team is
    // what stands in for that somebody -- recorded with no `added_by`, because
    // no person did it.
    //
    // It is a real membership from here on, which is the honesty note at the
    // top of this file: it outlives the team that created it.
    if (granted && !isMember(library.id, user.id)) {
      addMember(library.id, user.email, null);
    }

    // Named rather than merely refused: the usual cause is signing in with the
    // wrong one of two Google accounts, or mistyping the library, and "not
    // permitted" alone leaves nothing to act on.
    if (!isMember(library.id, user.id)) {
      return res.status(403).type('html').send(page('Not a member', `
        <h1>Not a member</h1>
        <p>${esc(claims.email)} is not a member of ${esc(displayName(library.name))}.</p>
        <p class="hint">The person who created that library can add you from its Users tab. Or sign in with
          another account, or to another library.</p>
        <a class="btn" href="${esc(base)}/auth/login?to=${encodeURIComponent(safeReturnPath(flow.to, base))}">Back to sign in</a>`));
    }

    res.cookie(SESSION_COOKIE, sessionFor(user.email, library.id), cookieOptions(req, sessionIdleMs()));
    res.cookie(LAST_COOKIE, sign({ email: user.email, library: library.name, exp: Date.now() + LAST_TTL_MS }),
      cookieOptions(req, LAST_TTL_MS));
    res.redirect(safeReturnPath(flow.to, base));

  };

  // One handler, one route per provider. Each provider's redirect URI is
  // registered with that provider and nowhere else, so a code can only ever
  // come back on the path its own flow named.
  for (const prov of Object.values(PROVIDERS)) router.get(prov.callbackPath, callback);

  // Signing out ends the session and keeps the remembered sign-in, so the form
  // is ready for the next one.
  const signOut = (req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.redirect(`${base}/auth/login`);
  };
  router.get('/auth/logout', signOut);
  router.post('/auth/logout', signOut);
}

// The user and library a request's session stands for, or null when it stands
// for nothing a member may use: no session, an expired one, an address that is
// not a user, or a library the user is no longer a member of.
//
// A session from before libraries names no library. It stood for the only one
// there was, which became the first library, so it is honoured for that one's
// members: that carries the people signed in at the upgrade across it. The
// first library rather than "the user's only library", because the owner
// belongs to every library and has no only one.
function signedIn(req) {
  const session = sessionFromRequest(req);
  if (!session) return null;
  const user = userByEmail(session.email);
  if (!user) return null;
  const libraryId = session.lib ?? firstLibrary()?.id;
  const library = libraryById(libraryId);
  if (!library || !isMember(library.id, user.id)) return null;
  return { session, user, library };
}

/**
 * The gate. Everything mounted after this needs a member of the session's
 * library, and gets req.user and req.library.
 *
 * With sign-in off there is no user, and the library is the first one.
 *
 * A browser asking for a page is sent to the sign-in form; anything else gets a
 * 401 carrying the login URL, because a fetch() that follows a redirect to
 * Google ends up parsing Google's HTML as JSON and reporting a nonsense error.
 */
export function requireAuth(base = '') {
  return (req, res, next) => {
    if (!authConfigured()) {
      req.user = null;
      req.library = firstLibrary();
      return next();
    }
    if (req.path.startsWith('/auth/')) return next();

    const who = signedIn(req);
    if (who) {
      req.user = who.user;
      req.library = who.library;
      // Using the library is what keeps you signed in. The expiry is carried in
      // the cookie rather than in any server-side store, so pushing it out means
      // handing back a freshly signed one — naming the library, which also
      // upgrades a session from before libraries.
      if (sessionNeedsRefresh(who.session) || who.session.lib == null) {
        res.cookie(SESSION_COOKIE, sessionFor(who.user.email, who.library.id), cookieOptions(req, sessionIdleMs()));
      }
      return next();
    }
    // Only a browser *navigating* is sent to sign in. `req.accepts` is no use
    // here: a fetch() with the default `Accept: */*` matches text/html as
    // happily as a page load does, and an API call that follows a redirect to
    // Google ends up parsing a sign-in page as JSON and reporting nonsense.
    // Asking for text/html by name is the thing only a navigation does — and
    // /api is never a navigation whatever it claims to accept.
    const navigating = req.method === 'GET'
      && !req.path.startsWith('/api/')
      && String(req.headers.accept || '').includes('text/html');
    if (navigating) {
      return res.redirect(`${base}/auth/login?to=${encodeURIComponent(req.originalUrl)}`);
    }
    res.status(401).json({ error: 'Sign in required', login: `${base}/auth/login` });
  };
}
