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
  email: `mock-${n}@example.invalid`, user_metadata: { full_name: `模擬ユーザー${n}` } });
const movie = n => ({ id: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`, user_id: user(n).id,
  legacy_local_id: `mock-${n}`, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  title: `模擬作品${n}`, rating: 4, favorite: false, status: 'watched', tmdb_id: n,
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
async function run(engine, browser, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 600, serviceWorkers: 'block' });
  let active = user(1), nextLogin = 1, holdLogout = false, releaseLogout;
  const unexpected = [], errors = [], reads = [];
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': 'Content-Range' };
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    const json = (value, headers = {}) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value), headers: { ...cors, ...headers } });
    if (url.origin === 'https://noko-tech.github.io' && url.pathname.startsWith('/movie-log/')) {
      const file = path.resolve(site, decodeURIComponent(url.pathname.slice('/movie-log/'.length)) || 'index.html');
      if (file.startsWith(path.resolve(site) + path.sep) && fs.existsSync(file)) return route.fulfill({ contentType: mime(file), body: fs.readFileSync(file) });
    }
    if (url.hostname === 'cdn.tailwindcss.com') return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(process.env.MOVIE_LOG_TEST_TAILWIND) });
    if (url.hostname === 'cdn.jsdelivr.net') return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(sdkFile) });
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
        return req.method() === 'HEAD' ? route.fulfill({ status: 200, body: '', headers: { ...cors, 'Content-Range': '0-0/1' } }) : json([movie(nextLogin)], { 'Content-Range': '0-0/1' });
      }
      if (url.pathname === '/rest/v1/user_profile_images' && req.method() === 'GET') return json(null);
      if (url.pathname === '/functions/v1/profile-image' && req.method() === 'POST' && req.headers()['x-profile-action'] === 'cleanup') return json({ cleaned: true });
    }
    unexpected.push({ path: url.pathname, method: req.method() });
    await route.abort();
  });
  await context.addInitScript(({ storageKey, initial }) => {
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
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('https://noko-tech.github.io/movie-log/');
  await page.waitForFunction(() => document.documentElement.dataset.authState === 'authenticated');
  await page.waitForFunction(() => getComputedStyle(document.body).marginLeft === '0px');
  assert.equal(await page.locator('.movie-card').count(), 1);
  assert.match(await page.locator('#listView').innerText(), /模擬作品1/);
  await page.locator('.movie-card').click();
  await page.waitForSelector('#detailView:not(.hidden)');
  assert.match(await page.locator('#detailContent').innerText(), /模擬感想1/);
  await page.locator('#detailBackBtn').click();
  await page.locator('#desktopAddBtn').click();
  await page.waitForSelector('#formView:not(.hidden)');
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
  assert.deepEqual(unexpected, [], 'An unmocked request was blocked');
  assert.deepEqual(errors, [], 'Browser JavaScript error');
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
    try { for (const width of [1440, 390]) await run(name, browser, width); }
    finally { await browser.close(); }
  }
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ passed: true, results }, null, 2) + '\n');
  console.log(JSON.stringify({ passed: true, cases: results.length, realBackendRequests: 0 }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
