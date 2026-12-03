// Only the caller's intercepted in-memory server is used. Never real DB data.
const assert = require('node:assert/strict');
module.exports = async ({ page, writes, serverRows, width }) => {
  await page.clock.install();
  const save = page.locator('#saveBtn:visible, #mobileSaveBtn:visible').first();
  const waitRpc = async count => { for (let i = 0; i < 150 && writes.calls.length < count; i++) await page.waitForTimeout(20); assert.equal(writes.calls.length, count); };
  const openNew = async title => {
    await page.locator('#desktopAddBtn').click();
    await page.waitForSelector('#formView:not(.hidden)');
    await page.locator('#titleInput').fill(title);
    await page.locator('#commentInput').fill('模擬保存メモ');
  };
  const waitList = () => page.waitForSelector('#listView:not(.hidden)');
  const card = title => page.locator('.movie-card').filter({ hasText: title });
  const clickDelete = async title => {
    await card(title).click();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('.detail-action-delete').click();
  };
  const backFromForm = async () => { page.once('dialog', d => d.accept()); await page.locator('#formBackBtn').click(); };

  // Successful create/edit/delete, including ordinary field round trips.
  await openNew('模擬保存作品');
  await page.locator('#synopsisInput').fill('模擬あらすじ');
  await page.locator('#runtimeInput').fill('127');
  await page.locator('#countryInput').fill('日本');
  await page.locator('#directorInput').fill('模擬監督');
  await page.locator('#writerInput').fill('模擬脚本');
  await page.locator('#castInput').fill('模擬出演者');
  await page.locator('#favoriteInputBtn').click();
  await save.click(); await waitList(); await waitRpc(1);
  const created = serverRows.find(r => r.title === '模擬保存作品');
  assert(created); assert.equal(created.favorite, true); assert.equal(created.comment, '模擬保存メモ'); assert.equal(created.runtime, 127);
  assert.equal(created.overview, '模擬あらすじ'); assert.equal(created.director, '模擬監督');
  assert.equal(created.writer, '模擬脚本'); assert.equal(created.cast, '模擬出演者'); assert.equal(created.country, '日本');
  await card('模擬保存作品').click(); await page.locator('.detail-action-edit').click();
  await page.waitForSelector('#formView:not(.hidden)');
  assert.equal(await page.locator('#runtimeInput').inputValue(), '127');
  assert.equal(await page.locator('#commentInput').inputValue(), '模擬保存メモ');
  await page.locator('#commentInput').fill('模擬編集済み');
  await save.click(); await waitList(); await waitRpc(2); assert.equal(created.comment, '模擬編集済み');
  await clickDelete('模擬保存作品'); await waitList(); await waitRpc(3);
  assert(!serverRows.some(r => r.id === created.id));

  // A definite failure keeps the draft. Only a subsequent explicit click sends again.
  writes.mode = 'reject'; await openNew('模擬失敗から再試行');
  await save.click(); await page.waitForSelector('#formSaveError:not([hidden])'); await waitRpc(4);
  assert.equal(await page.locator('#titleInput').inputValue(), '模擬失敗から再試行');
  assert(!serverRows.some(r => r.title === '模擬失敗から再試行'));
  writes.mode = 'success'; await save.click(); await waitList(); await waitRpc(5);

  // Editing failures keep the draft; an uncertain edit is never resent.
  await card('模擬失敗から再試行').click(); await page.locator('.detail-action-edit').click();
  await page.waitForSelector('#formView:not(.hidden)');
  await page.locator('#commentInput').fill('模擬編集失敗の下書き');
  writes.mode = 'reject'; await save.click(); await page.waitForSelector('#formSaveError:not([hidden])'); await waitRpc(6);
  assert.equal(await page.locator('#commentInput').inputValue(), '模擬編集失敗の下書き');
  writes.mode = 'success'; await save.click(); await waitList(); await waitRpc(7);
  await card('模擬失敗から再試行').click(); await page.locator('.detail-action-edit').click();
  await page.waitForSelector('#formView:not(.hidden)');
  await page.locator('#commentInput').fill('模擬編集・結果不明');
  writes.mode = 'hold'; await save.click(); await waitRpc(8); await page.clock.fastForward(31000);
  await page.waitForSelector('#formSaveError:not([hidden])');
  await save.click(); assert.equal(writes.calls.length, 8);
  writes.mode = 'success'; writes.pending.shift()();
  for (let i = 0; i < 100 && !serverRows.some(r => r.comment === '模擬編集・結果不明'); i++) await page.waitForTimeout(20);
  await backFromForm();
  await card('模擬失敗から再試行').click(); await page.locator('.detail-action-edit').click();
  await page.waitForSelector('#formView:not(.hidden)');
  assert.equal(await page.locator('#commentInput').inputValue(), '模擬編集・結果不明');
  await backFromForm();

  // Failed delete keeps the cached row; an uncertain late delete is checked by UUID.
  writes.mode = 'reject'; await clickDelete('模擬失敗から再試行'); await waitRpc(9);
  await page.waitForFunction(() => deletingMovieIds.size === 0);
  assert(serverRows.some(r => r.title === '模擬失敗から再試行'));
  writes.mode = 'hold'; page.once('dialog', d => d.accept()); await page.locator('.detail-action-delete').click();
  await waitRpc(10); await page.clock.fastForward(31000);
  await page.waitForFunction(() => deletingMovieIds.size === 0);
  assert(serverRows.some(r => r.title === '模擬失敗から再試行'));
  writes.mode = 'success'; writes.pending.shift()();
  for (let i = 0; i < 100 && serverRows.some(r => r.title === '模擬失敗から再試行'); i++) await page.waitForTimeout(20);
  page.once('dialog', d => d.accept()); await page.locator('.detail-action-delete').click();
  await waitList(); assert.equal(writes.calls.length, 10, 'Retry after late deletion must not send another delete');


  // A disconnected request cannot be presented as saved or resend on its own.
  writes.mode = 'disconnect'; await openNew('模擬通信切断');
  await save.click(); await page.waitForSelector('#formSaveError:not([hidden])'); await waitRpc(11);
  assert.match(await page.locator('#formSaveError').textContent(), /確認できません/);
  assert(!serverRows.some(r => r.title === '模擬通信切断'));
  writes.mode = 'success'; await backFromForm();

  // Held transport + repeated click: one write. Timeout is not a rollback claim.
  writes.mode = 'hold'; await openNew('模擬遅延保存');
  await save.click(); await waitRpc(12);
  await page.evaluate(() => { document.getElementById('saveBtn').click(); document.getElementById('mobileSaveBtn').click(); });
  assert.equal(writes.calls.length, 12);
  await page.clock.fastForward(31000);
  await page.waitForSelector('#formSaveError:not([hidden])');
  assert.match(await page.locator('#formSaveError').textContent(), /確認できません/);
  assert.equal(writes.calls.length, 12);
  assert(!serverRows.some(r => r.title === '模擬遅延保存'));
  writes.mode = 'success'; writes.pending.shift()();
  for (let i = 0; i < 100 && !serverRows.some(r => r.title === '模擬遅延保存'); i++) await page.waitForTimeout(20);
  assert(serverRows.some(r => r.title === '模擬遅延保存'));
  assert.equal(await page.locator('#formView').isVisible(), true);
  await save.click(); await waitList(); assert.equal(writes.calls.length, 12, 'Existing operation ID must be checked before sending again');
  assert.equal(serverRows.filter(r => r.title === '模擬遅延保存').length, 1);

  // Logout during a held write clears state; a late completion cannot restore it.
  writes.mode = 'hold'; await openNew('模擬ログアウト中保存');
  await save.click(); await waitRpc(13);
  await page.evaluate(() => document.getElementById('authLogoutBtn').click());
  await page.waitForFunction(() => document.documentElement.dataset.authState === 'guest');
  assert.equal(await page.evaluate(() => localStorage.getItem('movieLog_movies')), null);
  writes.mode = 'success'; writes.pending.shift()();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.movie-card').count(), 0);
  assert.equal(await page.locator('#commentInput').inputValue(), '');
  assert.equal(await page.evaluate(() => localStorage.getItem('movieLog_movies')), null);
  assert.equal(writes.calls.length, 13);
};
