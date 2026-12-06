(function () {
  'use strict';

  const CFG = Object.assign({
    GAS_API_URL: '',
    APP_TITLE: 'Nadia Media Library',
    APP_SUBTITLE: 'Curated YouTube, Facebook Reel & TikTok Bookmarks',
    PAGE_SIZE: 24
  }, window.NADIA_CONFIG || {});

  const Core = window.NadiaCore;
  const CACHE_KEY = 'nadia_v2_public_cache';
  const SESSION_KEY = 'nadia_v2_admin_session';
  const VIEW_KEY = 'nadia_v2_view_pref';

  function resolveInitialView(urlView) {
    if (urlView) return urlView;
    try {
      const saved = localStorage.getItem(VIEW_KEY);
      if (['compact', 'small', 'cards', 'table'].indexOf(saved) !== -1) return saved;
    } catch (e) { /* ignore */ }
    return window.innerWidth <= 640 ? 'compact' : 'cards';
  }

  const DEMO_DATA = {
    isAdmin: false,
    generatedAt: '2026-12-06 00:30',
    maxTags: 3,
    tags: ['AI & Tech', 'Productivity', 'Health', 'Marketing', 'Cooking', 'Inspiration'],
    clips: [
      {
        row: 2, id: 'c_demo0001',
        title: 'วิธีใช้ AI ช่วยสรุปงานและจัดการความรู้ใน 5 นาที',
        creator: 'Tech Thai Channel',
        originalLink: 'https://youtu.be/dQw4w9WgXcQ',
        driveLink: '',
        tags: ['AI & Tech', 'Productivity'],
        mode: 'Archived',
        dateIssued: '2026-12-05 18:30',
        platform: 'YouTube',
        duration: '05:12',
        thumbnail: '',
        notes: 'สรุปเวิร์กโฟลว์การเก็บความรู้จากคลิปสั้นและจัดแท็กให้ค้นหาง่าย'
      },
      {
        row: 3, id: 'c_demo0002',
        title: '3 Stretching Moves for Desk Workers (Back & Neck Relief)',
        creator: 'Daily Mobility',
        originalLink: 'https://www.tiktok.com/@example/video/1234567890',
        driveLink: '',
        tags: ['Health', 'Productivity'],
        mode: 'Link Only',
        dateIssued: '2026-12-04 09:15',
        platform: 'TikTok',
        duration: '00:58',
        thumbnail: '',
        notes: 'Quick 1-minute routine to do between meetings.'
      },
      {
        row: 4, id: 'c_demo0003',
        title: 'สูตรไข่เจียวกรอบฟูไม่อมน้ำมัน ทำง่ายใน 3 นาที',
        creator: 'ครัวบ้านเรา',
        originalLink: 'https://www.facebook.com/reel/1234567890',
        driveLink: '',
        tags: ['Cooking'],
        mode: 'Link Only',
        dateIssued: '2026-11-28 12:00',
        platform: 'Facebook',
        duration: '02:40',
        thumbnail: '',
        notes: 'เคล็ดลับคุมไฟและใส่น้ำมะนาวเล็กน้อย'
      }
    ]
  };

  const urlInit = Core.parseStateFromSearch(window.location.search);

  const S = {
    clips: [],
    tagList: [],
    suggestions: [],
    isAdmin: false,
    adminEmail: '',
    aiEnabled: false,
    thumbMirrorEnabled: false,
    adminFormUrl: '',
    maxTags: 3,
    sessionToken: sessionStorage.getItem(SESSION_KEY) || '',
    demoMode: !CFG.GAS_API_URL,

    // Filter state (synced with URL)
    q: urlInit.q,
    tags: urlInit.tags,
    tagMode: urlInit.tagMode,
    platform: urlInit.platform,
    mode: urlInit.mode,
    preset: urlInit.preset,
    from: urlInit.from,
    to: urlInit.to,
    sort: urlInit.sort,
    view: resolveInitialView(urlInit.view),
    collectionIds: urlInit.collectionIds,
    showHidden: false,
    showZeroTags: false,
    filtersOpen: !!(urlInit.from || urlInit.to || (urlInit.preset && urlInit.preset !== 'all') || (urlInit.mode && urlInit.mode !== 'All')),

    // Local tag search queries
    tagFilterQuery: '',
    bmTagQuery: '',
    editTagQuery: '',
    sugTagQuery: '',
    tagManagerQuery: '',

    // Pagination & selection
    visibleCount: CFG.PAGE_SIZE,
    selectedIds: new Set(),

    // Active modals / forms
    bmTags: [],
    bmSuggestionRow: null,
    bmSuggestionUrl: '',
    sugTags: [],
    editTarget: null,
    editTags: []
  };

  const $ = function (id) { return document.getElementById(id); };

  /* ------------------------------------------------------------------------ */
  /* Toast & Busy Helpers                                                     */
  /* ------------------------------------------------------------------------ */

  let toastTimer = null;
  function toast(msg, kind) {
    const el = $('toast');
    el.className = 'toast show ' + (kind || '');
    el.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = 'toast'; }, kind === 'error' ? 5500 : 3200);
  }

  function setBusy(btn, busy, label) {
    if (!btn) return;
    if (busy) {
      btn.dataset.origLabel = btn.textContent;
      btn.textContent = label || 'Working\u2026';
      btn.disabled = true;
    } else {
      if (btn.dataset.origLabel) btn.textContent = btn.dataset.origLabel;
      btn.disabled = false;
    }
  }

  /* ------------------------------------------------------------------------ */
  /* API Client (GAS CORS-Safe GET + text/plain POST)                         */
  /* ------------------------------------------------------------------------ */

  async function apiGet(action, extraQuery) {
    if (!CFG.GAS_API_URL) {
      return JSON.parse(JSON.stringify(DEMO_DATA));
    }
    const sep = CFG.GAS_API_URL.indexOf('?') === -1 ? '?' : '&';
    const url = CFG.GAS_API_URL + sep + 'action=' + encodeURIComponent(action) + (extraQuery || '');
    const resp = await fetch(url, { method: 'GET' });
    const json = await resp.json();
    if (!json || !json.ok) {
      throw new Error((json && json.error) || 'Failed to load data from server.');
    }
    return json.data;
  }

  async function apiPost(action, payload) {
    if (!CFG.GAS_API_URL) {
      throw new Error('Preview Mode: configure GAS_API_URL in docs/config.js to save live changes.');
    }
    const body = Object.assign({ action: action }, payload || {});
    if (S.sessionToken && action !== 'suggestLink' && action !== 'adminLogin') {
      body.sessionToken = S.sessionToken;
    }
    // Use text/plain to avoid CORS OPTIONS preflight (Google Apps Script does not support OPTIONS)
    const resp = await fetch(CFG.GAS_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body)
    });
    const json = await resp.json();
    if (!json || !json.ok) {
      const msg = (json && json.error) || 'Server request failed.';
      if (/expired|invalid.*token|sign in again/i.test(msg)) {
        clearAdminSession(false, false);
      }
      throw new Error(msg);
    }
    return json.data;
  }

  /* ------------------------------------------------------------------------ */
  /* Data Loading (Stale-While-Revalidate + Admin Upgrade)                    */
  /* ------------------------------------------------------------------------ */

  function applyPayload(data) {
    S.clips = data.clips || [];
    S.tagList = data.tags || [];
    S.suggestions = data.suggestions || [];
    S.isAdmin = !!data.isAdmin;
    S.adminEmail = data.adminEmail || '';
    S.aiEnabled = !!data.aiEnabled;
    S.thumbMirrorEnabled = !!data.thumbMirrorEnabled;
    S.adminFormUrl = S.isAdmin ? Core.safeUrl(data.adminFormUrl) : '';
    S.maxTags = data.maxTags || 3;

    $('demoBanner').hidden = !S.demoMode;
    $('adminPanel').hidden = !S.isAdmin;
    $('btnAdminAuth').textContent = S.isAdmin ? 'Admin \u2713' : 'Admin';
    $('adminEmailLabel').textContent = S.adminEmail ? '(' + S.adminEmail + ')' : '';
    $('btnEditAiSuggest').hidden = !S.aiEnabled;
    $('btnFetchAi').hidden = !S.aiEnabled;
    const formLinkEl = $('btnAdminFormLink');
    if (S.isAdmin && S.adminFormUrl) {
      formLinkEl.href = S.adminFormUrl;
      formLinkEl.hidden = false;
    } else {
      formLinkEl.href = '#';
      formLinkEl.hidden = true;
    }

    const sugCount = S.suggestions.length;
    $('suggestionCountBadge').hidden = sugCount === 0;
    $('suggestionCountBadge').textContent = String(sugCount);
    $('sugTabCount').textContent = sugCount ? '(' + sugCount + ')' : '';

    $('subline').textContent = (S.isAdmin ? 'Admin Mode \u00b7 ' : '') +
      (S.demoMode ? 'Preview Mode \u00b7 ' : '') +
      'Updated ' + (data.generatedAt || '') + ' (Bangkok)';

    renderAll();
  }

  async function loadLibrary(forceFresh, btn) {
    setBusy(btn, true, 'Loading\u2026');
    try {
      // Instant paint from localStorage cache for public view
      if (!forceFresh && !S.sessionToken && !S.demoMode) {
        try {
          const cached = localStorage.getItem(CACHE_KEY);
          if (cached) applyPayload(JSON.parse(cached));
        } catch (e) { /* ignore */ }
      }

      if (S.sessionToken && !S.demoMode) {
        try {
          const adminData = await apiPost('adminData', {});
          applyPayload(adminData);
          return;
        } catch (err) {
          toast('Admin session ended: ' + err.message, 'error');
          clearAdminSession(false, false);
        }
      }

      const data = await apiGet('publicData', forceFresh ? '&nocache=1' : '');
      applyPayload(data);
      if (!S.demoMode) {
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch (e) { /* ignore */ }
      }
    } catch (err) {
      toast(err.message, 'error');
      if (!S.clips.length) {
        $('resultsContainer').innerHTML = '<div class="empty-state">Could not load library: ' + Core.escHtml(err.message) + '</div>';
      }
    } finally {
      setBusy(btn, false);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* URL Synchronization                                                      */
  /* ------------------------------------------------------------------------ */

  function syncUrl() {
    const qs = Core.serializeStateToQuery({
      q: S.q,
      tags: S.tags,
      tagMode: S.tagMode,
      platform: S.platform,
      mode: S.mode,
      preset: S.preset,
      from: S.from,
      to: S.to,
      sort: S.sort,
      view: S.view,
      collectionIds: S.collectionIds
    });
    const newUrl = window.location.pathname + qs;
    if (window.location.pathname + window.location.search !== newUrl) {
      try {
        window.history.replaceState(null, '', newUrl);
      } catch (e) { /* file:// fallback */ }
    }
  }

  function hydrateControlsFromState() {
    $('qInput').value = S.q;
    $('platformSelect').value = S.platform;
    $('modeSelect').value = S.mode;
    $('sortSelect').value = S.sort;
    $('dateFrom').value = S.from;
    $('dateTo').value = S.to;
    $('moreFiltersDrawer').hidden = !S.filtersOpen;
    $('btnToggleFilters').setAttribute('aria-expanded', String(S.filtersOpen));
    updateSegButtons('datePresets', 'data-preset', S.preset);
    updateSegButtons('tagModeSeg', 'data-tagmode', S.tagMode);
    updateSegButtons('viewToggle', 'data-view', S.view);
  }

  function updateSegButtons(containerId, attr, activeValue) {
    const btns = $(containerId).querySelectorAll('button');
    for (let i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute(attr) === activeValue);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Rendering                                                                */
  /* ------------------------------------------------------------------------ */

  function getFilteredClips() {
    return Core.filterClips(S.clips, {
      q: S.q,
      tags: S.tags,
      tagMode: S.tagMode,
      platform: S.platform,
      mode: S.mode,
      preset: S.preset,
      from: S.from,
      to: S.to,
      sort: S.sort,
      showHidden: S.isAdmin && S.showHidden,
      collectionIds: S.collectionIds
    });
  }

  function renderCollectionBanner() {
    const active = S.collectionIds.length > 0;
    $('collectionBanner').hidden = !active;
    if (active) {
      $('collectionBannerText').textContent = 'Viewing Curated Collection (' + S.collectionIds.length + ' clip' + (S.collectionIds.length === 1 ? '' : 's') + ' selected)';
    }
  }

  function renderTagChips() {
    const allItems = Core.computeTagCounts(S.clips, S.tagList, S.isAdmin && S.showHidden);
    const el = $('tagChips');
    const toggleBtn = $('btnToggleZeroTags');

    if (!allItems.length) {
      el.innerHTML = '<span class="muted small-text">No tags available.</span>';
      toggleBtn.hidden = true;
      return;
    }

    const q = S.tagFilterQuery.trim().toLowerCase();
    const lowerSelected = S.tags.map(function (t) { return t.toLowerCase(); });
    const zeroCount = allItems.filter(function (i) { return i.count === 0; }).length;

    toggleBtn.hidden = zeroCount === 0;
    if (zeroCount > 0) {
      toggleBtn.textContent = S.showZeroTags
        ? 'Hide unused (' + zeroCount + ')'
        : 'Show all ' + allItems.length + ' tags';
    }

    const visible = allItems.filter(function (item) {
      const isSelected = lowerSelected.indexOf(item.name.toLowerCase()) !== -1;
      if (q) return item.name.toLowerCase().indexOf(q) !== -1;
      if (isSelected) return true;
      return S.showZeroTags || item.count > 0;
    });

    if (!visible.length) {
      el.innerHTML = '<span class="muted small-text">No tags match "' + Core.escHtml(S.tagFilterQuery) + '".</span>';
      return;
    }

    el.innerHTML = visible.map(function (item) {
      const on = lowerSelected.indexOf(item.name.toLowerCase()) !== -1;
      const cls = 'chip' + (on ? ' on' : '') + (item.count === 0 && !on ? ' zero' : '');
      return '<button type="button" class="' + cls + '" data-tag="' + Core.escHtml(item.name) + '">' +
        Core.escHtml(item.name) + '<span class="n">' + item.count + '</span></button>';
    }).join('');
  }

  function renderActiveFiltersStrip() {
    const pills = [];
    let drawerCount = 0;

    if (S.preset && S.preset !== 'all') {
      drawerCount++;
      const label = S.preset === 'custom'
        ? ('Date: ' + (S.from || '…') + ' → ' + (S.to || '…'))
        : ('Date: ' + S.preset);
      pills.push('<button type="button" class="active-pill" data-clear="date">' + Core.escHtml(label) + ' &times;</button>');
    }
    if (S.mode !== 'All') {
      drawerCount++;
      pills.push('<button type="button" class="active-pill" data-clear="mode">Mode: ' + Core.escHtml(S.mode) + ' &times;</button>');
    }
    if (S.platform !== 'All') {
      pills.push('<button type="button" class="active-pill" data-clear="platform">' + Core.escHtml(S.platform) + ' &times;</button>');
    }
    S.tags.forEach(function (t) {
      pills.push('<button type="button" class="active-pill" data-tag="' + Core.escHtml(t) + '">#' + Core.escHtml(t) + ' &times;</button>');
    });

    const badge = $('activeFilterBadge');
    badge.hidden = drawerCount === 0;
    badge.textContent = String(drawerCount);

    const strip = $('activeFiltersStrip');
    strip.hidden = pills.length === 0;
    strip.innerHTML = pills.length
      ? '<span class="small-text muted">Active:</span>' + pills.join('')
      : '';
  }

  function renderChipPicker(containerId, selectedArr, dataAttr, queryStr, createTarget) {
    const el = $(containerId);
    if (!el) return;
    const rawQ = String(queryStr || '').replace(/\s+/g, ' ').trim();
    const q = rawQ.toLowerCase();
    const lowerSel = selectedArr.map(function (t) { return t.toLowerCase(); });
    const filtered = S.tagList.filter(function (t) {
      if (!q) return true;
      return t.toLowerCase().indexOf(q) !== -1 || lowerSel.indexOf(t.toLowerCase()) !== -1;
    });

    const parts = filtered.map(function (t) {
      const on = lowerSel.indexOf(t.toLowerCase()) !== -1;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" ' + dataAttr + '="' + Core.escHtml(t) + '">' + Core.escHtml(t) + '</button>';
    });

    // Inline "+ Create & select" action for Admin when typed tag does not exist yet
    if (createTarget && S.isAdmin && rawQ && rawQ.length <= 60 && !/[,\n\r]/.test(rawQ)) {
      const exactExists = S.tagList.some(function (t) { return t.toLowerCase() === q; });
      if (!exactExists) {
        parts.push('<button type="button" class="chip create-chip" data-createtag="' + Core.escHtml(createTarget) + '" data-tagname="' + Core.escHtml(rawQ) + '">+ Create &amp; select &ldquo;' + Core.escHtml(rawQ) + '&rdquo;</button>');
      }
    }

    if (!parts.length) {
      el.innerHTML = '<span class="muted small-text">' + (S.tagList.length ? 'No matching tags.' : 'No tags in Tag List.') + '</span>';
      return;
    }
    el.innerHTML = parts.join('');
  }

  function thumbHtml(clip) {
    const u = Core.safeUrl(clip.thumbnail);
    const init = Core.escHtml((clip.platform || '?').slice(0, 2).toUpperCase());
    if (!u) return '<span>' + init + '</span>';
    return '<img loading="lazy" referrerpolicy="no-referrer" data-fallback="' + init + '" src="' + Core.escHtml(u) + '" alt="">';
  }

  function tagsRowHtml(clip) {
    const lowerSelected = S.tags.map(function (t) { return t.toLowerCase(); });
    return (clip.tags || []).map(function (t) {
      const on = lowerSelected.indexOf(t.toLowerCase()) !== -1;
      return '<span class="tag' + (on ? ' on' : '') + '" data-tag="' + Core.escHtml(t) + '">' + Core.escHtml(t) + '</span>';
    }).join('');
  }

  function actionLinksHtml(clip) {
    const orig = Core.safeUrl(clip.originalLink);
    const drive = S.isAdmin ? Core.safeUrl(clip.driveLink) : '';
    const out = [];
    if (orig) {
      out.push('<a class="btn small primary" href="' + Core.escHtml(orig) + '" target="_blank" rel="noopener noreferrer">Watch Clip</a>');
    }
    if (drive) {
      out.push('<a class="btn small" href="' + Core.escHtml(drive) + '" target="_blank" rel="noopener noreferrer">Drive Backup</a>');
    }
    return out.join('');
  }

  function adminControlsHtml(clip) {
    if (!S.isAdmin) return '';
    return '<div class="admin-actions">' +
      '<button type="button" class="btn small" data-act="edit" data-id="' + Core.escHtml(clip.id) + '">Edit</button>' +
      '<button type="button" class="btn small" data-act="hide" data-id="' + Core.escHtml(clip.id) + '">' + (clip.hidden ? 'Unhide' : 'Hide') + '</button>' +
      '</div>';
  }

  function compactCardHtml(clip) {
    const isSel = S.selectedIds.has(clip.id);
    const platCls = Core.escHtml(clip.platform || '');
    return '<article class="compact-card' + (isSel ? ' selected' : '') + (clip.hidden ? ' is-hidden' : '') + '">' +
      '<div class="compact-thumb-col">' +
        '<input type="checkbox" class="inline-check" aria-label="Select clip" data-select="' + Core.escHtml(clip.id) + '"' + (isSel ? ' checked' : '') + '>' +
        '<div class="thumb compact-thumb">' +
          thumbHtml(clip) +
          (clip.duration ? '<span class="badge dur">' + Core.escHtml(clip.duration) + '</span>' : '') +
        '</div>' +
      '</div>' +
      '<div class="compact-body">' +
        '<div class="compact-head">' +
          (clip.platform ? '<span class="plat-dot ' + platCls + '">' + platCls + '</span>' : '') +
          '<span class="card-meta">' + Core.escHtml(clip.creator || 'Unknown') + (clip.dateIssued ? ' &middot; ' + Core.escHtml(clip.dateIssued) : '') + '</span>' +
        '</div>' +
        '<h3 class="card-title">' + Core.escHtml(clip.title) + (clip.hidden ? ' <span class="muted small-text">(hidden)</span>' : '') + '</h3>' +
        (clip.notes ? '<p class="card-notes">' + Core.escHtml(clip.notes) + '</p>' : '') +
        '<div class="tagrow">' + tagsRowHtml(clip) + '</div>' +
        '<div class="card-actions">' + actionLinksHtml(clip) + '</div>' +
        adminControlsHtml(clip) +
      '</div>' +
    '</article>';
  }

  function cardHtml(clip) {
    const isSel = S.selectedIds.has(clip.id);
    const modeCls = clip.mode === 'Archived' ? 'arch' : 'link';
    const platCls = Core.escHtml(clip.platform || '');
    return '<article class="card' + (isSel ? ' selected' : '') + (clip.hidden ? ' is-hidden' : '') + '">' +
      '<div class="thumb">' +
        '<input type="checkbox" class="select-check" aria-label="Select clip" data-select="' + Core.escHtml(clip.id) + '"' + (isSel ? ' checked' : '') + '>' +
        thumbHtml(clip) +
        (clip.platform ? '<span class="badge plat ' + platCls + '">' + platCls + '</span>' : '') +
        (clip.mode ? '<span class="badge mode ' + modeCls + '">' + Core.escHtml(clip.mode) + '</span>' : '') +
        (clip.duration ? '<span class="badge dur">' + Core.escHtml(clip.duration) + '</span>' : '') +
      '</div>' +
      '<div class="card-body">' +
        '<h3 class="card-title">' + Core.escHtml(clip.title) + (clip.hidden ? ' <span class="muted small-text">(hidden)</span>' : '') + '</h3>' +
        '<div class="card-meta">' + Core.escHtml(clip.creator || 'Unknown') + (clip.dateIssued ? ' &middot; ' + Core.escHtml(clip.dateIssued) : '') + '</div>' +
        '<div class="tagrow">' + tagsRowHtml(clip) + '</div>' +
        (clip.notes ? '<p class="card-notes">' + Core.escHtml(clip.notes) + '</p>' : '') +
        '<div class="card-actions">' + actionLinksHtml(clip) + '</div>' +
        adminControlsHtml(clip) +
      '</div>' +
    '</article>';
  }

  function tableHtml(rows) {
    const head = '<tr><th style="width:32px"></th><th>Clip</th><th>Title &amp; Notes</th><th>Creator</th><th>Platform</th><th>Tags</th><th>Date</th><th>Actions</th>' +
      (S.isAdmin ? '<th>Admin</th>' : '') + '</tr>';
    const body = rows.map(function (clip) {
      const isSel = S.selectedIds.has(clip.id);
      return '<tr class="' + (isSel ? 'selected ' : '') + (clip.hidden ? 'is-hidden' : '') + '">' +
        '<td><input type="checkbox" data-select="' + Core.escHtml(clip.id) + '"' + (isSel ? ' checked' : '') + '></td>' +
        '<td><div class="thumb mini-thumb">' + thumbHtml(clip) + '</div></td>' +
        '<td><strong>' + Core.escHtml(clip.title) + '</strong>' + (clip.notes ? '<div class="muted small-text">' + Core.escHtml(clip.notes) + '</div>' : '') + '</td>' +
        '<td>' + Core.escHtml(clip.creator) + '</td>' +
        '<td>' + Core.escHtml(clip.platform) + '<div class="muted small-text">' + Core.escHtml(clip.mode) + (clip.duration ? ' &middot; ' + Core.escHtml(clip.duration) : '') + '</div></td>' +
        '<td><div class="tagrow">' + tagsRowHtml(clip) + '</div></td>' +
        '<td class="small-text">' + Core.escHtml(clip.dateIssued) + '</td>' +
        '<td><div class="row">' + actionLinksHtml(clip) + '</div></td>' +
        (S.isAdmin ? '<td>' + adminControlsHtml(clip).replace('admin-actions', 'row') + '</td>' : '') +
      '</tr>';
    }).join('');
    return '<div class="tablewrap"><table><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
  }

  function renderResults() {
    syncUrl();
    renderCollectionBanner();
    renderActiveFiltersStrip();

    const filtered = getFilteredClips();
    const totalVisiblePool = S.clips.filter(function (c) { return !c.hidden || (S.isAdmin && S.showHidden); }).length;

    $('resultCount').textContent = filtered.length + (filtered.length === 1 ? ' clip' : ' clips');
    $('resultSubCount').textContent = filtered.length !== totalVisiblePool ? (' of ' + totalVisiblePool + ' total') : '';

    if (!filtered.length) {
      $('resultsContainer').innerHTML = '<div class="empty-state">No clips match your current filters.</div>';
      $('loadMoreWrap').hidden = true;
      return;
    }

    const slice = filtered.slice(0, S.visibleCount);
    if (S.view === 'table') {
      $('resultsContainer').innerHTML = tableHtml(slice);
    } else if (S.view === 'compact') {
      $('resultsContainer').innerHTML = '<div class="compact-list">' + slice.map(compactCardHtml).join('') + '</div>';
    } else if (S.view === 'small') {
      $('resultsContainer').innerHTML = '<div class="grid size-sm">' + slice.map(cardHtml).join('') + '</div>';
    } else {
      $('resultsContainer').innerHTML = '<div class="grid">' + slice.map(cardHtml).join('') + '</div>';
    }

    const remaining = filtered.length - slice.length;
    $('loadMoreWrap').hidden = remaining <= 0;
    if (remaining > 0) {
      $('btnLoadMore').textContent = 'Show more (' + remaining + ' remaining)';
    }
  }

  function renderSelectionBar() {
    const count = S.selectedIds.size;
    $('selectionBar').classList.toggle('show', count > 0);
    $('selectionCount').textContent = count + ' clip' + (count === 1 ? '' : 's') + ' selected';
  }

  function renderAdminViews() {
    if (!S.isAdmin) return;
    renderChipPicker('bmTagPicker', S.bmTags, 'data-bmtag', S.bmTagQuery, 'bm');

    // Tag Manager with counts, search, Rename & Delete
    const countItems = Core.computeTagCounts(S.clips, S.tagList, true);
    const countMap = {};
    countItems.forEach(function (i) { countMap[i.name.toLowerCase()] = i.count; });

    const tq = S.tagManagerQuery.trim().toLowerCase();
    const visibleTags = S.tagList.filter(function (t) {
      return !tq || t.toLowerCase().indexOf(tq) !== -1;
    });

    $('tagManagerList').innerHTML = visibleTags.length
      ? visibleTags.map(function (t) {
          const cnt = countMap[t.toLowerCase()] || 0;
          return '<div class="tag-manager-item" data-tagrow="' + Core.escHtml(t) + '">' +
            '<span class="name">' + Core.escHtml(t) + '</span>' +
            '<span class="cnt">' + cnt + '</span>' +
            '<button type="button" class="btn small" data-act="rename-tag" data-name="' + Core.escHtml(t) + '">Rename</button>' +
            '<button type="button" class="btn small danger-outline" data-act="delete-tag" data-name="' + Core.escHtml(t) + '" data-cnt="' + cnt + '">Delete</button>' +
          '</div>';
        }).join('')
      : '<div class="small-text muted" style="padding:10px">No matching tags.</div>';

    // Suggestions Inbox
    const sugEl = $('suggestionsList');
    if (!S.suggestions.length) {
      sugEl.innerHTML = '<p class="muted small-text">No pending visitor suggestions.</p>';
      return;
    }
    sugEl.innerHTML = S.suggestions.map(function (s) {
      const safe = Core.safeUrl(s.url);
      return '<div class="suggestion-card">' +
        '<div class="row between">' +
          '<strong>' + Core.escHtml(s.platform) + '</strong>' +
          '<span class="muted small-text">' + Core.escHtml(s.timestamp) + '</span>' +
        '</div>' +
        '<div style="margin:4px 0; word-break:break-all">' +
          (safe ? '<a href="' + Core.escHtml(safe) + '" target="_blank" rel="noopener noreferrer">' + Core.escHtml(safe) + '</a>' : Core.escHtml(s.url)) +
        '</div>' +
        (s.note ? '<div class="small-text" style="margin-bottom:6px">' + Core.escHtml(s.note) + '</div>' : '') +
        (s.suggestedTags.length ? '<div class="small-text muted" style="margin-bottom:8px">Suggested tags: ' + Core.escHtml(s.suggestedTags.join(', ')) + '</div>' : '') +
        '<div class="row">' +
          '<button type="button" class="btn small primary" data-act="sug-load" data-sugrow="' + s.row + '">Review &amp; Add Bookmark</button>' +
          '<button type="button" class="btn small" data-act="sug-archive" data-sugrow="' + s.row + '">Queue Archive</button>' +
          '<button type="button" class="btn small danger-outline" data-act="sug-dismiss" data-sugrow="' + s.row + '">Dismiss</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  function renderAll() {
    renderTagChips();
    renderResults();
    renderSelectionBar();
    renderAdminViews();
  }

  /* ------------------------------------------------------------------------ */
  /* Print / Export PDF (Thai Sarabun Ready)                                  */
  /* ------------------------------------------------------------------------ */

  function exportPdf(selectedOnly) {
    const clips = selectedOnly
      ? S.clips.filter(function (c) { return S.selectedIds.has(c.id); })
      : getFilteredClips();

    if (!clips.length) {
      toast('No clips to export.', 'error');
      return;
    }

    $('printHeading').textContent = CFG.APP_TITLE + (selectedOnly ? ' — Curated Selection' : '');
    $('printMeta').textContent = clips.length + ' clip(s) · Exported ' + new Date().toLocaleString('th-TH');
    $('printBody').innerHTML = clips.map(function (c, i) {
      const orig = Core.safeUrl(c.originalLink);
      return '<tr>' +
        '<td>' + (i + 1) + '</td>' +
        '<td><strong>' + Core.escHtml(c.title) + '</strong>' + (c.notes ? '<br><span style="color:#475569">' + Core.escHtml(c.notes) + '</span>' : '') + '</td>' +
        '<td>' + Core.escHtml(c.creator) + '</td>' +
        '<td>' + Core.escHtml(c.platform) + '</td>' +
        '<td>' + Core.escHtml((c.tags || []).join(', ')) + '</td>' +
        '<td>' + Core.escHtml(c.dateIssued) + '</td>' +
        '<td>' + (orig ? '<a href="' + Core.escHtml(orig) + '">' + Core.escHtml(orig) + '</a>' : '') + '</td>' +
      '</tr>';
    }).join('');

    window.print();
  }

  /* ------------------------------------------------------------------------ */
  /* Admin Sign-In (Passphrase -> 6-Hour Server Session Token)                */
  /* ------------------------------------------------------------------------ */

  function openAuthModal() {
    $('adminPasscodeInput').value = '';
    $('authHelpText').textContent = !CFG.GAS_API_URL
      ? 'Set GAS_API_URL in docs/config.js first (see README.md).'
      : 'Your passphrase is verified on Google Apps Script and never saved in the browser.';
    $('authModal').classList.add('show');
    setTimeout(function () { $('adminPasscodeInput').focus(); }, 40);
  }

  async function handleAdminLoginSubmit(e) {
    e.preventDefault();
    const passcode = $('adminPasscodeInput').value.trim();
    if (!passcode) {
      toast('Please enter your Admin passphrase.', 'error');
      return;
    }
    const btn = $('btnAuthSubmit');
    setBusy(btn, true, 'Signing in\u2026');
    try {
      const res = await apiPost('adminLogin', { passcode: passcode });
      S.sessionToken = res.sessionToken;
      sessionStorage.setItem(SESSION_KEY, S.sessionToken);
      $('adminPasscodeInput').value = '';
      $('authModal').classList.remove('show');
      await loadLibrary(true, null);
      if (S.isAdmin) toast('Signed in as Admin (6-hour session).', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(btn, false);
    }
  }

  function clearAdminSession(reloadPublic, revokeRemote) {
    const oldToken = S.sessionToken;
    S.sessionToken = '';
    S.isAdmin = false;
    S.adminEmail = '';
    S.adminFormUrl = '';
    S.showHidden = false;
    sessionStorage.removeItem(SESSION_KEY);
    if (revokeRemote && oldToken && CFG.GAS_API_URL) {
      apiPost('adminLogout', { sessionToken: oldToken }).catch(function () {});
    }
    if (reloadPublic) loadLibrary(false, null);
  }

  /* ------------------------------------------------------------------------ */
  /* Clipboard Helper                                                         */
  /* ------------------------------------------------------------------------ */

  async function copyUrlToClipboard(url, okMessage) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const tmp = document.createElement('input');
        tmp.value = url;
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand('copy');
        document.body.removeChild(tmp);
      }
      toast(okMessage, 'ok');
    } catch (e) {
      toast('Copy failed: ' + url, 'error');
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Modals & Admin Actions                                                   */
  /* ------------------------------------------------------------------------ */

  function findClipById(id) {
    for (let i = 0; i < S.clips.length; i++) {
      if (S.clips[i].id === id) return S.clips[i];
    }
    return null;
  }

  function openEditModal(clipId) {
    const clip = findClipById(clipId);
    if (!clip) return;
    S.editTarget = clip;
    S.editTags = (clip.tags || []).slice();
    S.editTagQuery = '';
    $('editTagSearch').value = '';
    $('editClipTitle').value = clip.title || '';
    $('editClipCreator').value = clip.creator || '';
    $('editClipMode').value = clip.mode || 'Link Only';
    $('editClipNotes').value = clip.notes || '';
    renderChipPicker('editTagPicker', S.editTags, 'data-edittag', '', 'edit');
    $('editModal').classList.add('show');
  }

  function clearBookmarkForm() {
    $('bmUrl').value = '';
    $('bmTitle').value = '';
    $('bmCreator').value = '';
    $('bmDuration').value = '';
    $('bmThumb').value = '';
    $('bmNotes').value = '';
    $('bmMode').value = 'Link Only';
    $('bmQueueArchive').checked = false;
    S.bmTags = [];
    S.bmTagQuery = '';
    $('bmTagSearch').value = '';
    S.bmSuggestionRow = null;
    S.bmSuggestionUrl = '';
    renderChipPicker('bmTagPicker', S.bmTags, 'data-bmtag', '', 'bm');
  }

  function toggleTagInList(arr, tag, maxCount) {
    const idx = arr.findIndex(function (t) { return t.toLowerCase() === tag.toLowerCase(); });
    if (idx !== -1) {
      arr.splice(idx, 1);
      return true;
    }
    if (arr.length >= maxCount) {
      toast('At most ' + maxCount + ' tags per clip.', 'error');
      return false;
    }
    arr.push(tag);
    return true;
  }

  function startInlineTagRename(oldName) {
    const rows = $('tagManagerList').querySelectorAll('.tag-manager-item');
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-tagrow') === oldName) {
        const row = rows[i];
        row.innerHTML = '<input type="text" class="grow" maxlength="60" value="' + Core.escHtml(oldName) + '">' +
          '<button type="button" class="btn small primary" data-ren="save">Save</button>' +
          '<button type="button" class="btn small" data-ren="cancel">Cancel</button>';
        const input = row.querySelector('input');
        input.focus();
        input.select();
        row.querySelector('[data-ren=cancel]').addEventListener('click', renderAdminViews);
        row.querySelector('[data-ren=save]').addEventListener('click', async function () {
          const newName = input.value.trim();
          if (!newName || newName === oldName) { renderAdminViews(); return; }
          setBusy(this, true, 'Saving\u2026');
          try {
            const res = await apiPost('renameTag', { oldName: oldName, newName: newName });
            toast('Renamed tag. Updated ' + res.updatedRows + ' clip(s).', 'ok');
            await loadLibrary(true, null);
          } catch (err) {
            toast(err.message, 'error');
            setBusy(this, false);
          }
        });
        return;
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Event Binding                                                            */
  /* ------------------------------------------------------------------------ */

  function bindEvents() {
    let searchTimer = null;
    $('qInput').addEventListener('input', function () {
      const val = this.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        S.q = val;
        S.visibleCount = CFG.PAGE_SIZE;
        renderResults();
      }, 140);
    });

    $('platformSelect').addEventListener('change', function () { S.platform = this.value; S.visibleCount = CFG.PAGE_SIZE; renderResults(); });
    $('modeSelect').addEventListener('change', function () { S.mode = this.value; S.visibleCount = CFG.PAGE_SIZE; renderResults(); });
    $('sortSelect').addEventListener('change', function () { S.sort = this.value; renderResults(); });

    $('btnToggleFilters').addEventListener('click', function () {
      S.filtersOpen = !S.filtersOpen;
      $('moreFiltersDrawer').hidden = !S.filtersOpen;
      this.setAttribute('aria-expanded', String(S.filtersOpen));
    });

    $('tagFilterInput').addEventListener('input', function () {
      S.tagFilterQuery = this.value;
      renderTagChips();
    });
    $('btnToggleZeroTags').addEventListener('click', function () {
      S.showZeroTags = !S.showZeroTags;
      renderTagChips();
    });
    $('bmTagSearch').addEventListener('input', function () {
      S.bmTagQuery = this.value;
      renderChipPicker('bmTagPicker', S.bmTags, 'data-bmtag', S.bmTagQuery, 'bm');
    });
    $('bmTagSearch').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        const btn = $('bmTagPicker').querySelector('[data-createtag="bm"]');
        if (btn) { e.preventDefault(); btn.click(); }
      }
    });
    $('editTagSearch').addEventListener('input', function () {
      S.editTagQuery = this.value;
      renderChipPicker('editTagPicker', S.editTags, 'data-edittag', S.editTagQuery, 'edit');
    });
    $('editTagSearch').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        const btn = $('editTagPicker').querySelector('[data-createtag="edit"]');
        if (btn) { e.preventDefault(); btn.click(); }
      }
    });
    $('sugTagSearch').addEventListener('input', function () {
      S.sugTagQuery = this.value;
      renderChipPicker('sugTagPicker', S.sugTags, 'data-sugtag', S.sugTagQuery);
    });
    $('tagManagerSearch').addEventListener('input', function () {
      S.tagManagerQuery = this.value;
      renderAdminViews();
    });

    $('datePresets').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-preset]');
      if (!b) return;
      S.preset = b.getAttribute('data-preset');
      S.from = '';
      S.to = '';
      $('dateFrom').value = '';
      $('dateTo').value = '';
      S.visibleCount = CFG.PAGE_SIZE;
      updateSegButtons('datePresets', 'data-preset', S.preset);
      renderResults();
    });

    function onCustomDate() {
      S.from = $('dateFrom').value;
      S.to = $('dateTo').value;
      S.preset = (S.from || S.to) ? 'custom' : 'all';
      S.visibleCount = CFG.PAGE_SIZE;
      updateSegButtons('datePresets', 'data-preset', S.preset);
      renderResults();
    }
    $('dateFrom').addEventListener('change', onCustomDate);
    $('dateTo').addEventListener('change', onCustomDate);

    $('tagModeSeg').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-tagmode]');
      if (!b) return;
      S.tagMode = b.getAttribute('data-tagmode');
      updateSegButtons('tagModeSeg', 'data-tagmode', S.tagMode);
      renderResults();
    });

    $('viewToggle').addEventListener('click', function (e) {
      const b = e.target.closest('button[data-view]');
      if (!b) return;
      S.view = b.getAttribute('data-view');
      try { localStorage.setItem(VIEW_KEY, S.view); } catch (err) { /* ignore */ }
      updateSegButtons('viewToggle', 'data-view', S.view);
      renderResults();
    });

    $('btnClearFilters').addEventListener('click', function () {
      S.q = ''; S.tags = []; S.tagMode = 'any'; S.platform = 'All'; S.mode = 'All';
      S.preset = 'all'; S.from = ''; S.to = ''; S.sort = 'newest'; S.collectionIds = [];
      S.tagFilterQuery = ''; $('tagFilterInput').value = '';
      S.visibleCount = CFG.PAGE_SIZE;
      hydrateControlsFromState();
      renderAll();
    });

    $('btnExitCollection').addEventListener('click', function () {
      S.collectionIds = [];
      S.visibleCount = CFG.PAGE_SIZE;
      renderAll();
    });

    $('btnLoadMore').addEventListener('click', function () {
      S.visibleCount += CFG.PAGE_SIZE;
      renderResults();
    });

    // Header Actions
    $('btnRefresh').addEventListener('click', function () { loadLibrary(true, this); });
    $('btnExportPdf').addEventListener('click', function () { exportPdf(S.selectedIds.size > 0); });
    $('btnShareView').addEventListener('click', function () {
      syncUrl();
      copyUrlToClipboard(window.location.href, 'Copied shareable search link!');
    });
    $('btnAdminAuth').addEventListener('click', function () {
      if (S.isAdmin) {
        $('adminPanel').open = !$('adminPanel').open;
        $('adminPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        openAuthModal();
      }
    });
    $('adminLoginForm').addEventListener('submit', handleAdminLoginSubmit);
    $('btnAuthClose').addEventListener('click', function () { $('authModal').classList.remove('show'); });
    $('btnAdminSignOut').addEventListener('click', function () {
      clearAdminSession(true, true);
      toast('Signed out of Admin mode.', 'ok');
    });

    // Floating Selection Bar
    $('btnCopyCollection').addEventListener('click', function () {
      const ids = Array.from(S.selectedIds);
      const url = window.location.origin + window.location.pathname + '?clips=' + encodeURIComponent(ids.join(','));
      copyUrlToClipboard(url, 'Copied curated collection link (' + ids.length + ' clips)!');
    });
    $('btnPdfSelected').addEventListener('click', function () { exportPdf(true); });
    $('btnClearSelection').addEventListener('click', function () {
      S.selectedIds.clear();
      renderSelectionBar();
      renderResults();
    });

    // Public Suggest Modal
    $('btnSuggestOpen').addEventListener('click', function () {
      S.sugTags = [];
      S.sugTagQuery = '';
      $('sugTagSearch').value = '';
      $('sugUrl').value = '';
      $('sugNote').value = '';
      renderChipPicker('sugTagPicker', S.sugTags, 'data-sugtag', '');
      $('suggestModal').classList.add('show');
    });
    $('btnSugCancel').addEventListener('click', function () { $('suggestModal').classList.remove('show'); });
    $('sugTagPicker').addEventListener('click', function (e) {
      const b = e.target.closest('[data-sugtag]');
      if (!b) return;
      if (toggleTagInList(S.sugTags, b.getAttribute('data-sugtag'), S.maxTags)) {
        renderChipPicker('sugTagPicker', S.sugTags, 'data-sugtag', S.sugTagQuery);
      }
    });
    $('btnSugSubmit').addEventListener('click', async function () {
      const url = $('sugUrl').value.trim();
      if (!Core.detectPlatform(url)) {
        toast('Please enter a valid YouTube, Facebook, or TikTok link.', 'error');
        return;
      }
      setBusy(this, true, 'Sending\u2026');
      try {
        const res = await apiPost('suggestLink', {
          url: url,
          note: $('sugNote').value.trim(),
          suggestedTags: S.sugTags
        });
        $('suggestModal').classList.remove('show');
        toast(res.message || 'Suggestion submitted!', 'ok');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(this, false);
      }
    });

    // Admin Tabs
    $('adminTabs').addEventListener('click', function (e) {
      const b = e.target.closest('[data-admintab]');
      if (!b) return;
      const tab = b.getAttribute('data-admintab');
      const btns = $('adminTabs').querySelectorAll('[data-admintab]');
      for (let i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i] === b);
      ['bookmark', 'suggestions', 'tags'].forEach(function (name) {
        $('pane-' + name).classList.toggle('active', name === tab);
      });
    });

    // Admin Instant Bookmark
    $('bmTagPicker').addEventListener('click', function (e) {
      const b = e.target.closest('[data-bmtag]');
      if (!b) return;
      if (toggleTagInList(S.bmTags, b.getAttribute('data-bmtag'), S.maxTags)) {
        renderChipPicker('bmTagPicker', S.bmTags, 'data-bmtag', S.bmTagQuery, 'bm');
      }
    });
    $('btnBmClear').addEventListener('click', clearBookmarkForm);

    async function doFetchMeta(useAi, btn) {
      const url = $('bmUrl').value.trim();
      if (!Core.detectPlatform(url)) {
        toast('Enter a valid YouTube, Facebook, or TikTok URL first.', 'error');
        return;
      }
      setBusy(btn, true, useAi ? 'Fetching + AI\u2026' : 'Fetching\u2026');
      try {
        const meta = await apiPost('fetchMetadata', { url: url, useAi: useAi });
        if (meta.title) $('bmTitle').value = meta.title;
        if (meta.creator) $('bmCreator').value = meta.creator;
        if (meta.thumbnail) $('bmThumb').value = meta.thumbnail;
        if (meta.notes && !$('bmNotes').value.trim()) $('bmNotes').value = meta.notes;
        if (meta.suggestedTags && meta.suggestedTags.length) {
          S.bmTags = meta.suggestedTags.slice(0, S.maxTags);
          renderChipPicker('bmTagPicker', S.bmTags, 'data-bmtag', S.bmTagQuery, 'bm');
        }
        toast(meta.warning || ('Fetched ' + meta.platform + ' info!'), meta.warning ? '' : 'ok');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(btn, false);
      }
    }
    $('btnFetchMeta').addEventListener('click', function () { doFetchMeta(false, this); });
    $('btnFetchAi').addEventListener('click', function () { doFetchMeta(true, this); });

    $('btnBmSave').addEventListener('click', async function () {
      const url = $('bmUrl').value.trim();
      const title = $('bmTitle').value.trim();
      if (!Core.detectPlatform(url)) { toast('Enter a valid YouTube, Facebook, or TikTok link.', 'error'); return; }
      if (!title) { toast('Title is required.', 'error'); return; }
      if (!S.bmTags.length) { toast('Pick at least 1 tag.', 'error'); return; }

      setBusy(this, true, 'Saving\u2026');
      try {
        const res = await apiPost('addBookmark', {
          url: url,
          title: title,
          creator: $('bmCreator').value.trim(),
          tags: S.bmTags,
          mode: $('bmMode').value,
          duration: $('bmDuration').value.trim(),
          thumbnail: $('bmThumb').value.trim(),
          notes: $('bmNotes').value.trim(),
          queueArchive: $('bmQueueArchive').checked
        });

        // If this bookmark came from a visitor suggestion, mark that suggestion approved
        if (S.bmSuggestionRow && S.bmSuggestionUrl === url) {
          try {
            await apiPost('reviewSuggestion', {
              suggestionRow: S.bmSuggestionRow,
              originalLink: S.bmSuggestionUrl,
              decision: 'mark_approved'
            });
          } catch (e) { /* non-fatal */ }
        }

        clearBookmarkForm();
        toast('Bookmark saved' + (res.queuedFormRow ? ' & queued for archive!' : '!'), 'ok');
        await loadLibrary(true, null);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(this, false);
      }
    });

    // Admin Tag Manager & Maintenance
    $('btnAddTag').addEventListener('click', async function () {
      const name = $('newTagInput').value.trim();
      if (!name) { toast('Enter a tag name.', 'error'); return; }
      setBusy(this, true, 'Adding\u2026');
      try {
        const res = await apiPost('addTag', { name: name });
        S.tagList = res.tags;
        $('newTagInput').value = '';
        renderAll();
        toast('Tag added!', 'ok');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(this, false);
      }
    });

    $('btnSyncFormTags').addEventListener('click', async function () {
      setBusy(this, true, 'Syncing\u2026');
      try {
        const res = await apiPost('syncFormTags', {});
        if (res.message) {
          toast(res.message);
        } else {
          toast('Synced ' + res.synced + ' clip(s)' +
            (res.addedTags ? ', added ' + res.addedTags + ' new tag(s)' : '') +
            (res.waiting ? ' (' + res.waiting + ' waiting for archiver)' : '') + '.', 'ok');
        }
        if (res.synced > 0 || res.addedTags > 0) await loadLibrary(true, null);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(this, false);
      }
    });

    $('btnMirrorThumbs').addEventListener('click', async function () {
      setBusy(this, true, 'Mirroring\u2026');
      try {
        const res = await apiPost('mirrorThumbnails', { limit: 15 });
        toast('Mirrored ' + res.mirrored + ' thumbnail(s) to Drive' + (res.remaining ? ' (' + res.remaining + ' left)' : '') + '.', 'ok');
        if (res.mirrored > 0) await loadLibrary(true, null);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(this, false);
      }
    });

    $('showHiddenToggle').addEventListener('change', function () {
      S.showHidden = this.checked;
      renderAll();
    });

    // Admin Edit Modal
    $('editTagPicker').addEventListener('click', function (e) {
      const b = e.target.closest('[data-edittag]');
      if (!b) return;
      if (toggleTagInList(S.editTags, b.getAttribute('data-edittag'), S.maxTags)) {
        renderChipPicker('editTagPicker', S.editTags, 'data-edittag', S.editTagQuery, 'edit');
      }
    });
    $('btnEditCancel').addEventListener('click', function () { $('editModal').classList.remove('show'); });
    $('btnEditAiSuggest').addEventListener('click', async function () {
      if (!S.editTarget) return;
      setBusy(this, true, 'Thinking\u2026');
      try {
        const ai = await apiPost('aiSuggest', {
          title: $('editClipTitle').value.trim(),
          creator: $('editClipCreator').value.trim(),
          platform: S.editTarget.platform,
          url: S.editTarget.originalLink,
          notes: $('editClipNotes').value.trim()
        });
        if (ai.summary) $('editClipNotes').value = ai.summary;
        if (ai.tags && ai.tags.length) {
          S.editTags = ai.tags;
          renderChipPicker('editTagPicker', S.editTags, 'data-edittag', S.editTagQuery, 'edit');
        }
        toast('AI suggestion applied — review and click Save.', 'ok');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(this, false);
      }
    });

    $('btnEditSave').addEventListener('click', async function () {
      if (!S.editTarget) return;
      if (!S.editTags.length) { toast('Select at least 1 tag.', 'error'); return; }
      setBusy(this, true, 'Saving\u2026');
      try {
        const res = await apiPost('updateClip', {
          row: S.editTarget.row,
          clipId: S.editTarget.id,
          originalLink: S.editTarget.originalLink,
          title: $('editClipTitle').value.trim(),
          creator: $('editClipCreator').value.trim(),
          tags: S.editTags,
          mode: $('editClipMode').value,
          notes: $('editClipNotes').value.trim()
        });
        const idx = S.clips.findIndex(function (c) { return c.id === S.editTarget.id; });
        if (idx !== -1 && res.clip) S.clips[idx] = res.clip;
        $('editModal').classList.remove('show');
        renderAll();
        toast('Clip updated.', 'ok');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setBusy(this, false);
      }
    });

    // Global delegated clicks (tags, checkboxes, card admin actions, suggestion actions)
    document.addEventListener('change', function (e) {
      const sel = e.target.closest('input[data-select]');
      if (!sel) return;
      const id = sel.getAttribute('data-select');
      if (sel.checked) S.selectedIds.add(id);
      else S.selectedIds.delete(id);
      renderSelectionBar();
      const card = sel.closest('.card, .compact-card, tr');
      if (card) card.classList.toggle('selected', sel.checked);
    });

    document.addEventListener('click', async function (e) {
      // Inline "+ Create & select" tag inside Edit Clip or Instant Bookmark
      const createTagBtn = e.target.closest('[data-createtag]');
      if (createTagBtn) {
        const target = createTagBtn.getAttribute('data-createtag');
        const newTagName = createTagBtn.getAttribute('data-tagname');
        const arr = target === 'edit' ? S.editTags : S.bmTags;
        if (arr.length >= S.maxTags) {
          toast('At most ' + S.maxTags + ' tags per clip — deselect one first.', 'error');
          return;
        }
        setBusy(createTagBtn, true, 'Adding\u2026');
        try {
          const res = await apiPost('addTag', { name: newTagName });
          S.tagList = res.tags || S.tagList;
          const canon = S.tagList.find(function (t) { return t.toLowerCase() === newTagName.toLowerCase(); }) || newTagName;
          arr.push(canon);
          if (target === 'edit') {
            S.editTagQuery = '';
            $('editTagSearch').value = '';
            renderChipPicker('editTagPicker', S.editTags, 'data-edittag', '', 'edit');
          } else {
            S.bmTagQuery = '';
            $('bmTagSearch').value = '';
            renderChipPicker('bmTagPicker', S.bmTags, 'data-bmtag', '', 'bm');
          }
          renderTagChips();
          renderAdminViews();
          toast('Added "' + canon + '" to Tag List and selected it!', 'ok');
        } catch (err) {
          toast(err.message, 'error');
          setBusy(createTagBtn, false);
        }
        return;
      }

      // Active filter strip quick-clear
      const clearEl = e.target.closest('[data-clear]');
      if (clearEl) {
        const what = clearEl.getAttribute('data-clear');
        if (what === 'date') { S.preset = 'all'; S.from = ''; S.to = ''; }
        else if (what === 'mode') { S.mode = 'All'; }
        else if (what === 'platform') { S.platform = 'All'; }
        S.visibleCount = CFG.PAGE_SIZE;
        hydrateControlsFromState();
        renderResults();
        return;
      }

      // Tag chip click in filter bar or card
      const tagEl = e.target.closest('[data-tag]');
      if (tagEl) {
        const tag = tagEl.getAttribute('data-tag');
        const idx = S.tags.findIndex(function (t) { return t.toLowerCase() === tag.toLowerCase(); });
        if (idx === -1) S.tags.push(tag);
        else S.tags.splice(idx, 1);
        S.visibleCount = CFG.PAGE_SIZE;
        renderTagChips();
        renderResults();
        return;
      }

      const actEl = e.target.closest('[data-act]');
      if (!actEl) return;
      const act = actEl.getAttribute('data-act');

      if (act === 'edit') {
        openEditModal(actEl.getAttribute('data-id'));
      } else if (act === 'hide') {
        const clip = findClipById(actEl.getAttribute('data-id'));
        if (!clip) return;
        setBusy(actEl, true, 'Saving\u2026');
        try {
          const res = await apiPost('setHidden', {
            row: clip.row,
            clipId: clip.id,
            originalLink: clip.originalLink,
            hidden: !clip.hidden
          });
          clip.hidden = res.hidden;
          renderAll();
          toast(res.hidden ? 'Clip hidden from visitors.' : 'Clip is visible again.', 'ok');
        } catch (err) {
          toast(err.message, 'error');
          setBusy(actEl, false);
        }
      } else if (act === 'rename-tag') {
        startInlineTagRename(actEl.getAttribute('data-name'));
      } else if (act === 'delete-tag') {
        const tagName = actEl.getAttribute('data-name');
        const cnt = Number(actEl.getAttribute('data-cnt') || '0');
        const msg = cnt > 0
          ? 'Delete tag "' + tagName + '" from Tag List and remove it from ' + cnt + ' clip(s)?'
          : 'Delete unused tag "' + tagName + '" from Tag List?';
        if (!window.confirm(msg)) return;
        setBusy(actEl, true, 'Deleting\u2026');
        try {
          const res = await apiPost('deleteTag', { name: tagName });
          S.tags = S.tags.filter(function (t) { return t.toLowerCase() !== tagName.toLowerCase(); });
          toast('Deleted "' + res.removed + '" (updated ' + res.updatedRows + ' clip(s)).', 'ok');
          await loadLibrary(true, null);
        } catch (err) {
          toast(err.message, 'error');
          setBusy(actEl, false);
        }
      } else if (act === 'sug-load') {
        const rowNum = Number(actEl.getAttribute('data-sugrow'));
        const sug = S.suggestions.find(function (s) { return s.row === rowNum; });
        if (!sug) return;
        $('bmUrl').value = sug.url;
        $('bmNotes').value = sug.note || '';
        S.bmTags = (sug.suggestedTags || []).slice(0, S.maxTags);
        S.bmSuggestionRow = sug.row;
        S.bmSuggestionUrl = sug.url;
        renderChipPicker('bmTagPicker', S.bmTags, 'data-bmtag');
        // Switch to bookmark tab
        const bmBtn = $('adminTabs').querySelector('[data-admintab="bookmark"]');
        if (bmBtn) bmBtn.click();
        toast('Loaded suggestion — click Fetch Info or Fetch + AI Tag, then Save.', 'ok');
      } else if (act === 'sug-archive' || act === 'sug-dismiss') {
        const rowNum = Number(actEl.getAttribute('data-sugrow'));
        const sug = S.suggestions.find(function (s) { return s.row === rowNum; });
        if (!sug) return;
        setBusy(actEl, true, 'Working\u2026');
        try {
          await apiPost('reviewSuggestion', {
            suggestionRow: sug.row,
            originalLink: sug.url,
            decision: act === 'sug-archive' ? 'queue_archive' : 'dismiss'
          });
          toast(act === 'sug-archive' ? 'Queued for Python/yt-dlp archive.' : 'Suggestion dismissed.', 'ok');
          await loadLibrary(true, null);
        } catch (err) {
          toast(err.message, 'error');
          setBusy(actEl, false);
        }
      }
    });

    // Broken thumbnail fallback
    document.addEventListener('error', function (e) {
      const el = e.target;
      if (el && el.tagName === 'IMG' && el.getAttribute('data-fallback') !== null) {
        const parent = el.parentNode;
        const txt = el.getAttribute('data-fallback');
        const span = document.createElement('span');
        span.textContent = txt;
        parent.replaceChild(span, el);
      }
    }, true);

    // Close modals on backdrop click or Escape
    ['suggestModal', 'authModal', 'editModal'].forEach(function (id) {
      $(id).addEventListener('click', function (e) {
        if (e.target === this) this.classList.remove('show');
      });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        ['suggestModal', 'authModal', 'editModal'].forEach(function (id) {
          $(id).classList.remove('show');
        });
      }
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Bootstrap                                                                */
  /* ------------------------------------------------------------------------ */

  $('appTitle').textContent = CFG.APP_TITLE;
  document.title = CFG.APP_TITLE;
  hydrateControlsFromState();
  bindEvents();
  loadLibrary(false, null);
})();
