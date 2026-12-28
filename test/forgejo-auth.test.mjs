// Signing in with a Forgejo account, and which library that opens.
//
// A stub stands in for the forge, the same way auth.test.mjs stubs Google: the
// flow is a redirect and a form POST, and a test suite has no business holding
// real credentials.
//
// The negative cases are the ones that matter. This provider grants library
// membership from a team claim, so a bug here does not break the app -- it
// quietly admits somebody, or admits them to the wrong library, and everything
// keeps working. Each check below is written to fail if its gate were simply
// absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { librarianLibraries } from '../auth.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3237;
const FORGE_PORT = 3238;
const BASE = `http://127.0.0.1:${PORT}`;
const FORGE = `http://127.0.0.1:${FORGE_PORT}`;
const DB_PATH = `/tmp/home-library-forgejo-${process.pid}.db`;
const COVERS_DIR = DB_PATH.replace(/\.db$/, '-covers');

const CLIENT_ID = 'forge-client-id';
const GOOGLE_CLIENT_ID = 'google-client-id.apps.googleusercontent.com';

let server, forge;
// What the stub's token endpoint will claim the signed-in person is. `groups`
// is in the shape Forgejo really sends: the organisation's own name once, plus
// `org:team` in lower case for each team joined.
let nextIdentity = {
  email: 'librarian@example.com',
  groups: ['Bobbalisa', 'Bobbalisa:owners', 'Bobbalisa:librarians'],
};
// Lets one case mint a token for the OTHER provider's audience.
let nextAudience = CLIENT_ID;

function idToken(claims) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.signature-not-checked`;
}

test.before(async () => {
  forge = createServer((req, res) => {
    const url = new URL(req.url, FORGE);
    if (url.pathname === '/auth') {
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', 'test-auth-code');
      back.searchParams.set('state', url.searchParams.get('state'));
      res.statusCode = 302;
      res.setHeader('Location', back.toString());
      return res.end();
    }
    if (url.pathname === '/token') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        id_token: idToken({
          aud: nextAudience,
          iss: FORGE,
          exp: Math.floor(Date.now() / 1000) + 3600,
          ...nextIdentity,
        }),
      }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => forge.listen(FORGE_PORT, '127.0.0.1', r));

  // Both providers configured, because the interesting failures are the ones
  // where a token from one is offered to the other.
  server = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH,
      COVERS_DIR,
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: 'google-client-secret',
      FORGEJO_URL: FORGE,
      FORGEJO_CLIENT_ID: CLIENT_ID,
      FORGEJO_CLIENT_SECRET: 'forge-client-secret',
      FORGEJO_AUTH_URL: `${FORGE}/auth`,
      FORGEJO_TOKEN_URL: `${FORGE}/token`,
      SESSION_SECRET: 'test-session-secret',
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 20000;
  for (;;) {
    try { if ((await fetch(`${BASE}/auth/me`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('server did not become ready');
    await new Promise((r) => setTimeout(r, 200));
  }
});

test.after(async () => {
  if (server) server.kill('SIGKILL');
  if (forge) await new Promise((r) => forge.close(r));
  for (const suffix of ['', '-shm', '-wal']) rmSync(DB_PATH + suffix, { force: true });
  rmSync(COVERS_DIR, { recursive: true, force: true });
});

const cookiesOf = (r) => (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]);

// The whole flow as a browser walks it, carrying cookies by hand. `library` is
// left out on purpose for the ordinary case: not naming one is the point.
async function signIn({ to = '/', library = null, cookie = '' } = {}) {
  const body = new URLSearchParams({ to, provider: 'forgejo' });
  if (library !== null) body.set('library', library);
  const post = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: body.toString(),
  });
  if (post.status !== 303) return { post, callback: null, setCookies: [] };
  const flowCookie = cookiesOf(post).join('; ');
  const atForge = await fetch(post.headers.get('location'), { redirect: 'manual' });
  const callback = await fetch(atForge.headers.get('location'), {
    redirect: 'manual',
    headers: { Cookie: flowCookie },
  });
  return { post, callback, setCookies: callback.headers.getSetCookie?.() ?? [] };
}

test('the team claim is read, and only the team-shaped entries', () => {
  assert.deepEqual(
    librarianLibraries({ groups: ['Bobbalisa', 'Bobbalisa:owners', 'Bobbalisa:librarians'] }),
    ['Bobbalisa'],
  );
  // Bare organisation membership grants nothing: if it did, every member of
  // every organisation would be a librarian of a library named after it.
  assert.deepEqual(librarianLibraries({ groups: ['Bobbalisa'] }), []);
  // A team whose name merely contains the word is not the team.
  assert.deepEqual(librarianLibraries({ groups: ['Bobbalisa:librarians-emeritus'] }), []);
  assert.deepEqual(librarianLibraries({ groups: [] }), []);
  assert.deepEqual(librarianLibraries({}), []);
  // Two spellings of one organisation are one library, not two.
  assert.deepEqual(
    librarianLibraries({ groups: ['Bobbalisa:librarians', 'bobbalisa:librarians'] }),
    ['Bobbalisa'],
  );
});

test('the sign-in form offers the forge without asking for a library', async () => {
  const html = await (await fetch(`${BASE}/auth/login`)).text();
  assert.match(html, /Continue with Forgejo/, 'the forge is offered');
  assert.match(html, /Continue with Google/, 'and so is Google');
  // The required field must not sit in the forge's form, or the browser blocks
  // the submit until somebody fills in a box that changes nothing.
  const forgeForm = html.slice(html.indexOf('value="forgejo"'));
  assert.doesNotMatch(forgeForm.slice(0, forgeForm.indexOf('</form>')), /required/);
});

test('a librarian lands in the library the claim names, never having typed it',
  async () => {
    const { callback, setCookies } = await signIn({ to: '/' });
    assert.equal(callback.status, 302, 'signed in');
    assert.ok(setCookies.some((c) => c.startsWith('hl_session=')), 'a session was issued');

    const me = await (await fetch(`${BASE}/auth/me`, {
      headers: { Cookie: setCookies.map((c) => c.split(';')[0]).join('; ') },
    })).json();
    assert.equal(me.email, 'librarian@example.com');
    assert.equal(me.library.name, 'Bobbalisa', 'the library came from the token');
  });

test('a member of the organisation but not the team is refused, and told why',
  async () => {
    const was = nextIdentity;
    nextIdentity = { email: 'outsider@example.com', groups: ['Bobbalisa', 'Bobbalisa:cmdb-readers'] };
    try {
      const { callback } = await signIn();
      assert.equal(callback.status, 403, 'not a librarian anywhere');
      const html = await callback.text();
      assert.match(html, /not in any/, 'the refusal names the team, not just "no"');
      assert.doesNotMatch(html, /hl_session/);
    } finally { nextIdentity = was; }
  });

test('a token minted for the other provider is refused here', async () => {
  const was = nextAudience;
  nextAudience = GOOGLE_CLIENT_ID;
  try {
    const { callback } = await signIn();
    assert.equal(callback.status, 502, 'the audience is checked against this provider');
  } finally { nextAudience = was; }
});

test('a token from an issuer we did not ask is refused', async () => {
  const was = nextIdentity;
  nextIdentity = { ...nextIdentity, iss: 'https://forge.example.invalid' };
  try {
    const { callback } = await signIn();
    assert.equal(callback.status, 502);
  } finally { nextIdentity = was; }
});

test('several teams ask which library, and only a granted name is accepted',
  async () => {
    const was = nextIdentity;
    nextIdentity = {
      email: 'two@example.com',
      groups: ['Bobbalisa:librarians', 'Annexe:librarians'],
    };
    try {
      const { callback } = await signIn();
      assert.equal(callback.status, 200, 'asked rather than guessed');
      const html = await callback.text();
      assert.match(html, /Which library/);
      assert.match(html, /Bobbalisa/);
      assert.match(html, /Annexe/);

      // The chooser sends a name back in the form. A name the token did not
      // grant must not be honoured just because it arrived the same way.
      const forged = await signIn({ library: 'Someone Elses' });
      assert.equal(forged.callback.status, 200, 'refused and asked again');
      assert.match(await forged.callback.text(), /Which library/);

      const chosen = await signIn({ library: 'Annexe' });
      assert.equal(chosen.callback.status, 302, 'a granted name is honoured');
      const me = await (await fetch(`${BASE}/auth/me`, {
        headers: { Cookie: chosen.setCookies.map((c) => c.split(';')[0]).join('; ') },
      })).json();
      assert.equal(me.library.name, 'Annexe');
    } finally { nextIdentity = was; }
  });

test('a library named by a claim is not reachable by typing it at Google',
  async () => {
    // The team granted `Bobbalisa` to librarian@example.com. Somebody else
    // typing that name at the other provider is still an ordinary non-member.
    const post = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ to: '/', provider: 'google', library: 'Bobbalisa' }).toString(),
    });
    assert.equal(post.status, 303, 'the typed provider still takes a typed name');
    assert.match(post.headers.get('location'), /google-client-id/,
      'and goes to that provider, with its own client id');
  });
