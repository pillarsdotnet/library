import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import db from './db.js';
import { canonicalIsbn, canonicalLccn } from './isbn.js';
import { parseDataUrl, writeCover, coverPath, removeCover, mimeForFile } from './covers.js';
import { lookupIsbn, RateLimitError } from './lookup.js';
import { mailConfig } from './mail.js';
import { authConfigured, mountAuth, requireAuth, sessionSecretIsEphemeral, sessionIdleDays } from './auth.js';
import {
  displayName, members, addMember, editMember, removeMember, librariesOf, founderId, OWNER_ID,
  managedLibraries, libraryById,
  olCredentials, olStatus, setOlCredentials, clearOlCredentials,
  libraryKeys, libraryKeyStatus, setLibraryKeys,
} from './accounts.js';
import { parseEpub } from './epub.js';
import { mountWishlist, wishlistPath, todayLocalIso } from './wishlist.js';
import { mountLegal } from './legal.js';
import {
  fetchEdition, proposalsFor, login, sendField, sendCover,
  envCredentials, FIELD_LABELS, FIELD_COMMENTS, ADOPT_COVER,
  importAllowed, importPayload, sendImport,
} from './openlibrary.js';
import { listenTarget, describeTarget, listen } from './listen.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
// A systemd-passed socket, a Unix socket at SOCKET_PATH, or PORT; see listen.js.
const LISTEN = listenTarget();
// Sub-path the whole app is served under, e.g. "/library". Empty = root.
const BASE = (process.env.BASE_PATH || '').replace(/\/+$/, '');

app.use(express.json({ limit: '6mb' })); // headroom for uploaded (data-URL) covers

// Behind nginx on both deployments, so the client's scheme comes from
// X-Forwarded-Proto rather than from the socket — which is what decides whether
// the session cookie may be marked Secure. Off by default: trusting that header
// when nothing sets it lets a visitor claim their own connection is encrypted.
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : process.env.TRUST_PROXY);

// Everything (UI + API) hangs off this router so it can be mounted under BASE.
const router = express.Router();

// Sign-in first, then the gate, then the app. Both are no-ops unless Google
// credentials are configured, so an unconfigured install behaves exactly as it
// did before this existed — see auth.js for why that is the default.
mountAuth(router, BASE);

// Liveness, deliberately in front of the gate.
//
// The failover script claims the VIP only once the app answers, and the deploy
// script reports success on the same signal. Both used to ask for `/`, which
// stopped being a 200 the moment sign-in was switched on — so a healthy node
// looked dead, the VIP went unassigned and its tailnet route was withdrawn.
// The app was serving perfectly throughout; nothing could reach it.
//
// A probe is not a visitor. It carries no identity, it cannot be sent through
// an OAuth redirect, and refusing it tells you nothing about the app. It does
// touch the database, because an app that cannot read the library is not one
// to hand the VIP to — express answering on its own proves only that node is
// running.
router.get('/healthz', (_req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.type('text').send('ok');
  } catch (e) {
    res.status(503).type('text').send(`database unavailable: ${e.message}`);
  }
});

// The web app manifest and the icons it names, also in front of the gate.
//
// A browser fetches the manifest without the session cookie — `<link
// rel="manifest">` is a no-credentials request by default — so behind the gate
// it was always a 401, even for someone signed in, and "Add to Home screen"
// had nothing to install. Android then mints the home-screen app on Google's
// servers, which fetch the icons with no cookie either, so fixing only the
// `<link>` with `crossorigin="use-credentials"` would not be enough. None of
// these files says anything about the library. The list is read from the
// manifest itself, so an icon added there is never silently left behind the gate.
const manifest = JSON.parse(readFileSync(join(__dirname, 'public/manifest.webmanifest'), 'utf8'));
const UNGATED_FILES = new Set(['/manifest.webmanifest', ...manifest.icons.map((i) => `/${i.src}`)]);
const ungatedStatic = express.static(join(__dirname, 'public'), { index: false });
router.use((req, res, next) => (UNGATED_FILES.has(req.path) ? ungatedStatic(req, res, next) : next()));

// Wishlist pages, also in front of the gate: the shareable URL exists for
// people with no account here. See wishlist.js for what it will and won't show.
mountWishlist(router, BASE);

// Privacy policy and terms, also in front of the gate: Google will not publish
// an OAuth consent screen whose policy links need a sign-in to read.
mountLegal(router, BASE);

router.use(requireAuth(BASE));

// Serve index.html with the right <base> href injected for the mount point,
// so every relative asset/API URL resolves under BASE regardless of the host.
// Assets carry ?v=<app version>, so a release is a new URL and a phone cannot
// go on running last week's stylesheet. Browsers revalidate index.html but will
// happily serve a cached styles.css without asking, which is how a deployed fix
// can be invisible on the one device that mattered — and indistinguishable from
// the fix not working. See "Changing CSS or JS" in the README: the version has
// to move whenever these files do.
const VERSION = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version;
const indexHtml = readFileSync(join(__dirname, 'public/index.html'), 'utf8');
// __V__ is the cache-busting query value and is URI-encoded; __VERSION__ is the
// same version for display, left raw so a build-metadata suffix (1.2.3+build)
// reads as itself rather than as %2Bbuild. The two placeholders cannot collide:
// "__VERSION__" does not contain "__V__".
// __LIBRARY__ is the signed-in library's name ("Bobbalisa Library"), escaped:
// it is whatever somebody typed at sign-in.
const escHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
router.get('/', (req, res) => res.type('html')
  .send(indexHtml.replace('__BASE__', BASE)
    .replaceAll('__LIBRARY__', escHtml(displayName(req.library.name)))
    .replaceAll('__V__', encodeURIComponent(VERSION))
    .replaceAll('__VERSION__', VERSION)));

router.use(express.static(join(__dirname, 'public'), { index: false }));
// Serve the scanning libraries shipped via npm so the app works fully offline.
router.use('/vendor/html5-qrcode', express.static(join(__dirname, 'node_modules/html5-qrcode')));
router.use('/vendor/quagga', express.static(join(__dirname, 'node_modules/@ericblade/quagga2/dist')));
router.use('/vendor/cropper', express.static(join(__dirname, 'node_modules/cropperjs/dist')));
// The spine font. Bundled and pinned so the visual shelf view measures and
// draws the SAME glyphs on every device — system-ui differs between a phone
// and a laptop, and with it every fitted size, wrap and truncation.
router.use('/vendor/fonts/roboto-condensed', express.static(join(__dirname, 'node_modules/@fontsource/roboto-condensed/files')));

const DEFAULT_THICKNESS_MM = 30; // fallback when estimating remaining shelf capacity
const DEFAULT_PAGE = 20;         // books per page unless the client asks otherwise

// Every column of the `books` view EXCEPT the two inline images, plus the small
// stand-ins for them. Reading the base64 back out only to replace it with a URL
// was the most expensive thing the list endpoint did — 1.89 ms/page against
// 0.79 ms without, on 20 rows — and none of those bytes ever reached a client.
const BOOK_SELECT = `b.id, b.edition_id, b.isbn, b.isbn13, b.ol_work_id, b.title, b.authors,
  b.publisher, b.published_date, b.page_count, b.format, b.height_mm, b.width_mm,
  b.thickness_mm, b.source, b.jacket, b.shelf_id, b.loaned_to,
  COALESCE(us.status, 'tbr') AS status, us.purchased_by, us.purchase_date,
  b.is_library_book, b.library_name, b.due_date, b.notes, b.spine_font, b.spine_split,
  b.created_at, b.updated_at,
  b.cover_file, b.cover_token, b.cover_source_file, b.cover_source_token, b.edition_cover_url`;

// Status is the REQUESTER's, not the copy's: one member's "read" is another's
// "to be read", so every book query joins the asker's own user_statuses rows
// (see db.js). No row means untouched, which reads as 'tbr' above. @me is the
// signed-in user, or 0 for the anonymous user of a server running without
// sign-in.
const STATUS_JOIN = 'LEFT JOIN user_statuses us ON us.copy_id = b.id AND us.user_id = @me';
const userId = (req) => req.user?.id ?? 0;

// Writing a status writes the sender's own row. The wishlist purchase fields
// live and die with the status: any change clears them — off the list means no
// longer wanted, and back on it is a fresh wish, buyable again — while an edit
// that keeps the status keeps the purchase the row may still be hiding.
const setUserStatus = db.prepare(`
  INSERT INTO user_statuses (user_id, copy_id, status) VALUES (@me, @copy, @status)
  ON CONFLICT (user_id, copy_id) DO UPDATE SET
    purchased_by  = CASE WHEN user_statuses.status = excluded.status THEN user_statuses.purchased_by END,
    purchase_date = CASE WHEN user_statuses.status = excluded.status THEN user_statuses.purchase_date END,
    status = excluded.status`);

// Turn the stored tokens back into the cover URLs the API has always returned.
// A copy's own photograph is served from its own endpoint, carrying a token
// derived from the image: without it the URL never changes, so a browser holding
// a cached copy goes on showing the old photo after a new one is saved — which
// looks exactly like the save having failed. A copy with no photograph of its own
// falls back to the edition's stock artwork, which is already a URL.
const coverRef = (b) => {
  if (!b) return b;
  b.cover_url = b.cover_token
    ? `api/books/${b.id}/cover?v=${b.cover_token}`
    : (b.edition_cover_url || null);
  // The kept-back original is big and wanted only when re-cropping, so it
  // travels as a reference and never as bytes in a listing.
  b.cover_source = b.cover_source_token
    ? `api/books/${b.id}/cover-source?v=${b.cover_source_token}`
    : null;
  delete b.cover_file;
  delete b.cover_token;
  delete b.cover_source_file;
  delete b.cover_source_token;
  delete b.edition_cover_url;
  return b;
};
// A client echoing either reference back on save must not overwrite the image.
const isCoverRef = (v) => typeof v === 'string' && /(^|\/)api\/books\/\d+\/cover(-source)?(\?.*)?$/.test(v);

// A wishlist purchase is a surprise: who bought a book, and when, is withheld
// from the wisher until the purchase date has passed — withheld here,
// server-side, so the secret never even reaches their browser. Every book in a
// response carries the requester's OWN status row (STATUS_JOIN), so any
// purchase present is always against the requester's own wish; visitors see
// purchases on the wishlist page instead, which is what stops a second copy
// being bought. Applied to every response that carries books.
function hidePurchases(books) {
  const today = todayLocalIso();
  for (const b of books) {
    if (b?.purchase_date && b.purchase_date >= today) {
      b.purchased_by = null;
      b.purchase_date = null;
    }
  }
  return books;
}
const round1 = (n) => Math.round(n * 10) / 10;

// ---------------------------------------------------------------------------
// Writable columns. Anything else in a request body is ignored.
// ---------------------------------------------------------------------------
// Split along the edition/copy line — see the schema notes in db.js. Everything
// the ISBN settles (including format and dimensions: a hardback and a paperback
// carry different ISBNs) belongs to the edition and is therefore shared by every
// copy. Only these four groups differ between two copies of one book: whether
// the dust jacket survived, where it sits, who it is lent to, and its notes.
// Reading status is in neither list: it is the SENDER's, not the copy's.
const EDITION_COLS = [
  'title', 'authors', 'publisher', 'published_date', 'page_count',
  'format', 'height_mm', 'width_mm', 'thickness_mm', 'source',
];
const COPY_COLS = [
  'jacket',
  'shelf_id',
  'loaned_to',
  'is_library_book', 'due_date',
  'notes',
];
// Accepted from clients; `isbn` and the cover fields are routed by hand because
// each needs a decision rather than a column copy, and `status` because it is
// the sender's own (user_statuses), not a copy column at all.
const BOOK_COLS = [...EDITION_COLS, ...COPY_COLS, 'status', 'isbn', 'cover_url', 'cover_source', 'library_name'];
const SHELF_COLS = ['room', 'bookcase', 'label', 'cell', 'height_mm', 'width_mm', 'depth_mm', 'notes'];
const NUMERIC = new Set(['page_count', 'height_mm', 'width_mm', 'thickness_mm', 'depth_mm', 'shelf_id']);
// Dimensions are whole millimetres; round whatever a client sends.
const MM_COLS = new Set(['height_mm', 'width_mm', 'thickness_mm', 'depth_mm']);

function pick(body, cols) {
  const out = {};
  for (const key of cols) {
    if (body[key] === undefined) continue;
    let v = body[key];
    if (key === 'is_library_book') v = v ? 1 : 0;
    else if (NUMERIC.has(key)) {
      v = (v === '' || v === null) ? null : Number(v);
      if (v !== null && MM_COLS.has(key)) v = Math.round(v);
    }
    out[key] = v;
  }
  return out;
}

function insert(table, data) {
  const cols = Object.keys(data);
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => '@' + c).join(', ')})`;
  return db.prepare(sql).run(data).lastInsertRowid;
}

// Every table written through these helpers belongs to a library, and an update
// names that library as well as the row, so an id from another library changes
// nothing even if a caller forgot to check it first.
function update(table, id, data, lib) {
  const cols = Object.keys(data);
  if (!cols.length) return;
  const setClause = cols.map((c) => `${c} = @${c}`).join(', ');
  db.prepare(`UPDATE ${table} SET ${setClause}, updated_at = datetime('now') WHERE id = @id AND library_id = @lib`)
    .run({ ...data, id, lib });
}

// A shelf id from a request body is only usable if it is this library's. The
// database would refuse the other kind (copies_same_library_*), but a 400 that
// says why beats a 500 that says trigger.
const shelfInLibrary = (shelfId, lib) =>
  shelfId == null || !!db.prepare('SELECT 1 FROM shelves WHERE id = ? AND library_id = ?').get(shelfId, lib);
const badShelf = (res) => res.status(400).json({ error: 'shelf not found' });

// A shelf's cell: its position in the bookcase grid, column letter(s) + row
// number, "A1" the top left. Normalised to uppercase; blank clears it; unique
// within a bookcase because it names one physical opening. Mutates `data` in
// place and answers the request itself when the cell cannot be accepted.
const CELL_RE = /^[A-Z]{1,2}[1-9]\d{0,2}$/;
function cellAccepted(data, lib, res, current = null) {
  let cell;
  if (data.cell !== undefined) {
    cell = String(data.cell ?? '').trim().toUpperCase();
    if (!cell) { data.cell = null; return true; }
    if (!CELL_RE.test(cell)) {
      res.status(400).json({ error: 'cell must be a column letter plus a row number, like A1' });
      return false;
    }
    data.cell = cell;
  } else {
    // No cell in the request — but a shelf moving to another bookcase takes
    // its existing cell along, and it must not land on an occupied one.
    cell = current?.cell;
    if (!cell || (data.room === undefined && data.bookcase === undefined)) return true;
  }
  // The bookcase the shelf will be in once this write lands: fields from the
  // request where given, the existing row's where not.
  const room = data.room !== undefined ? data.room : current?.room;
  const bookcase = data.bookcase !== undefined ? data.bookcase : current?.bookcase;
  const clash = db.prepare(`SELECT 1 FROM shelves WHERE library_id = @lib
    AND COALESCE(room, '') = COALESCE(@room, '') AND COALESCE(bookcase, '') = COALESCE(@bookcase, '')
    AND cell = @cell AND (@self IS NULL OR id <> @self)`)
    .get({ lib, room: room ?? null, bookcase: bookcase ?? null, cell, self: current?.id ?? null });
  if (clash) {
    res.status(400).json({ error: `cell ${cell} is already used in that bookcase` });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Books CRUD
//
// A "book" in the API is a COPY joined to its EDITION (the `books` view). The
// view is read-only, so every write below names editions and copies directly:
// SQLite reports lastInsertRowid 0 and changes 0 for writes through a view, and
// both are load-bearing here.
// ---------------------------------------------------------------------------

// Route an incoming body to the two tables that own its fields.
function splitBookData(data) {
  const edition = {};
  const copy = {};
  for (const k of EDITION_COLS) if (data[k] !== undefined) edition[k] = data[k];
  for (const k of COPY_COLS) if (data[k] !== undefined) copy[k] = data[k];
  // Renamed on the way in: `library_name` (which public library it came from)
  // would sit confusingly beside the tenant `library_id` that multi-library adds.
  if (data.library_name !== undefined) copy.borrowed_from = data.library_name;
  // A photograph is a fact about the copy that was photographed; a fetched URL is
  // the edition's artwork, shared by every copy. Images are not returned as
  // columns: they become files, and the file cannot be named until the copy has
  // an id, so they are handed back separately for applyImages() to write.
  const images = {};
  if (data.cover_url !== undefined) {
    const parsed = parseDataUrl(data.cover_url);
    if (parsed) images.cover = parsed;
    else edition.cover_url = data.cover_url;
  }
  if (data.cover_source !== undefined) {
    const parsed = parseDataUrl(data.cover_source);
    if (parsed) images.source = parsed;
    else images.clearSource = true;   // '' or null means "drop the kept-back original"
  }
  return { edition, copy, images };
}

// Find the edition an ISBN names, or create it.
//
// Only a verifiable ISBN merges copies onto a shared edition, and only when they
// also agree on format. One that fails its check digit gets an edition to
// itself: merging on a value we cannot check would fuse two unrelated books and
// overwrite one book's metadata with the other's. The raw text is kept for
// display either way.
//
// Format is part of the key because e-books have ASINs, not ISBNs, and importers
// staple the print ISBN onto the e-book record. On the ISBN alone a Kindle file
// and a hardback merge, and one of them loses its format and gains the other's
// physical dimensions.
function resolveEdition(editionData, isbnRaw, lib) {
  const canon = canonicalIsbn(isbnRaw);
  if (canon) {
    // Mirrors the column default, so a client that omits format still matches
    // the paperback it means.
    const format = editionData.format ?? 'paperback';
    const found = db.prepare('SELECT * FROM editions WHERE library_id = ? AND isbn13 = ? AND format = ?').get(lib, canon, format);
    if (found) {
      // Contribute only what the shared record is still missing. This edition
      // may already back somebody else's copy, so filling a blank is welcome
      // but overwriting a value is not ours to do.
      const fill = {};
      for (const [k, v] of Object.entries(editionData)) {
        if ((found[k] === null || found[k] === '') && v !== null && v !== undefined && v !== '') fill[k] = v;
      }
      if (Object.keys(fill).length) update('editions', found.id, fill, lib);
      return found.id;
    }
  }
  return insert('editions', {
    ...editionData,
    library_id: lib,
    format: editionData.format ?? 'paperback',   // explicit, so it matches next time
    isbn13: canon,
    isbn_text: isbnRaw ?? null,
  });
}

// Cover files are named by their content (see covers.js), so the same photo on
// two copies — an ebook reusing the printed cover, say — is one file with two
// rows pointing at it. Deleting is therefore a shared decision: a file goes
// only when no row references it any more, checked AFTER the referencing row
// has been repointed or removed.
const coverInUse = db.prepare('SELECT 1 FROM copies WHERE cover_file = ? OR cover_source_file = ? LIMIT 1');
const dropCover = (file) => { if (file && !coverInUse.get(file, file)) removeCover(file); };

// Write a copy's images to disk and point its row at them.
//
// The file is written before the row is updated, so the worst an interruption can
// leave behind is an unreferenced image — which costs disk. The other order would
// leave a row naming a file that does not exist, which costs the picture.
function applyImages(copyId, images, lib) {
  if (!images.cover && !images.source && !images.clearSource) return;
  const cur = db.prepare('SELECT cover_file, cover_source_file FROM copies WHERE id = ? AND library_id = ?').get(copyId, lib);
  if (!cur) return;
  const set = {};
  if (images.cover) {
    const w = writeCover(images.cover.buf, images.cover.mime);
    if (w) { set.cover_file = w.file; set.cover_token = w.token; }
  }
  if (images.source) {
    const w = writeCover(images.source.buf, images.source.mime);
    if (w) { set.cover_source_file = w.file; set.cover_source_token = w.token; }
  } else if (images.clearSource && cur?.cover_source_file) {
    set.cover_source_file = null;
    set.cover_source_token = null;
  }
  if (Object.keys(set).length) update('copies', copyId, set, lib);
  // Only now may a replaced image go, and only if this was its last reference.
  if ('cover_file' in set && cur.cover_file !== set.cover_file) dropCover(cur.cover_file);
  if ('cover_source_file' in set && cur.cover_source_file !== set.cover_source_file) dropCover(cur.cover_source_file);
}

// Replace an edition's genres with the given list of genre ids (ignores unknown
// ids). Genres belong to the edition, so this affects every copy of the book —
// which is the point: two copies of one ISBN are one book, tagged once.
function setBookGenres(editionId, genreIds, lib) {
  if (!Array.isArray(genreIds)) return;
  db.prepare('DELETE FROM book_genres WHERE edition_id = ?').run(editionId);
  const link = db.prepare('INSERT OR IGNORE INTO book_genres (edition_id, genre_id) VALUES (?, ?)');
  // Another library's genre id is an unknown id here, and ignored like one.
  const known = db.prepare('SELECT id FROM genres WHERE id = ? AND library_id = ?');
  for (const gid of genreIds) {
    const n = Number(gid);
    if (n && known.get(n, lib)) link.run(editionId, n);
  }
}

// Attach each row's genres (id + name + parent_id) and series position. Both are
// edition-level, so they are looked up by edition_id and land on every copy.
function attachGenres(books) {
  if (!books.length) return books;
  // Scoped to the editions on this page. These two queries had no WHERE clause,
  // so every request read the whole of book_genres and series_books to decorate
  // twenty rows — a cost that grew with the size of the library rather than with
  // the size of the page, and so got quietly worse forever.
  const ids = [...new Set(books.map((b) => b.edition_id))];
  const ph = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT bg.edition_id, g.id, g.name, g.parent_id
    FROM book_genres bg JOIN genres g ON g.id = bg.genre_id
    WHERE bg.edition_id IN (${ph})
    ORDER BY g.name COLLATE NOCASE`).all(ids);
  const byEdition = new Map();
  for (const r of rows) {
    if (!byEdition.has(r.edition_id)) byEdition.set(r.edition_id, []);
    byEdition.get(r.edition_id).push({ id: r.id, name: r.name, parent_id: r.parent_id });
  }
  // An edition may hold several positions (an omnibus), so collect them per edition.
  const seriesRows = db.prepare(`
    SELECT sb.edition, sb.series AS series_id, sb."order" AS "order", s.title
    FROM series_books sb JOIN series s ON s.id = sb.series
    WHERE sb.edition IN (${ph})
    ORDER BY sb."order"`).all(ids);
  const seriesByEdition = new Map();
  for (const r of seriesRows) {
    if (!seriesByEdition.has(r.edition)) seriesByEdition.set(r.edition, { series_id: r.series_id, title: r.title, orders: [] });
    seriesByEdition.get(r.edition).orders.push(r.order);
  }
  for (const v of seriesByEdition.values()) v.order = v.orders[0];   // earliest position
  for (const b of books) {
    b.genres = byEdition.get(b.edition_id) || [];
    b.genre_ids = b.genres.map((g) => g.id);
    b.series = seriesByEdition.get(b.edition_id) || null;
  }
  return books;
}

router.get('/api/books', (req, res) => {
  const { q, status, room, bookcase, genre_id, series_id, format, shelf_id, library } = req.query;

  // A `seed` asks for a random sampling in place of the librarian's filing —
  // one seed is one complete shuffle of the library, so limit/offset paging
  // walks it exactly once (ORDER BY RANDOM() cannot: it has no seed). Zero is
  // the explicit refusal: `seed=0` says "filed order, the whole catalogue",
  // which is what the shelf visual and anything else that files needs.
  const seedNum = Number(req.query.seed);
  const seedValid = req.query.seed !== undefined && req.query.seed !== '' && Number.isSafeInteger(seedNum);
  const seed = seedValid ? seedNum : 0;

  // An unfiltered browse with no usable seed gets one MINTED, by redirect: the
  // server draws a seed and points the client at the same URL carrying it, so
  // the address the client ends up on names the exact deal it is looking at —
  // paging continues it, reloading it repeats it. The redirect, not a silent
  // default, because a seed invented quietly server-side would deal every page
  // of "Load more" from a different shuffle. With any filter present there is
  // a real question being asked and the filed order answers it, so a missing
  // or junk seed is simply ignored there, never bounced.
  if (!seedValid && !(q || status || room || bookcase || genre_id || series_id || format || shelf_id || library)) {
    const to = new URL(req.originalUrl, 'resolve://');
    to.searchParams.set('seed', String(1 + Math.floor(Math.random() * 0x7ffffffe)));
    return res.redirect(to.pathname + to.search);
  }

  const where = ['b.library_id = @lib'];
  const params = { lib: req.library.id };

  if (q) {
    where.push('(b.title LIKE @q OR b.authors LIKE @q OR b.isbn LIKE @q)');
    params.q = `%${q}%`;
  }
  if (format) { where.push('b.format = @format'); params.format = format; }
  // Against YOUR status, like everything else about status: filtering to
  // `wishlist` shows the books on your wishlist — the same set your shareable
  // URL shows visitors — and `read` the ones you, not anybody else, have read.
  if (status) { where.push("COALESCE(us.status, 'tbr') = @status"); params.status = status; }
  if (genre_id === 'none') {
    where.push('NOT EXISTS (SELECT 1 FROM book_genres bg WHERE bg.edition_id = b.edition_id)');
  } else if (genre_id) {
    where.push('EXISTS (SELECT 1 FROM book_genres bg WHERE bg.edition_id = b.edition_id AND bg.genre_id = @genre_id)');
    params.genre_id = Number(genre_id);
  }
  if (series_id === 'none') {
    where.push('NOT EXISTS (SELECT 1 FROM series_books sb WHERE sb.edition = b.edition_id)');
  } else if (series_id) {
    where.push('EXISTS (SELECT 1 FROM series_books sb WHERE sb.edition = b.edition_id AND sb.series = @series_id)');
    params.series_id = Number(series_id);
  }
  if (room) { where.push('s.room = @room'); params.room = room; }
  if (bookcase) { where.push('s.bookcase = @bookcase'); params.bookcase = bookcase; }
  if (shelf_id === 'none') where.push('b.shelf_id IS NULL');
  else if (shelf_id) { where.push('b.shelf_id = @shelf_id'); params.shelf_id = shelf_id; }

  // Library-borrowed books, optionally only those already overdue. A borrowed book
  // with no due date still counts as borrowed — it is undated, not un-borrowed, and
  // excluding it would quietly hide the thing this filter exists to surface.
  if (library === 'overdue') {
    // date('now','localtime'), not UTC: "overdue" is a question about the calendar on
    // the wall, and a book due today should not turn red at 8pm because it is already
    // tomorrow in UTC. SQLite reads the process timezone, so the container MUST be
    // given TZ — without it this silently means UTC. The startup log states the
    // timezone in use so a missing TZ is visible rather than quietly wrong.
    where.push("b.is_library_book = 1 AND b.due_date IS NOT NULL AND b.due_date < date('now','localtime')");
  } else if (library) {
    where.push('b.is_library_book = 1');
  }

  const whereSql = 'WHERE ' + where.join(' AND ');
  const from = `FROM books b ${STATUS_JOIN} LEFT JOIN shelves s ON s.id = b.shelf_id ${whereSql}`;
  params.me = userId(req);
  const total = db.prepare(`SELECT COUNT(*) AS n ${from}`).get(params).n;

  // Paginated by default so the list stays small; limit=0 returns everything.
  const limit = req.query.limit === undefined ? DEFAULT_PAGE : Math.max(0, Number(req.query.limit) || 0);
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const page = limit > 0 ? ` LIMIT ${limit} OFFSET ${offset}` : '';

  // Filtering to one series reads far better in reading order than alphabetically:
  // by lowest position, then highest (so "book 1" precedes "books 1-5", which
  // precedes "books 1-15"), then by where the copy lives, shelved copies first.
  // Asking for library books is asking about deadlines, so soonest-due first is the
  // only order that answers it — the same reasoning as the series case that follows.
  // Undated borrowings sort LAST: SQLite orders NULL before any value, which would
  // otherwise bury the genuinely urgent books beneath ones with no deadline at all.
  //
  // Every other listing — a shelf, a search, the whole library — files the way
  // a librarian shelves: primary author's surname then given name, then the
  // series title where there is one (a standalone book files under its own
  // title, so it interleaves with its author's series), then position in the
  // series (unnumbered entries after the numbered ones), then title with the
  // leading article skipped, then binding — ebook, hardback, paperback,
  // stapled, the rest. The series subqueries pick one series per edition (alphabetically
  // first) so a book in two series files in one place, not two.
  const orderBy = library
    ? 'b.due_date IS NULL, b.due_date, sort_title(b.title)'
    : (series_id && series_id !== 'none')
    ? `(SELECT MIN(sb."order") FROM series_books sb WHERE sb.edition = b.edition_id AND sb.series = @series_id),
       (SELECT MAX(sb."order") FROM series_books sb WHERE sb.edition = b.edition_id AND sb.series = @series_id),
       s.room IS NULL, s.room COLLATE NOCASE, s.bookcase COLLATE NOCASE, s.label COLLATE NOCASE,
       sort_title(b.title)`
    : seed
    // Interpolated, not bound: the count query shares `params`, and a named
    // parameter it does not use would fail the bind. Validated integer above.
    ? `shuffle_key(b.id, ${seed})`
    : `sort_author(b.authors),
       COALESCE((SELECT sort_title(sr.title) FROM series_books sb JOIN series sr ON sr.id = sb.series
                 WHERE sb.edition = b.edition_id ORDER BY 1 LIMIT 1), sort_title(b.title)),
       COALESCE((SELECT MIN(sb."order") FROM series_books sb WHERE sb.edition = b.edition_id), 9e99),
       sort_title(b.title),
       CASE b.format WHEN 'ebook' THEN 0 WHEN 'hardback' THEN 1 WHEN 'paperback' THEN 2 WHEN 'stapled' THEN 3 ELSE 4 END`;
  const sql = `SELECT ${BOOK_SELECT}, s.room, s.bookcase, s.label AS shelf_label ${from}
    ORDER BY ${orderBy}${page}`;
  res.set('X-Total-Count', String(total));
  res.json(hidePurchases(attachGenres(db.prepare(sql).all(params)).map(coverRef)));
});

// Inline (data:) covers are served from their own endpoint instead of being
// embedded in every list response — they dominated the payload otherwise.
// A versioned URL names one particular image, so it can be cached hard: a new
// photo arrives under a new token and therefore a new URL. Bare URLs must stay
// short-lived, or a saved cover would appear not to have changed.
function sendCoverFile(res, file, versioned) {
  const path = coverPath(file);
  // The row names a file that is not there. That is a real inconsistency — a
  // restore that brought the database without the covers beside it — and a 404
  // is the honest answer rather than a broken image with a 200 on it.
  if (!path) return res.status(404).json({ error: 'Not found' });
  res.set('Content-Type', mimeForFile(file));
  res.set('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'no-cache');
  return res.sendFile(path);
}

router.get('/api/books/:id/cover', (req, res) => {
  const row = db.prepare('SELECT cover_file, edition_cover_url FROM books WHERE id = ? AND library_id = ?')
    .get(req.params.id, req.library.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  // No photograph of this copy: the edition's stock artwork is somewhere else
  // entirely, so say where instead of pretending to hold it.
  if (!row.cover_file) {
    if (row.edition_cover_url) return res.redirect(302, row.edition_cover_url);
    return res.status(404).json({ error: 'Not found' });
  }
  return sendCoverFile(res, row.cover_file, !!req.query.v);
});

// The photo a cover was cropped from, for re-cropping it later.
router.get('/api/books/:id/cover-source', (req, res) => {
  const row = db.prepare('SELECT cover_source_file FROM books WHERE id = ? AND library_id = ?').get(req.params.id, req.library.id);
  if (!row || !row.cover_source_file) return res.status(404).json({ error: 'Not found' });
  return sendCoverFile(res, row.cover_source_file, !!req.query.v);
});

const oneBook = (id, lib, me) => db.prepare(
  `SELECT ${BOOK_SELECT} FROM books b ${STATUS_JOIN} WHERE b.id = @id AND b.library_id = @lib`,
).get({ id, lib, me });

router.get('/api/books/:id', (req, res) => {
  const book = oneBook(req.params.id, req.library.id, userId(req));
  if (!book) return res.status(404).json({ error: 'Not found' });
  res.json(hidePurchases([coverRef(attachGenres([book])[0])])[0]);
});

router.post('/api/books', (req, res) => {
  if (isCoverRef(req.body.cover_url)) delete req.body.cover_url;
  if (isCoverRef(req.body.cover_source)) delete req.body.cover_source;
  const data = pick(req.body, BOOK_COLS);
  if (!data.title) return res.status(400).json({ error: 'title is required' });
  const lib = req.library.id;
  if (!shelfInLibrary(data.shelf_id, lib)) return badShelf(res);
  const { edition, copy, images } = splitBookData(data);
  // One transaction: a copy without its edition, or genres attached to an
  // edition whose copy failed to insert, would both be worse than no book.
  const create = db.transaction(() => {
    const editionId = resolveEdition(edition, data.isbn, lib);
    const id = insert('copies', { ...copy, edition_id: editionId, library_id: lib });
    // The status is the adder's own; other members meet the book as 'tbr'.
    setUserStatus.run({ me: userId(req), copy: id, status: data.status ?? 'tbr' });
    if (req.body.genre_ids !== undefined) setBookGenres(editionId, req.body.genre_ids, lib);
    return id;
  });
  const id = create();
  applyImages(id, images, lib);
  res.status(201).json(hidePurchases([coverRef(attachGenres([oneBook(id, lib, userId(req))])[0])])[0]);
});

// The cached spine typography (see /api/spine-fonts) is derived from the
// title, the authors, the book's size, the shelf the copy sits on and that
// shelf's size: whichever of those changes, the cache is cleared and the
// browser fits the text afresh on the next view.
const SPINE_EDITION_FIELDS = ['title', 'authors', 'height_mm', 'thickness_mm', 'format'];
const clearSpineForEdition = db.prepare('UPDATE copies SET spine_font = NULL, spine_split = NULL WHERE edition_id = ? AND library_id = ?');
const clearSpineForCopy = db.prepare('UPDATE copies SET spine_font = NULL, spine_split = NULL WHERE id = ? AND library_id = ?');
const clearSpineForShelf = db.prepare('UPDATE copies SET spine_font = NULL, spine_split = NULL WHERE shelf_id = ? AND library_id = ?');

router.put('/api/books/:id', (req, res) => {
  const lib = req.library.id;
  const current = db.prepare('SELECT id, edition_id FROM copies WHERE id = ? AND library_id = ?').get(req.params.id, lib);
  if (!current) return res.status(404).json({ error: 'Not found' });
  // The client may echo back "api/books/:id/cover"; that means "unchanged".
  if (isCoverRef(req.body.cover_url)) delete req.body.cover_url;
  if (isCoverRef(req.body.cover_source)) delete req.body.cover_source;
  const data = pick(req.body, BOOK_COLS);
  if (!shelfInLibrary(data.shelf_id, lib)) return badShelf(res);
  const { edition, copy, images } = splitBookData(data);
  applyImages(current.id, images, lib);

  const save = db.transaction(() => {
    let editionId = current.edition_id;
    const curEd = db.prepare('SELECT * FROM editions WHERE id = ?').get(editionId);
    // Editing the ISBN or the format re-identifies the book: the physical copy
    // is the same object, but it is now recorded as a copy of a different
    // edition. It moves rather than dragging the old edition's identity with it
    // — and it carries its metadata across, so a correction does not blank the
    // record. Format counts because it is half of the identity key: without
    // this, correcting one copy's binding would silently rebind every copy, or
    // collide with the edition that already holds that (isbn, format).
    const isbnChanged = data.isbn !== undefined && canonicalIsbn(data.isbn) !== curEd.isbn13;
    const formatChanged = edition.format !== undefined && edition.format !== curEd.format;
    if (isbnChanged || formatChanged) {
      const carried = {};
      for (const k of EDITION_COLS) if (curEd[k] !== null) carried[k] = curEd[k];
      if (curEd.cover_url) carried.cover_url = curEd.cover_url;
      // Keep the ISBN we already had when only the format moved, or the copy
      // would land on a new edition with its ISBN silently dropped.
      const isbn = data.isbn !== undefined ? data.isbn : (curEd.isbn13 ?? curEd.isbn_text);
      editionId = resolveEdition({ ...carried, ...edition }, isbn, lib);
      db.prepare('UPDATE copies SET edition_id = ? WHERE id = ? AND library_id = ?').run(editionId, current.id, lib);
    } else if (Object.keys(edition).length) {
      // Edition data is shared by every copy, so this edit is visible on all of them.
      update('editions', editionId, edition, lib);
    }
    if (Object.keys(copy).length) update('copies', current.id, copy, lib);
    // The status in the edit is the editor's own; see setUserStatus for how a
    // change retires any wishlist purchase along the way. Nobody else's row —
    // nobody else's wish — is touched by somebody tidying a title.
    if (data.status !== undefined) setUserStatus.run({ me: userId(req), copy: current.id, status: data.status });
    if (req.body.genre_ids !== undefined) setBookGenres(editionId, req.body.genre_ids, lib);
    if (SPINE_EDITION_FIELDS.some((f) => edition[f] !== undefined)) clearSpineForEdition.run(editionId, lib);
    else if (copy.shelf_id !== undefined) clearSpineForCopy.run(current.id, lib);
  });
  save();
  res.json(hidePurchases([coverRef(attachGenres([oneBook(req.params.id, lib, userId(req))])[0])])[0]);
});

// Deletes the copy. The edition stays: it is shared metadata that another copy
// may still reference, and it costs a row to keep the book re-addable without a
// fresh lookup.
router.delete('/api/books/:id', (req, res) => {
  // Read the filenames before the row goes: afterwards there is nothing left to
  // say which files were this copy's, and they would sit there forever.
  const lib = req.library.id;
  const files = db.prepare('SELECT cover_file, cover_source_file FROM copies WHERE id = ? AND library_id = ?').get(req.params.id, lib);
  const info = db.prepare('DELETE FROM copies WHERE id = ? AND library_id = ?').run(req.params.id, lib);
  if (info.changes === 0) return res.status(404).json({ error: 'Not found' });
  // Content-addressed, so another copy may share the file; drop checks first.
  dropCover(files?.cover_file);
  dropCover(files?.cover_source_file);
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Contributing back to Open Library, through a review queue.
//
// Scanning only ever proposes; sending happens when a human approves a row.
// See openlibrary.js for the two rules that govern what may be proposed.
// ---------------------------------------------------------------------------

// Look at books with an ISBN and queue up anything Open Library is missing that
// we can answer. Books already fully proposed cost one request each, so this is
// deliberately a button rather than something that runs on every save.
// The books a sweep considers. The series tag names a series, not a position,
// so one title per book is all that is ever sent — the lowest-ordered one when
// a book sits in several. Over editions, not copies: the proposal edits Open
// Library's record for an ISBN, so owning three copies is no reason to ask
// about it three times.
//
// `coversOnly` walks the editions carrying a photograph instead of whatever was
// touched most recently — the only ones either cover proposal can apply to, and
// a far smaller set than the whole library. `onlyEdition` narrows it to one,
// which is what re-checking a single row after an upload does.
const SCAN_BOOKS = `
  SELECT e.*, e.id AS edition_id, COALESCE(e.isbn13, e.isbn_text) AS isbn, (
    SELECT s.title FROM series_books sb JOIN series s ON s.id = sb.series
    WHERE sb.edition = e.id ORDER BY sb."order" LIMIT 1
  ) AS series_title,
  (SELECT c.cover_file FROM copies c WHERE c.edition_id = e.id AND c.cover_file IS NOT NULL LIMIT 1) AS copy_cover
  FROM editions e
  -- Any ISBN we hold, not just a verifiable one: an ISBN that fails its check
  -- digit is still worth asking Open Library about, and the answer ("unknown")
  -- is more useful than silently skipping the book.
  WHERE COALESCE(e.isbn13, e.isbn_text) IS NOT NULL AND COALESCE(e.isbn13, e.isbn_text) <> ''
    AND (0 = @coversOnly OR EXISTS (SELECT 1 FROM copies c2 WHERE c2.edition_id = e.id AND c2.cover_file IS NOT NULL))
    AND (@onlyEdition IS NULL OR e.id = @onlyEdition)
    AND e.library_id = @lib
  -- Least recently checked first, never-checked before that. Ordering by
  -- updated_at meant every sweep re-read the same 25 books and the rest of the
  -- library was never reached at all.
  ORDER BY e.ol_checked_at IS NOT NULL, e.ol_checked_at, e.updated_at DESC
  LIMIT @limit`;

// One book against Open Library: retire what is no longer a gap, queue what is.
// Shared by the sweep and by the single-row re-check, so that "this row is done"
// and "everything is up to date" can never disagree about what a gap is.
async function reviewAgainstOpenLibrary(book, counts) {
  const already = db.prepare('SELECT 1 FROM ol_contributions WHERE edition_id = ? AND field = ?');
  const markChecked = db.prepare("UPDATE editions SET ol_checked_at = datetime('now') WHERE id = ?");
  // A proposal is a claim about what Open Library was missing when we looked.
  // Someone else filling that gap in the meantime is the good outcome, but the
  // row does not know it: the queue is INSERT OR IGNORE and nothing ever closed
  // one. Three cover rows sat as `failed` for books Open Library has since
  // acquired covers for. A field that is no longer a gap closes itself now.
  const openRows = db.prepare(`SELECT id, field FROM ol_contributions
                               WHERE edition_id = ? AND status IN ('pending', 'failed')`);
  const retire = db.prepare(`UPDATE ol_contributions SET status = 'satisfied', error = NULL,
                             reviewed_at = datetime('now') WHERE id = ?`);
  const add = db.prepare(`INSERT OR IGNORE INTO ol_contributions (library_id, edition_id, olid, field, value)
                          VALUES (?, ?, ?, ?, ?)`);
  {
    // Only a photograph one of our copies actually carries is ours to offer.
    // The edition's own cover_url is stock artwork, quite possibly Open
    // Library's own, and uploading that back to them proposes nothing.
    // proposalsFor only asks whether there IS one, so the filename answers it.
    book.cover_url = book.copy_cover;
    let edition;
    try { edition = await fetchEdition(book.isbn); } catch { edition = null; }
    counts.scanned += 1;
    // Stamped whatever the answer was. A book Open Library has never heard of
    // has still been looked at, and re-asking about it ahead of a book nobody
    // has ever checked is exactly the loop this replaces.
    markChecked.run(book.edition_id);
    if (!edition) {
      counts.unknown += 1;
      // Open Library has no edition for this ISBN. Adding one is creating a
      // record rather than filling a blank, so it happens only when explicitly
      // switched on — and still only as a proposal.
      if (importAllowed() && !already.get(book.edition_id, 'import') && importPayload(book)) {
        add.run(book.library_id, book.edition_id, 'NEW', 'import', book.isbn);
        counts.queued += 1;
      }
      return counts;
    }
    const proposals = proposalsFor(book, edition.record, edition.work);
    const stillAGap = new Set(proposals.map((p) => p.field));
    // Anything open that this look did not re-propose has been answered: the
    // field was filled by somebody else, or the book we offered to import now
    // exists. Closed as `satisfied`, which also stops it being re-proposed,
    // since `already` counts a row in any state.
    for (const open of openRows.all(book.edition_id)) {
      if (!stillAGap.has(open.field)) { retire.run(open.id); counts.satisfied += 1; }
    }
    for (const p of proposals) {
      if (already.get(book.edition_id, p.field)) continue;
      // Each proposal records the record it would edit: the series tag belongs
      // to the work, everything else to the edition.
      add.run(book.library_id, book.edition_id, p.target === 'work' ? edition.workOlid : edition.olid, p.field, p.value);
      counts.queued += 1;
    }
  }
  return counts;
}

const noCounts = () => ({ scanned: 0, queued: 0, unknown: 0, satisfied: 0 });

// Whose Open Library keys a send from this request goes out under. With sign-in
// on, the signed-in user's own, verified when saved; nobody sends as anybody
// else. With sign-in off there are no users, and the keys in the environment
// are the only kind there is.
function sendingCredentials(req) {
  if (!authConfigured()) return envCredentials();
  return req.user ? olCredentials(req.user.id) : null;
}

// Giving back is for a user who can send. Without keys of their own the queue
// is not theirs to work through — not even the parts that send nothing — so
// the whole of it is closed, the same way the dialog is hidden. Sign-in off
// keeps the dialog as it always was, sending or not.
router.use('/api/ol-contributions', (req, res, next) => {
  if (!authConfigured() || sendingCredentials(req)) return next();
  res.status(403).json({ error: 'Giving back needs Open Library keys on your account.' });
});

router.post('/api/ol-contributions/scan', async (req, res) => {
  const limit = Math.min(Number(req.body?.limit) || 25, 100);
  const books = db.prepare(SCAN_BOOKS).all({
    coversOnly: req.body?.scope === 'covers' ? 1 : 0, onlyEdition: null, limit, lib: req.library.id,
  });
  const counts = noCounts();
  for (const book of books) await reviewAgainstOpenLibrary(book, counts);
  res.json(counts);
});

// "I have just done that by hand — is it there?"
//
// A cover leaves this app through Open Library's own form, in your browser, so
// nothing here can know the upload happened. The alternative to this button is
// Skip, which records a decision never to offer the book again — the opposite
// of what actually happened. This asks Open Library instead: one request, the
// same review a sweep does, so "this row is done" and "everything is up to
// date" can never disagree. An upload that silently failed leaves the row
// exactly where it was, which is the point of checking rather than dismissing.
router.post('/api/ol-contributions/:id/recheck', async (req, res) => {
  const row = db.prepare(`SELECT * FROM ol_contributions WHERE id = ? AND library_id = ? AND status IN ('pending', 'failed')`)
    .get(req.params.id, req.library.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const book = db.prepare(SCAN_BOOKS).get({ coversOnly: 0, onlyEdition: row.edition_id, limit: 1, lib: req.library.id });
  if (!book) return res.status(409).json({ error: 'This book has no ISBN to look up.' });

  const counts = await reviewAgainstOpenLibrary(book, noCounts());
  const still = db.prepare('SELECT status FROM ol_contributions WHERE id = ?').get(row.id);
  res.json({ ...counts, closed: still.status !== 'pending' && still.status !== 'failed', status: still.status });
});

router.get('/api/ol-contributions', (req, res) => {
  // Both states are waiting for a person: `failed` is a proposal that was tried
  // and did not go through, which the approve handler deliberately keeps rather
  // than swallowing. Listing only `pending` meant nine of those were invisible
  // and unreachable — including six covers from before Open Library stopped
  // taking them from a program.
  const status = req.query.status || 'pending,failed';
  const wanted = String(status).split(',').map((s2) => s2.trim()).filter(Boolean).slice(0, 8);
  // `IN ()` is a syntax error, and an empty filter most plainly means "the
  // default", not "nothing".
  if (!wanted.length) wanted.push('pending', 'failed');
  // Joined to editions, not to the books view: a book owned in duplicate would
  // otherwise list the same proposal once per copy.
  const rows = db.prepare(`
    SELECT c.*, e.title, e.authors, COALESCE(e.isbn13, e.isbn_text) AS isbn,
      -- Which copy's photograph this row is about: the cover row links to it so
      -- it can be uploaded by hand, and the adopt row so it can be compared
      -- with Open Library's before anything is thrown away.
      (SELECT cp.id FROM copies cp
        WHERE cp.edition_id = c.edition_id AND cp.cover_file IS NOT NULL LIMIT 1) AS copy_id
    FROM ol_contributions c JOIN editions e ON e.id = c.edition_id
    WHERE c.library_id = ? AND c.status IN (${wanted.map(() => '?').join(',')})
    ORDER BY e.title, c.field`).all(req.library.id, ...wanted);
  res.json(rows.map((r) => ({ ...r, label: FIELD_LABELS[r.field] || r.field })));
});

// What has been refused, and by whom. Grouped by status so a run of one code
// stands out from a scatter, and listed newest first so a retry can be compared
// with what it is retrying.
router.get('/api/ol-contributions/attempts', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  const lib = req.library.id;
  // An attempt belongs to a library through its proposal.
  const mine = `FROM ol_send_attempts a JOIN ol_contributions c ON c.id = a.contribution_id AND c.library_id = ?`;
  res.json({
    byStatus: db.prepare(`SELECT a.status, COUNT(*) AS n, MAX(a.at) AS last
                          ${mine} GROUP BY a.status ORDER BY n DESC`).all(lib),
    byField: db.prepare(`SELECT a.field, a.status, COUNT(*) AS n
                         ${mine} GROUP BY a.field, a.status ORDER BY n DESC`).all(lib),
    recent: db.prepare(`SELECT a.*, e.title ${mine}
                        LEFT JOIN editions e ON e.id = c.edition_id
                        ORDER BY a.id DESC LIMIT ?`).all(lib, limit),
  });
});

router.get('/api/ol-contributions/status', (req, res) => {
  const lib = req.library.id;
  const counts = db.prepare('SELECT status, COUNT(*) AS n FROM ol_contributions WHERE library_id = ? GROUP BY status').all(lib);
  // How much of the library has been compared, and how lately. Without it, a
  // queue holding only rows Open Library refused looks like a sweep that is
  // broken, when every other gap has in fact been found and sent. Counted over
  // the same editions a sweep considers: those with an ISBN.
  const coverage = db.prepare(`
    SELECT COUNT(*) AS books,
           COUNT(ol_checked_at) AS checked,
           MAX(ol_checked_at) AS last_checked
    FROM editions WHERE library_id = ? AND COALESCE(isbn13, isbn_text) IS NOT NULL AND COALESCE(isbn13, isbn_text) <> ''`).get(lib);
  res.json({
    configured: !!sendingCredentials(req),
    counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    coverage: { ...coverage, unchecked: coverage.books - coverage.checked },
  });
});

router.post('/api/ol-contributions/:id/decline', (req, res) => {
  const info = db.prepare(`UPDATE ol_contributions
    SET status = 'declined', reviewed_at = datetime('now')
    WHERE id = ? AND library_id = ? AND status IN ('pending', 'failed')`).run(req.params.id, req.library.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// Approving is sending: the queue is the review gate, so there is no second
// confirmation. A failure leaves the row visible with its reason attached
// rather than swallowing it, so it can be retried or declined.
router.post('/api/ol-contributions/:id/approve', async (req, res) => {
  // The sendable cover is a photograph one of our copies carries, never the
  // edition's stock artwork — see the scan above.
  const row = db.prepare(`SELECT c.*,
      (SELECT cp.cover_file FROM copies cp
        WHERE cp.edition_id = c.edition_id AND cp.cover_file IS NOT NULL LIMIT 1) AS cover_file
    FROM ol_contributions c
    WHERE c.id = ? AND c.library_id = ? AND c.status IN ('pending', 'failed')`).get(req.params.id, req.library.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const lib = req.library.id;

  // Adopting Open Library's cover is the one approval that sends nothing. It
  // needs no account, and it is handled before the credential check for that
  // reason — an installation with no Open Library keys can still take this.
  //
  // It is also the only approval that DELETES something. The photograph and its
  // uncropped source are removed from disk and the edition falls back to Open
  // Library's artwork, which is what `editions.cover_url` has always been for.
  // That is irreversible, which is exactly why it is a queued proposal rather
  // than something a scan does on its own.
  if (row.field === ADOPT_COVER) {
    const copies = db.prepare(`SELECT id, cover_file, cover_source_file FROM copies
                               WHERE edition_id = ? AND (cover_file IS NOT NULL OR cover_source_file IS NOT NULL)`)
      .all(row.edition_id);
    const swap = db.transaction(() => {
      update('editions', row.edition_id, { cover_url: row.value }, lib);
      for (const c of copies) {
        db.prepare(`UPDATE copies SET cover_file = NULL, cover_token = NULL,
                    cover_source_file = NULL, cover_source_token = NULL WHERE id = ?`).run(c.id);
      }
      db.prepare(`UPDATE ol_contributions SET status = 'applied', error = NULL,
                  reviewed_at = datetime('now') WHERE id = ?`).run(row.id);
    });
    swap();
    // Files last: the row is what the app reads, so an interruption here costs
    // an unreferenced image on disk rather than a row naming a file that is
    // gone. Same order, and the same reasoning, as applyImages above.
    for (const c of copies) {
      dropCover(c.cover_file);
      dropCover(c.cover_source_file);
    }
    return res.json({ ok: true, adopted: row.value, photographsRemoved: copies.length });
  }

  const creds = sendingCredentials(req);
  if (!creds) return res.status(503).json({ error: 'Open Library credentials are not configured' });

  try {
    const cookie = await login(creds);
    if (row.field === 'import') {
      // Any copy of the edition presents the same importable metadata.
      const book = db.prepare('SELECT * FROM books WHERE edition_id = ? AND library_id = ? LIMIT 1').get(row.edition_id, lib);
      const payload = importPayload(book);
      if (!payload) throw new Error('this book no longer has enough detail to import');
      // Rehearse first: the preview runs Open Library's own duplicate matching,
      // so a book that turns out to already exist is caught before anything is
      // written rather than becoming a duplicate someone has to merge.
      const dry = await sendImport(payload, cookie, { preview: true });
      if (dry?.edition?.status === 'matched') {
        throw new Error(`Open Library already has this book as ${dry.edition.key} — not importing`);
      }
      const done = await sendImport(payload, cookie, { preview: false });
      const created = String(done?.edition?.key || '').split('/').pop() || 'NEW';
      db.prepare(`UPDATE ol_contributions SET status = 'sent', olid = ?, error = NULL,
                  reviewed_at = datetime('now') WHERE id = ?`).run(created, row.id);
      return res.json({ ok: true, olid: created, created: done });
    }
    if (row.field === 'cover') {
      const path = row.cover_file && coverPath(row.cover_file);
      if (!path) throw new Error('this book no longer has an uploaded cover to send');
      await sendCover(row.olid, readFileSync(path), cookie);
    } else {
      await sendField(row.olid, row.field, row.value, FIELD_COMMENTS[row.field], cookie);
    }
    db.prepare(`UPDATE ol_contributions SET status = 'sent', error = NULL,
                reviewed_at = datetime('now') WHERE id = ?`).run(row.id);
    res.json({ ok: true, olid: row.olid });
  } catch (e) {
    // The row keeps the latest error; the log keeps every attempt, with what the
    // other end actually said. A status code alone cannot tell a 403 that
    // resolves on a retry from one that never will — both read the same in the
    // queue, and the difference only showed up in the reply body.
    db.prepare(`INSERT INTO ol_send_attempts (contribution_id, olid, field, status, detail, message)
                VALUES (?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.olid, row.field, e.status ?? null, e.detail ?? null, e.message);
    db.prepare(`UPDATE ol_contributions SET status = 'failed', error = ?,
                reviewed_at = datetime('now') WHERE id = ?`).run(e.message, row.id);
    res.status(502).json({ error: e.message });
  }
});

// ---------------------------------------------------------------------------
// Shelves CRUD + capacity statistics
// ---------------------------------------------------------------------------
function avgThickness(lib) {
  return db.prepare('SELECT AVG(thickness_mm) AS t FROM books WHERE library_id = ? AND thickness_mm > 0').get(lib).t
    || DEFAULT_THICKNESS_MM;
}

const oneShelf = (id, lib) => db.prepare('SELECT * FROM shelves WHERE id = ? AND library_id = ?').get(id, lib);

router.get('/api/shelves', (req, res) => {
  const avg = avgThickness(req.library.id);
  const shelves = db.prepare('SELECT * FROM shelves WHERE library_id = ? ORDER BY room, bookcase, label COLLATE NOCASE')
    .all(req.library.id);
  res.json(shelves.map((s) => ({ ...s, ...shelfStats(s, avg) })));
});

router.get('/api/shelves/:id', (req, res) => {
  const shelf = oneShelf(req.params.id, req.library.id);
  if (!shelf) return res.status(404).json({ error: 'Not found' });
  res.json({ ...shelf, ...shelfStats(shelf, avgThickness(req.library.id)) });
});

// Rank shelves by how well a book (given its dimensions) fits on them.
// Body: { height_mm, width_mm, thickness_mm, book_id? }.
// book_id lets an already-shelved book ignore its own spine when re-checking
// its current shelf (otherwise it double-counts against the free width).
router.post('/api/suggest-shelf', (req, res) => {
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const h = num(req.body.height_mm);
  const w = num(req.body.width_mm);
  const t = num(req.body.thickness_mm);

  let currentShelfId = null;
  if (req.body.book_id) {
    const b = db.prepare('SELECT shelf_id, thickness_mm FROM books WHERE id = ? AND library_id = ?')
      .get(req.body.book_id, req.library.id);
    if (b) currentShelfId = b.shelf_id;
  }

  const avg = avgThickness(req.library.id);
  const scored = db.prepare('SELECT * FROM shelves WHERE library_id = ?').all(req.library.id).map((s) => {
    const stats = shelfStats(s, avg);
    // Give the book back its own width when evaluating the shelf it already sits on.
    let free = stats.free_width_mm;
    if (free != null && s.id === currentShelfId && t) free += t;

    const reasons = [];
    if (s.height_mm && h && h > s.height_mm) reasons.push(`too tall by ${round1(h - s.height_mm)} mm`);
    if (s.depth_mm && w && w > s.depth_mm) reasons.push(`too deep by ${round1(w - s.depth_mm)} mm`);
    if (s.width_mm && t && free != null && t > free) reasons.push(`needs ${round1(t)} mm, only ${round1(free)} mm free`);

    return {
      shelf_id: s.id, label: s.label, room: s.room, bookcase: s.bookcase,
      fits: reasons.length === 0,
      reasons,
      free_width_mm: free != null ? Math.round(free) : null,
      height_headroom_mm: s.height_mm && h ? round1(s.height_mm - h) : null,
    };
  });

  // Best fit: least vertical headroom (tightest height grouping), then most free width.
  const rank = (a, b) => {
    const ha = a.height_headroom_mm == null ? Infinity : a.height_headroom_mm;
    const hb = b.height_headroom_mm == null ? Infinity : b.height_headroom_mm;
    if (ha !== hb) return ha - hb;
    return (b.free_width_mm ?? 0) - (a.free_width_mm ?? 0);
  };
  const suggestions = scored.filter((x) => x.fits).sort(rank);
  res.json({
    best: suggestions[0] || null,
    suggestions,
    rejected: scored.filter((x) => !x.fits),
  });
});

router.post('/api/shelves', (req, res) => {
  const data = pick(req.body, SHELF_COLS);
  if (!data.label) return res.status(400).json({ error: 'label is required' });
  if (!cellAccepted(data, req.library.id, res)) return;
  const id = insert('shelves', { ...data, library_id: req.library.id });
  res.status(201).json(oneShelf(id, req.library.id));
});

router.put('/api/shelves/:id', (req, res) => {
  const current = oneShelf(req.params.id, req.library.id);
  if (!current) return res.status(404).json({ error: 'Not found' });
  const data = pick(req.body, SHELF_COLS);
  if (!cellAccepted(data, req.library.id, res, current)) return;
  update('shelves', req.params.id, data, req.library.id);
  // Resized shelves redraw their spines, so their cached typography is stale.
  if (['height_mm', 'width_mm', 'depth_mm'].some((f) => data[f] !== undefined)) {
    clearSpineForShelf.run(req.params.id, req.library.id);
  }
  res.json(oneShelf(req.params.id, req.library.id));
});

// The visual view's spine typography, computed in the browser the first time
// a spine is drawn and cached on the copy so later views skip the fitting
// pass. `font` is the px size at a scale of one pixel per millimetre — the
// view multiplies by its own scale, so one cache serves a phone and a desktop
// — and `split` is the title cell's share of the spine, (0, 1]. Cleared by
// the writes that change what the spine shows (see clearSpineFor* above).
router.post('/api/spine-fonts', (req, res) => {
  const { fonts } = req.body;
  if (!fonts || typeof fonts !== 'object') return res.status(400).json({ error: 'fonts is required' });
  const set = db.prepare(`UPDATE copies SET spine_font = @font, spine_split = @split
                          WHERE id = @id AND library_id = @lib`);
  let saved = 0;
  db.transaction(() => {
    for (const [id, v] of Object.entries(fonts)) {
      const font = Number(v?.font);
      const split = Number(v?.split);
      if (!Number.isFinite(font) || font <= 0 || font > 100) continue;
      if (!Number.isFinite(split) || split <= 0 || split > 1) continue;
      saved += set.run({ id: Number(id), lib: req.library.id, font, split }).changes;
    }
  })();
  res.json({ saved });
});

// A bookcase is only the shelves that share a room and a bookcase name, so the
// bookcase routes act on every such shelf at once. Both take
// { from: { room, bookcase }, room, bookcase }: the bookcase to act on and the
// names to give the result. A blank name matches, and becomes, no room or no
// bookcase.
const bookcaseName = (v) => (v == null ? '' : String(v).trim());
const COLOR_RE = /^#[0-9a-f]{6}$/i;
function bookcaseRequest(req, res) {
  const { from } = req.body;
  if (!from || typeof from !== 'object') {
    res.status(400).json({ error: 'from is required' });
    return null;
  }
  // The bookcase's colour: '#rrggbb' sets it, null or '' clears it back to the
  // default white, and an absent field leaves whatever the shelves carry.
  let color;
  if (req.body.color !== undefined) {
    const c = req.body.color;
    if (c == null || c === '') color = null;
    else if (COLOR_RE.test(String(c))) color = String(c).toLowerCase();
    else {
      res.status(400).json({ error: 'color must be #rrggbb' });
      return null;
    }
  }
  return {
    lib: req.library.id,
    fromRoom: bookcaseName(from.room),
    fromBookcase: bookcaseName(from.bookcase),
    room: bookcaseName(req.body.room) || null,
    bookcase: bookcaseName(req.body.bookcase) || null,
    color,
  };
}

// Paint every shelf of the (destination) bookcase, so a merge cannot leave the
// two halves of one bookcase wearing two colours.
const paintBookcase = db.prepare(`
  UPDATE shelves SET bookcase_color = @color, updated_at = datetime('now')
  WHERE library_id = @lib AND COALESCE(room, '') = COALESCE(@room, '')
    AND COALESCE(bookcase, '') = COALESCE(@bookcase, '')`);
const IN_BOOKCASE = 'library_id = @lib AND COALESCE(room, \'\') = @fromRoom AND COALESCE(bookcase, \'\') = @fromBookcase';

// Move or rename a bookcase, so it moves between rooms without editing each
// shelf. Moving onto an existing bookcase merges them.
router.put('/api/bookcases', (req, res) => {
  const params = bookcaseRequest(req, res);
  if (!params) return;
  const { lib, fromRoom, fromBookcase, room, bookcase, color } = params;
  const move = db.transaction(() => {
    const info = db.prepare(`
      UPDATE shelves SET room = @room, bookcase = @bookcase, updated_at = datetime('now')
      WHERE ${IN_BOOKCASE}`).run({ lib, fromRoom, fromBookcase, room, bookcase });
    if (info.changes && color !== undefined) paintBookcase.run({ lib, room, bookcase, color });
    return info;
  });
  const info = move();
  if (info.changes === 0) return res.status(404).json({ error: 'No such bookcase' });
  res.json({ moved: info.changes });
});

// Create a bookcase as a grid: rows × columns shelves, each named for its cell
// ("A1" the top left) until somebody gives it a better label. Columns run A-Z,
// so 26 is the widest bookcase this can make.
function createBookcase(req, res) {
  const room = bookcaseName(req.body.room) || null;
  const bookcase = bookcaseName(req.body.bookcase) || null;
  const rows = Number(req.body.rows);
  const columns = Number(req.body.columns);
  if (!bookcase) return res.status(400).json({ error: 'bookcase is required' });
  if (!Number.isInteger(rows) || rows < 1 || rows > 99
      || !Number.isInteger(columns) || columns < 1 || columns > 26) {
    return res.status(400).json({ error: 'rows must be 1-99 and columns 1-26' });
  }
  const color = req.body.color == null || req.body.color === '' ? null : String(req.body.color).toLowerCase();
  if (color !== null && !COLOR_RE.test(color)) return res.status(400).json({ error: 'color must be #rrggbb' });

  const lib = req.library.id;
  const create = db.transaction(() => {
    const exists = db.prepare(`SELECT 1 FROM shelves WHERE library_id = @lib
      AND COALESCE(room, '') = COALESCE(@room, '') AND COALESCE(bookcase, '') = COALESCE(@bookcase, '')`)
      .get({ lib, room, bookcase });
    if (exists) return { status: 409, error: 'That bookcase already exists' };
    const ins = db.prepare(`INSERT INTO shelves (library_id, room, bookcase, label, cell, bookcase_color)
                            VALUES (@lib, @room, @bookcase, @cell, @cell, @color)`);
    for (let r = 1; r <= rows; r++) {
      for (let c = 0; c < columns; c++) {
        ins.run({ lib, room, bookcase, cell: String.fromCharCode(65 + c) + r, color });
      }
    }
    return { created: rows * columns };
  });
  const result = create();
  if (result.status) return res.status(result.status).json({ error: result.error });
  res.status(201).json(result);
}

// Copy a bookcase: a new shelf for each of its shelves, with the same label,
// dimensions and notes, under the new names. The books stay where they are. The
// copy must be a new bookcase: copying onto one that exists, itself included,
// would leave two shelves of every label in it.
//
// Without `from` there is nothing to copy, and the same POST creates a NEW
// bookcase instead, from { room, bookcase, rows, columns, color? }.
router.post('/api/bookcases', (req, res) => {
  if (req.body.from === undefined) return createBookcase(req, res);
  const params = bookcaseRequest(req, res);
  if (!params) return;
  const { lib, fromRoom, fromBookcase, room, bookcase, color } = params;
  const copy = db.transaction(() => {
    const exists = db.prepare(`SELECT 1 FROM shelves WHERE library_id = @lib
      AND COALESCE(room, '') = COALESCE(@room, '') AND COALESCE(bookcase, '') = COALESCE(@bookcase, '')`)
      .get({ lib, room, bookcase });
    if (exists) return { status: 409, error: 'That bookcase already exists' };
    const info = db.prepare(`
      INSERT INTO shelves (library_id, room, bookcase, label, cell, bookcase_color, height_mm, width_mm, depth_mm, notes)
      SELECT library_id, @room, @bookcase, label, cell, bookcase_color, height_mm, width_mm, depth_mm, notes
      FROM shelves WHERE ${IN_BOOKCASE} ORDER BY id`).run({ lib, fromRoom, fromBookcase, room, bookcase });
    if (info.changes === 0) return { status: 404, error: 'No such bookcase' };
    if (color !== undefined) paintBookcase.run({ lib, room, bookcase, color });
    return { copied: info.changes };
  });
  const result = copy();
  if (result.status) return res.status(result.status).json({ error: result.error });
  res.status(201).json(result);
});

router.delete('/api/shelves/:id', (req, res) => {
  // Books on this shelf become unshelved (ON DELETE SET NULL).
  const info = db.prepare('DELETE FROM shelves WHERE id = ? AND library_id = ?').run(req.params.id, req.library.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.status(204).end();
});

// Given a shelf row, compute how full it is and flag books that don't fit.
function shelfStats(shelf, avgThickness) {
  const books = db.prepare('SELECT height_mm, width_mm, thickness_mm FROM books WHERE shelf_id = ?').all(shelf.id);
  let usedWidth = 0;
  let unknownThickness = 0;
  let tooTall = 0;
  let tooDeep = 0;

  for (const b of books) {
    if (b.thickness_mm > 0) usedWidth += b.thickness_mm;
    else unknownThickness++;
    if (shelf.height_mm && b.height_mm && b.height_mm > shelf.height_mm) tooTall++;
    if (shelf.depth_mm && b.width_mm && b.width_mm > shelf.depth_mm) tooDeep++;
  }

  const freeWidth = shelf.width_mm != null ? shelf.width_mm - usedWidth : null;
  return {
    book_count: books.length,
    used_width_mm: Math.round(usedWidth),
    free_width_mm: freeWidth != null ? Math.round(freeWidth) : null,
    fill_pct: shelf.width_mm ? Math.round((usedWidth / shelf.width_mm) * 100) : null,
    est_additional: freeWidth != null && freeWidth > 0 ? Math.floor(freeWidth / avgThickness) : 0,
    overfull: freeWidth != null && freeWidth < 0,
    unknown_thickness: unknownThickness,
    too_tall: tooTall,
    too_deep: tooDeep,
  };
}

// ---------------------------------------------------------------------------
// Distinct values for autocomplete / filters.
// ---------------------------------------------------------------------------
router.get('/api/meta', (req, res) => {
  const lib = req.library.id;
  const distinct = (table, col) =>
    db.prepare(`SELECT DISTINCT ${col} AS v FROM ${table}
                WHERE library_id = ? AND ${col} IS NOT NULL AND ${col} != '' ORDER BY v COLLATE NOCASE`)
      .all(lib).map((r) => r.v);
  // Average size of a catalogued book — hardbacks and stapled things (comic
  // books, magazines) each apart from everything else — so the visual shelf
  // view can draw a plausible spine for a book that was never measured. NULL
  // where nothing of that type has a measurement yet.
  const avg_dims = {};
  for (const r of db.prepare(`
    SELECT CASE WHEN format IN ('hardback', 'stapled') THEN format ELSE 'softcover' END AS type,
           AVG(CASE WHEN height_mm > 0 THEN height_mm END) AS height_mm,
           AVG(CASE WHEN width_mm > 0 THEN width_mm END) AS width_mm,
           AVG(CASE WHEN thickness_mm > 0 THEN thickness_mm END) AS thickness_mm
    FROM books WHERE library_id = ? GROUP BY type`).all(lib)) {
    avg_dims[r.type] = {
      height_mm: r.height_mm == null ? null : Math.round(r.height_mm),
      width_mm: r.width_mm == null ? null : Math.round(r.width_mm),
      thickness_mm: r.thickness_mm == null ? null : Math.round(r.thickness_mm),
    };
  }
  // Individual author names for autocomplete: the column is comma-separated,
  // so it is split, trimmed and deduplicated case-insensitively (first
  // spelling wins) before sorting.
  const byName = new Map();
  for (const r of db.prepare(`SELECT authors FROM editions
                              WHERE library_id = ? AND authors IS NOT NULL AND authors <> ''`).all(lib)) {
    for (const name of r.authors.split(',').map((a) => a.trim()).filter(Boolean)) {
      const key = name.toLowerCase();
      if (!byName.has(key)) byName.set(key, name);
    }
  }
  res.json({
    rooms: distinct('shelves', 'room'),
    bookcases: distinct('shelves', 'bookcase'),
    authors: [...byName.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })),
    publishers: distinct('editions', 'publisher'),
    count: db.prepare('SELECT COUNT(*) AS n FROM books WHERE library_id = ?').get(lib).n,
    unshelved: db.prepare('SELECT COUNT(*) AS n FROM books WHERE library_id = ? AND shelf_id IS NULL').get(lib).n,
    avg_dims,
  });
});

// ---------------------------------------------------------------------------
// Series — a named series and the ordered books within it.
// ---------------------------------------------------------------------------

// Accepts 4, [1,2], "1,3,5", "1-5" or "1-3, 7" and returns sorted unique
// positions. A single volume can collect several books in a series.
function parseOrders(value) {
  const out = new Set();
  const add = (n) => { if (Number.isInteger(n) && n >= 1) out.add(n); };
  const token = (tok) => {
    const s = String(tok).trim();
    const range = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(s);
    if (!range) return add(Number(s));
    let [, lo, hi] = range.map(Number);
    if (lo > hi) [lo, hi] = [hi, lo];
    if (hi - lo > 500) return;            // guard against a runaway range
    for (let n = lo; n <= hi; n += 1) add(n);
  };
  if (Array.isArray(value)) value.forEach(token);
  else String(value ?? '').split(',').forEach(token);
  return [...out].sort((a, b) => a - b);
}
const oneSeries = (id, lib) => db.prepare('SELECT * FROM series WHERE id = ? AND library_id = ?').get(id, lib);

router.get('/api/series', (req, res) => {
  res.json(db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM series_books sb WHERE sb.series = s.id) AS book_count
    FROM series s WHERE s.library_id = ? ORDER BY s.title COLLATE NOCASE`).all(req.library.id));
});

// Find-or-create by title (case-insensitive), so typing an existing name reuses it.
router.post('/api/series', (req, res) => {
  const title = (req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'title is required' });
  const lib = req.library.id;
  const existing = db.prepare('SELECT * FROM series WHERE library_id = ? AND title = ? COLLATE NOCASE').get(lib, title);
  if (existing) return res.status(200).json(existing);
  const id = db.prepare('INSERT INTO series (library_id, title) VALUES (?, ?)').run(lib, title).lastInsertRowid;
  res.status(201).json(oneSeries(id, lib));
});

// Series membership belongs to the edition, so a series lists one entry per
// volume however many copies of it are owned. The representative copy is the
// lowest-numbered one, which keeps every entry linkable to a real /api/books/:id.
const SERIES_MEMBER_JOIN = `FROM series_books sb
  JOIN books b ON b.id = (SELECT MIN(c.id) FROM copies c WHERE c.edition_id = sb.edition)`;

router.get('/api/series/:id/books', (req, res) => {
  if (!oneSeries(req.params.id, req.library.id)) return res.status(404).json({ error: 'series not found' });
  res.json(db.prepare(`
    SELECT sb."order" AS "order", b.*
    ${SERIES_MEMBER_JOIN}
    WHERE sb.series = ? ORDER BY sb."order", sort_title(b.title)`).all(req.params.id));
});

// Place a book in a series at a given order. The order is simply "which book in
// the series this is", so it is stored exactly as given: duplicates are allowed
// (the same volume in several formats) and gaps are allowed (owning #1 and #3).
router.post('/api/series/:id/books', (req, res) => {
  const seriesId = Number(req.params.id);
  if (!oneSeries(seriesId, req.library.id)) {
    return res.status(404).json({ error: 'series not found' });
  }
  // The API still speaks in book (copy) ids; the position is recorded against
  // the edition, so placing one copy places the book however many copies exist.
  const bookId = Number(req.body.book_id);
  const copy = bookId ? db.prepare('SELECT edition_id FROM copies WHERE id = ? AND library_id = ?').get(bookId, req.library.id) : null;
  if (!copy) {
    return res.status(400).json({ error: 'valid book_id is required' });
  }
  const orders = parseOrders(req.body.orders ?? req.body.order);
  if (!orders.length) {
    return res.status(400).json({ error: 'order must be a positive integer, list or range (e.g. 3, "1,3" or "1-5")' });
  }

  const place = db.transaction(() => {
    // Re-placing the same book replaces all of its positions in this series.
    db.prepare('DELETE FROM series_books WHERE series = ? AND edition = ?').run(seriesId, copy.edition_id);
    const ins = db.prepare('INSERT INTO series_books (series, "order", edition) VALUES (?, ?, ?)');
    for (const o of orders) ins.run(seriesId, o, copy.edition_id);
  });
  place();
  res.status(201).json(db.prepare(`
    SELECT sb."order" AS "order", b.id, b.title
    ${SERIES_MEMBER_JOIN}
    WHERE sb.series = ? ORDER BY sb."order", sort_title(b.title)`).all(seriesId));
});

// Copy a genre classification across a whole series: every id is ADDED to
// every book in the series — nothing is removed, because this answers "also
// tag the rest of the series", never "make them identical". The client asks
// the person before calling it (see public/app.js), in both directions: when
// a book joins a series, and when a series member gains new genres.
router.post('/api/series/:id/genres', (req, res) => {
  const seriesId = Number(req.params.id);
  const lib = req.library.id;
  if (!oneSeries(seriesId, lib)) return res.status(404).json({ error: 'series not found' });
  // Another library's genre id is an unknown id here, same rule as setBookGenres.
  const known = db.prepare('SELECT id FROM genres WHERE id = ? AND library_id = ?');
  const ids = [...new Set((Array.isArray(req.body.genre_ids) ? req.body.genre_ids : []).map(Number))]
    .filter((n) => n && known.get(n, lib));
  if (!ids.length) return res.status(400).json({ error: 'genre_ids must name at least one genre' });
  const editions = db.prepare('SELECT DISTINCT edition FROM series_books WHERE series = ?')
    .all(seriesId).map((r) => r.edition);
  const link = db.prepare('INSERT OR IGNORE INTO book_genres (edition_id, genre_id) VALUES (?, ?)');
  let added = 0;
  db.transaction(() => {
    for (const ed of editions) for (const gid of ids) added += link.run(ed, gid).changes;
  })();
  res.json({ editions: editions.length, added });
});

// Removing a book leaves the other orders alone: they are the books' numbers in
// the series, not positions in a list (renumbering would be wrong when several
// editions share a number).
router.delete('/api/series/:id/books/:bookId', (req, res) => {
  const copy = db.prepare('SELECT edition_id FROM copies WHERE id = ? AND library_id = ?').get(req.params.bookId, req.library.id);
  if (!copy || !oneSeries(req.params.id, req.library.id)) return res.status(404).json({ error: 'Not found' });
  const info = db.prepare('DELETE FROM series_books WHERE series = ? AND edition = ?')
    .run(Number(req.params.id), copy.edition_id);
  if (info.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Genres — hierarchical taxonomy (parent_id NULL = top-level, else a subgenre).
// ---------------------------------------------------------------------------
const oneGenre = (id, lib) => db.prepare('SELECT * FROM genres WHERE id = ? AND library_id = ?').get(id, lib);

router.get('/api/genres', (req, res) => {
  res.json(db.prepare(`
    SELECT g.*, (SELECT COUNT(*) FROM book_genres bg WHERE bg.genre_id = g.id) AS book_count
    FROM genres g WHERE g.library_id = ? ORDER BY g.name COLLATE NOCASE`).all(req.library.id));
});

router.post('/api/genres', (req, res) => {
  const name = (req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  const lib = req.library.id;
  const parentId = req.body.parent_id ? Number(req.body.parent_id) : null;
  if (parentId && !oneGenre(parentId, lib)) {
    return res.status(400).json({ error: 'parent genre not found' });
  }
  // Reuse an existing entry with the same name in the same parent scope.
  const existing = db.prepare(
    'SELECT * FROM genres WHERE library_id = ? AND name = ? COLLATE NOCASE AND ifnull(parent_id, 0) = ifnull(?, 0)',
  ).get(lib, name, parentId);
  if (existing) {
    if (req.body.definition && !existing.definition) {
      db.prepare("UPDATE genres SET definition = ?, updated_at = datetime('now') WHERE id = ? AND library_id = ?")
        .run(req.body.definition, existing.id, lib);
    }
    return res.status(200).json(oneGenre(existing.id, lib));
  }
  const info = db.prepare('INSERT INTO genres (library_id, name, definition, parent_id) VALUES (?, ?, ?, ?)')
    .run(lib, name, req.body.definition || '', parentId);
  res.status(201).json(oneGenre(info.lastInsertRowid, lib));
});

router.put('/api/genres/:id', (req, res) => {
  const id = Number(req.params.id);
  const lib = req.library.id;
  const genre = oneGenre(id, lib);
  if (!genre) return res.status(404).json({ error: 'Not found' });
  const name = req.body.name !== undefined ? (req.body.name || '').trim() : genre.name;
  if (!name) return res.status(400).json({ error: 'name cannot be empty' });
  const definition = req.body.definition !== undefined ? req.body.definition : genre.definition;

  let parentId = genre.parent_id;
  if (req.body.parent_id !== undefined) {
    parentId = req.body.parent_id ? Number(req.body.parent_id) : null;
    if (parentId != null) {
      if (parentId === id) return res.status(400).json({ error: 'a genre cannot be its own parent' });
      if (!oneGenre(parentId, lib)) {
        return res.status(400).json({ error: 'parent genre not found' });
      }
      // Walk up from the proposed parent; reaching this genre would form a cycle.
      let cur = parentId;
      while (cur != null) {
        if (cur === id) return res.status(400).json({ error: 'cannot move a genre under one of its own descendants' });
        cur = db.prepare('SELECT parent_id FROM genres WHERE id = ?').get(cur)?.parent_id ?? null;
      }
    }
  }

  try {
    db.prepare("UPDATE genres SET name = ?, definition = ?, parent_id = ?, updated_at = datetime('now') WHERE id = ? AND library_id = ?")
      .run(name, definition, parentId, id, lib);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.status(409).json({ error: 'a genre with that name already exists under that parent' });
    throw err;
  }
  res.json(oneGenre(id, lib));
});

router.delete('/api/genres/:id', (req, res) => {
  // Children cascade (ON DELETE CASCADE); book_genres links cascade too.
  const info = db.prepare('DELETE FROM genres WHERE id = ? AND library_id = ?').run(req.params.id, req.library.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Your account and this library's members. Both are about people, so both
// need sign-in: with it off there is nobody to hold keys or be a member.
// ---------------------------------------------------------------------------
const needsSignIn = (req, res, next) => (req.user ? next()
  : res.status(404).json({ error: 'Sign-in is off, so there are no accounts or members.' }));

router.get('/api/account', (req, res) => {
  const library = { id: req.library.id, name: req.library.name, display: displayName(req.library.name) };
  if (!req.user) {
    // Sign-in off: the keys, if any, are the environment's, and the wishlist
    // is the anonymous user's (user 0 — see wishlist.js).
    return res.json({
      email: null, founder: false, manages: 0, library, libraries: [],
      wishlist_path: wishlistPath(req.library.name, null),
      openlibrary: { active: !!envCredentials(), from_env: true },
    });
  }
  res.json({
    email: req.user.email,
    // Whether this is the member who created the library — whose lookup keys
    // are theirs to manage.
    founder: req.user.id === founderId(req.library),
    // How many libraries' users they manage — every one they founded, all of
    // them for the server's owner. Nonzero shows the Users tab.
    manages: managedLibraries(req.user.id).length,
    library,
    libraries: librariesOf(req.user.id).map((l) => ({ id: l.id, name: l.name })),
    // The shareable address of this person's wishlist in THIS library (see
    // wishlist.js): the canonical lower-case spelling of library and email.
    wishlist_path: wishlistPath(req.library.name, req.user.email),
    openlibrary: olStatus(req.user.id),
  });
});

// Saved only once Open Library has accepted them: keys that cannot sign in
// would show Give back to somebody whose every send then fails.
router.put('/api/account/openlibrary', needsSignIn, async (req, res) => {
  const access = String(req.body?.access_key ?? '').trim();
  const secret = String(req.body?.secret_key ?? '').trim();
  if (!access || !secret) return res.status(400).json({ error: 'Both the access key and the secret key are needed.' });
  try {
    await login({ access, secret });
  } catch (e) {
    return res.status(422).json({ error: `Open Library did not accept those keys: ${e.message}` });
  }
  setOlCredentials(req.user.id, { access, secret });
  res.json(olStatus(req.user.id));
});

router.delete('/api/account/openlibrary', needsSignIn, (req, res) => {
  clearOlCredentials(req.user.id);
  res.json(olStatus(req.user.id));
});

// Who may sign in is the founder's business alone: only the member who
// created the library may see or change its users (the Users tab).
const needsFounder = (req, res, next) => (req.user.id === founderId(req.library) ? next()
  : res.status(403).json({ error: 'Only the person who created this library may manage its users.' }));

const memberList = (req) => members(req.library.id).map((m) => ({ ...m, you: m.id === req.user.id }));

router.get('/api/library/members', needsSignIn, needsFounder, (req, res) => {
  res.json(memberList(req));
});

// Enough of a check to catch a typo; Google decides whether the address is real
// when that person signs in.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.post('/api/library/members', needsSignIn, needsFounder, (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) return res.status(400).json({ error: 'That is not an email address.' });
  addMember(req.library.id, email, req.user.id);
  res.status(201).json(memberList(req));
});

router.put('/api/library/members/:userId', needsSignIn, needsFounder, (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) return res.status(400).json({ error: 'That is not an email address.' });
  const refusal = editMember(req.library.id, Number(req.params.userId), email, req.user.id);
  if (refusal) return res.status(409).json({ error: refusal });
  res.json(memberList(req));
});

router.delete('/api/library/members/:userId', needsSignIn, needsFounder, (req, res) => {
  const refusal = removeMember(req.library.id, Number(req.params.userId), req.user.id);
  if (refusal) return res.status(409).json({ error: refusal });
  res.status(204).end();
});

// The Users tab's view: every library whose users are yours to manage — each
// one you founded, and all of them for the server's owner — whichever library
// the session was opened for. A library that is not yours answers 404, the
// same as one that does not exist.
const managedLibrary = (req, res, next) => {
  const library = libraryById(Number(req.params.libId));
  if (!library || !(req.user.id === OWNER_ID || req.user.id === founderId(library))) {
    return res.status(404).json({ error: 'No such library of yours.' });
  }
  req.managed = library;
  next();
};

const managedView = (req, library) => ({
  id: library.id, name: library.name, display: displayName(library.name),
  members: members(library.id).map((m) => ({
    ...m, you: m.id === req.user.id, founder: m.id === founderId(library),
  })),
});

router.get('/api/managed/libraries', needsSignIn, (req, res) => {
  res.json(managedLibraries(req.user.id).map((l) => managedView(req, l)));
});

router.post('/api/managed/libraries/:libId/members', needsSignIn, managedLibrary, (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) return res.status(400).json({ error: 'That is not an email address.' });
  addMember(req.managed.id, email, req.user.id);
  res.status(201).json(managedView(req, req.managed));
});

router.put('/api/managed/libraries/:libId/members/:userId', needsSignIn, managedLibrary, (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) return res.status(400).json({ error: 'That is not an email address.' });
  const refusal = editMember(req.managed.id, Number(req.params.userId), email, req.user.id);
  if (refusal) return res.status(409).json({ error: refusal });
  res.json(managedView(req, req.managed));
});

router.delete('/api/managed/libraries/:libId/members/:userId', needsSignIn, managedLibrary, (req, res) => {
  const refusal = removeMember(req.managed.id, Number(req.params.userId), req.user.id);
  if (refusal) return res.status(409).json({ error: refusal });
  res.status(204).end();
});

// The library's lookup API keys (Google Books, ISBNdb): the founder's alone to
// see and change, and even the founder sees only a hint, never the key back.
router.get('/api/library/keys', needsSignIn, needsFounder, (req, res) => {
  res.json(libraryKeyStatus(req.library.id));
});

router.put('/api/library/keys', needsSignIn, needsFounder, (req, res) => {
  const body = {};
  for (const name of ['google_books', 'isbndb']) {
    if (req.body?.[name] === undefined) continue;
    const v = String(req.body[name]).trim();
    if (v.length > 200) return res.status(400).json({ error: 'That is not an API key.' });
    body[name] = v;
  }
  setLibraryKeys(req.library.id, body);
  res.json(libraryKeyStatus(req.library.id));
});

// ---------------------------------------------------------------------------
// ISBN lookup — merges Open Library and Google Books (see lookup.js), behind a
// cache so a re-scan or retry does not spend another query on a book already
// answered. Every cached answer — found or not — is kept at least 24 hours;
// found ones longer, since metadata barely changes. `?refresh=1` skips the
// cache to re-fetch on demand.
//
// When a source is rate-limited, stale cache beats no data: rather than fail, a
// throttled lookup falls back to whatever was last cached for the ISBN, however
// old, and only errors when nothing was ever cached. A rate-limit is itself
// never written to the cache — it is an outage, not an answer about the book.
// ---------------------------------------------------------------------------
const DAY_MS = 24 * 3600 * 1000;
// Floor every TTL at 24h so nothing is ever discarded younger than a day.
const LOOKUP_TTL_MS = Math.max(Number(process.env.LOOKUP_TTL_DAYS ?? 30) * DAY_MS, DAY_MS);
const NEGATIVE_TTL_MS = Math.max(Number(process.env.LOOKUP_NEGATIVE_TTL_HOURS ?? 24) * 3600 * 1000, DAY_MS);

const getCachedLookup = db.prepare('SELECT found, data, cached_at FROM lookup_cache WHERE isbn = ?');
const putCachedLookup = db.prepare(`INSERT INTO lookup_cache (isbn, found, data, cached_at)
  VALUES (@isbn, @found, @data, datetime('now'))
  ON CONFLICT(isbn) DO UPDATE SET found = @found, data = @data, cached_at = datetime('now')`);

const cacheAgeMs = (row) => Date.now() - new Date(row.cached_at + 'Z').getTime();
// A cached row is fresh if it is younger than the TTL for its kind.
function freshCachedLookup(isbn) {
  const row = getCachedLookup.get(isbn);
  if (!row) return null;
  const ttlMs = row.found ? LOOKUP_TTL_MS : NEGATIVE_TTL_MS;
  return cacheAgeMs(row) <= ttlMs ? row : null;
}

// Turn a cached row into a response. `state` is the X-Lookup-Cache label.
function serveCached(res, row, state) {
  res.set('X-Lookup-Cache', state);
  if (row.found) return res.json(JSON.parse(row.data));
  return res.status(404).json({ error: 'No metadata found for this ISBN' });
}

router.get('/api/lookup/:isbn', async (req, res) => {
  // A Library of Congress number stands in for an ISBN on pre-ISBN books.
  // Recognized only when the input is NOT an ISBN: an LCCN has no check
  // digit, so a valid ISBN always reads as the ISBN it is. Normalizing here
  // (not just stripping) keeps "68-12345" and "68012345" one cache entry.
  const raw = req.params.isbn;
  const lccn = canonicalIsbn(raw) ? null : canonicalLccn(raw);
  const isbn = lccn ?? raw.replace(/[^0-9Xx]/g, '');
  if (!isbn) return res.status(400).json({ error: 'invalid isbn' });

  if (req.query.refresh !== '1') {
    const fresh = freshCachedLookup(isbn);
    if (fresh) return serveCached(res, fresh, 'hit');
  }

  try {
    // The keyed sources use THIS library's keys (its founder's to manage),
    // falling back to the server-wide environment defaults.
    const keys = libraryKeys(req.library.id);
    const data = await lookupIsbn(isbn, { apiKey: keys.google_books, isbndbKey: keys.isbndb });
    // Cache the answer either way — found, or a genuine "no source has it".
    putCachedLookup.run({ isbn, found: data ? 1 : 0, data: data ? JSON.stringify(data) : null });
    res.set('X-Lookup-Cache', 'miss');
    if (!data) return res.status(404).json({ error: 'No metadata found for this ISBN' });
    res.json(data);
  } catch (err) {
    if (err instanceof RateLimitError) {
      // Prefer stale data to no data: whatever was last cached, however old.
      const stale = getCachedLookup.get(isbn);
      if (stale) return serveCached(res, stale, 'stale');
      return res.status(503).json({
        error: 'A metadata source is rate-limited right now, and this ISBN has not been '
          + 'looked up before, so there is nothing cached to fall back on. Try again later.',
      });
    }
    console.error('lookup failed', err);
    res.status(502).json({ error: 'Lookup service failed' });
  }
});

// ---------------------------------------------------------------------------
// EPUB import — parse an uploaded .epub (metadata + cover) into a book record.
// Body is the raw EPUB; optional query: shelf_id, status.
// ---------------------------------------------------------------------------
router.post('/api/import/epub', express.raw({ type: () => true, limit: '80mb' }), async (req, res) => {
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'empty request body' });
  let meta;
  try {
    meta = parseEpub(req.body);
  } catch (err) {
    return res.status(422).json({ error: `Could not parse EPUB: ${err.message}` });
  }
  if (!meta.title) return res.status(422).json({ error: 'EPUB has no title' });

  let coverJpeg = null;
  if (meta.cover) {
    try {
      // Straight to a buffer and then to a file: there is no longer any reason to
      // base64 it, which used to inflate the image by a third on its way into a
      // column it no longer occupies.
      coverJpeg = await sharp(meta.cover.data).resize({ width: 500, withoutEnlargement: true })
        .jpeg({ quality: 82 }).toBuffer();
    } catch { /* unreadable cover image — import without one */ }
  }

  const data = pick({
    title: meta.title,
    authors: meta.authors,
    isbn: meta.isbn,
    publisher: meta.publisher,
    published_date: meta.published_date,
    format: 'ebook',
    status: req.query.status || 'tbr',
    source: 'epub',
    shelf_id: req.query.shelf_id || null,
  }, BOOK_COLS);
  const lib = req.library.id;
  if (!shelfInLibrary(data.shelf_id, lib)) return badShelf(res);
  const { edition, copy } = splitBookData(data);
  const create = db.transaction(() => {
    const editionId = resolveEdition(edition, data.isbn, lib);
    const id = insert('copies', { ...copy, edition_id: editionId, library_id: lib });
    setUserStatus.run({ me: userId(req), copy: id, status: data.status ?? 'tbr' });
    return id;
  });
  const id = create();
  if (coverJpeg) applyImages(id, { cover: { buf: coverJpeg, mime: 'image/jpeg' } }, lib);
  // Through coverRef like every other book response: the client just uploaded
  // this file and has no use for its cover echoed back as half a megabyte of
  // base64. It gets the same reference URL the rest of the API returns.
  res.status(201).json(coverRef(oneBook(id, lib, userId(req))));
});

app.use(BASE || '/', router);

listen(app, LISTEN, () => {
  // Due dates are compared against the local civil date, so the timezone is part of
  // the app's behaviour, not just cosmetics. Stating it makes a container running on
  // the default UTC obvious instead of subtly shifting what counts as overdue.
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  console.log(`📚 Home Library on ${describeTarget(LISTEN, BASE)}`);
  console.log(`   timezone ${tz}${tz === 'UTC' ? ' (set TZ if that is not intended — due dates use it)' : ''}`);
  // Who can reach this is not a detail to leave implicit in a config file. Say
  // it on every boot, so an install that is open to the world is open on
  // purpose rather than because a variable went missing in a deploy.
  if (!authConfigured()) {
    console.log('   sign-in OFF — anyone who can reach this server can edit the library');
    console.log('   (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to require a Google account)');
  } else {
    const n = db.prepare('SELECT (SELECT COUNT(*) FROM libraries) AS libraries, (SELECT COUNT(*) FROM users) AS users').get();
    console.log(`   sign-in required; ${n.libraries} librar${n.libraries === 1 ? 'y' : 'ies'}, ${n.users} user(s)`
      + ' — naming a new library at sign-in creates it');
    console.log(`   sessions idle out after ${sessionIdleDays()} day(s) of no visits, and slide forward on every visit`);
    // Renamed when the timeout became a sliding one. Say so rather than ignore
    // it: a variable that stopped being read is exactly the kind of change that
    // silently lengthens a session nobody meant to lengthen.
    if (process.env.SESSION_TTL_DAYS) {
      console.log('   SESSION_TTL_DAYS is no longer read — the timeout now slides; use SESSION_IDLE_DAYS');
    }
    if (sessionSecretIsEphemeral()) {
      console.log('   SESSION_SECRET unset — sessions are signed with a new key each boot, so a restart signs everyone out');
    }
    const mail = mailConfig();
    console.log(mail ? `   new libraries are mailed to user ${OWNER_ID} via ${mail.user} at ${mail.host}:${mail.port}`
      : '   SMTP_USER / SMTP_PASSWORD unset — nobody is told when a new library is created');
  }
});
