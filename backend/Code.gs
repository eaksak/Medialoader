/**
 * Nadia Media Library v2 — Google Apps Script JSON API Backend
 *
 * Serves the static GitHub Pages frontend over HTTPS JSON:
 *   - GET  ?action=publicData  -> Cached public library (NO driveLink, NO hidden rows)
 *   - GET  ?action=health      -> Basic service health check (no secrets exposed)
 *   - POST (text/plain JSON)   -> Public `suggestLink` + Admin-authenticated actions
 *
 * Security invariants:
 *   1. The underlying Google Sheet remains PRIVATE (only accessed by this script as "Execute as Me").
 *   2. Public endpoints NEVER return `driveLink` or `hidden === true` rows.
 *   3. Admin actions require either a server-issued 6-hour Admin session token (from `adminLogin`
 *      using `ADMIN_PASSCODE` Script Property with brute-force lockout) OR a Google ID Token (GIS).
 *   4. NO function deletes rows, Drive files, sheets, or tags. Hiding is a soft flag in col L.
 *   5. Every write uses LockService and verifies row identity (clipId / originalLink) before mutating.
 *
 * Script Properties (Project Settings -> Script Properties):
 *   - ADMIN_PASSCODE      : Secret passphrase for Admin login (required unless using OAUTH_CLIENT_ID)
 *   - ADMIN_FORM_URL      : Optional private Google Form URL (returned ONLY to authenticated Admin)
 *   - THUMBNAIL_FOLDER_ID : Public-read Google Drive folder ID for cached thumbnails (optional)
 *   - GEMINI_API_KEY      : Gemini API key for AI summaries & auto-tagging (optional)
 *   - GEMINI_MODEL        : Optional override (default: gemini-2.5-flash)
 *   - OAUTH_CLIENT_ID     : Optional Google OAuth 2.0 Web Client ID (if you prefer Google Sign-In)
 *   - SHEET_ID            : Optional override for testing on a copy of the spreadsheet
 *   - ADMIN_EMAIL         : Optional override (default: 168happymaker@gmail.com)
 */

const DEFAULTS = {
  SHEET_ID: '1ES9liTFhW5n0wBXLeWgkJwYXi7om1ol-o7f07MqJzg0',
  ADMIN_EMAIL: '168happymaker@gmail.com',
  THUMBNAIL_FOLDER_ID: '1XtsUwTsCuan1ayDCHE9_BXjeVXVa4-ch',
  TIMEZONE: 'Asia/Bangkok',
  TAB_LIBRARY: 'Library',
  TAB_TAGS: 'Tag List',
  TAB_FORM: 'Form Responses 1',
  TAB_SUGGESTIONS: 'Suggestions',
  MAX_TAGS_PER_ITEM: 3,
  MODES: ['Link Only', 'Archived'],
  ACTIONS: ['Link Only', 'Download & Archive'],
  LOCK_WAIT_MS: 20000,
  PUBLIC_CACHE_TTL_SEC: 300,
  TOKEN_CACHE_TTL_SEC: 300,
  SESSION_TTL_SEC: 21600, // 6 hours (Apps Script CacheService maximum)
  LOGIN_MAX_FAILS: 5,
  LOGIN_LOCKOUT_SEC: 600,
  GEMINI_MODEL: 'gemini-2.5-flash',
  SUGGEST_RATE_WINDOW_SEC: 600,
  SUGGEST_RATE_MAX: 25
};

// Fixed 1-based column positions in Library tab (A-L unchanged; M additive Clip ID)
const COL = {
  TITLE: 1,
  CREATOR: 2,
  ORIGINAL: 3,
  DRIVE: 4,
  TAGS: 5,
  MODE: 6,
  DATE: 7,
  PLATFORM: 8,
  DURATION: 9,
  THUMB: 10,
  NOTES: 11,
  HIDDEN: 12,
  CLIP_ID: 13
};

const LIBRARY_COLS = 13;
const CACHE_KEY_PUBLIC = 'nadia_v2_public_data';
const CACHE_CHUNK_SIZE = 85000; // Safe margin below CacheService 100 KB per-key limit
const SUGGESTION_HEADERS = ['Timestamp', 'Media Link', 'Platform', 'Note', 'Suggested Tags', 'Status'];

/* ========================================================================== */
/* Script Properties & Config                                                 */
/* ========================================================================== */

function getProp_(key, fallback) {
  const val = PropertiesService.getScriptProperties().getProperty(key);
  return val && String(val).trim() ? String(val).trim() : (fallback || '');
}

function getSheetId_() {
  return getProp_('SHEET_ID', DEFAULTS.SHEET_ID);
}

function getAdminEmail_() {
  return getProp_('ADMIN_EMAIL', DEFAULTS.ADMIN_EMAIL).toLowerCase();
}

function getThumbnailFolderId_() {
  return getProp_('THUMBNAIL_FOLDER_ID', DEFAULTS.THUMBNAIL_FOLDER_ID);
}

/* ========================================================================== */
/* HTTP Entry Points                                                          */
/* ========================================================================== */

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = String(params.action || 'publicData').trim();

    if (action === 'health') {
      return jsonResponse_({
        ok: true,
        version: '2.0.1',
        hasPasscode: !!getProp_('ADMIN_PASSCODE'),
        hasOAuth: !!getProp_('OAUTH_CLIENT_ID'),
        hasThumbFolder: !!getThumbnailFolderId_(),
        hasGemini: !!getProp_('GEMINI_API_KEY'),
        timestamp: formatNowBkk_()
      });
    }

    if (action === 'publicData') {
      const bypassCache = params.nocache === '1';
      return jsonResponse_({ ok: true, data: getPublicData_(bypassCache) });
    }

    return jsonResponse_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: safeErr_(err) });
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, error: 'Empty request body.' });
    }
    let body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse_({ ok: false, error: 'Invalid JSON payload.' });
    }

    const action = String((body && body.action) || '').trim();
    if (!action) {
      return jsonResponse_({ ok: false, error: 'Missing action.' });
    }

    // Public POST actions (no admin session required)
    if (action === 'suggestLink') {
      return jsonResponse_({ ok: true, data: handleSuggestLink_(body) });
    }
    if (action === 'adminLogin') {
      return jsonResponse_({ ok: true, data: handleAdminLogin_(body) });
    }
    if (action === 'adminLogout') {
      return jsonResponse_({ ok: true, data: handleAdminLogout_(body) });
    }

    // All remaining actions require verified Admin session token or Google ID Token
    const admin = requireAdminAuth_(body);

    switch (action) {
      case 'adminData':
        return jsonResponse_({ ok: true, data: getAdminData_(admin.email) });
      case 'fetchMetadata':
        return jsonResponse_({ ok: true, data: handleFetchMetadata_(body) });
      case 'addBookmark':
        return jsonResponse_({ ok: true, data: handleAddBookmark_(body) });
      case 'updateClip':
        return jsonResponse_({ ok: true, data: handleUpdateClip_(body) });
      case 'setHidden':
        return jsonResponse_({ ok: true, data: handleSetHidden_(body) });
      case 'addTag':
        return jsonResponse_({ ok: true, data: handleAddTag_(body) });
      case 'renameTag':
        return jsonResponse_({ ok: true, data: handleRenameTag_(body) });
      case 'deleteTag':
        return jsonResponse_({ ok: true, data: handleDeleteTag_(body) });
      case 'reviewSuggestion':
        return jsonResponse_({ ok: true, data: handleReviewSuggestion_(body) });
      case 'aiSuggest':
        return jsonResponse_({ ok: true, data: handleAiSuggest_(body) });
      case 'mirrorThumbnails':
        return jsonResponse_({ ok: true, data: mirrorPendingThumbnails(Number(body.limit) || 15) });
      case 'syncFormTags':
        return jsonResponse_({ ok: true, data: syncFormTags() });
      default:
        return jsonResponse_({ ok: false, error: 'Unknown action: ' + action });
    }
  } catch (err) {
    return jsonResponse_({ ok: false, error: safeErr_(err) });
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function safeErr_(err) {
  if (!err) return 'Unexpected error.';
  return String(err.message || err).replace(/^Error:\s*/, '');
}

/* ========================================================================== */
/* Admin Authentication (Passphrase Session Token + Optional GIS JWT)         */
/* ========================================================================== */

function safeEqual_(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0 && sa.length > 0;
}

function handleAdminLogin_(body) {
  const expected = getProp_('ADMIN_PASSCODE');
  if (!expected) {
    throw new Error('ADMIN_PASSCODE is not configured in Apps Script Properties.');
  }

  const cache = CacheService.getScriptCache();
  const failKey = 'nadia_login_fail';
  const fails = Number(cache.get(failKey) || '0');
  if (fails >= DEFAULTS.LOGIN_MAX_FAILS) {
    throw new Error('Too many failed sign-in attempts. Please wait 10 minutes and try again.');
  }

  const provided = String((body && body.passcode) || '').trim();
  if (!safeEqual_(provided, expected)) {
    cache.put(failKey, String(fails + 1), DEFAULTS.LOGIN_LOCKOUT_SEC);
    throw new Error('Incorrect Admin passphrase.');
  }

  cache.remove(failKey);
  const sessionToken = hashSha256Hex_(Utilities.getUuid() + ':' + Date.now() + ':' + Math.random());
  const sessionObj = {
    email: getAdminEmail_(),
    expMs: Date.now() + DEFAULTS.SESSION_TTL_SEC * 1000
  };
  cache.put('nadia_sess_' + sessionToken.slice(0, 48), JSON.stringify(sessionObj), DEFAULTS.SESSION_TTL_SEC);

  return {
    sessionToken: sessionToken,
    email: sessionObj.email,
    expiresInSec: DEFAULTS.SESSION_TTL_SEC
  };
}

function handleAdminLogout_(body) {
  const tok = String((body && body.sessionToken) || '').trim();
  if (tok) {
    try {
      CacheService.getScriptCache().remove('nadia_sess_' + tok.slice(0, 48));
    } catch (e) { /* non-fatal */ }
  }
  return { ok: true };
}

function requireAdminAuth_(body) {
  const sessToken = String((body && body.sessionToken) || '').trim();
  if (sessToken) {
    const raw = CacheService.getScriptCache().get('nadia_sess_' + sessToken.slice(0, 48));
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.expMs > Date.now() && parsed.email === getAdminEmail_()) {
          return parsed;
        }
      } catch (e) { /* fall through */ }
    }
    throw new Error('Admin session expired. Please sign in again.');
  }

  const idToken = String((body && body.idToken) || '').trim();
  if (idToken) {
    return requireAdminToken_(idToken);
  }

  throw new Error('Authentication required. Please sign in as Admin.');
}

function requireAdminToken_(idToken) {
  const token = String(idToken || '').trim();
  if (!token) {
    throw new Error('Authentication required. Please sign in as Admin.');
  }

  const clientId = getProp_('OAUTH_CLIENT_ID');
  if (!clientId) {
    throw new Error('Server misconfigured: OAUTH_CLIENT_ID Script Property is not set.');
  }

  const tokenHash = hashSha256Hex_(token);
  const cacheKey = 'nadia_tok_' + tokenHash.slice(0, 40);
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (parsed && parsed.expMs > Date.now() && parsed.email === getAdminEmail_()) {
        return parsed;
      }
    } catch (e) {
      // Fall through to live verification
    }
  }

  const resp = UrlFetchApp.fetch(
    'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token),
    { muteHttpExceptions: true }
  );
  if (resp.getResponseCode() !== 200) {
    throw new Error('Invalid or expired Google sign-in token. Please sign in again.');
  }

  const info = JSON.parse(resp.getContentText());
  const aud = String(info.aud || '').trim();
  const email = String(info.email || '').trim().toLowerCase();
  const emailVerified = String(info.email_verified || '').toLowerCase() === 'true';
  const expMs = Number(info.exp || 0) * 1000;

  if (aud !== clientId) {
    throw new Error('Token audience mismatch.');
  }
  if (!emailVerified || email !== getAdminEmail_()) {
    throw new Error('Access denied: Admin account required.');
  }
  if (!isFinite(expMs) || expMs <= Date.now()) {
    throw new Error('Session expired. Please sign in again.');
  }

  const remainingSec = Math.floor((expMs - Date.now()) / 1000);
  const ttl = Math.max(10, Math.min(DEFAULTS.TOKEN_CACHE_TTL_SEC, remainingSec - 15));
  const verified = { email: email, expMs: expMs };
  try {
    cache.put(cacheKey, JSON.stringify(verified), ttl);
  } catch (e) {
    // Non-fatal
  }
  return verified;
}

function hashSha256Hex_(str) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8);
  return bytes.map(function (b) {
    const v = b < 0 ? b + 256 : b;
    return (v < 16 ? '0' : '') + v.toString(16);
  }).join('');
}

/* ========================================================================== */
/* Chunked CacheService Helpers                                               */
/* ========================================================================== */

function putChunkedCache_(baseKey, valueStr, ttlSec) {
  try {
    const cache = CacheService.getScriptCache();
    const total = Math.ceil(valueStr.length / CACHE_CHUNK_SIZE);
    if (total > 12) return; // Guard against enormous payloads
    const map = {};
    map[baseKey + ':n'] = String(total);
    for (let i = 0; i < total; i++) {
      map[baseKey + ':' + i] = valueStr.slice(i * CACHE_CHUNK_SIZE, (i + 1) * CACHE_CHUNK_SIZE);
    }
    cache.putAll(map, ttlSec);
  } catch (e) {
    // Cache is best-effort
  }
}

function getChunkedCache_(baseKey) {
  try {
    const cache = CacheService.getScriptCache();
    const countStr = cache.get(baseKey + ':n');
    if (!countStr) return null;
    const total = Number(countStr);
    if (!isFinite(total) || total < 1 || total > 12) return null;
    const keys = [];
    for (let i = 0; i < total; i++) keys.push(baseKey + ':' + i);
    const chunks = cache.getAll(keys);
    let out = '';
    for (let i = 0; i < total; i++) {
      const part = chunks[baseKey + ':' + i];
      if (part == null) return null;
      out += part;
    }
    return out;
  } catch (e) {
    return null;
  }
}

function bustPublicCache_() {
  try {
    const cache = CacheService.getScriptCache();
    const keys = [CACHE_KEY_PUBLIC + ':n'];
    for (let i = 0; i < 12; i++) keys.push(CACHE_KEY_PUBLIC + ':' + i);
    cache.removeAll(keys);
  } catch (e) {
    // Best-effort
  }
}

/* ========================================================================== */
/* Spreadsheet & Locking Helpers                                              */
/* ========================================================================== */

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(DEFAULTS.LOCK_WAIT_MS);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function getSpreadsheet_() {
  return SpreadsheetApp.openById(getSheetId_());
}

function getSheet_(name) {
  const sh = getSpreadsheet_().getSheetByName(name);
  if (!sh) throw new Error('Tab not found: ' + name);
  return sh;
}

function ensureLibraryColumns_(lib) {
  if (lib.getMaxColumns() < LIBRARY_COLS) {
    lib.insertColumnsAfter(lib.getMaxColumns(), LIBRARY_COLS - lib.getMaxColumns());
  }
  const hHidden = lib.getRange(1, COL.HIDDEN);
  if (String(hHidden.getValue()).trim() !== 'Hidden') {
    hHidden.setValue('Hidden').setFontWeight('bold');
  }
  const hClipId = lib.getRange(1, COL.CLIP_ID);
  if (String(hClipId.getValue()).trim() !== 'Clip ID') {
    hClipId.setValue('Clip ID').setFontWeight('bold');
  }
}

function ensureSuggestionsSheet_() {
  const ss = getSpreadsheet_();
  let sh = ss.getSheetByName(DEFAULTS.TAB_SUGGESTIONS);
  if (!sh) {
    sh = ss.insertSheet(DEFAULTS.TAB_SUGGESTIONS);
    sh.getRange(1, 1, 1, SUGGESTION_HEADERS.length)
      .setValues([SUGGESTION_HEADERS])
      .setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function generateClipId_() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const raw = Utilities.getUuid().replace(/-/g, '');
  let out = 'c_';
  for (let i = 0; i < 8; i++) {
    const idx = parseInt(raw.slice(i * 2, i * 2 + 2), 16) % chars.length;
    out += chars.charAt(idx);
  }
  return out;
}

function backfillClipIds_(lib) {
  ensureLibraryColumns_(lib);
  const last = lib.getLastRow();
  if (last < 2) return 0;

  const data = lib.getRange(2, 1, last - 1, LIBRARY_COLS).getDisplayValues();
  const idRange = lib.getRange(2, COL.CLIP_ID, last - 1, 1);
  const idCol = idRange.getValues();
  let updated = 0;

  for (let i = 0; i < data.length; i++) {
    const hasContent = String(data[i][COL.TITLE - 1]).trim() || String(data[i][COL.ORIGINAL - 1]).trim();
    const curId = String(idCol[i][0] || '').trim();
    if (hasContent && !curId) {
      idCol[i][0] = generateClipId_();
      updated++;
    }
  }
  if (updated > 0) {
    idRange.setValues(idCol);
    SpreadsheetApp.flush();
  }
  return updated;
}

function splitTags_(s) {
  return String(s || '')
    .split(',')
    .map(function (t) { return t.trim(); })
    .filter(function (t) { return t.length > 0; });
}

function formatNowBkk_() {
  return Utilities.formatDate(new Date(), DEFAULTS.TIMEZONE, 'yyyy-MM-dd HH:mm');
}

function rowToClip_(rowNum, v, includeAdminFields) {
  const original = String(v[COL.ORIGINAL - 1] || '').trim();
  const clipId = String(v[COL.CLIP_ID - 1] || '').trim() || ('r_' + rowNum);
  const platform = String(v[COL.PLATFORM - 1] || '').trim() || detectPlatform_(original);
  const hidden = String(v[COL.HIDDEN - 1] || '').trim().toUpperCase() === 'TRUE';

  const clip = {
    row: rowNum,
    id: clipId,
    title: String(v[COL.TITLE - 1] || '').trim() || 'Untitled Clip',
    creator: String(v[COL.CREATOR - 1] || '').trim(),
    originalLink: original,
    // SECURITY: Strip driveLink completely for non-admin responses
    driveLink: includeAdminFields ? String(v[COL.DRIVE - 1] || '').trim() : '',
    tags: splitTags_(v[COL.TAGS - 1]),
    mode: String(v[COL.MODE - 1] || 'Link Only').trim(),
    dateIssued: String(v[COL.DATE - 1] || '').trim(),
    platform: platform,
    duration: String(v[COL.DURATION - 1] || '').trim(),
    thumbnail: normalizeThumbnailUrl_(String(v[COL.THUMB - 1] || '').trim()),
    notes: String(v[COL.NOTES - 1] || '').trim()
  };

  if (includeAdminFields) {
    clip.hidden = hidden;
  }
  return clip;
}

function normalizeThumbnailUrl_(u) {
  if (!u) return '';
  // Upgrade legacy drive.google.com/uc?export=view or /file/d/<id> links to reliable thumbnail endpoint
  const driveId = extractDriveFileId_(u);
  if (driveId && /^https?:\/\/drive\.google\.com\//i.test(u) && u.indexOf('/thumbnail?') === -1) {
    return 'https://drive.google.com/thumbnail?id=' + driveId + '&sz=w640';
  }
  return u;
}

function extractDriveFileId_(url) {
  if (!url) return '';
  const m = url.match(/\/d\/([a-zA-Z0-9_-]{10,})/) || url.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  return m ? m[1] : '';
}

function readLibraryRows_(lib, includeAdminFields) {
  const last = lib.getLastRow();
  if (last < 2) return [];
  const colsToRead = Math.min(lib.getMaxColumns(), LIBRARY_COLS);
  const raw = lib.getRange(2, 1, last - 1, colsToRead).getDisplayValues();
  const out = [];

  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    // Pad array to LIBRARY_COLS in case sheet still has 11 or 12 columns
    while (v.length < LIBRARY_COLS) v.push('');
    const title = String(v[COL.TITLE - 1] || '').trim();
    const original = String(v[COL.ORIGINAL - 1] || '').trim();
    if (!title && !original) continue;

    const isHidden = String(v[COL.HIDDEN - 1] || '').trim().toUpperCase() === 'TRUE';
    if (!includeAdminFields && isHidden) continue;

    out.push(rowToClip_(i + 2, v, includeAdminFields));
  }
  return out;
}

function readOneClip_(lib, rowNum, includeAdminFields) {
  const colsToRead = Math.min(lib.getMaxColumns(), LIBRARY_COLS);
  const v = lib.getRange(rowNum, 1, 1, colsToRead).getDisplayValues()[0];
  while (v.length < LIBRARY_COLS) v.push('');
  return rowToClip_(rowNum, v, includeAdminFields);
}

function readTags_() {
  const sh = getSheet_(DEFAULTS.TAB_TAGS);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const vals = sh.getRange(2, 1, last - 1, 1).getValues();
  const seen = {};
  const out = [];
  for (let i = 0; i < vals.length; i++) {
    const t = String(vals[i][0] || '').trim();
    if (t && !seen[t.toLowerCase()]) {
      seen[t.toLowerCase()] = true;
      out.push(t);
    }
  }
  return out;
}

function readPendingSuggestions_() {
  const ss = getSpreadsheet_();
  const sh = ss.getSheetByName(DEFAULTS.TAB_SUGGESTIONS);
  if (!sh || sh.getLastRow() < 2) return [];
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, SUGGESTION_HEADERS.length).getDisplayValues();
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const status = String(rows[i][5] || 'Pending').trim();
    if (status.toLowerCase() !== 'pending') continue;
    const link = String(rows[i][1] || '').trim();
    if (!link) continue;
    out.push({
      row: i + 2,
      timestamp: String(rows[i][0] || '').trim(),
      url: link,
      platform: String(rows[i][2] || '').trim() || detectPlatform_(link),
      note: String(rows[i][3] || '').trim(),
      suggestedTags: splitTags_(rows[i][4]),
      status: status
    });
  }
  return out;
}

/* ========================================================================== */
/* Validation & Normalization                                                 */
/* ========================================================================== */

function detectPlatform_(url) {
  const m = /^https?:\/\/([^\/?#]+)/i.exec(String(url || '').trim());
  if (!m) return '';
  const host = m[1].toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
  if (host === 'youtu.be' || host === 'youtube.com' || /\.youtube\.com$/.test(host)) return 'YouTube';
  if (host === 'fb.watch' || host === 'facebook.com' || /\.facebook\.com$/.test(host)) return 'Facebook';
  if (host === 'tiktok.com' || /\.tiktok\.com$/.test(host)) return 'TikTok';
  return '';
}

function normalizeUrlForCompare_(url) {
  const s = String(url || '').trim().replace(/\/+$/, '');
  // Normalize YouTube watch / shorts / youtu.be URLs to a canonical video key for reliable matching
  const yt = s.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?.*v=|shorts\/|embed\/))([a-zA-Z0-9_-]{11})/i);
  if (yt) return 'yt:' + yt[1].toLowerCase();
  return s.toLowerCase();
}

function validateUrl_(url) {
  const u = String(url == null ? '' : url).trim();
  if (!u || u.length > 600 || /\s/.test(u)) {
    throw new Error('Please enter a single valid http(s) URL.');
  }
  const platform = detectPlatform_(u);
  if (!platform) {
    throw new Error('Only YouTube, Facebook, or TikTok links are supported.');
  }
  return { url: u, platform: platform };
}

function validateTags_(input, allowEmpty) {
  const list = Array.isArray(input) ? input : splitTags_(input);
  const canon = {};
  readTags_().forEach(function (t) { canon[t.toLowerCase()] = t; });

  const out = [];
  const seen = {};
  list.forEach(function (raw) {
    const key = String(raw || '').trim().toLowerCase();
    if (!key) return;
    if (!canon[key]) {
      throw new Error('Tag not in Tag List: ' + raw);
    }
    if (!seen[key]) {
      seen[key] = true;
      out.push(canon[key]);
    }
  });

  if (!allowEmpty && out.length < 1) {
    throw new Error('Please select at least 1 tag.');
  }
  if (out.length > DEFAULTS.MAX_TAGS_PER_ITEM) {
    throw new Error('At most ' + DEFAULTS.MAX_TAGS_PER_ITEM + ' tags per item.');
  }
  return out;
}

function cleanTagName_(name) {
  const s = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!s) throw new Error('Tag name cannot be empty.');
  if (s.length > 60) throw new Error('Tag name is too long (max 60 characters).');
  if (/[,\n\r]/.test(s)) throw new Error('Tag name cannot contain commas or line breaks.');
  return s;
}

/**
 * Verifies row number is in bounds AND still points to the same clip
 * (guards against row shifts caused by external scripts or manual sorting).
 */
function verifyRowIdentity_(lib, row, expectedClipId, expectedOriginalLink) {
  const n = Number(row);
  if (!isFinite(n) || n % 1 !== 0 || n < 2 || n > lib.getLastRow()) {
    throw new Error('Row out of range. Please refresh and try again.');
  }
  const colsToRead = Math.min(lib.getMaxColumns(), LIBRARY_COLS);
  const vals = lib.getRange(n, 1, 1, colsToRead).getDisplayValues()[0];
  while (vals.length < LIBRARY_COLS) vals.push('');

  const actualLink = String(vals[COL.ORIGINAL - 1] || '').trim();
  const actualId = String(vals[COL.CLIP_ID - 1] || '').trim();

  if (expectedOriginalLink !== undefined && actualLink !== String(expectedOriginalLink || '').trim()) {
    throw new Error('Row data changed since you loaded the page. Please refresh and try again.');
  }
  if (expectedClipId && actualId && actualId !== String(expectedClipId).trim()) {
    throw new Error('Clip ID mismatch (rows may have shifted). Please refresh and try again.');
  }
  return n;
}

/* ========================================================================== */
/* Public Data & Public Suggestion Queue                                      */
/* ========================================================================== */

function getPublicData_(bypassCache) {
  if (!bypassCache) {
    const cached = getChunkedCache_(CACHE_KEY_PUBLIC);
    if (cached) {
      return JSON.parse(cached);
    }
  }

  const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
  const clips = readLibraryRows_(lib, false);
  const payload = {
    clips: clips,
    tags: readTags_(),
    modes: DEFAULTS.MODES,
    maxTags: DEFAULTS.MAX_TAGS_PER_ITEM,
    isAdmin: false,
    generatedAt: formatNowBkk_()
  };

  putChunkedCache_(CACHE_KEY_PUBLIC, JSON.stringify(payload), DEFAULTS.PUBLIC_CACHE_TTL_SEC);
  return payload;
}

function handleSuggestLink_(body) {
  // Basic global rate limit for unauthenticated public submissions
  const cache = CacheService.getScriptCache();
  const rlKey = 'nadia_suggest_rl';
  const currentCount = Number(cache.get(rlKey) || '0');
  if (currentCount >= DEFAULTS.SUGGEST_RATE_MAX) {
    throw new Error('Too many suggestions submitted recently. Please try again in a few minutes.');
  }

  const parsed = validateUrl_(body.url);
  const note = String(body.note || '').trim().slice(0, 400);
  const suggestedTags = validateTags_(body.suggestedTags || [], true);

  return withLock_(function () {
    const normNew = normalizeUrlForCompare_(parsed.url);

    // Check duplicates in Library
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    if (lib.getLastRow() >= 2) {
      const links = lib.getRange(2, COL.ORIGINAL, lib.getLastRow() - 1, 1).getDisplayValues();
      for (let i = 0; i < links.length; i++) {
        if (normalizeUrlForCompare_(links[i][0]) === normNew) {
          throw new Error('This clip is already in the library!');
        }
      }
    }

    // Check duplicates in pending Suggestions
    const sugSheet = ensureSuggestionsSheet_();
    if (sugSheet.getLastRow() >= 2) {
      const rows = sugSheet.getRange(2, 1, sugSheet.getLastRow() - 1, SUGGESTION_HEADERS.length).getDisplayValues();
      for (let i = 0; i < rows.length; i++) {
        if (String(rows[i][5] || '').trim().toLowerCase() === 'pending' &&
            normalizeUrlForCompare_(rows[i][1]) === normNew) {
          throw new Error('This clip has already been suggested and is awaiting review.');
        }
      }
    }

    sugSheet.appendRow([
      formatNowBkk_(),
      parsed.url,
      parsed.platform,
      note,
      suggestedTags.join(', '),
      'Pending'
    ]);
    SpreadsheetApp.flush();

    try {
      cache.put(rlKey, String(currentCount + 1), DEFAULTS.SUGGEST_RATE_WINDOW_SEC);
    } catch (e) {
      // Non-fatal
    }

    return {
      ok: true,
      platform: parsed.platform,
      message: 'Thank you! Your link has been sent for Admin review.'
    };
  });
}

/* ========================================================================== */
/* Admin Data & Actions                                                       */
/* ========================================================================== */

function getAdminData_(adminEmail) {
  return withLock_(function () {
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    backfillClipIds_(lib);
    return {
      clips: readLibraryRows_(lib, true),
      tags: readTags_(),
      suggestions: readPendingSuggestions_(),
      modes: DEFAULTS.MODES,
      actions: DEFAULTS.ACTIONS,
      maxTags: DEFAULTS.MAX_TAGS_PER_ITEM,
      isAdmin: true,
      adminEmail: adminEmail,
      aiEnabled: !!getProp_('GEMINI_API_KEY'),
      thumbMirrorEnabled: !!getThumbnailFolderId_(),
      adminFormUrl: getProp_('ADMIN_FORM_URL'),
      generatedAt: formatNowBkk_()
    };
  });
}

function handleFetchMetadata_(body) {
  const parsed = validateUrl_(body.url);
  const meta = fetchClipMetadata_(parsed.url, parsed.platform);
  let ai = null;
  if (body.useAi && getProp_('GEMINI_API_KEY')) {
    try {
      ai = callGeminiSuggest_({
        title: meta.title,
        creator: meta.creator,
        platform: parsed.platform,
        url: parsed.url,
        notes: ''
      });
    } catch (e) {
      meta.aiWarning = safeErr_(e);
    }
  }
  return {
    url: parsed.url,
    platform: parsed.platform,
    title: meta.title || '',
    creator: meta.creator || '',
    thumbnail: meta.thumbnail || '',
    notes: ai ? ai.summary : '',
    suggestedTags: ai ? ai.tags : [],
    warning: meta.warning || meta.aiWarning || ''
  };
}

function handleAddBookmark_(body) {
  const parsed = validateUrl_(body.url);
  const title = String(body.title || '').trim().slice(0, 300);
  if (!title) throw new Error('Title is required.');
  const creator = String(body.creator || '').trim().slice(0, 150) || 'Unknown';
  const tags = validateTags_(body.tags, false);
  const mode = String(body.mode || 'Link Only').trim();
  if (DEFAULTS.MODES.indexOf(mode) === -1) {
    throw new Error('Mode must be one of: ' + DEFAULTS.MODES.join(', '));
  }
  const notes = String(body.notes || '').trim().slice(0, 1000);
  const duration = String(body.duration || '').trim().slice(0, 32);
  let thumbnail = String(body.thumbnail || '').trim().slice(0, 1000);
  const queueArchive = body.queueArchive === true;

  const clipId = generateClipId_();

  // Mirror external thumbnail into Drive before taking Sheet lock (network I/O outside lock)
  if (thumbnail && !isDriveThumbUrl_(thumbnail) && getThumbnailFolderId_()) {
    const mirrored = mirrorThumbnailToDrive_(thumbnail, clipId);
    if (mirrored) thumbnail = mirrored;
  }

  return withLock_(function () {
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    ensureLibraryColumns_(lib);

    // Duplicate check unless explicitly allowed
    if (!body.allowDuplicate && lib.getLastRow() >= 2) {
      const normNew = normalizeUrlForCompare_(parsed.url);
      const existingLinks = lib.getRange(2, COL.ORIGINAL, lib.getLastRow() - 1, 1).getDisplayValues();
      for (let i = 0; i < existingLinks.length; i++) {
        if (normalizeUrlForCompare_(existingLinks[i][0]) === normNew) {
          throw new Error('This URL already exists in Library (row ' + (i + 2) + ').');
        }
      }
    }

    const nowStr = formatNowBkk_();
    const rowData = [
      title,               // A Title
      creator,             // B Creator
      parsed.url,          // C Original Link
      '',                  // D Drive Link
      tags.join(', '),     // E Tags
      mode,                // F Mode
      nowStr,              // G Date Issued
      parsed.platform,     // H Platform
      duration,            // I Duration
      thumbnail,           // J Thumbnail URL
      notes,               // K Notes
      false,               // L Hidden
      clipId               // M Clip ID
    ];

    lib.appendRow(rowData);
    const newRowNum = lib.getLastRow();

    let queuedFormRow = null;
    if (queueArchive) {
      queuedFormRow = appendToFormResponses_(parsed.url, 'Download & Archive', tags);
    }

    SpreadsheetApp.flush();
    bustPublicCache_();

    return {
      clip: readOneClip_(lib, newRowNum, true),
      queuedFormRow: queuedFormRow
    };
  });
}

function handleUpdateClip_(body) {
  return withLock_(function () {
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    ensureLibraryColumns_(lib);
    const n = verifyRowIdentity_(lib, body.row, body.clipId, body.originalLink);

    if (body.title !== undefined) {
      const title = String(body.title).trim().slice(0, 300);
      if (!title) throw new Error('Title cannot be empty.');
      lib.getRange(n, COL.TITLE).setValue(title);
    }
    if (body.creator !== undefined) {
      lib.getRange(n, COL.CREATOR).setValue(String(body.creator).trim().slice(0, 150));
    }
    if (body.tags !== undefined) {
      lib.getRange(n, COL.TAGS).setValue(validateTags_(body.tags, false).join(', '));
    }
    if (body.mode !== undefined) {
      if (DEFAULTS.MODES.indexOf(body.mode) === -1) {
        throw new Error('Mode must be one of: ' + DEFAULTS.MODES.join(', '));
      }
      lib.getRange(n, COL.MODE).setValue(body.mode);
    }
    if (body.notes !== undefined) {
      const notes = String(body.notes).trim();
      if (notes.length > 1000) throw new Error('Notes max 1000 characters.');
      lib.getRange(n, COL.NOTES).setValue(notes);
    }

    SpreadsheetApp.flush();
    bustPublicCache_();
    return { clip: readOneClip_(lib, n, true) };
  });
}

function handleSetHidden_(body) {
  const hidden = body.hidden === true;
  return withLock_(function () {
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    ensureLibraryColumns_(lib);
    const n = verifyRowIdentity_(lib, body.row, body.clipId, body.originalLink);
    lib.getRange(n, COL.HIDDEN).setValue(hidden);
    SpreadsheetApp.flush();
    bustPublicCache_();
    return { row: n, hidden: hidden };
  });
}

function handleAddTag_(body) {
  const clean = cleanTagName_(body.name);
  return withLock_(function () {
    const existing = readTags_();
    for (let i = 0; i < existing.length; i++) {
      if (existing[i].toLowerCase() === clean.toLowerCase()) {
        throw new Error('Tag already exists: ' + existing[i]);
      }
    }
    const sh = getSheet_(DEFAULTS.TAB_TAGS);
    sh.getRange(Math.max(sh.getLastRow(), 1) + 1, 1).setValue(clean);
    SpreadsheetApp.flush();
    bustPublicCache_();
    return { tags: readTags_() };
  });
}

function handleRenameTag_(body) {
  const oldKey = String(body.oldName || '').trim().toLowerCase();
  const clean = cleanTagName_(body.newName);
  return withLock_(function () {
    const sh = getSheet_(DEFAULTS.TAB_TAGS);
    const last = sh.getLastRow();
    if (last < 2) throw new Error('Tag List is empty.');

    const vals = sh.getRange(2, 1, last - 1, 1).getValues();
    let at = -1;
    for (let i = 0; i < vals.length; i++) {
      const t = String(vals[i][0] || '').trim();
      if (t.toLowerCase() === oldKey && at === -1) {
        at = i;
      } else if (t && t.toLowerCase() === clean.toLowerCase()) {
        throw new Error('Another tag already uses that name: ' + t);
      }
    }
    if (at === -1) throw new Error('Tag not found: ' + body.oldName);

    sh.getRange(at + 2, 1).setValue(clean);

    // Cascade rename inside Library column E
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    const libLast = lib.getLastRow();
    let updated = 0;
    if (libLast >= 2) {
      const range = lib.getRange(2, COL.TAGS, libLast - 1, 1);
      const cells = range.getValues();
      for (let r = 0; r < cells.length; r++) {
        const parts = splitTags_(cells[r][0]);
        let changed = false;
        for (let p = 0; p < parts.length; p++) {
          if (parts[p].toLowerCase() === oldKey) {
            parts[p] = clean;
            changed = true;
          }
        }
        if (changed) {
          cells[r][0] = parts.join(', ');
          updated++;
        }
      }
      if (updated > 0) range.setValues(cells);
    }

    SpreadsheetApp.flush();
    bustPublicCache_();
    return { tags: readTags_(), updatedRows: updated };
  });
}

function handleDeleteTag_(body) {
  const targetKey = String(body.name || '').trim().toLowerCase();
  if (!targetKey) throw new Error('Tag name is required.');

  return withLock_(function () {
    const sh = getSheet_(DEFAULTS.TAB_TAGS);
    const last = sh.getLastRow();
    if (last < 2) throw new Error('Tag List is empty.');

    const vals = sh.getRange(2, 1, last - 1, 1).getValues();
    const kept = [];
    let removedName = '';
    for (let i = 0; i < vals.length; i++) {
      const t = String(vals[i][0] || '').trim();
      if (!t) continue;
      if (t.toLowerCase() === targetKey && !removedName) {
        removedName = t;
      } else {
        kept.push([t]);
      }
    }
    if (!removedName) throw new Error('Tag not found: ' + body.name);

    // Rewrite Tag List column A cleanly without calling deleteRow
    sh.getRange(2, 1, last - 1, 1).clearContent();
    if (kept.length > 0) {
      sh.getRange(2, 1, kept.length, 1).setValues(kept);
    }

    // Remove the deleted tag from any Library rows in column E
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    const libLast = lib.getLastRow();
    let updated = 0;
    if (libLast >= 2) {
      const range = lib.getRange(2, COL.TAGS, libLast - 1, 1);
      const cells = range.getValues();
      for (let r = 0; r < cells.length; r++) {
        const parts = splitTags_(cells[r][0]);
        const filtered = parts.filter(function (p) { return p.toLowerCase() !== targetKey; });
        if (filtered.length !== parts.length) {
          cells[r][0] = filtered.join(', ');
          updated++;
        }
      }
      if (updated > 0) range.setValues(cells);
    }

    SpreadsheetApp.flush();
    bustPublicCache_();
    return { tags: readTags_(), removed: removedName, updatedRows: updated };
  });
}

function handleReviewSuggestion_(body) {
  const decision = String(body.decision || '').trim();
  if (['dismiss', 'queue_archive', 'mark_approved'].indexOf(decision) === -1) {
    throw new Error('Invalid decision.');
  }

  return withLock_(function () {
    const sh = ensureSuggestionsSheet_();
    const row = Number(body.suggestionRow);
    if (!isFinite(row) || row % 1 !== 0 || row < 2 || row > sh.getLastRow()) {
      throw new Error('Invalid suggestion row.');
    }
    const vals = sh.getRange(row, 1, 1, SUGGESTION_HEADERS.length).getDisplayValues()[0];
    const link = String(vals[1] || '').trim();
    if (body.originalLink && link !== String(body.originalLink).trim()) {
      throw new Error('Suggestion row changed. Please refresh.');
    }

    let queuedFormRow = null;
    if (decision === 'dismiss') {
      sh.getRange(row, 6).setValue('Dismissed');
    } else if (decision === 'queue_archive') {
      const parsed = validateUrl_(link);
      queuedFormRow = appendToFormResponses_(parsed.url, 'Download & Archive', splitTags_(vals[4]));
      sh.getRange(row, 6).setValue('Queued for Archive');
    } else if (decision === 'mark_approved') {
      sh.getRange(row, 6).setValue('Approved');
    }

    SpreadsheetApp.flush();
    return { ok: true, row: row, decision: decision, queuedFormRow: queuedFormRow };
  });
}

function appendToFormResponses_(url, action, tags) {
  const sh = getSheet_(DEFAULTS.TAB_FORM);
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h || '').trim().toLowerCase();
  });
  const iTime = headers.indexOf('timestamp');
  const iLink = headers.indexOf('media link');
  const iAction = headers.indexOf('action');
  const iTags = findTagsHeaderIndex_(headers);
  if (iLink === -1 || iAction === -1) {
    throw new Error('Form Responses 1 needs "Media Link" and "Action" columns.');
  }
  const line = new Array(lastCol).fill('');
  if (iTime !== -1) {
    line[iTime] = Utilities.formatDate(new Date(), DEFAULTS.TIMEZONE, 'M/d/yyyy HH:mm:ss');
  }
  line[iLink] = url;
  line[iAction] = action;
  if (iTags !== -1 && Array.isArray(tags) && tags.length) {
    line[iTags] = tags.join(', ');
  }
  // Status remains blank so the Python/yt-dlp archiver picks it up
  sh.appendRow(line);
  return sh.getLastRow();
}

function findTagsHeaderIndex_(lowerHeaders) {
  let idx = lowerHeaders.indexOf('tags');
  if (idx !== -1) return idx;
  for (let i = 0; i < lowerHeaders.length; i++) {
    if (/^tags?\b/.test(lowerHeaders[i]) && lowerHeaders[i].indexOf('synced') === -1) {
      return i;
    }
  }
  return -1;
}

/**
 * Syncs manual tags submitted via Google Form ("Form Responses 1") onto matching clips
 * in "Library", auto-adding any new manual tags into "Tag List" and preserving AI tags
 * up to MAX_TAGS_PER_ITEM. Marks synced rows in a "Tags Synced" column so later edits
 * made in the Web App are never overwritten.
 */
function syncFormTags() {
  return withLock_(function () {
    const formSh = getSheet_(DEFAULTS.TAB_FORM);
    const formLastRow = formSh.getLastRow();
    if (formLastRow < 2) {
      return { synced: 0, addedTags: 0, waiting: 0, message: 'No rows in Form Responses 1.' };
    }

    let lastCol = Math.max(formSh.getLastColumn(), 1);
    let headers = formSh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
      return String(h || '').trim().toLowerCase();
    });

    const iLink = headers.indexOf('media link');
    const iTags = findTagsHeaderIndex_(headers);
    if (iLink === -1 || iTags === -1) {
      return {
        synced: 0,
        addedTags: 0,
        waiting: 0,
        message: 'Add a "Tags" question to your Google Form first (column not found in Form Responses 1).'
      };
    }

    let iSynced = headers.indexOf('tags synced');
    if (iSynced === -1) {
      lastCol += 1;
      if (formSh.getMaxColumns() < lastCol) {
        formSh.insertColumnAfter(formSh.getMaxColumns());
      }
      formSh.getRange(1, lastCol).setValue('Tags Synced').setFontWeight('bold');
      iSynced = lastCol - 1;
    }

    const formRows = formSh.getRange(2, 1, formLastRow - 1, lastCol).getDisplayValues();
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    const libLastRow = lib.getLastRow();
    if (libLastRow < 2) {
      return { synced: 0, addedTags: 0, waiting: 0, message: 'Library tab is empty.' };
    }

    // Build URL lookup map for Library rows (latest matching row wins)
    const libLinks = lib.getRange(2, COL.ORIGINAL, libLastRow - 1, 1).getDisplayValues();
    const libTagsRange = lib.getRange(2, COL.TAGS, libLastRow - 1, 1);
    const libTagsCol = libTagsRange.getValues();
    const linkToLibIdx = {};
    for (let r = 0; r < libLinks.length; r++) {
      const norm = normalizeUrlForCompare_(libLinks[r][0]);
      if (norm) linkToLibIdx[norm] = r;
    }

    // Build canonical Tag List map
    const tagSh = getSheet_(DEFAULTS.TAB_TAGS);
    const existingTags = readTags_();
    const canon = {};
    existingTags.forEach(function (t) { canon[t.toLowerCase()] = t; });
    const newTagsToAppend = [];

    let synced = 0;
    let waiting = 0;
    let libDirty = false;
    const syncedUpdates = [];

    for (let i = 0; i < formRows.length; i++) {
      const alreadySynced = String(formRows[i][iSynced] || '').trim().toLowerCase();
      if (alreadySynced === 'synced' || alreadySynced === 'true') continue;

      const rawLink = String(formRows[i][iLink] || '').trim();
      const rawTagsStr = String(formRows[i][iTags] || '').trim();
      if (!rawLink || !rawTagsStr) continue;

      const norm = normalizeUrlForCompare_(rawLink);
      const libIdx = linkToLibIdx[norm];
      if (libIdx === undefined) {
        waiting++;
        continue; // Archiver hasn't written this clip to Library yet
      }

      // Parse manual tags (comma, semicolon, or newline separated)
      const manualClean = [];
      rawTagsStr.split(/[,;\n\r]+/).forEach(function (part) {
        const s = String(part || '').replace(/\s+/g, ' ').trim();
        if (!s || s.length > 60) return;
        const key = s.toLowerCase();
        if (!canon[key]) {
          canon[key] = s;
          newTagsToAppend.push([s]);
        }
        if (manualClean.indexOf(canon[key]) === -1) {
          manualClean.push(canon[key]);
        }
      });

      if (!manualClean.length) {
        syncedUpdates.push({ row: i + 2, val: 'Synced' });
        continue;
      }

      // Merge: manual tags first + existing AI tags (drop Uncategorized if we have real tags)
      const existingClipTags = splitTags_(libTagsCol[libIdx][0]).filter(function (t) {
        return t.toLowerCase() !== 'uncategorized';
      });
      const merged = [];
      const seen = {};
      manualClean.concat(existingClipTags).forEach(function (t) {
        const k = t.toLowerCase();
        const label = canon[k] || t;
        if (!seen[k] && merged.length < DEFAULTS.MAX_TAGS_PER_ITEM) {
          seen[k] = true;
          merged.push(label);
        }
      });

      libTagsCol[libIdx][0] = merged.join(', ');
      libDirty = true;
      synced++;
      syncedUpdates.push({ row: i + 2, val: 'Synced' });
    }

    if (newTagsToAppend.length > 0) {
      const startRow = Math.max(tagSh.getLastRow(), 1) + 1;
      tagSh.getRange(startRow, 1, newTagsToAppend.length, 1).setValues(newTagsToAppend);
    }
    if (libDirty) {
      libTagsRange.setValues(libTagsCol);
    }
    for (let u = 0; u < syncedUpdates.length; u++) {
      formSh.getRange(syncedUpdates[u].row, iSynced + 1).setValue(syncedUpdates[u].val);
    }

    if (libDirty || newTagsToAppend.length > 0) {
      SpreadsheetApp.flush();
      bustPublicCache_();
    }

    return {
      synced: synced,
      addedTags: newTagsToAppend.length,
      waiting: waiting
    };
  });
}

/* ========================================================================== */
/* Metadata Fetcher (oEmbed + OpenGraph fallback)                             */
/* ========================================================================== */

function fetchClipMetadata_(url, platform) {
  const result = { title: '', creator: '', thumbnail: '', warning: '' };

  try {
    if (platform === 'YouTube') {
      const resp = UrlFetchApp.fetch(
        'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url),
        { muteHttpExceptions: true }
      );
      if (resp.getResponseCode() === 200) {
        const d = JSON.parse(resp.getContentText());
        result.title = String(d.title || '').trim();
        result.creator = String(d.author_name || '').trim();
        result.thumbnail = String(d.thumbnail_url || '').trim();
        return result;
      }
    }

    if (platform === 'TikTok') {
      const resp = UrlFetchApp.fetch(
        'https://www.tiktok.com/oembed?url=' + encodeURIComponent(url),
        { muteHttpExceptions: true }
      );
      if (resp.getResponseCode() === 200) {
        const d = JSON.parse(resp.getContentText());
        result.title = String(d.title || '').trim();
        result.creator = String(d.author_name || '').trim();
        result.thumbnail = String(d.thumbnail_url || '').trim();
        return result;
      }
    }

    // Fallback: OpenGraph tags (works for many public Facebook / Reel / generic pages)
    const pageResp = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NadiaMediaLibrary/2.0)' }
    });
    if (pageResp.getResponseCode() === 200) {
      const html = pageResp.getContentText().slice(0, 120000);
      result.title = extractMetaTag_(html, 'og:title') || extractHtmlTitle_(html);
      result.thumbnail = extractMetaTag_(html, 'og:image');
      result.creator = extractMetaTag_(html, 'og:site_name') || platform;
    }

    if (!result.title) {
      result.warning = 'Could not auto-fetch full metadata from ' + platform + '. Please fill in Title/Creator manually (or queue for Python archiver).';
    }
  } catch (e) {
    result.warning = 'Metadata lookup skipped: ' + safeErr_(e);
  }
  return result;
}

function extractMetaTag_(html, prop) {
  const re1 = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']+)["\']', 'i');
  const re2 = new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']' + prop + '["\']', 'i');
  const m = re1.exec(html) || re2.exec(html);
  return m ? decodeHtmlEntities_(m[1]).trim() : '';
}

function extractHtmlTitle_(html) {
  const m = /<title[^>]*>([^<]+)<\/title>/i.exec(html);
  return m ? decodeHtmlEntities_(m[1]).trim() : '';
}

function decodeHtmlEntities_(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, function (_, hex) { return String.fromCharCode(parseInt(hex, 16)); })
    .replace(/&#(\d+);/g, function (_, dec) { return String.fromCharCode(parseInt(dec, 10)); });
}

/* ========================================================================== */
/* Thumbnail Mirroring (Non-Expiring Google Drive Cache)                      */
/* ========================================================================== */

function isDriveThumbUrl_(u) {
  return /^https?:\/\/(drive\.google\.com\/thumbnail\?|lh3\.googleusercontent\.com\/)/i.test(String(u || '').trim());
}

function mirrorThumbnailToDrive_(imageUrl, clipId) {
  const folderId = getThumbnailFolderId_();
  if (!folderId || !imageUrl || !/^https?:\/\//i.test(imageUrl)) return '';

  try {
    const resp = UrlFetchApp.fetch(imageUrl, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (resp.getResponseCode() !== 200) return '';

    const blob = resp.getBlob();
    const contentType = String(blob.getContentType() || '').toLowerCase();
    if (contentType.indexOf('image/') !== 0) return '';
    if (blob.getBytes().length > 5 * 1024 * 1024) return '';

    let ext = 'jpg';
    if (contentType.indexOf('png') !== -1) ext = 'png';
    else if (contentType.indexOf('webp') !== -1) ext = 'webp';

    const folder = DriveApp.getFolderById(folderId);
    const file = folder.createFile(blob.setName('thumb_' + clipId + '.' + ext));
    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (shareErr) {
      // Folder inheritance may already make it public-read
    }
    return 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w640';
  } catch (e) {
    Logger.log('Thumbnail mirror failed for ' + clipId + ': ' + safeErr_(e));
    return '';
  }
}

/**
 * Time-driven trigger (recommended: hourly) or Admin button.
 * Scans Library for external (non-Drive) thumbnail URLs (e.g., freshly written by
 * the Python/yt-dlp archiver) and caches them into Drive before TikTok/FB URLs expire.
 */
function mirrorPendingThumbnails(limit) {
  const folderId = getThumbnailFolderId_();
  if (!folderId) {
    return { mirrored: 0, skipped: 0, message: 'THUMBNAIL_FOLDER_ID is not set.' };
  }
  const maxBatch = Math.min(Math.max(Number(limit) || 15, 1), 40);
  const lib = getSheet_(DEFAULTS.TAB_LIBRARY);

  // Backfill Clip IDs first under lock
  withLock_(function () { backfillClipIds_(lib); });

  const last = lib.getLastRow();
  if (last < 2) return { mirrored: 0, failed: 0 };

  const rows = lib.getRange(2, 1, last - 1, LIBRARY_COLS).getDisplayValues();
  const candidates = [];
  for (let i = 0; i < rows.length; i++) {
    const thumb = String(rows[i][COL.THUMB - 1] || '').trim();
    const clipId = String(rows[i][COL.CLIP_ID - 1] || '').trim() || ('r_' + (i + 2));
    if (thumb && /^https?:\/\//i.test(thumb) && !isDriveThumbUrl_(thumb)) {
      // YouTube i.ytimg.com thumbnails are permanent, prioritize TikTok/Facebook first
      const isYoutubeStatic = /^https?:\/\/(i\d?\.ytimg\.com|img\.youtube\.com)\//i.test(thumb);
      candidates.push({
        row: i + 2,
        clipId: clipId,
        originalLink: String(rows[i][COL.ORIGINAL - 1] || '').trim(),
        thumb: thumb,
        priority: isYoutubeStatic ? 2 : 1
      });
    }
  }

  candidates.sort(function (a, b) { return a.priority - b.priority; });
  const batch = candidates.slice(0, maxBatch);

  let mirrored = 0;
  let failed = 0;
  const updates = [];

  for (let i = 0; i < batch.length; i++) {
    const item = batch[i];
    const driveThumb = mirrorThumbnailToDrive_(item.thumb, item.clipId);
    if (driveThumb) {
      updates.push({ row: item.row, clipId: item.clipId, originalLink: item.originalLink, url: driveThumb });
      mirrored++;
    } else {
      failed++;
    }
  }

  if (updates.length > 0) {
    withLock_(function () {
      const freshLib = getSheet_(DEFAULTS.TAB_LIBRARY);
      for (let i = 0; i < updates.length; i++) {
        const u = updates[i];
        try {
          const n = verifyRowIdentity_(freshLib, u.row, u.clipId, u.originalLink);
          freshLib.getRange(n, COL.THUMB).setValue(u.url);
        } catch (e) {
          // Row shifted concurrently; will catch next cycle
        }
      }
      SpreadsheetApp.flush();
      bustPublicCache_();
    });
  }

  return { mirrored: mirrored, failed: failed, remaining: Math.max(0, candidates.length - batch.length) };
}

/* ========================================================================== */
/* Gemini API Auto-Summary & Auto-Tagging                                     */
/* ========================================================================== */

function handleAiSuggest_(body) {
  return callGeminiSuggest_({
    title: String(body.title || '').trim(),
    creator: String(body.creator || '').trim(),
    platform: String(body.platform || '').trim(),
    url: String(body.url || '').trim(),
    notes: String(body.notes || '').trim()
  });
}

function callGeminiSuggest_(clip) {
  const apiKey = getProp_('GEMINI_API_KEY');
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in Script Properties.');
  }
  const model = getProp_('GEMINI_MODEL', DEFAULTS.GEMINI_MODEL);
  const allowedTags = readTags_();
  const canonMap = {};
  allowedTags.forEach(function (t) { canonMap[t.toLowerCase()] = t; });

  const prompt = [
    'You are curating a public video bookmark library (Thai + English users).',
    'Given the video metadata below, return strict JSON with two keys:',
    '1. "summary": A concise 1-2 sentence searchable description (max 240 chars). Write in Thai if the title is Thai, otherwise clear English (or Thai + key English terms). Do not invent facts not implied by the title/notes.',
    '2. "tags": An array of 1 to ' + DEFAULTS.MAX_TAGS_PER_ITEM + ' tags chosen STRICTLY from the Allowed Tag List below (exact spelling).',
    '',
    'Allowed Tag List: ' + JSON.stringify(allowedTags),
    '',
    'Video Metadata:',
    '- Platform: ' + (clip.platform || 'Unknown'),
    '- Title: ' + (clip.title || ''),
    '- Creator: ' + (clip.creator || ''),
    '- Existing Notes: ' + (clip.notes || ''),
    '- URL: ' + (clip.url || '')
  ].join('\n');

  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);

  const resp = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    payload: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json'
      }
    })
  });

  if (resp.getResponseCode() !== 200) {
    throw new Error('Gemini API error (' + resp.getResponseCode() + '): ' + resp.getContentText().slice(0, 200));
  }

  const parsed = JSON.parse(resp.getContentText());
  const text = parsed && parsed.candidates && parsed.candidates[0] &&
    parsed.candidates[0].content && parsed.candidates[0].content.parts &&
    parsed.candidates[0].content.parts[0] && parsed.candidates[0].content.parts[0].text;
  if (!text) throw new Error('Gemini returned an empty response.');

  const result = JSON.parse(text);
  const rawTags = Array.isArray(result.tags) ? result.tags : [];
  const validTags = [];
  const seen = {};
  rawTags.forEach(function (t) {
    const k = String(t || '').trim().toLowerCase();
    if (canonMap[k] && !seen[k] && validTags.length < DEFAULTS.MAX_TAGS_PER_ITEM) {
      seen[k] = true;
      validTags.push(canonMap[k]);
    }
  });

  return {
    summary: String(result.summary || '').trim().slice(0, 500),
    tags: validTags
  };
}

/* ========================================================================== */
/* Editor Utilities (Run manually from Apps Script IDE)                       */
/* ========================================================================== */

/** Read-only diagnostic check for tabs, headers, and Script Properties. */
function checkSetup() {
  const problems = [];
  const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
  const cols = Math.min(lib.getMaxColumns(), LIBRARY_COLS);
  const headers = lib.getRange(1, 1, 1, cols).getValues()[0];
  const expected = ['Title', 'Creator', 'Original Link', 'Drive Link', 'Tags', 'Mode', 'Date Issued',
    'Platform', 'Duration', 'Thumbnail URL', 'Notes'];
  for (let i = 0; i < expected.length; i++) {
    if (String(headers[i] || '').trim() !== expected[i]) {
      problems.push('Library col ' + (i + 1) + ' is "' + headers[i] + '", expected "' + expected[i] + '"');
    }
  }
  if (!getProp_('ADMIN_PASSCODE') && !getProp_('OAUTH_CLIENT_ID')) {
    problems.push('Set Script Property ADMIN_PASSCODE (recommended, free) or OAUTH_CLIENT_ID for Admin login.');
  }
  const thumbId = getThumbnailFolderId_();
  if (!thumbId) {
    problems.push('THUMBNAIL_FOLDER_ID is not set (optional, needed for Drive thumbnail caching).');
  } else {
    try {
      DriveApp.getFolderById(thumbId).getName();
    } catch (e) {
      problems.push('Cannot access THUMBNAIL_FOLDER_ID: ' + safeErr_(e));
    }
  }
  if (!getProp_('GEMINI_API_KEY')) {
    problems.push('Script Property GEMINI_API_KEY is not set (optional, needed for AI summaries/auto-tagging).');
  }
  Logger.log(problems.length ? 'SETUP NOTES:\n- ' + problems.join('\n- ') : 'Setup OK! Rows: ' + readLibraryRows_(lib, true).length + ', Tags: ' + readTags_().length);
  return problems;
}

/** One-time schema helper: ensures Hidden (L1), Clip ID (M1 + backfill), and Suggestions tab. */
function setupSchema() {
  return withLock_(function () {
    const lib = getSheet_(DEFAULTS.TAB_LIBRARY);
    const backfilled = backfillClipIds_(lib);
    ensureSuggestionsSheet_();
    bustPublicCache_();
    const msg = 'Schema ready. Backfilled Clip IDs: ' + backfilled;
    Logger.log(msg);
    return msg;
  });
}

/** Installs an hourly time-driven trigger to mirror external TikTok/FB thumbnails into Drive. */
function installThumbnailTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'mirrorPendingThumbnails') {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger('mirrorPendingThumbnails').timeBased().everyHours(1).create();
  Logger.log('Installed hourly mirrorPendingThumbnails trigger.');
}

/** Installs a 10-minute trigger to sync Google Form manual Tags into Library & Tag List. */
function installFormTagsTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'syncFormTags') {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger('syncFormTags').timeBased().everyMinutes(10).create();
  Logger.log('Installed 10-minute syncFormTags trigger.');
}
