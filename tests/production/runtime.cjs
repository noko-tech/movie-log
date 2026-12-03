// Execute the generated Auth/movie loader in Node's VM, with no browser/network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const html = fs.readFileSync(process.argv[2], 'utf8');
const site = 'https://noko-tech.github.io/movie-log/';
const project = 'https://saxbjwyjwshpsiiamoes.supabase.co';
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
  .map(m => m[1]).find(s => s.includes('client = window.supabase.createClient'));
assert(script, 'Generated Auth script is missing');
const cleanupStart = html.indexOf('      function clearMoviePrivateView() {');
const cleanupEnd = html.indexOf('      // TMDb', cleanupStart);
assert(cleanupStart >= 0 && cleanupEnd > cleanupStart, 'Private view cleanup is missing');
const cleanupScript = html.slice(cleanupStart, cleanupEnd);
const owners = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003'];
const stamp = '2026-01-02T03:04:05.123456+00:00';
const row = (user, i) => ({ id: '10000000-0000-4000-8000-' + String(i).padStart(12, '0'), user_id: user,
  legacy_local_id: 'synthetic-' + i, created_at: stamp, updated_at: stamp,
  title: 'Synthetic ' + i, rating: 4, favorite: false, status: 'watched', tmdb_id: i,
  year: 2020, runtime: 100, series_order: null, media_type: 'movie', poster_url: null, overview: null,
  genre: '', country: null, director: null, writer: null, cast: null, watch_date: '2026-01', comment: '', series_name: null });

class Element {
  constructor() {
    this.value = ''; this.hidden = false; this.disabled = false; this.textContent = '';
    this.dataset = {}; this.validity = {}; this.listeners = new Map(); this.attributes = new Map();
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  addEventListener(event, fn) { this.listeners.set(event, fn); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  replaceChildren() { this.textContent = ''; this.innerHTML = ''; }
  querySelectorAll(selector) { return (this.children || []).filter(e => selector !== 'input' || e.tagName === 'INPUT'); }
  focus() {}
  async emit(event) { await this.listeners.get(event)?.({ preventDefault() {} }); }
}

function setup(url = site, signedIn = true, persisted) {
  const elements = new Map([...html.matchAll(/<[a-z][^<>]*?\sid="([^"]+)"[^<>]*>/gi)].map(m => [m[1], new Element()]));
  for (const [id, e] of elements) e.tagName = id.startsWith('auth') && !id.endsWith('Btn') ? 'INPUT' : 'DIV';
  const values = persisted || new Map([['movieLog_movies', '[{"id":"old-account-cache"}]'], ['movieLog_sync_meta_v1', '{}']]);
  const sessionValues = new Map(), windowEvents = new Map();
  const storage = map => ({ get length() { return map.size; }, key: i => [...map.keys()][i] ?? null,
    getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key) });
  elements.get('authForm').children = ['authEmail', 'authPassword', 'authSubmitBtn']
    .map(id => elements.get(id));
  const queued = new Map(), profileSessions = [], calls = [];
  let nextTimer = 0;
  const location = new URL(url); location.reload = () => { throw Error('Unexpected reload'); };
  let active = signedIn ? owners[0] : null, authEvent, failRead = false, holdRead = false, release;
  let passwordRejected = false, crossOwnerRead = false, logoutFailed = false, logoutHeld = false, releaseLogout;
  let loginOwner = owners[0];
  const currentSession = () => active ? { user: { id: active, user_metadata: {
    full_name: 'Synthetic ' + String.fromCharCode(65 + owners.indexOf(active)),
  } }, access_token: 'synthetic-runtime-token' } : null;
  const dataFor = user => user === owners[0] ? Array.from({ length: 113 }, (_, i) => row(user, i + 1))
    : user === owners[1] ? [row(user, 999)] : [];
  class Query {
    select(columns, options) { this.columns = columns; this.options = options || {}; return this; }
    eq(column, value) { assert.equal(column, 'user_id'); this.owner = value; return this; }
    order(column) { assert.equal(column, 'id'); return this; }
    range(first, last) { this.first = first; this.last = last; return this; }
    then(resolve, reject) {
      assert(owners.includes(this.owner), 'Every movie read must filter by a verified owner');
      calls.push({ read: this.owner, head: Boolean(this.options.head) });
      const rows = dataFor(crossOwnerRead ? owners[1] : this.owner);
      const result = failRead ? { data: null, count: null, error: { code: '42501' } }
        : { data: this.options.head ? null : rows.slice(this.first || 0, (this.last ?? rows.length - 1) + 1), count: rows.length, error: null };
      if (holdRead && !this.options.head) {
        holdRead = false;
        return new Promise(done => { release = () => done(result); }).then(resolve, reject);
      }
      return Promise.resolve(result).then(resolve, reject);
    }
  }
  const client = {
    auth: {
      onAuthStateChange(fn) { authEvent = fn; },
      async getSession() { calls.push({ readSession: true }); return { data: { session: currentSession() }, error: null }; },
      async getUser() { return { data: { user: currentSession()?.user || null }, error: null }; },
      async signInWithOAuth() { calls.push({ forbidden: 'oauth' }); throw Error('Unexpected OAuth start'); },
      async signInWithPassword(credentials) {
        assert.equal(credentials.email, 'synthetic@example.invalid');
        assert.equal(credentials.password, 'synthetic-password-only');
        calls.push({ emailLogin: true });
        if (passwordRejected) return { data: null, error: { status: 400, code: 'invalid_credentials' } };
        active = loginOwner;
        authEvent('SIGNED_IN', currentSession());
        return { data: { session: currentSession() }, error: null };
      },
      async signUp() { calls.push({ forbidden: 'signup' }); throw Error('Unexpected registration'); },
      async signOut(options) {
        calls.push({ logout: options.scope });
        if (logoutHeld) await new Promise(resolve => { releaseLogout = resolve; });
        if (logoutFailed) return { error: { status: 503 } };
        active = null; authEvent('SIGNED_OUT', null); return { error: null };
      },
    },
    schema(name) { assert.equal(name, 'public'); return this; },
    from(name) { assert.equal(name, 'movie_logs'); return new Query(); },
    rpc() { throw Error('Unexpected database write'); },
  };
  const context = {
    URL, URLSearchParams, AbortController, Date, console: { info() {}, warn() {}, log() {}, table() {} },
    location, history: { state: null, replaceState(_state, _title, url) { location.href = String(url); } },
    setTimeout(fn, delay = 0) { queued.set(++nextTimer, { fn, delay }); return nextTimer; }, clearTimeout(id) { queued.delete(id); },
    localStorage: storage(values), sessionStorage: storage(sessionValues),
    fetch() { throw Error('Unexpected network request'); },
    addEventListener(name, fn) { const list = windowEvents.get(name) || []; list.push(fn); windowEvents.set(name, list); },
    document: { getElementById(id) { assert(elements.has(id), 'Missing DOM element: ' + id); return elements.get(id); },
      querySelector(selector) { assert.equal(selector, '#listView .pc-user-name'); return elements.get('accountDisplayName'); },
      querySelectorAll(selector) {
        assert.equal(selector, '#formView input, #formView textarea, #formView select');
        return [...elements].filter(([id]) => id.endsWith('Input')).map(([, element]) => element);
      },
      documentElement: { dataset: {} } },
    supabase: { createClient(url, key, options) {
      assert.equal(url, project); assert(key.startsWith('sb_publishable_'));
      assert.equal(options.auth.persistSession, true);
      assert.equal(options.auth.autoRefreshToken, true);
      assert.equal(options.auth.detectSessionInUrl, false);
      calls.push({ client: url }); return client;
    } },
    MovieLogProfile: { setSession(session) { profileSessions.push(session?.user?.id || null); },
      displayName(user) { return user?.user_metadata?.full_name || 'ユーザー'; } },
    populateYearFilter() {}, showView() {}, cancelTitleSearch() {}, cancelNewFormDetails() {},
    movies: [], saveNewMovieToSupabase: null, updateMovieInSupabase: null, deleteMovieFromSupabase: null,
    loadMovieForEdit: null, authenticatedTmdbRequest: null,
    movieEditOpenRequest: 0, editingId: null, movieEditSession: null, newMovieSaveOperation: null,
    newMovieSaveRunning: false, movieEditSavingIds: new Set(), formSaveRequest: null,
    selectedTmdbResult: null, currentTmdbId: null, newFormAutoValues: {}, newFormFetchedValues: null,
    newFormSelectionKey: null, newFormManualFields: new Set(), newFormManualPoster: false, newFormManualMetadata: false,
    selectedGenres: [], currentRating: 0, searchQuery: '', currentDirectorFilter: '', currentCastFilter: '',
    currentGenreFilter: '', currentRatingFilter: '', currentYearFilter: '', currentFavoriteFilter: '', currentStatus: 'all',
    newFormPickers: null, clearFormSaveFeedback() {},
  };
  context.window = context;
  vm.createContext(context); vm.runInContext(cleanupScript + '\n' + script, context, { timeout: 1500 });
  const flush = async () => {
    for (let round = 0; round < 30; round++) {
      await new Promise(setImmediate);
      for (const [id, task] of queued) if (task.delay === 0) { queued.delete(id); task.fn(); }
    }
    assert(!calls.some(c => c.forbidden), 'Production attempted a disabled authentication method');
  };
  return { context, elements, calls, values, sessionValues, profileSessions, flush,
    emitWindow(name, event = {}) { for (const fn of windowEvents.get(name) || []) fn(event); },
    expireTimers() { for (const [id, task] of queued) { queued.delete(id); task.fn(); } },
    failLogout() { logoutFailed = true; }, holdLogout() { logoutHeld = true; },
    releaseLogout() { assert(releaseLogout); releaseLogout(); },
    loginAs(id) { loginOwner = id; }, emitAuth() { authEvent('TOKEN_REFRESHED', currentSession()); },
    switchAccount(id) { active = id; authEvent('SIGNED_IN', currentSession()); },
    failRead() { failRead = true; }, holdRead() { holdRead = true; },
    rejectPassword() { passwordRejected = true; },
    wrongOwnerResponse() { crossOwnerRead = true; },
    release() { assert(release); release(); }, isWaiting() { return Boolean(release); } };
}

test('generated production client loads 113 owner-only rows without any write or restore', async () => {
  const f = setup(); await f.flush();
  assert.equal(f.context.movies.length, 113);
  assert.equal(f.context.document.documentElement.dataset.authState, 'authenticated');
  assert(f.calls.filter(c => c.read).every(c => c.read === owners[0]));
  assert.equal(JSON.parse(f.values.get('movieLog_movies')).length, 113);
  assert.equal(f.elements.get('accountDisplayName').textContent, 'Synthetic A');
  for (const name of ['saveNewMovieToSupabase', 'updateMovieInSupabase', 'deleteMovieFromSupabase', 'loadMovieForEdit', 'authenticatedTmdbRequest'])
    assert.equal(typeof f.context[name], 'function');
});

test('foreign, local and STAGING locations cannot even create the production client', async () => {
  for (const url of ['http://127.0.0.1:8000/', 'https://movie-log-staging-noko.pages.dev/',
    'https://noko-tech.github.io/movie-log-preview/', 'https://other.example.invalid/movie-log/']) {
    const f = setup(url); await f.flush();
    assert.equal(f.calls.length, 0); assert.equal(f.context.movies.length, 0);
    assert.equal(f.context.document.documentElement.dataset.authState, 'guest');
  }
  const f = setup(site + 'index.html'); await f.flush(); assert.equal(f.context.movies.length, 113);
});

test('account switch clears the previous owner before loading the new owner', async () => {
  const f = setup(); await f.flush(); f.switchAccount(owners[1]);
  assert.equal(f.context.movies.length, 0); await f.flush();
  assert.equal(f.context.movies.length, 1); assert.equal(f.context.movies[0].id, 'synthetic-999');
  assert.equal(f.elements.get('accountDisplayName').textContent, 'Synthetic B');
  assert.equal(f.profileSessions.at(-1), owners[1]);
});

test('a delayed previous-owner read cannot replace the next account data', async () => {
  const f = setup(); f.holdRead(); await f.flush(); assert(f.isWaiting());
  f.switchAccount(owners[1]); await f.flush(); f.release(); await f.flush();
  assert.equal(f.context.movies.length, 1); assert.equal(f.context.movies[0].id, 'synthetic-999');
});

test('read errors do not display a stale cache or pretend the owner has zero records', async () => {
  const f = setup(); f.failRead(); await f.flush();
  assert.equal(f.context.movies.length, 0);
  assert.notEqual(f.context.document.documentElement.dataset.authState, 'authenticated');
  assert.equal(f.elements.get('authRetryBtn').hidden, false);
  assert.match(f.elements.get('authMessage').textContent, /読み込めません/);
  assert.equal(f.values.get('movieLog_movies'), undefined);
});

test('generated application exposes no file restore, test-write or manual migration entry point', async () => {
  const f = setup(); await f.flush();
  for (const name of ['restoreBackup', 'prepareBackupMoviesForRestore', 'runSupabaseRlsTest',
    'migrateOneMovieToSupabase', 'migrateRemainingMoviesToSupabase', 'checkSupabaseMigrationReady',
    'verifySupabaseMigration', 'previewSupabaseRestore', 'restoreMoviesFromSupabase',
    'initializeSupabaseSyncMetadata', 'checkSupabaseSyncDiff']) assert.equal(f.context[name], undefined);
  assert(!f.elements.has('backupRestoreBtn')); assert(!f.elements.has('backupFileInput'));
  assert(f.elements.has('backupSaveBtn')); assert(f.elements.has('profileImageChange'));
});

function fillEmail(f) {
  f.elements.get('authEmail').value = '  synthetic@example.invalid  ';
  f.elements.get('authPassword').value = 'synthetic-password-only';
}

test('existing email login loads only its 113 records; local logout clears profile and list', async () => {
  const f = setup(site, false); await f.flush(); fillEmail(f);
  assert.equal(f.context.document.documentElement.dataset.authState, 'guest');
  await f.elements.get('authForm').emit('submit'); await f.flush();
  assert.equal(f.calls.filter(c => c.emailLogin).length, 1);
  assert.equal(f.context.movies.length, 113);
  assert(f.calls.filter(c => c.read).every(c => c.read === owners[0]));
  assert.equal(f.profileSessions.at(-1), owners[0]);
  assert.equal(f.elements.get('authPassword').value, '');
  await f.elements.get('authLogoutBtn').emit('click'); await f.flush();
  assert.equal(f.calls.filter(c => c.logout === 'local').length, 1);
  assert.equal(f.context.movies.length, 0);
  assert.equal(f.profileSessions.at(-1), null);
  assert.equal(f.elements.get('accountDisplayName').textContent, 'ユーザー');
  assert.equal(f.context.document.documentElement.dataset.authState, 'guest');
  fillEmail(f); await f.elements.get('authForm').emit('submit'); await f.flush();
  assert.equal(f.context.movies.length, 113);
});

test('restored sessions initialize the profile and owner list without a new login', async () => {
  const f = setup(); await f.flush();
  assert(f.calls.some(c => c.readSession));
  assert.equal(f.profileSessions.at(-1), owners[0]);
  assert.equal(f.calls.filter(c => c.emailLogin).length, 0);
  assert.equal(f.context.movies.length, 113);
});

test('the guest page exposes no registration or Google control for any URL mode', async () => {
  for (const suffix of ['', '?mode=signup&provider=google', '?code=synthetic-unused-code']) {
    const f = setup(site + suffix, false); await f.flush();
    assert.equal(f.context.document.documentElement.dataset.authState, 'guest');
    assert(!f.calls.some(c => c.emailLogin || c.read));
    for (const id of ['authGoogleBtn', 'authGoogleLabel', 'authSwitchBtn', 'authConfirmField', 'authPasswordConfirm'])
      assert.equal(f.elements.has(id), false);
    assert.equal(f.elements.get('authSubmitBtn').disabled, false);
  }
});

test('empty or invalid fields never send a request and double submit sends one password login', async () => {
  const f = setup(site, false); await f.flush();
  const form = f.elements.get('authForm'), email = f.elements.get('authEmail');
  await form.emit('submit'); assert.match(f.elements.get('authMessage').textContent, /メールアドレスを入力/);
  email.value = 'not-an-address'; email.validity.typeMismatch = true;
  await form.emit('submit'); assert.match(f.elements.get('authMessage').textContent, /形式/);
  email.value = 'synthetic@example.invalid'; email.validity.typeMismatch = false;
  await form.emit('submit'); assert.match(f.elements.get('authMessage').textContent, /パスワードを入力/);
  assert(!f.calls.some(c => c.emailLogin));
  fillEmail(f);
  const first = form.emit('submit');
  assert.equal(f.elements.get('authSubmitBtn').disabled, true);
  await Promise.all([first, form.emit('submit')]); await f.flush();
  assert.equal(f.calls.filter(c => c.emailLogin).length, 1);
  assert.equal(f.elements.get('authSubmitBtn').disabled, false);
});

test('invalid email credentials keep the form usable and never load another account', async () => {
  const f = setup(site, false); await f.flush(); f.rejectPassword(); fillEmail(f);
  await f.elements.get('authForm').emit('submit'); await f.flush();
  assert.equal(f.context.document.documentElement.dataset.authState, 'guest');
  assert.match(f.elements.get('authMessage').textContent, /正しくありません/);
  assert.equal(f.elements.get('authSubmitBtn').disabled, false);
  assert(!f.calls.some(c => c.read));
});

test('a stale return error is cleared safely and the email form stays available', async () => {
  for (const [suffix, expected] of [
    ['?error=access_denied&error_description=synthetic-private', /メールアドレスとパスワード/],
    ['#error=server_error&error_description=synthetic-private', /メールアドレスとパスワード/],
    ['?error_code=otp_expired', /確認リンク/],
  ]) {
    const f = setup(site + suffix, false); await f.flush();
    assert.match(f.elements.get('authMessage').textContent, expected);
    assert.doesNotMatch(f.elements.get('authMessage').textContent, /Google|招待|synthetic-private/);
    assert.equal(f.context.location.search, ''); assert.equal(f.context.location.hash, '');
    fillEmail(f); await f.elements.get('authForm').emit('submit'); await f.flush();
    assert.equal(f.context.movies.length, 113);
  }
});

test('password visibility setup works with a single password field and resets on auth state changes', async () => {
  const begin = html.indexOf('function setupAuthPasswordVisibility() {');
  const finish = html.indexOf('      function init() {', begin);
  assert(begin >= 0 && finish > begin);
  const password = new Element(), button = new Element(), root = {};
  button.setAttribute('aria-controls', 'authPassword');
  let reset;
  const document = {
    documentElement: root,
    getElementById(id) { assert.equal(id, 'authPassword'); return password; },
    querySelectorAll(selector) { assert.equal(selector, '#authView .auth-password-toggle'); return [button]; },
  };
  class MutationObserver {
    constructor(callback) { reset = callback; }
    observe(target, options) { assert.equal(target, root); assert.equal(options.attributeFilter[0], 'data-auth-state'); }
  }
  vm.runInNewContext(html.slice(begin, finish) + '\nsetupAuthPasswordVisibility();', { document, MutationObserver });
  await button.emit('click'); assert.equal(password.type, 'text');
  assert.equal(button.getAttribute('aria-label'), 'パスワードを隠す');
  reset(); assert.equal(password.type, 'password');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
});

test('a response containing another owner is rejected before any movie is displayed', async () => {
  const f = setup(); f.wrongOwnerResponse(); await f.flush();
  assert.equal(f.context.movies.length, 0);
  assert.notEqual(f.context.document.documentElement.dataset.authState, 'authenticated');
  assert.equal(f.elements.get('authRetryBtn').hidden, false);
  assert.match(f.elements.get('authMessage').textContent, /読み込めません/);
  assert.equal(f.values.get('movieLog_movies'), undefined);
});

const authKey = `sb-${new URL(project).hostname.split('.')[0]}-auth-token`;
const privacyKey = 'movieLog_privacy_logout_v1';
function assertPrivateDataGone(f) {
  assert.equal(f.context.movies.length, 0);
  assert.equal(f.values.has('movieLog_movies'), false);
  assert.equal(f.values.has('movieLog_sync_meta_v1'), false);
  assert.equal(f.context.document.documentElement.dataset.authState, 'guest');
  assert.equal(f.profileSessions.at(-1), null);
}

test('logout immediately drops drafts, hidden details and owner data before a held network call completes', async () => {
  const f = setup(); await f.flush();
  f.context.movieEditSession = { title: 'Private draft' };
  f.context.newMovieSaveOperation = { title: 'Private pending insert' };
  f.context.selectedTmdbResult = { overview: 'Private selection' };
  f.context.newFormAutoValues = { title: 'Private title' };
  f.context.newFormManualFields.add('title');
  f.context.movieEditSavingIds.add('private-id');
  f.context.searchQuery = 'Private search';
  f.elements.get('commentInput').value = 'Private comment';
  f.elements.get('detailContent').innerHTML = 'Private detail';
  f.elements.get('previewImg').setAttribute('src', 'https://example.invalid/private');
  f.holdLogout(); const pending = f.elements.get('authLogoutBtn').emit('click');
  assertPrivateDataGone(f);
  assert.equal(f.elements.get('commentInput').value, '');
  assert.equal(f.elements.get('detailContent').innerHTML, '');
  assert.equal(f.elements.get('previewImg').getAttribute('src'), null);
  for (const key of ['movieEditSession', 'newMovieSaveOperation', 'selectedTmdbResult']) assert.equal(f.context[key], null);
  assert.equal(Object.keys(f.context.newFormAutoValues).length, 0);
  assert.equal(f.context.movieEditSavingIds.size, 0);
  assert.equal(f.context.newFormManualFields.size, 0);
  assert.equal(f.context.searchQuery, '');
  f.releaseLogout(); await pending; await f.flush(); assertPrivateDataGone(f);
});

test('logout removes only owned movie/auth storage in both storage areas and keeps preferences and other projects', async () => {
  const f = setup(); await f.flush();
  for (const map of [f.values, f.sessionValues]) {
    map.set('movieLog_sync_meta_v1', 'private-sync');
    map.set('movieLog_movies', 'private-movie');
    for (const suffix of ['', '-user', '-code-verifier', '-flows-code-verifier', '-flow-synthetic-code-verifier']) map.set(authKey + suffix, 'private-auth');
    map.set('movieLog_sort', 'rating-desc');
    map.set('unrelated-data', 'keep'); map.set('sb-otherproject-auth-token', 'keep');
  }
  await f.elements.get('authLogoutBtn').emit('click'); await f.flush();
  for (const map of [f.values, f.sessionValues]) {
    assert(![...map.keys()].some(k => k.startsWith(authKey)));
    assert.equal(map.has('movieLog_movies'), false);
    assert.equal(map.has('movieLog_sync_meta_v1'), false);
    assert.equal(map.get('movieLog_sort'), 'rating-desc');
    assert.equal(map.get('unrelated-data'), 'keep'); assert.equal(map.get('sb-otherproject-auth-token'), 'keep');
  }
  assert.equal(f.values.get(privacyKey), '1');
});

test('failed logout stays private across stale Auth events and reload; explicit B login releases the barrier', async () => {
  const f = setup(); await f.flush(); f.failLogout();
  await f.elements.get('authLogoutBtn').emit('click'); await f.flush();
  assertPrivateDataGone(f); assert.match(f.elements.get('authMessage').textContent, /確認できませんでした/);
  f.emitAuth(); await f.flush(); assertPrivateDataGone(f);
  const reloaded = setup(site, true, f.values); await reloaded.flush();
  assertPrivateDataGone(reloaded); assert(!reloaded.calls.some(c => c.read));
  reloaded.loginAs(owners[1]); fillEmail(reloaded);
  await reloaded.elements.get('authForm').emit('submit'); await reloaded.flush();
  assert.equal(reloaded.context.movies.length, 1);
  assert.equal(reloaded.context.movies[0].id, 'synthetic-999');
  assert.equal(reloaded.values.has(privacyKey), false);
});

test('logout timeout keeps private data gone and locks another login until reload', async () => {
  const f = setup(); await f.flush(); f.holdLogout();
  const pending = f.elements.get('authLogoutBtn').emit('click');
  assertPrivateDataGone(f); f.expireTimers(); await pending;
  assert.equal(f.elements.get('authSubmitBtn').disabled, true);
  assert.equal(f.elements.get('authRetryBtn').hidden, false);
  fillEmail(f); await f.elements.get('authForm').emit('submit');
  assert(!f.calls.some(c => c.emailLogin));
  f.releaseLogout(); await f.flush(); assertPrivateDataGone(f);
});

test('a delayed owner read cannot recreate the cache after logout', async () => {
  const f = setup(); f.holdRead(); await f.flush();
  await f.elements.get('authLogoutBtn').emit('click'); f.release(); await f.flush(); assertPrivateDataGone(f);
});

test('pagehide scrubs private data; a restored page revalidates the session before reading', async () => {
  const f = setup(); await f.flush();
  f.emitWindow('pagehide'); assertPrivateDataGone(f);
  f.holdRead(); f.emitWindow('pageshow', { persisted: true });
  assertPrivateDataGone(f); await f.flush(); assert.equal(f.context.movies.length, 0);
  f.release(); await f.flush(); assert.equal(f.context.movies.length, 113);
  f.emitWindow('pagehide'); f.values.set(privacyKey, '1');
  f.emitWindow('pageshow', { persisted: true }); await f.flush(); assertPrivateDataGone(f);
});

test('another tab logout clears the current view and blocks late callbacks', async () => {
  const f = setup(); await f.flush();
  f.values.set(privacyKey, '1'); f.emitWindow('storage', { key: privacyKey });
  assertPrivateDataGone(f); f.emitAuth(); await f.flush(); assertPrivateDataGone(f);
});

test('explicit login in another tab can release a completed logout without deleting the new session', async () => {
  const f = setup(); await f.flush();
  await f.elements.get('authLogoutBtn').emit('click');
  f.switchAccount(owners[1]); await f.flush(); assertPrivateDataGone(f);
  f.values.delete(privacyKey); f.values.set(authKey, 'new-owner-auth');
  f.emitWindow('storage', { key: privacyKey }); await f.flush();
  assert.equal(f.context.movies.length, 1);
  assert.equal(f.context.movies[0].id, 'synthetic-999');
  assert.equal(f.values.get(authKey), 'new-owner-auth');
});

test('storage removal failure is reported without leaving movie data visible', async () => {
  const f = setup(); await f.flush();
  f.context.localStorage.removeItem = () => { throw Error('Synthetic storage failure'); };
  await f.elements.get('authLogoutBtn').emit('click'); await f.flush();
  assert.equal(f.context.movies.length, 0);
  assert.equal(f.context.document.documentElement.dataset.authState, 'guest');
  assert.match(f.elements.get('authMessage').textContent, /消去を確認できませんでした/);
  assert.equal(f.elements.get('authRetryBtn').hidden, false);
});
