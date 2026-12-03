const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const assert = require('node:assert/strict'), { test } = require('node:test');
const html = fs.readFileSync(process.argv[2], 'utf8');
const fields = JSON.parse(fs.readFileSync(path.join(__dirname, '../../deploy/movie-fields.json'), 'utf8')).fields;
const names = ['nullableMovieInteger', 'buildSupabaseMoviePayload', 'buildSupabaseMovieUpdatePayload', 'convertSupabaseMovieRowForDisplay'];
const source = names.map(name => {
  const start = html.indexOf('        function ' + name + '(');
  const end = html.indexOf('\n        }', start);
  assert(start >= 0 && end > start, 'Missing contract function: ' + name);
  return html.slice(start, end + '\n        }'.length);
}).join('\n');
const c = {}; vm.runInNewContext(source, c);
const row = { id: '10000000-0000-4000-8000-000000000001', user_id: '00000000-0000-4000-8000-000000000001',
  legacy_local_id: 'synthetic-contract-1', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:01Z',
  tmdb_id: 42, media_type: 'movie', title: '模擬 ＡＢＣ', poster_url: 'https://example.invalid/poster.png',
  overview: '模擬あらすじ', rating: 0, favorite: false, status: 'unwatched', genre: 'ドラマ', year: 2024,
  runtime: 127, country: '日本', director: '模擬監督', writer: '模擬脚本', cast: '模擬出演者', watch_date: '2026-01',
  comment: '文字列 < > & " の往復', series_name: '模擬シリーズ', series_order: 2 };
test('every existing database field is documented and all editable values round trip', () => {
  assert.deepEqual(fields.map(f => f.column).sort(), Object.keys(row).sort());
  const display = c.convertSupabaseMovieRowForDisplay(row);
  const create = c.buildSupabaseMoviePayload(display, row.user_id);
  const edit = c.buildSupabaseMovieUpdatePayload(display);
  assert.deepEqual(Object.keys(create).sort(), fields.filter(f => f.create_payload).map(f => f.column).sort());
  assert.deepEqual(Object.keys(edit).sort(), fields.filter(f => f.edit_payload).map(f => f.column).sort());
  for (const field of fields.filter(f => f.create_payload)) {
    const expected = field.column === 'created_at' ? new Date(row.created_at).toISOString() : row[field.column];
    assert.equal(create[field.column], expected, field.column);
    if (field.edit_payload) assert.equal(edit[field.column], row[field.column], field.column);
  }
  for (const field of fields.filter(f => f.form_id)) assert(html.includes('id="' + field.form_id + '"'), field.form_id);
});
test('unchanged nullable fields remain null on edit, rather than acquiring display defaults', () => {
  const nullable = { ...row };
  for (const f of fields.filter(f => f.edit_payload && f.column !== 'title')) nullable[f.column] = null;
  const display = c.convertSupabaseMovieRowForDisplay(nullable);
  const nullFields = fields.filter(f => f.edit_payload && nullable[f.column] === null).map(f => f.column);
  const edit = c.buildSupabaseMovieUpdatePayload(display, { movie: display, nullFields });
  for (const column of nullFields) assert.equal(edit[column], null, column);
  assert.equal(edit.title, row.title);
  for (const field of ['id', 'user_id', 'legacy_local_id', 'created_at', 'updated_at', 'series_order']) assert(!Object.hasOwn(edit, field));
});
