// Full application + real Auth SDK; every request is fulfilled locally or aborted.
// Synthetic accounts only. This test never contacts a Supabase project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require(require.resolve('playwright', { paths: [process.env.MOVIE_LOG_TEST_DEPS || __dirname] }));
const site = process.env.MOVIE_LOG_PAGES_SITE, out = process.env.MOVIE_LOG_TEST_OUTPUT;
assert(site && out && process.env.MOVIE_LOG_TEST_TAILWIND, 'Provide generated synthetic site, output and local Tailwind bundle');
fs.mkdirSync(out, { recursive: true });
const html = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
assert(html.includes('sb_publishable_SYNTHETIC_PRODUCTION_ONLY_1234567890'), 'Use the synthetic offline build only');
const project = html.match(/const projectUrl = "([^"]+)"/)[1];
const storageKey = `sb-${new URL(project).hostname.split('.')[0]}-auth-token`;
const sdkEntry = require.resolve('@supabase/supabase-js', { paths: [process.env.MOVIE_LOG_TEST_DEPS || __dirname] });
const sdkFile = [path.join(path.dirname(sdkEntry), 'umd/supabase.js'), path.resolve(path.dirname(sdkEntry), '../umd/supabase.js')].find(fs.existsSync);
assert(sdkFile);
const user = n => ({ id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, aud: 'authenticated', role: 'authenticated',
  email: `mock-${n}@example.invalid`, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: `模擬ユーザー${n}` } });
const movie = n => ({ id: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`, user_id: user(n).id,
  legacy_local_id: `mock-${n}`, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  title: `模擬作品${n} ＡＢＣ ガンダム`, rating: 4, favorite: false, status: 'watched', tmdb_id: n,
  year: 2020, runtime: 100, media_type: 'movie', poster_url: null, overview: `模擬あらすじ${n}`,
  genre: '', country: null, director: null, writer: null, cast: null, watch_date: '2026-01', comment: `模擬感想${n}`,
  series_name: null, series_order: null });
function session(u) {
  const expires_at = Math.floor(Date.now() / 1000) + 3600;
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return { access_token: encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub: u.id, exp: expires_at }) + '.local-only',
    refresh_token: 'synthetic-local-only', expires_at, expires_in: 3600, token_type: 'bearer', user: u };
}
const mime = name => ({ '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.txt': 'text/plain' })[path.extname(name)] || 'application/octet-stream';
const results = [];
async function run(engine, browser, width, storageBlocked = false) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 600, serviceWorkers: 'block' });
  let active = user(1), nextLogin = 1, holdLogout = false, releaseLogout;
  const unexpected = [], errors = [], reads = [];
  const serverRows = [movie(1), movie(2)];
  const writes = { mode: 'success', calls: [], pending: [], serial: 10 };
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': 'Content-Range' };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    const json = (value, headers = {}) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value), headers: { ...cors, ...headers } });
    if (url.origin === 'https://noko-tech.github.io' && url.pathname.startsWith('/movie-log/')) {
      const file = path.resolve(site, decodeURIComponent(url.pathname.slice('/movie-log/'.length)) || 'index.html');
      if (file.startsWith(path.resolve(site) + path.sep) && fs.existsSync(file)) return route.fulfill({ contentType: mime(file), body: fs.readFileSync(file) });
    }
    if (url.hostname === 'cdn.tailwindcss.com') return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(process.env.MOVIE_LOG_TEST_TAILWIND), headers: { 'Access-Control-Allow-Origin': '*' } });
    if (url.hostname === 'cdn.jsdelivr.net') return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(sdkFile), headers: { 'Access-Control-Allow-Origin': '*' } });
    if (url.hostname === 'fonts.googleapis.com') return route.fulfill({ contentType: 'text/css', body: '' });
    if (url.origin === project) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,OPTIONS' } });
      if (url.pathname === '/auth/v1/token' && req.method() === 'POST') { active = user(nextLogin); return json(session(active)); }
      if (url.pathname === '/auth/v1/user') {
        if (req.method() === 'PUT') active.user_metadata = { ...active.user_metadata, ...req.postDataJSON().data };
        return json(active);
      }
      if (url.pathname === '/auth/v1/logout' && req.method() === 'POST') {
        if (holdLogout) await new Promise(resolve => { releaseLogout = resolve; });
        return json({});
      }
      if (url.pathname === '/rest/v1/movie_logs' && ['GET', 'HEAD'].includes(req.method())) {
        assert.equal(url.searchParams.get('user_id'), `eq.${active.id}`);
        reads.push(active.id);
        let rows = serverRows.filter(r => r.user_id === active.id);
        for (const field of ['legacy_local_id', 'id']) {
          const filter = url.searchParams.get(field);
          if (filter?.startsWith('eq.')) rows = rows.filter(r => r[field] === filter.slice(3));
          if (filter?.startsWith('in.')) {
            const ids = filter.slice(4, -1).split(',').map(x => x.replace(/^"|"$/g, ''));
            rows = rows.filter(r => ids.includes(r[field]));
          }
        }
        const count = rows.length;
        rows = rows.slice(Number(url.searchParams.get('offset') || 0), Number(url.searchParams.get('offset') || 0) + Number(url.searchParams.get('limit') || count));
        return req.method() === 'HEAD' ? route.fulfill({ status: 200, body: '', headers: { ...cors, 'Content-Range': `0-${count - 1}/${count}` } }) : json(rows, { 'Content-Range': `0-${count - 1}/${count}` });
      }
      if (url.pathname === '/functions/v1/tmdb-v2' && req.method() === 'POST') return json({ results: [] });
      if (url.pathname.startsWith('/rest/v1/rpc/') && req.method() === 'POST') {
        const name = url.pathname.split('/').at(-1), args = req.postDataJSON(), owner = active.id;
        assert(['create_movie_log_with_series_order', 'update_movie_log_with_series_order', 'delete_movie_log_with_series_order'].includes(name));
        writes.calls.push({ name, args, owner });
        if (writes.mode === 'reject') return route.fulfill({ status: 403, contentType: 'application/json', headers: cors, body: JSON.stringify({ code: '42501', message: 'Synthetic permission failure' }) });
        if (writes.mode === 'disconnect') return route.abort();
        if (writes.mode === 'hold') await new Promise(resolve => writes.pending.push(resolve));
        const payload = Object.fromEntries(Object.entries(args).filter(([k]) => k.startsWith('p_') && !['p_movie_id', 'p_expected_legacy_local_id', 'p_expected_updated_at'].includes(k)).map(([k, v]) => [k.slice(2), v]));
        let result;
        if (name.startsWith('create_')) {
          let row = serverRows.find(r => r.user_id === owner && r.legacy_local_id === payload.legacy_local_id);
          if (!row) { row = { ...movie(2), ...payload, user_id: owner, id: `20000000-0000-4000-8000-${String(++writes.serial).padStart(12, '0')}`, updated_at: '2026-01-01T00:00:00Z' }; serverRows.push(row); }
          result = { status: 'created', movie: row, series_changes: [] };
        } else {
          const index = serverRows.findIndex(r => r.user_id === owner && r.id === args.p_movie_id && r.legacy_local_id === args.p_expected_legacy_local_id);
          if (name.startsWith('update_')) {
            if (index < 0) result = { status: 'not_found' };
            else if (serverRows[index].updated_at !== args.p_expected_updated_at) result = { status: 'conflict' };
            else { Object.assign(serverRows[index], payload, { updated_at: '2026-01-01T00:00:01.000001Z' }); result = { status: 'updated', movie: serverRows[index], series_changes: [] }; }
          } else {
            const deleted = index < 0 ? null : serverRows.splice(index, 1)[0];
            result = { status: deleted ? 'deleted' : 'not_found', target_movie_id: args.p_movie_id, target_legacy_local_id: args.p_expected_legacy_local_id,
              deleted_movie_id: deleted?.id ?? null, deleted_legacy_local_id: deleted?.legacy_local_id ?? null, series_changes: [] };
          }
        }
        return json(result).catch(() => {}); // A deliberately aborted held request may finish server-side.
      }
      if (url.pathname === '/rest/v1/user_profile_images' && req.method() === 'GET') return json(null);
      if (url.pathname === '/functions/v1/profile-image' && req.method() === 'POST' && req.headers()['x-profile-action'] === 'cleanup') return json({ cleaned: true });
    }
    unexpected.push({ path: url.pathname, method: req.method() });
    await route.abort();
  });
  if (storageBlocked) await context.addInitScript(() => {
    Storage.prototype.getItem = () => { throw new Error('Synthetic storage refusal'); };
  });
  if (!storageBlocked) await context.addInitScript(({ storageKey, initial }) => {
    // Seed once; reload must use the real result of the previous logout.
    if (!sessionStorage.getItem('fixture-seeded')) {
      localStorage.setItem(storageKey, JSON.stringify(initial));
      localStorage.setItem('movieLog_movies', '[{"title":"STALE-PRIVATE-MOVIE"}]');
      localStorage.setItem('movieLog_sort', 'rating');
      localStorage.setItem('unrelated-data', 'keep');
      localStorage.setItem('sb-other-project-auth-token', 'keep');
      sessionStorage.setItem('fixture-seeded', '1');
    }
  }, { storageKey, initial: session(active) });
  const page = await context.newPage();
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', e => { (window.policyViolations ||= []).push(e.violatedDirective + ':' + e.blockedURI); }));
  page.on('pageerror', e => errors.push(e.stack || e.message));
  await page.goto('https://noko-tech.github.io/movie-log/');
  if (storageBlocked) {
    await page.waitForFunction(() => document.documentElement.dataset.authState === 'guest');
    assert.match(await page.locator('#authMessage').textContent(), /サイトデータの保存を許可/);
    assert.equal(await page.locator('#authSubmitBtn').isDisabled(), true);
    assert.equal(await page.locator('#authForm').isVisible(), true);
    assert.equal(await page.locator('.auth-password-toggle').isDisabled(), true);
    assert.equal(reads.length, 0);
    // The pinned SDK reads a debug preference while its bundle is evaluated.
    // Denial there is expected; app initialization must still provide the guide.
    const dependencyErrors = errors.filter(e => e.includes('Synthetic storage refusal') &&
      e.includes('cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.2/'));
    assert.deepEqual(errors.filter(e => !dependencyErrors.includes(e)), []);
    assert.deepEqual(unexpected, []);
    results.push({ engine, width, storageBlocked: true, passed: true, dependencyStorageErrors: dependencyErrors.length });
    await context.close(); return;
  }

  await page.waitForFunction(() => document.documentElement.dataset.authState === 'authenticated');
  await page.waitForFunction(() => getComputedStyle(document.body).marginLeft === '0px');
  assert.equal(await page.locator('.movie-card').count(), 1);
  assert.match(await page.locator('#listView').innerText(), /模擬作品1/);
  for (const query of ['abc ガンダム', 'ａｂｃ　ｶﾞﾝﾀﾞﾑ']) {
    await page.locator('#searchInput').fill(query);
    assert.equal(await page.locator('.movie-card').count(), 1);
  }
  await page.locator('#searchInput').fill('not-a-matching-title');
  assert.equal(await page.locator('.movie-card').count(), 0);
  await page.locator('#searchInput').fill('');
  assert.match(await page.evaluate(() => localStorage.getItem('movieLog_movies')), /ＡＢＣ/);
  assert.equal(await page.locator('.movie-card-poster > img').getAttribute('loading'), 'lazy');
  assert.equal(await page.locator('.movie-card').getAttribute('role'), 'button');
  await page.locator('.movie-card-poster > img').evaluate(img => img.dispatchEvent(new Event('error')));
  assert.match(await page.locator('.movie-card-poster > img').getAttribute('src'), /^data:image\/svg\+xml/);
  for (const key of ['Enter', 'Space']) {
    await page.locator('.movie-card').focus();
    await page.keyboard.press(key);
    await page.waitForSelector('#detailView:not(.hidden)');
    assert.equal(await page.locator('#detailBackBtn').evaluate(e => e === document.activeElement), true);
    await page.locator('#detailBackBtn').click();
  }
  await page.locator('.movie-card').click();
  await page.waitForSelector('#detailView:not(.hidden)');
  assert.match(await page.locator('#detailContent').innerText(), /模擬感想1/);
  await page.locator('#detailBackBtn').click();
  await page.locator('#desktopAddBtn').click();
  await page.waitForSelector('#formView:not(.hidden)');
  for (const id of ['titleInput', 'synopsisInput', 'thumbnailInput', 'statusInput', 'yearInput', 'runtimeInput',
    'countryInput', 'directorInput', 'writerInput', 'castInput', 'seriesNameInput', 'seriesOrderInput', 'watchDateInput', 'commentInput']) {
    assert(await page.locator('#' + id).evaluate(e => e.labels.length > 0), 'Missing label: ' + id);
  }

  await page.locator('#commentInput').fill('模擬・未保存の個人的な感想');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#formBackBtn').click();
  await page.locator('#accountMenuToggle').click();
  assert.deepEqual(await page.locator('#accountMenu > .account-menu-item > button').allTextContents().then(a => a.map(t => t.trim())),
    ['プロフィールを編集', 'データ管理', 'ログアウト']);
  const menuStyle = await page.locator('#accountMenu > .account-menu-item').evaluateAll(items => items.map(item => ({
    border: getComputedStyle(item).borderTopWidth, padding: getComputedStyle(item.querySelector('button')).padding,
    icon: item.querySelector('svg').getAttribute('viewBox'), height: item.getBoundingClientRect().height,
  })));
  assert.deepEqual(menuStyle.map(s => s.border), ['0px', '1px', '1px']);
  assert(menuStyle.every(s => s.icon === '0 0 24 24' && s.height > 20));
  await page.screenshot({ path: path.join(out, `${engine}-${width}-menu.png`), animations: 'disabled' });
  await page.locator('#profileImageChange').click();
  await page.waitForSelector('#profileImageDialog[open]');
  await page.waitForFunction(() => !document.getElementById('profileDisplayName').disabled);
  assert.equal(await page.locator('#profileNameDefault').textContent(), '標準の表示名に戻す');
  await page.locator('#profileDisplayName').fill('模擬変更名');
  await page.locator('#profileImageSave').click();
  await page.waitForFunction(() => !document.getElementById('profileImageDialog').open);
  assert.equal(await page.locator('#accountDisplayName').textContent(), '模擬変更名');
  await page.locator('#accountMenuToggle').click();
  await page.locator('#dataManagementToggle').click();
  assert.equal(await page.locator('#dataManagementPanel').isVisible(), true);
  assert.equal(await page.locator('#backupSaveBtn').isVisible(), true);
  await page.locator('#dataManagementToggle').click();
  // Keep the Auth request pending so the immediate cleanup is tested on the full UI.
  assert.equal(await page.locator('#commentInput').inputValue(), '模擬・未保存の個人的な感想');
  holdLogout = true;
  await page.locator('#authLogoutBtn').click();
  await page.waitForFunction(() => document.documentElement.dataset.authState === 'guest');
  assert.equal(await page.locator('.movie-card').count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('movieLog_movies')), null);
  await page.waitForFunction(() => document.getElementById('authSubmitBtn').disabled);
  for (let i = 0; i < 100 && !releaseLogout; i++) await page.waitForTimeout(20);
  assert(releaseLogout, 'Mock logout request did not start');
  releaseLogout();
  await page.waitForFunction(() => !document.getElementById('authSubmitBtn').disabled);
  const saved = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage },
    detail: document.getElementById('detailContent').textContent, draft: document.getElementById('commentInput').value }));
  assert.equal(saved.local[storageKey], undefined);
  assert.equal(saved.local.movieLog_movies, undefined);
  assert.equal(saved.local.movieLog_sync_meta_v1, undefined);
  assert.equal(saved.local['unrelated-data'], 'keep');
  assert.equal(saved.local['sb-other-project-auth-token'], 'keep');
  assert.equal(saved.local.movieLog_sort, 'rating');
  assert.equal(saved.detail, ''); assert.equal(saved.draft, '');
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.authState === 'guest');
  assert.equal(await page.locator('.movie-card').count(), 0);
  await page.screenshot({ path: path.join(out, `${engine}-${width}-logged-out.png`), animations: 'disabled' });
  nextLogin = 2;
  await page.locator('#authEmail').fill('mock-2@example.invalid');
  await page.locator('#authPassword').fill('synthetic-password-only');
  await page.locator('#authSubmitBtn').click();
  await page.waitForFunction(() => document.documentElement.dataset.authState === 'authenticated');
  assert.match(await page.locator('#listView').innerText(), /模擬作品2/);
  assert.doesNotMatch(await page.locator('#listView').innerText(), /模擬作品1|模擬変更名/);
  assert.equal(await page.locator('.movie-card').count(), 1);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Horizontal overflow');
  assert(reads.includes(user(1).id) && reads.includes(user(2).id));
  if (process.env.MOVIE_LOG_TEST_WRITES !== '0') await require('./movie-write-scenarios.cjs')({ page, writes, serverRows, width }).catch(async error => { throw new Error(error.message + '\nSynthetic diagnostics: ' + JSON.stringify({ rpc: writes.calls.map(c => c.name), formError: await page.locator('#formSaveError').textContent() })); });
  assert.deepEqual(unexpected, [], 'An unmocked request was blocked');
  assert.deepEqual(errors, [], 'Browser JavaScript error');
  assert.deepEqual(await page.evaluate(() => window.policyViolations || []), [], 'Execution policy violation');
  results.push({ engine, width, passed: true, scenarios: ['owner list', 'menu order/style', 'profile name save', 'data panel',
    'immediate logout', 'owned storage cleanup', 'reload', 'other account', 'unrelated storage retained', 'no horizontal overflow'] });
  await context.close();
}
(async () => {
  for (const [name, type, options] of [
    ['chromium', chromium, { executablePath: process.env.MOVIE_LOG_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }],
    ['webkit', webkit, {}],
  ]) {
    const browser = await type.launch({ headless: true, ...options });
    try { if (process.env.MOVIE_LOG_TEST_STORAGE_ONLY !== '1') for (const width of [1440, 390]) await run(name, browser, width); await run(name, browser, 390, true); }
    finally { await browser.close(); }
  }
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ passed: true, results }, null, 2) + '\n');
  console.log(JSON.stringify({ passed: true, cases: results.length, realBackendRequests: 0 }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
