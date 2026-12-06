/**
 * Nadia Media Library v2 — Pure Core Logic
 *
 * Shared between the browser SPA (`window.NadiaCore`) and Node.js unit tests (`module.exports`).
 * Covers: XSS/URL sanitization, Asia/Bangkok date math, Thai/English fuzzy search,
 * multi-facet filtering, canonical tag counting, and URL query-state serialization.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NadiaCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const BKK_OFFSET_MS = 7 * HOUR;

  /* ------------------------------------------------------------------------ */
  /* Sanitization                                                             */
  /* ------------------------------------------------------------------------ */

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function safeUrl(u) {
    const s = String(u || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function detectPlatform(url) {
    const m = /^https?:\/\/([^\/?#]+)/i.exec(String(url || '').trim());
    if (!m) return '';
    const host = m[1].toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
    if (host === 'youtu.be' || host === 'youtube.com' || /\.youtube\.com$/.test(host)) return 'YouTube';
    if (host === 'fb.watch' || host === 'facebook.com' || /\.facebook\.com$/.test(host)) return 'Facebook';
    if (host === 'tiktok.com' || /\.tiktok\.com$/.test(host)) return 'TikTok';
    return '';
  }

  /* ------------------------------------------------------------------------ */
  /* Bangkok Date Math (UTC+7, no DST)                                        */
  /* ------------------------------------------------------------------------ */

  function parseBkk(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(s || '').trim());
    if (!m) return NaN;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) - BKK_OFFSET_MS;
  }

  function startOfBkkDay(ms) {
    const d = new Date(ms + BKK_OFFSET_MS);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - BKK_OFFSET_MS;
  }

  function getDateRange(preset, customFrom, customTo, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const sod = startOfBkkDay(now);
    if (preset === 'today') return { fromMs: sod, toMs: null };
    if (preset === '3d') return { fromMs: sod - 2 * DAY, toMs: null };
    if (preset === 'week') return { fromMs: sod - 6 * DAY, toMs: null };
    if (preset === 'month') return { fromMs: sod - 29 * DAY, toMs: null };
    if (preset === 'custom') {
      const fromMs = customFrom ? parseBkk(customFrom) : null;
      const toMs = customTo ? parseBkk(customTo) + DAY - 1 : null;
      return {
        fromMs: fromMs !== null && !isNaN(fromMs) ? fromMs : null,
        toMs: toMs !== null && !isNaN(toMs) ? toMs : null
      };
    }
    return { fromMs: null, toMs: null };
  }

  /* ------------------------------------------------------------------------ */
  /* Thai + English Smart / Fuzzy Search                                      */
  /* ------------------------------------------------------------------------ */

  // Strips Thai tone marks & thanthakhat (่ ้ ๊ ๋ ์) and Latin combining diacritics
  function stripMarks(str) {
    return String(str || '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/[\u0E48-\u0E4C]/g, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .normalize('NFC');
  }

  let thaiSegmenter = null;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      thaiSegmenter = new Intl.Segmenter('th', { granularity: 'word' });
    } catch (e) {
      thaiSegmenter = null;
    }
  }

  function tokenizeQuery(q) {
    const cleaned = String(q || '').trim().toLowerCase();
    if (!cleaned) return [];
    const spaceParts = cleaned.split(/\s+/).filter(Boolean);
    const tokens = [];

    for (let i = 0; i < spaceParts.length; i++) {
      const part = spaceParts[i];
      // If a part contains Thai characters and Intl.Segmenter is available, also split Thai words
      if (thaiSegmenter && /[\u0E00-\u0E7F]/.test(part) && part.length > 6) {
        const segs = [];
        for (const s of thaiSegmenter.segment(part)) {
          const w = s.segment.trim();
          if (s.isWordLike && w.length >= 2) segs.push(w);
        }
        if (segs.length > 1) {
          segs.forEach(function (w) { tokens.push(w); });
          continue;
        }
      }
      tokens.push(part);
    }
    return tokens;
  }

  function tokenizeWords(text) {
    const base = stripMarks(text);
    const words = [];
    if (thaiSegmenter && /[\u0E00-\u0E7F]/.test(base)) {
      for (const s of thaiSegmenter.segment(base)) {
        if (s.isWordLike && s.segment.length >= 2) words.push(s.segment);
      }
    }
    base.split(/[\s,./|:;!?()[\]{}"'#@_-]+/).forEach(function (w) {
      if (w.length >= 2) words.push(w);
    });
    return words;
  }

  // Bounded Levenshtein distance (returns maxDist + 1 early if exceeded)
  function editDistanceAtMost(a, b, maxDist) {
    if (a === b) return 0;
    const al = a.length;
    const bl = b.length;
    if (Math.abs(al - bl) > maxDist) return maxDist + 1;
    let prev = new Array(bl + 1);
    let curr = new Array(bl + 1);
    for (let j = 0; j <= bl; j++) prev[j] = j;
    for (let i = 1; i <= al; i++) {
      curr[0] = i;
      let rowMin = curr[0];
      for (let j = 1; j <= bl; j++) {
        const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        if (curr[j] < rowMin) rowMin = curr[j];
      }
      if (rowMin > maxDist) return maxDist + 1;
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return prev[bl];
  }

  /**
   * Returns a relevance score (> 0 if matched, 0 if not matched).
   * Matches exact substrings, tone-mark-insensitive substrings, and 1-edit fuzzy typos for words >= 4 chars.
   */
  function scoreClipQuery(clip, tokens) {
    if (!tokens || !tokens.length) return 1;

    const rawHay = [
      clip.title || '',
      clip.creator || '',
      clip.notes || '',
      (clip.tags || []).join(' '),
      clip.platform || ''
    ].join(' ').toLowerCase();

    const normHay = stripMarks(rawHay);
    let wordsCache = null;
    let totalScore = 0;

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const normTok = stripMarks(tok);

      if (rawHay.indexOf(tok) !== -1) {
        // Exact match bonus if in title
        const inTitle = String(clip.title || '').toLowerCase().indexOf(tok) !== -1;
        totalScore += inTitle ? 5 : 3;
        continue;
      }

      if (normTok && normHay.indexOf(normTok) !== -1) {
        totalScore += 2;
        continue;
      }

      // Fuzzy match (1 typo tolerance) for terms of length >= 4
      if (normTok.length >= 4) {
        if (!wordsCache) wordsCache = tokenizeWords(rawHay);
        const maxDist = normTok.length >= 7 ? 2 : 1;
        let matchedFuzzy = false;
        for (let w = 0; w < wordsCache.length; w++) {
          const word = wordsCache[w];
          if (Math.abs(word.length - normTok.length) > maxDist) continue;
          if (editDistanceAtMost(normTok, word, maxDist) <= maxDist) {
            matchedFuzzy = true;
            break;
          }
        }
        if (matchedFuzzy) {
          totalScore += 1;
          continue;
        }
      }

      return 0; // All query tokens must match
    }

    return totalScore;
  }

  /* ------------------------------------------------------------------------ */
  /* Multi-Facet Filter Engine & Canonical Tag Counts                         */
  /* ------------------------------------------------------------------------ */

  function computeTagCounts(clips, tagList, includeHidden) {
    const canon = {};
    const counts = {};

    (tagList || []).forEach(function (t) {
      const clean = String(t || '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!canon[key]) {
        canon[key] = clean;
        counts[clean] = 0;
      }
    });

    (clips || []).forEach(function (clip) {
      if (clip.hidden && !includeHidden) return;
      const seenInClip = {};
      (clip.tags || []).forEach(function (raw) {
        const clean = String(raw || '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        if (seenInClip[key]) return;
        seenInClip[key] = true;
        const label = canon[key] || clean;
        if (!canon[key]) canon[key] = label;
        counts[label] = (counts[label] || 0) + 1;
      });
    });

    return Object.keys(counts)
      .sort(function (a, b) {
        if (counts[b] !== counts[a]) return counts[b] - counts[a];
        return a.localeCompare(b, 'th');
      })
      .map(function (name) { return { name: name, count: counts[name] }; });
  }

  function filterClips(clips, filters) {
    const f = filters || {};
    const showHidden = f.showHidden === true;
    const collectionIds = Array.isArray(f.collectionIds) && f.collectionIds.length
      ? new Set(f.collectionIds)
      : null;
    const tokens = tokenizeQuery(f.q || '');
    const selectedTags = (Array.isArray(f.tags) ? f.tags : []).map(function (t) {
      return String(t || '').toLowerCase();
    });
    const needAll = f.tagMode === 'all';
    const range = getDateRange(f.preset || 'all', f.from || '', f.to || '', f.nowMs);

    const scored = [];
    for (let i = 0; i < (clips || []).length; i++) {
      const r = clips[i];
      if (r.hidden && !showHidden) continue;

      if (collectionIds && !collectionIds.has(r.id)) continue;

      if (f.platform && f.platform !== 'All' && r.platform !== f.platform) continue;
      if (f.mode && f.mode !== 'All' && r.mode !== f.mode) continue;

      if (selectedTags.length) {
        const have = (r.tags || []).map(function (t) { return String(t).toLowerCase(); });
        if (needAll) {
          let allOk = true;
          for (let a = 0; a < selectedTags.length; a++) {
            if (have.indexOf(selectedTags[a]) === -1) { allOk = false; break; }
          }
          if (!allOk) continue;
        } else {
          let anyOk = false;
          for (let b = 0; b < selectedTags.length; b++) {
            if (have.indexOf(selectedTags[b]) !== -1) { anyOk = true; break; }
          }
          if (!anyOk) continue;
        }
      }

      if (range.fromMs !== null || range.toMs !== null) {
        const ms = parseBkk(r.dateIssued);
        if (isNaN(ms)) continue;
        if (range.fromMs !== null && ms < range.fromMs) continue;
        if (range.toMs !== null && ms > range.toMs) continue;
      }

      const score = scoreClipQuery(r, tokens);
      if (score <= 0) continue;

      scored.push({ clip: r, score: score });
    }

    const sort = f.sort || 'newest';
    scored.sort(function (a, b) {
      // When searching with a query and using default 'newest' sort, boost stronger matches slightly
      if (tokens.length && sort === 'relevance' && b.score !== a.score) {
        return b.score - a.score;
      }
      if (sort === 'title') {
        return String(a.clip.title).localeCompare(String(b.clip.title), 'th');
      }
      const dx = parseBkk(a.clip.dateIssued) || 0;
      const dy = parseBkk(b.clip.dateIssued) || 0;
      const diff = sort === 'oldest' ? dx - dy : dy - dx;
      if (diff !== 0) return diff;
      return sort === 'oldest' ? (a.clip.row - b.clip.row) : (b.clip.row - a.clip.row);
    });

    return scored.map(function (item) { return item.clip; });
  }

  /* ------------------------------------------------------------------------ */
  /* URL Query-State Serialization (Shareable Views & Curated Collections)    */
  /* ------------------------------------------------------------------------ */

  function parseStateFromSearch(searchStr) {
    const params = new URLSearchParams(searchStr || '');
    const tagsRaw = params.get('tags') || '';
    const clipsRaw = params.get('clips') || '';

    return {
      q: params.get('q') || '',
      tags: tagsRaw ? tagsRaw.split(',').map(function (t) { return t.trim(); }).filter(Boolean) : [],
      tagMode: params.get('tagMode') === 'all' ? 'all' : 'any',
      platform: params.get('platform') || 'All',
      mode: params.get('mode') || 'All',
      preset: params.get('preset') || ((params.get('from') || params.get('to')) ? 'custom' : 'all'),
      from: params.get('from') || '',
      to: params.get('to') || '',
      sort: params.get('sort') || 'newest',
      view: ['compact', 'small', 'cards', 'table'].indexOf(params.get('view')) !== -1 ? params.get('view') : '',
      collectionIds: clipsRaw ? clipsRaw.split(',').map(function (c) { return c.trim(); }).filter(Boolean) : []
    };
  }

  function serializeStateToQuery(state) {
    const params = new URLSearchParams();
    if (state.collectionIds && state.collectionIds.length) {
      params.set('clips', state.collectionIds.join(','));
    }
    if (state.q && state.q.trim()) params.set('q', state.q.trim());
    if (state.tags && state.tags.length) params.set('tags', state.tags.join(','));
    if (state.tagMode === 'all') params.set('tagMode', 'all');
    if (state.platform && state.platform !== 'All') params.set('platform', state.platform);
    if (state.mode && state.mode !== 'All') params.set('mode', state.mode);
    if (state.preset && state.preset !== 'all' && state.preset !== 'custom') {
      params.set('preset', state.preset);
    }
    if (state.preset === 'custom') {
      if (state.from) params.set('from', state.from);
      if (state.to) params.set('to', state.to);
    }
    if (state.sort && state.sort !== 'newest') params.set('sort', state.sort);
    if (state.view && state.view !== 'cards') params.set('view', state.view);
    const qs = params.toString();
    return qs ? '?' + qs : '';
  }

  return {
    escHtml: escHtml,
    safeUrl: safeUrl,
    detectPlatform: detectPlatform,
    parseBkk: parseBkk,
    startOfBkkDay: startOfBkkDay,
    getDateRange: getDateRange,
    stripMarks: stripMarks,
    tokenizeQuery: tokenizeQuery,
    editDistanceAtMost: editDistanceAtMost,
    scoreClipQuery: scoreClipQuery,
    computeTagCounts: computeTagCounts,
    filterClips: filterClips,
    parseStateFromSearch: parseStateFromSearch,
    serializeStateToQuery: serializeStateToQuery
  };
});
