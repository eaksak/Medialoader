const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Core = require('../docs/core.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  PASS:', name);
  } catch (err) {
    console.error('  FAIL:', name);
    console.error('   ', err.message);
    process.exitCode = 1;
  }
}

console.log('Running Nadia Media Library v2 test suite...\n');

// 1. Sanitization & Platform Detection
test('escHtml escapes all dangerous HTML characters', () => {
  assert.strictEqual(
    Core.escHtml(`<img src="x" onerror='alert(1)&'>`),
    '&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&amp;&#39;&gt;'
  );
});

test('safeUrl allows only http(s) URLs and blocks javascript:/data:', () => {
  assert.strictEqual(Core.safeUrl('https://youtu.be/abc'), 'https://youtu.be/abc');
  assert.strictEqual(Core.safeUrl('http://example.com'), 'http://example.com');
  assert.strictEqual(Core.safeUrl('javascript:alert(1)'), '');
  assert.strictEqual(Core.safeUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.strictEqual(Core.safeUrl(''), '');
});

test('detectPlatform accurately classifies YouTube, Facebook, TikTok and rejects others', () => {
  assert.strictEqual(Core.detectPlatform('https://youtu.be/dQw4w9WgXcQ'), 'YouTube');
  assert.strictEqual(Core.detectPlatform('https://m.youtube.com/shorts/abc'), 'YouTube');
  assert.strictEqual(Core.detectPlatform('https://www.facebook.com/reel/12345'), 'Facebook');
  assert.strictEqual(Core.detectPlatform('https://fb.watch/xyz/'), 'Facebook');
  assert.strictEqual(Core.detectPlatform('https://vt.tiktok.com/ZSY123/'), 'TikTok');
  assert.strictEqual(Core.detectPlatform('https://evil-youtube.com/watch?v=1'), '');
  assert.strictEqual(Core.detectPlatform('javascript://youtube.com'), '');
});

// 2. Bangkok Date Math (UTC+7)
test('parseBkk parses Bangkok timestamp to exact UTC ms', () => {
  // 2026-12-06 00:30 Asia/Bangkok == 2026-12-05 17:30 UTC
  const ms = Core.parseBkk('2026-12-06 00:30');
  assert.strictEqual(ms, Date.UTC(2026, 11, 5, 17, 30));
});

test('getDateRange handles Bangkok midnight boundary properly', () => {
  // Now = 2026-12-06 01:00 Bangkok (2026-12-05 18:00 UTC)
  const nowBkk = Date.UTC(2026, 11, 5, 18, 0);
  const today = Core.getDateRange('today', '', '', nowBkk);
  // Start of 2026-12-06 Bangkok is 2026-12-05 17:00 UTC
  assert.strictEqual(today.fromMs, Date.UTC(2026, 11, 5, 17, 0));

  const custom = Core.getDateRange('custom', '2026-12-01', '2026-12-03', nowBkk);
  assert.strictEqual(custom.fromMs, Core.parseBkk('2026-12-01 00:00'));
  assert.strictEqual(custom.toMs, Core.parseBkk('2026-12-03 00:00') + 24 * 3600 * 1000 - 1);
});

// 3. Smart Thai + English Search
const sampleClips = [
  {
    row: 2, id: 'c_a1',
    title: 'สูตรไข่เจียวกรอบฟูไม่อมน้ำมัน',
    creator: 'ครัวบ้านเรา',
    originalLink: 'https://www.facebook.com/reel/1',
    tags: ['Cooking', 'Quick Tips'],
    mode: 'Link Only',
    dateIssued: '2026-12-05 12:00',
    platform: 'Facebook',
    notes: 'เคล็ดลับคุมไฟแรงและบีบมะนาว',
    hidden: false
  },
  {
    row: 3, id: 'c_b2',
    title: 'AI Productivity Workflow for Teams',
    creator: 'Alex Tech',
    originalLink: 'https://youtu.be/abc',
    tags: ['AI & Tech', 'Productivity'],
    mode: 'Archived',
    dateIssued: '2026-12-06 00:15',
    platform: 'YouTube',
    notes: 'Automating research notes with Gemini',
    hidden: false
  },
  {
    row: 4, id: 'c_c3',
    title: 'Hidden Internal Clip',
    creator: 'Admin',
    originalLink: 'https://www.tiktok.com/@x/video/9',
    tags: ['ai & tech'], // lowercase test for canonicalization
    mode: 'Archived',
    dateIssued: '2026-12-06 00:20',
    platform: 'TikTok',
    notes: 'Internal draft',
    hidden: true
  }
];

test('Thai search matches exact and tone-mark-omitted queries', () => {
  const exact = Core.filterClips(sampleClips, { q: 'ไข่เจียว' });
  assert.strictEqual(exact.length, 1);
  assert.strictEqual(exact[0].id, 'c_a1');

  // Missing tone mark ่ in ไขเจียว still matches ไข่เจียว
  const toneTolerant = Core.filterClips(sampleClips, { q: 'ไขเจียว มะนาว' });
  assert.strictEqual(toneTolerant.length, 1);
  assert.strictEqual(toneTolerant[0].id, 'c_a1');
});

test('English fuzzy search tolerates 1-character typo', () => {
  const res = Core.filterClips(sampleClips, { q: 'productivty' });
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].id, 'c_b2');
});

test('Multi-tag filtering respects Any vs All and hides hidden items for public', () => {
  const anyRes = Core.filterClips(sampleClips, { tags: ['Cooking', 'AI & Tech'], tagMode: 'any' });
  assert.strictEqual(anyRes.length, 2); // c_c3 excluded because hidden

  const allRes = Core.filterClips(sampleClips, { tags: ['Cooking', 'AI & Tech'], tagMode: 'all' });
  assert.strictEqual(allRes.length, 0);

  const adminRes = Core.filterClips(sampleClips, { tags: ['AI & Tech'], tagMode: 'any', showHidden: true });
  assert.strictEqual(adminRes.length, 2);
});

test('computeTagCounts includes 0-count tags from Tag List and deduplicates case-insensitively', () => {
  const tagList = ['AI & Tech', 'Cooking', 'Unused Tag'];
  const pubCounts = Core.computeTagCounts(sampleClips, tagList, false);
  const byName = Object.fromEntries(pubCounts.map(t => [t.name, t.count]));
  assert.strictEqual(byName['AI & Tech'], 1);
  assert.strictEqual(byName['Cooking'], 1);
  assert.strictEqual(byName['Unused Tag'], 0);

  const adminCounts = Core.computeTagCounts(sampleClips, tagList, true);
  const adminMap = Object.fromEntries(adminCounts.map(t => [t.name, t.count]));
  // 'ai & tech' on c_c3 must merge into canonical 'AI & Tech'
  assert.strictEqual(adminMap['AI & Tech'], 2);
  assert.strictEqual(adminMap['ai & tech'], undefined);
});

test('Curated collection filtering matches only selected Clip IDs', () => {
  const res = Core.filterClips(sampleClips, { collectionIds: ['c_a1'] });
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].id, 'c_a1');
});

// 4. URL Serialization Round-Trip
test('URL query serialization round-trips filters and collections', () => {
  const input = {
    q: 'ไข่เจียว',
    tags: ['Cooking', 'Quick Tips'],
    tagMode: 'all',
    platform: 'Facebook',
    mode: 'Link Only',
    preset: 'week',
    from: '',
    to: '',
    sort: 'title',
    view: 'table',
    collectionIds: ['c_a1', 'c_b2']
  };
  const qs = Core.serializeStateToQuery(input);
  const parsed = Core.parseStateFromSearch(qs);
  assert.deepStrictEqual(parsed, input);
});

// 5. Static Security & Syntax Verification on backend/Code.gs and docs/app.js
test('backend/Code.gs has valid JS syntax and contains zero destructive deletion calls', () => {
  const codePath = path.join(__dirname, '..', 'backend', 'Code.gs');
  const src = fs.readFileSync(codePath, 'utf8');

  // Parse syntax via vm.Script (does not execute)
  new vm.Script(src, { filename: 'Code.gs' });

  // Zero destructive sheet/file deletion APIs
  assert.strictEqual(/\.deleteRow\s*\(/.test(src), false, 'deleteRow must not exist');
  assert.strictEqual(/\.deleteRows\s*\(/.test(src), false, 'deleteRows must not exist');
  assert.strictEqual(/\.setTrashed\s*\(/.test(src), false, 'setTrashed must not exist');
  assert.strictEqual(/\.deleteSheet\s*\(/.test(src), false, 'deleteSheet must not exist');

  // Verify driveLink is stripped when includeAdminFields is false
  assert.ok(src.includes('includeAdminFields ? String(v[COL.DRIVE - 1]'), 'driveLink must be gated by includeAdminFields');
});

test('docs/app.js and docs/config.js have valid JS syntax', () => {
  ['config.js', 'core.js', 'app.js'].forEach(file => {
    const p = path.join(__dirname, '..', 'docs', file);
    new vm.Script(fs.readFileSync(p, 'utf8'), { filename: file });
  });
});

console.log('\nTotal passed:', passed);
