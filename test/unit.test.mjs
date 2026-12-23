// Fast unit tests for the pure helpers in public/app.js. app.js is a classic
// browser script (no exports), so we extract the individual functions by name
// and evaluate them in isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const appJs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../public/app.js'), 'utf8');

function loadFunction(name) {
  const m = appJs.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`));
  assert.ok(m, `could not find function ${name} in public/app.js`);
  return eval(`(${m[0].trim().replace(new RegExp(`^function ${name}`), 'function')})`);
}

test('isValidEan accepts valid EAN-13/EAN-8/UPC-A and rejects bad input', () => {
  const isValidEan = loadFunction('isValidEan');
  assert.equal(isValidEan('9780134685991'), true, 'Effective Java ISBN-13');
  assert.equal(isValidEan('9780747532699'), true, "Harry Potter ISBN-13");
  assert.equal(isValidEan('9780425179673'), true, 'The River King ISBN-13');
  assert.equal(isValidEan('036000291452'), true, 'UPC-A');
  assert.equal(isValidEan('96385074'), true, 'EAN-8');
  assert.equal(isValidEan('9780134685990'), false, 'wrong check digit');
  assert.equal(isValidEan('12345'), false, 'wrong length');
  assert.equal(isValidEan('97801346859ab'), false, 'non-numeric');
});

test('scannerErrorHelp tailors camera guidance to the platform', () => {
  const scannerErrorHelp = loadFunction('scannerErrorHelp');
  const wrapped = { name: 'Error', message: 'Error getting userMedia, error = NotAllowedError: denied' };
  Object.defineProperty(globalThis, 'window', { value: { isSecureContext: true }, configurable: true });
  const setUA = (ua, mtp = 0) =>
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent: ua, maxTouchPoints: mtp }, configurable: true });

  setUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) CriOS/126 Mobile Safari/604.1', 5);
  assert.match(scannerErrorHelp(wrapped), /Safari/, 'iOS Chrome should be told to use Safari');

  setUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Version/17.5 Mobile Safari/604.1', 5);
  assert.match(scannerErrorHelp(wrapped), /Website Settings|Lockdown/, 'iOS Safari gets the permission path');

  setUA('Mozilla/5.0 (X11; Linux x86_64) Chrome/126 Safari/537.36', 0);
  assert.match(scannerErrorHelp(wrapped), /Allow camera permission/);
  assert.doesNotMatch(scannerErrorHelp(wrapped), /Safari/, 'desktop should not mention Safari');

  const notFound = { name: 'Error', message: 'Error getting userMedia, error = NotFoundError: none' };
  assert.match(scannerErrorHelp(notFound), /No usable camera/);
});

// This is somebody else's app too. Nothing about one particular deployment —
// its hostname, its Tailscale domain, its mount path — belongs in code that
// ships to everyone; the insecure-context advice used to name one
// deployment's HTTPS URL, which is no help to anyone running this
// anywhere else.
test('the app hard-codes no deployment-specific host', () => {
  const root = dirname(fileURLToPath(import.meta.url));
  const shipped = ['public/app.js', 'public/corners.js', 'public/autocrop.js', 'public/index.html',
    'public/styles.css', 'server.js', 'db.js', 'lookup.js', 'openlibrary.js', 'epub.js'];
  const forbidden = /\bhomelab\b|dala-hue|\.ts\.net|100\.84\.\d+|10\.0\.0\.\d+/i;
  for (const rel of shipped) {
    const src = readFileSync(join(root, '..', rel), 'utf8');
    const hit = src.split('\n').findIndex((l) => forbidden.test(l));
    assert.equal(hit, -1, `${rel}:${hit + 1} names one specific deployment: ${src.split('\n')[hit]}`);
  }
});

// The insecure-context message has to point at wherever this actually runs.
test('insecure-context advice names the current host, not a fixed one', () => {
  const scannerErrorHelp = loadFunction('scannerErrorHelp');
  Object.defineProperty(globalThis, 'window', { value: { isSecureContext: false }, configurable: true });
  Object.defineProperty(globalThis, 'location', {
    value: { host: 'books.example.org:8080', pathname: '/library/' }, configurable: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: '', maxTouchPoints: 0 }, configurable: true });
  const msg = scannerErrorHelp({ name: 'NotAllowedError', message: 'denied' });
  assert.match(msg, /https:\/\/books\.example\.org:8080\/library\//, 'points at this deployment');
  assert.match(msg, /type the ISBN in manually/, 'and offers a way through regardless');
});

// The version bump and its CHANGELOG entry have drifted apart before: a release
// shipped with no note because a scripted edit silently failed to match. So the
// invariant is checked here, where nothing can bypass it — the current version
// must have a section in the changelog.
test('the current version has a CHANGELOG entry', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const heading = new RegExp(`^##\\s*\\[${version.replace(/\./g, '\\.')}\\]`, 'm');
  assert.match(changelog, heading, `CHANGELOG.md has no "## [${version}]" section — add one before releasing`);
});

// Cover files are named after the copy they belong to, and ids restart at 1 in
// every fresh database — so two test servers sharing a covers directory write to
// the same paths. They did: covers default to a directory beside the database,
// every test database lives in /tmp, and `node --test` runs files in parallel, so
// one file's book 1 overwrote another's and CI failed on whichever lost the race.
// The isolation is per-file and easy to leave out of the next test that spawns a
// server, so it is checked here rather than left to memory.
test('every test that starts a server gives it its own covers directory', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.test.mjs'))) {
    const src = readFileSync(join(dir, name), 'utf8');
    // Each spawn's own env block, from the call to the `stdio` that closes it.
    for (const m of src.matchAll(/spawn\('node', \['server\.js'\][\s\S]*?stdio:/g)) {
      const line = src.slice(0, m.index).split('\n').length;
      assert.match(
        m[0],
        /COVERS_DIR/,
        `${name}:${line} starts a server without COVERS_DIR — it would share /tmp/covers with the other test files`,
      );
    }
  }
});

test('isOverdue treats only strictly earlier dates as late', () => {
  const isOverdue = loadFunction('isOverdue');
  // A book due today is not overdue: you still have the day to return it.
  assert.equal(isOverdue('2026-07-28', '2026-07-28'), false, 'due today');
  assert.equal(isOverdue('2026-07-27', '2026-07-28'), true, 'due yesterday');
  assert.equal(isOverdue('2026-07-29', '2026-07-28'), false, 'due tomorrow');
  // Year and month boundaries, where a naive comparison tends to go wrong.
  assert.equal(isOverdue('2025-12-31', '2026-01-01'), true, 'across a year');
  assert.equal(isOverdue('2026-01-01', '2025-12-31'), false, 'not yet, across a year');
  assert.equal(isOverdue('2026-08-01', '2026-07-31'), false, 'not yet, across a month');
});

test('isOverdue treats a missing due date as not overdue', () => {
  const isOverdue = loadFunction('isOverdue');
  // A borrowed book with no recorded date is undated, not late. Flagging it would
  // cry wolf on every such book.
  for (const empty of [null, undefined, '']) {
    assert.equal(isOverdue(empty, '2026-07-28'), false, `empty due date: ${String(empty)}`);
  }
});

test('isOverdue tolerates a datetime, not just a bare date', () => {
  const isOverdue = loadFunction('isOverdue');
  // Nothing writes a time today, but the column is free text and a future import
  // could. Comparing the first ten characters keeps that from silently misreading.
  assert.equal(isOverdue('2026-07-27T09:00:00Z', '2026-07-28'), true);
  assert.equal(isOverdue('2026-07-29T09:00:00Z', '2026-07-28'), false);
});
