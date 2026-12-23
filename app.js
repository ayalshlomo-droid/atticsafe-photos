/* AtticSafe Photos — phone app */
(function () {
  'use strict';

  const CFG = Object.assign({ MAX_PHOTO_SIZE: 1600, JPEG_QUALITY: 0.8 }, window.ATTICSAFE_CONFIG || {});
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const newId = () => {
    if (window.crypto && crypto.getRandomValues) {
      const a = new Uint8Array(12); crypto.getRandomValues(a);
      return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return (Date.now().toString(16) + Math.random().toString(16).slice(2)).slice(0, 24);
  };
  const STAGE_LABEL = { before: 'Before', during: 'During', after: 'After' };
  const NEXT_STAGE = { '': 'before', before: 'during', during: 'after', after: 'before' };
  const fmtTime = (ms) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  /* ---------------- local storage ---------------- */
  const LS = {
    get(k, d) { try { const v = localStorage.getItem('as_' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('as_' + k, JSON.stringify(v)); } catch (e) { /* full */ } },
    del(k) { try { localStorage.removeItem('as_' + k); } catch (e) { /* ignore */ } },
  };
  let session = LS.get('session', null); // { pin, name, admin, canSeeAll }

  /* ---------------- IndexedDB (photos waiting for upload live here, NOT in the camera roll) ---------------- */
  const DB = {
    _db: null,
    open() {
      if (this._db) return Promise.resolve(this._db);
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('atticsafe-photos', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'id' });
        };
        req.onsuccess = () => { this._db = req.result; resolve(this._db); };
        req.onerror = () => reject(req.error);
      });
    },
    async tx(store, mode, fn) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        let result;
        const r = fn(s);
        if (r) r.onsuccess = () => { result = r.result; };
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('Storage error'));
      });
    },
    put(store, v) { return this.tx(store, 'readwrite', (s) => s.put(v)); },
    get(store, id) { return this.tx(store, 'readonly', (s) => s.get(id)); },
    all(store) { return this.tx(store, 'readonly', (s) => s.getAll()).then((r) => r || []); },
    del(store, id) { return this.tx(store, 'readwrite', (s) => s.delete(id)); },
  };

  /* ---------------- server API (Google Apps Script) ---------------- */
  function apiReady() { return CFG.API_URL && !/PASTE_YOUR/.test(CFG.API_URL); }

  async function api(action, payload, opts) {
    opts = opts || {};
    if (!apiReady()) { const e = new Error('App is not set up yet: paste the Web app URL into config.js'); e.code = 'not_configured'; throw e; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeout || 30000);
    try {
      const body = Object.assign({ action: action, pin: opts.pin || (session && session.pin) }, payload || {});
      let res;
      try {
        res = await fetch(CFG.API_URL, {
          method: 'POST',
          // text/plain avoids a CORS pre-flight, which Apps Script does not support
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(body),
          redirect: 'follow',
          signal: ctrl.signal,
        });
      } catch (err) {
        const e = new Error(err.name === 'AbortError' ? 'Timed out (weak signal?)' : 'No connection');
        e.code = 'network'; throw e;
      }
      if (!res.ok) { const e = new Error('Server error ' + res.status); e.code = 'network'; throw e; }
      let data;
      try { data = await res.json(); } catch (err) { const e = new Error('Bad reply from server'); e.code = 'network'; throw e; }
      if (!data.ok) { const e = new Error(data.message || data.error || 'Error'); e.code = data.error || 'error'; throw e; }
      return data;
    } finally { clearTimeout(timer); }
  }

  /* ---------------- navigation ---------------- */
  const SCREENS = ['login', 'jobs', 'newjob', 'job', 'pick', 'camera', 'uploads', 'gallery', 'share'];
  let stack = [];
  function render(name) {
    SCREENS.forEach((s) => { $('screen-' + s).hidden = s !== name; });
    $('menu').hidden = true;
    window.scrollTo(0, 0);
    if (name !== 'camera') stopStream();
    if (typeof drawUpBar === 'function' && ['login', 'camera'].includes(name)) $('upbar').hidden = true; else updateQueueUI();
    const hooks = { jobs: renderJobs, job: renderJobPhotos, uploads: renderUploads };
    if (hooks[name]) hooks[name]();
  }
  function current() { return stack[stack.length - 1]; }
  function go(name) { stack.push(name); history.pushState({ d: stack.length }, ''); render(name); }
  function setRoot(name) { stack = [name]; history.replaceState({ d: 1 }, ''); render(name); }
  function back() { if (stack.length > 1) history.back(); }
  window.addEventListener('popstate', () => {
    if (stack.length > 1) stack.pop();
    render(current());
  });
  document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', back));

  let toastTimer;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms || 3000);
  }

  /* ---------------- login ---------------- */
  let pinEntry = '';
  function drawPin() {
    const n = Math.max(4, pinEntry.length);
    $('pin-dots').innerHTML = Array.from({ length: n }, (_, i) => '<span class="' + (i < pinEntry.length ? 'on' : '') + '"></span>').join('');
  }
  $('keypad').addEventListener('click', (e) => {
    const k = e.target.closest('button'); if (!k) return;
    const key = k.dataset.k;
    $('login-error').textContent = '';
    if (key === 'clear') pinEntry = '';
    else if (key === 'ok') return doLogin();
    else if (pinEntry.length < 8) pinEntry += key;
    drawPin();
  });
  async function doLogin() {
    if (pinEntry.length < 4) { $('login-error').textContent = 'PIN is at least 4 digits'; return; }
    $('login-error').textContent = 'Checking…';
    try {
      const r = await api('login', {}, { pin: pinEntry, timeout: 20000 });
      session = { pin: pinEntry, name: r.name, admin: r.admin, canSeeAll: r.canSeeAll };
      LS.set('session', session);
      pinEntry = ''; drawPin();
      $('login-error').textContent = '';
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      startApp();
      if (!isStandalone() && !LS.get('installShown', false)) { LS.set('installShown', true); showInstall(); }
    } catch (e) {
      $('login-error').textContent = e.code === 'bad_pin' ? 'Wrong PIN. Try again.' : e.message;
      pinEntry = ''; drawPin();
    }
  }
  function logout() {
    const waiting = queueCounts.waiting;
    if (waiting && !confirm(waiting + ' photo(s) are still waiting to upload. They will keep uploading after you log in again. Log out?')) return;
    session = null; LS.del('session');
    setRoot('login');
  }

  /* ---------------- menu ---------------- */
  $('btn-menu').addEventListener('click', () => { $('menu').hidden = !$('menu').hidden; });
  document.addEventListener('click', (e) => {
    if (!$('menu').hidden && !e.target.closest('#menu') && !e.target.closest('#btn-menu')) $('menu').hidden = true;
  });
  $('menu-logout').addEventListener('click', logout);
  $('menu-uploads').addEventListener('click', () => go('uploads'));
  $('btn-queue').addEventListener('click', () => go('uploads'));
  $('menu-gallery').addEventListener('click', () => { go('gallery'); loadGallery(); });
  $('menu-install').addEventListener('click', showInstall);

  let deferredInstall = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; });
  function isStandalone() { return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }
  function showInstall() {
    $('menu').hidden = true;
    if (deferredInstall) { deferredInstall.prompt(); deferredInstall = null; return; }
    $('install-sheet').hidden = false;
  }
  $('install-close').addEventListener('click', () => { $('install-sheet').hidden = true; });

  /* ---------------- jobs ---------------- */
  let currentJob = null; // { id, customer, address, name, local }
  function jobsCache() { return LS.get('jobs', []); }
  // Jobs this phone opened from a link or created lately stay in a worker's (short) list for a week.
  const KEEP_MS = 7 * 86400000;
  function keptJobs() { return LS.get('kept', []).filter((k) => k && k.at > Date.now() - KEEP_MS); }
  function keepJob(id) { if (!id || String(id).indexOf('local-') === 0) return; LS.set('kept', [{ id, at: Date.now() }].concat(keptJobs().filter((k) => k.id !== id)).slice(0, 30)); }
  const shortDay = (d) => { const t = new Date(d + 'T12:00:00'); return isNaN(t) ? '' : t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }); };
  const dayLabel = (d) => (!d ? '' : d === localDay() ? 'Today' : shortDay(d));

  async function renderJobs() {
    if (!session) return;
    $('who').textContent = 'Logged in as ' + session.name;
    $('menu-gallery').hidden = !session.canSeeAll;
    drawJobList();
    refreshJobs();
  }
  // Workers know jobs by address, so the address comes first (the customer's name under it).
  const jobLine = (j, extra) => '<div class="job-text"><b>' + esc(j.address || j.customer) + (extra || '') + '</b>' +
    (j.address ? '<span>' + esc(j.customer) + '</span>' : '') + '</div><span class="chev">›</span>';
  const localDay = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const ampm = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return ((h % 12) || 12) + ':' + String(m).padStart(2, '0') + ' ' + (h < 12 ? 'AM' : 'PM'); };
  function todayList() { const t = LS.get('today', null); return t && t.date === localDay() ? t.items || [] : []; }
  function drawToday(q) {
    const items = q ? [] : todayList();
    $('today').hidden = !items.length;
    $('today-list').innerHTML = items.map((t, i) =>
      '<li class="job-item today-item" data-today="' + i + '" role="button" tabindex="0">' +
      jobLine(t, '') .replace('<div class="job-text">', '<div class="job-text"><small class="today-when">' + esc((t.kind === 'insp' ? 'Inspection' : 'Job') + (t.time ? ' · ' + ampm(t.time) : '')) + '</small>') + '</li>').join('');
  }
  async function drawJobList() {
    const q = $('job-search').value.trim().toLowerCase();
    drawToday(q);
    const local = (await DB.all('jobs')).map((j) => Object.assign({ local: true }, j));
    const mode = LS.get('jobsMode', '');
    const cached = jobsCache();
    const jobs = local.concat(cached.map((j, i) => Object.assign({ idx: i }, j))).filter((j) => !q || String(j.name || '').toLowerCase().includes(q) || String(j.address || '').toLowerCase().includes(q));
    $('job-list').innerHTML = jobs.map((j) =>
      '<li class="job-item" ' + (j.id ? 'data-id="' + esc(j.id) + '"' : 'data-new="' + j.idx + '"') + ' role="button" tabindex="0">' +
      jobLine(j, j.local ? '<em class="badge-local">Not synced yet</em>' : '').replace('<div class="job-text">', '<div class="job-text">' + (j.day ? '<small class="today-when">Job · ' + esc(dayLabel(j.day)) + '</small>' : '')) + '</li>').join('') ||
      '<li class="muted">' + (q ? 'No matching jobs.' : mode ? 'No booked jobs in the last ' + (LS.get('jobsDays', 7)) + ' days.' : 'No jobs yet. Tap “+ New job”.') + '</li>';
    $('all-title').textContent = mode ? 'Jobs from the last ' + LS.get('jobsDays', 7) + ' days' : 'All jobs';
    $('all-title').hidden = (!mode && !todayList().length) || !!q;
  }
  async function refreshJobs() {
    $('jobs-status').textContent = jobsCache().length ? '' : 'Loading jobs…';
    try {
      const r = await api('jobs', { keep: keptJobs().map((k) => k.id) });
      LS.set('jobs', r.jobs.map((j) => ({ id: j.id || '', name: j.name, customer: j.customer, address: j.address, url: j.url, day: j.day || '', create: !!j.create })));
      LS.set('jobsMode', r.limited || ''); LS.set('jobsDays', r.days || 7);
      // "Today" comes from the CRM calendar; keep it with the phone's own date.
      LS.set('today', { date: localDay(), items: Array.isArray(r.today) && r.todayDate === localDay() ? r.today : [] });
      $('jobs-status').textContent = '';
      drawJobList();
      return true;
    } catch (e) {
      if (e.code === 'bad_pin') return forceLogout();
      $('jobs-status').textContent = e.code === 'network' ? 'No signal — showing saved job list.' : e.message;
    }
  }
  $('job-search').addEventListener('input', drawJobList);
  $('today-list').addEventListener('click', async (e) => {
    const li = e.target.closest('.today-item'); if (!li) return;
    const t = todayList()[Number(li.dataset.today)]; if (!t) return;
    let j = t.id && jobsCache().find((x) => x.id === t.id);
    if (!j && t.id) j = { id: t.id, name: t.customer + ' - ' + t.address, customer: t.customer, address: t.address };
    if (!j) { // no photo folder yet: make it now (same as "+ New job", already filled in)
      li.classList.add('busy');
      try {
        const r = await api('createJob', { customer: t.customer, address: t.address }, { timeout: 20000 });
        j = { id: r.job.id, name: r.job.name, customer: r.job.customer, address: r.job.address, url: r.job.url };
        LS.set('jobs', [j].concat(jobsCache().filter((x) => x.id !== j.id)));
        keepJob(j.id); t.id = j.id; const td = LS.get('today', null); if (td && td.items) { td.items = td.items.map((x) => (x.address === t.address && x.customer === t.customer ? Object.assign({}, x, { id: j.id }) : x)); LS.set('today', td); }
      } catch (err) {
        li.classList.remove('busy');
        if (err.code === 'bad_pin') return forceLogout();
        toast(err.code === 'network' ? 'No signal. Try again, or use + New job.' : err.message); return;
      }
      li.classList.remove('busy');
    }
    openJob(j);
  });
  // A booked job with no photo folder yet: make the folder, then open it.
  async function createFromList(li, t) {
    li.classList.add('busy');
    try {
      const r = await api('createJob', { customer: t.customer, address: t.address }, { timeout: 20000 });
      const j = { id: r.job.id, name: r.job.name, customer: r.job.customer, address: r.job.address, url: r.job.url, day: t.day || '' };
      LS.set('jobs', jobsCache().map((x) => (!x.id && x.customer === t.customer && x.address === t.address ? j : x)).filter((x, i, a) => !x.id || a.findIndex((y) => y.id === x.id) === i));
      keepJob(j.id);
      return j;
    } catch (err) {
      if (err.code === 'bad_pin') { forceLogout(); return null; }
      toast(err.code === 'network' ? 'No signal. Try again, or use + New job.' : err.message); return null;
    } finally { li.classList.remove('busy'); }
  }
  $('job-list').addEventListener('click', async (e) => {
    const li = e.target.closest('.job-item'); if (!li) return;
    if (li.dataset.new != null) {
      const t = jobsCache()[Number(li.dataset.new)]; if (!t) return;
      const j = await createFromList(li, t);
      if (j) { drawJobList(); openJob(j); }
      return;
    }
    const id = li.dataset.id;
    const local = await DB.get('jobs', id);
    const j = local ? Object.assign({ local: true }, local) : jobsCache().find((x) => x.id === id);
    if (j) openJob(j);
  });
  function setJobHead(j) {
    $('job-customer').textContent = j.address || j.customer;
    $('job-address').textContent = j.address ? j.customer : '';
  }
  function openJob(j, fromLink) {
    currentJob = j;
    setJobHead(j);
    $('job-banner').hidden = !fromLink;
    if (fromLink) $('job-banner-text').textContent = j.address || j.customer;
    go('job');
  }

  /* ---------------- job links: …/atticsafe-photos/#job=<id> opens that job straight away ---------------- */
  function takeJobLink() {
    const m = /(?:^|[#&])job=([A-Za-z0-9_-]{3,})/.exec(location.hash || '');
    if (!m) return false;
    LS.set('pendingJob', m[1]);
    history.replaceState(history.state, '', location.pathname + location.search); // clean address bar
    return true;
  }
  async function openPendingJob() {
    const id = LS.get('pendingJob', '');
    if (!id || !session) return;
    LS.del('pendingJob');
    keepJob(id);
    let j = jobsCache().find((x) => x.id === id);
    if (!j) { $('jobs-status').textContent = 'Opening the job…'; await refreshJobs(); j = jobsCache().find((x) => x.id === id); }
    if (!j) { toast('That job link did not work. Pick the job from the list.', 4500); return; }
    if (current() !== 'jobs') setRoot('jobs');
    openJob(j, true);
  }
  window.addEventListener('hashchange', () => { if (takeJobLink()) openPendingJob(); });
  function forceLogout() { session = null; LS.del('session'); setRoot('login'); $('login-error').textContent = 'Your PIN is no longer valid. Ask the office for a new one.'; }

  $('btn-new-job').addEventListener('click', () => {
    $('nj-customer').value = ''; $('nj-address').value = ''; $('nj-error').textContent = '';
    go('newjob'); setTimeout(() => $('nj-customer').focus(), 50);
  });
  $('newjob-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const customer = $('nj-customer').value.trim(), address = $('nj-address').value.trim();
    if (!customer || !address) { $('nj-error').textContent = 'Fill in customer name and address.'; return; }
    const btn = e.submitter || $('newjob-form').querySelector('button'); btn.disabled = true;
    $('nj-error').textContent = 'Creating…';
    try {
      const r = await api('createJob', { customer, address }, { timeout: 20000 });
      const j = { id: r.job.id, name: r.job.name, customer: r.job.customer, address: r.job.address, url: r.job.url };
      LS.set('jobs', [j].concat(jobsCache().filter((x) => x.id !== j.id)));
      keepJob(j.id);
      $('nj-error').textContent = '';
      stack.pop(); history.replaceState({ d: stack.length }, ''); // replace "new job" with the job screen
      currentJob = j; setJobHead(j); $('job-banner').hidden = true;
      stack.push('job'); render('job');
    } catch (err) {
      if (err.code === 'bad_pin') return forceLogout();
      if (err.code !== 'network') { $('nj-error').textContent = err.message; return; }
      // No signal: keep the job on the phone and create it in Drive later.
      const j = { id: 'local-' + newId(), customer, address, name: customer + ' - ' + address, pin: session.pin, createdAt: Date.now() };
      await DB.put('jobs', j);
      $('nj-error').textContent = '';
      toast('No signal — job saved on this phone. It will be created in Drive automatically.', 4500);
      stack.pop(); history.replaceState({ d: stack.length }, '');
      currentJob = Object.assign({ local: true }, j); setJobHead(j); $('job-banner').hidden = true;
      stack.push('job'); render('job');
      kickQueue();
    } finally { btn.disabled = false; }
  });

  /* ---------------- delete a customer (owners) ---------------- */
  let delJob = null;
  $('btn-delete-job').addEventListener('click', async () => {
    if (!currentJob || !session || !session.admin) return;
    const j = delJob = currentJob;
    $('del-title').textContent = 'Delete ' + j.customer + '?';
    $('del-text').textContent = 'Checking photos…';
    $('del-yes').disabled = true;
    $('toast').hidden = true;
    $('del-sheet').hidden = false;
    const onPhone = (await DB.all('photos')).filter((p) => p.jobId === j.id && p.status !== 'done').length;
    let what = '';
    if (j.local || String(j.id).startsWith('local-')) {
      what = 'This customer is only on this phone (not in Google Drive yet).';
    } else {
      try {
        const r = await api('jobPhotos', { jobId: j.id }, { timeout: 45000 });
        if (delJob !== j) return;
        const nv = r.job.photos.filter((p) => p.isVideo).length;
        what = 'The folder <b>' + esc(j.customer) + '</b> with <b>' + countLabel(r.job.photos.length - nv, nv) + '</b> will be moved to Google Drive’s <b>Trash</b>. ' +
          'You can restore it from the Trash for 30 days.' + (r.job.shareToken ? ' The customer link will stop working.' : '');
      } catch (e) {
        if (delJob !== j) return;
        if (e.code === 'bad_pin') { $('del-sheet').hidden = true; return forceLogout(); }
        $('del-text').textContent = e.code === 'network' ? 'No signal. Try again when you have signal.' : e.message;
        return;
      }
    }
    $('del-text').innerHTML = what + (onPhone ? '<br><br><b>' + onPhone + '</b> not-yet-uploaded item' + (onPhone > 1 ? 's' : '') + ' on this phone will be removed too.' : '');
    $('del-yes').disabled = false;
  });
  $('del-no').addEventListener('click', () => { delJob = null; $('del-sheet').hidden = true; });
  $('del-sheet').addEventListener('click', (e) => { if (e.target === $('del-sheet')) { delJob = null; $('del-sheet').hidden = true; } });
  $('del-yes').addEventListener('click', async () => {
    const j = delJob; if (!j) return;
    const btn = $('del-yes'); btn.disabled = true; btn.textContent = 'Deleting…';
    try {
      const isLocal = j.local || String(j.id).startsWith('local-');
      if (!isLocal) await api('deleteJob', { jobId: j.id }, { timeout: 120000 });
      for (const p of await DB.all('photos')) if (p.jobId === j.id) { urls.delete(p.id); await DB.del('photos', p.id); }
      if (isLocal) await DB.del('jobs', j.id);
      LS.set('jobs', jobsCache().filter((x) => x.id !== j.id));
      LS.del('stage_' + j.id);
      $('del-sheet').hidden = true; delJob = null; currentJob = null;
      setRoot('jobs');
      updateQueueUI();
      toast(j.customer + ' was deleted.' + (isLocal ? '' : ' To undo, restore the folder from Google Drive’s Trash.'), 5000);
    } catch (e) {
      if (e.code === 'bad_pin') { $('del-sheet').hidden = true; return forceLogout(); }
      $('del-text').textContent = e.code === 'network' ? 'No signal — nothing was deleted. Try again.' : 'Could not delete: ' + e.message;
    } finally { btn.disabled = false; btn.textContent = 'Delete'; }
  });

  /* ---------------- Before / During / After ---------------- */
  function getStage(jobId) { return LS.get('stage_' + jobId, 'before'); }
  function drawStageBar(id, s) { document.querySelectorAll('#' + id + ' button').forEach((b) => b.classList.toggle('on', b.dataset.s === s)); }
  ['cam-stage', 'pick-stage'].forEach((id) => $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button[data-s]'); if (!b || !currentJob) return;
    LS.set('stage_' + currentJob.id, b.dataset.s);
    drawStageBar(id, b.dataset.s);
  }));

  /* ---------------- photo helpers ---------------- */
  function canvasToBlob(canvas, type, q) {
    return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not save photo'))), type, q));
  }
  function drawScaled(source, w, h, max) {
    const scale = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * scale); c.height = Math.round(h * scale);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, c.width, c.height);
    return c;
  }
  // Each photo is saved 3 ways: full (1600 px, for Drive), screen-size (1080 px, what customers swipe through)
  // and a small preview (360 px, for lists). The two small ones make the customer page fast.
  async function makePreviews(canvas) {
    const mid = drawScaled(canvas, canvas.width, canvas.height, 1080);
    const view = await canvasToBlob(mid, 'image/jpeg', 0.74);
    const small = drawScaled(mid, mid.width, mid.height, 360);
    const thumb = await canvasToBlob(small, 'image/jpeg', 0.62);
    mid.width = mid.height = 0; small.width = small.height = 0;
    return { view, thumb };
  }
  async function makePhoto(source, w, h) {
    const big = drawScaled(source, w, h, CFG.MAX_PHOTO_SIZE);
    const blob = await canvasToBlob(big, 'image/jpeg', CFG.JPEG_QUALITY);
    const { view, thumb } = await makePreviews(big);
    big.width = big.height = 0; // free memory on iPhone
    return { blob, thumb, view };
  }
  // A still picture from the video (for lists and the owners' gallery). Returns null if the phone can't decode it.
  function videoPoster(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const v = document.createElement('video');
      let done = false;
      const finish = (val) => { if (done) return; done = true; clearTimeout(t); v.removeAttribute('src'); try { v.load(); } catch (e) { /* */ } URL.revokeObjectURL(url); resolve(val); };
      const t = setTimeout(() => finish(null), 12000);
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.onerror = () => finish(null);
      v.onloadedmetadata = () => { try { v.currentTime = Math.min(0.6, (v.duration || 1) / 2); } catch (e) { finish(null); } };
      v.onseeked = async () => {
        try {
          if (!v.videoWidth) return finish(null);
          const c = drawScaled(v, v.videoWidth, v.videoHeight, 1600);
          const pv = await makePreviews(c);
          c.width = c.height = 0;
          finish(pv);
        } catch (e) { finish(null); }
      };
      v.src = url;
    });
  }
  const isVideoFile = (f) => /^video\//.test(f.type) || /\.(mov|mp4|m4v|3gp|webm)$/i.test(f.name || '');
  const videoMime = (f) => f.type && /^video\//.test(f.type) ? f.type : (/\.mov$/i.test(f.name || '') ? 'video/quicktime' : 'video/mp4');
  function countLabel(nPhotos, nVideos) {
    const a = [];
    if (nPhotos || !nVideos) a.push(nPhotos + ' photo' + (nPhotos === 1 ? '' : 's'));
    if (nVideos) a.push(nVideos + ' video' + (nVideos === 1 ? '' : 's'));
    return a.join(' and ');
  }
  const fmtMB = (b) => (b / 1048576 >= 1000 ? (b / 1073741824).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1048576)) + ' MB');

  async function addPhoto(o) {
    const rec = {
      id: newId(), jobId: currentJob.id, jobName: currentJob.name, takenAt: o.takenAt, createdAt: Date.now(),
      kind: o.kind || 'photo', size: o.size || 0, name: o.name || '',
      note: o.note || '', stage: o.stage || '', mime: o.mime || 'image/jpeg', blob: o.blob, thumb: o.thumb, view: o.view || null,
      pin: session.pin, worker: session.name, status: 'pending', attempts: 0, nextTry: 0, error: '',
    };
    await DB.put('photos', rec);
    updateQueueUI();
    kickQueue();
    return rec;
  }

  /* ---------------- job screen ---------------- */
  const urls = new Map(); // blob -> objectURL cache
  function thumbUrl(rec) {
    if (!rec.thumb) return '';
    if (!urls.has(rec.id)) urls.set(rec.id, URL.createObjectURL(rec.thumb));
    return urls.get(rec.id);
  }
  const STATUS_LABEL = { pending: 'Waiting', uploading: 'Uploading…', done: 'Uploaded ✓', error: 'Retrying' };
  function statusLabel(p) {
    if (p.status === 'pending' && !navigator.onLine) return 'No signal';
    return STATUS_LABEL[p.status] || p.status;
  }
  async function renderJobPhotos() {
    if (!currentJob) return;
    $('btn-share').hidden = !(session && session.admin);
    $('btn-delete-job').hidden = !(session && session.admin);
    const photos = (await DB.all('photos')).filter((p) => p.jobId === currentJob.id).sort((a, b) => b.createdAt - a.createdAt);
    $('job-empty').hidden = photos.length > 0;
    $('job-photos').innerHTML = photos.map((p) => {
      const vid = p.kind === 'video';
      const prog = vid && p.status === 'uploading' ? videoProgress.get(p.id) || 0 : null;
      return '<div class="thumb' + (vid ? ' video' : '') + '">' + (thumbUrl(p) ? '<img src="' + thumbUrl(p) + '" alt="">' : '') + (vid ? '<span class="play">▶</span>' : '') +
        (p.stage ? '<span class="stg">' + STAGE_LABEL[p.stage] + '</span>' : '') +
        '<span class="st ' + p.status + '">' + (prog !== null ? Math.floor(prog * 100) + '%' : statusLabel(p)) + '</span>' +
        (prog !== null ? '<span class="vbar"><i style="width:' + (prog * 100) + '%"></i></span>' : '') + '</div>';
    }).join('');
  }

  /* ---------------- gallery upload ---------------- */
  let picked = [];
  $('btn-gallery').addEventListener('click', () => { $('file-input').value = ''; $('file-input').click(); });
  $('btn-video').addEventListener('click', () => { $('video-input').value = ''; $('video-input').click(); });
  $('file-input').addEventListener('change', () => showPicked($('file-input').files));
  $('video-input').addEventListener('change', () => showPicked($('video-input').files));
  function showPicked(files) {
    picked = Array.from(files || []).filter((f) => isVideoFile(f) || /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp)$/i.test(f.name));
    if (!picked.length) return;
    const nv = picked.filter(isVideoFile).length;
    $('pick-title').textContent = 'Upload ' + countLabel(picked.length - nv, nv);
    $('pick-previews').innerHTML = picked.slice(0, 30).map((f) => isVideoFile(f)
      ? '<div class="thumb video"><video muted playsinline preload="metadata" src="' + URL.createObjectURL(f) + '#t=0.5"></video><span class="play">▶</span></div>'
      : '<div class="thumb"><img src="' + URL.createObjectURL(f) + '" alt=""></div>').join('');
    $('pick-note').value = '';
    drawStageBar('pick-stage', getStage(currentJob.id));
    $('pick-upload').disabled = false; $('pick-upload').textContent = 'Upload';
    go('pick');
  }
  $('pick-cancel').addEventListener('click', () => { picked = []; back(); });
  async function loadImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      if (img.decode) await img.decode(); else await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; });
      return { img, url };
    } catch (e) { URL.revokeObjectURL(url); throw e; }
  }
  $('pick-upload').addEventListener('click', async () => {
    const btn = $('pick-upload'); btn.disabled = true;
    const note = $('pick-note').value.trim();
    const stage = getStage(currentJob.id);
    let added = 0, failed = 0, videos = 0, tooBig = 0;
    for (let i = 0; i < picked.length; i++) {
      btn.textContent = 'Preparing ' + (i + 1) + ' of ' + picked.length + '…';
      const f = picked[i];
      const takenAt = f.lastModified && f.lastModified < Date.now() + 60000 ? f.lastModified : Date.now();
      if (isVideoFile(f)) {
        if (f.size > 4 * 1073741824) { tooBig++; continue; }
        const pv = await videoPoster(f);
        try {
          await addPhoto({ kind: 'video', blob: f, size: f.size, name: f.name, mime: videoMime(f), thumb: pv ? pv.thumb : null, view: pv ? pv.view : null, takenAt, note, stage });
          videos++;
        } catch (e) { failed++; }
        continue;
      }
      try {
        const { img, url } = await loadImage(f);
        const { blob, thumb, view } = await makePhoto(img, img.naturalWidth, img.naturalHeight);
        URL.revokeObjectURL(url);
        await addPhoto({ blob, thumb, view, takenAt, note, stage, mime: 'image/jpeg' });
        added++;
      } catch (e) {
        // Browser cannot open this format (e.g. HEIC on some Android phones): send the original if it isn't huge.
        if (f.size <= 12 * 1024 * 1024) {
          await addPhoto({ blob: f, thumb: null, takenAt, note, stage, mime: f.type || 'image/jpeg' });
          added++;
        } else failed++;
      }
    }
    picked = [];
    back();
    toast(countLabel(added, videos) + ' added — uploading' + (failed ? ' (' + failed + ' could not be read)' : '') + (tooBig ? ' (' + tooBig + ' video too large, max 4 GB)' : ''), 3500);
  });

  /* ---------------- in-app camera ---------------- */
  // Photos are grabbed from the live video into memory and stored inside the app.
  // Nothing is ever written to the phone's camera roll.
  const video = $('cam-video');
  const cam = { stream: null, track: null, facing: 'environment', torch: false, count: 0, starting: false };

  $('btn-camera').addEventListener('click', () => {
    cam.count = 0; updateCamCounter(null);
    $('cam-job').textContent = currentJob ? currentJob.customer : '';
    drawStageBar('cam-stage', getStage(currentJob.id));
    go('camera');
    startStream();
  });

  function camMsg(text) { $('cam-msg').textContent = text || ''; $('cam-msg').hidden = !text; }

  async function startStream() {
    if (cam.starting) return;
    cam.starting = true;
    stopStream();
    camMsg('');
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        camMsg('This browser cannot open the camera. Use “Upload from gallery” instead.');
        return;
      }
      try {
        cam.stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: cam.facing }, width: { ideal: 1920 }, height: { ideal: 1440 } },
        });
      } catch (e) {
        if (e.name === 'NotAllowedError' || e.name === 'SecurityError') {
          camMsg('Camera permission is blocked. Allow camera access for this app in your phone settings (iPhone: Settings ▸ Safari ▸ Camera ▸ Allow. Android: tap the lock icon by the address ▸ Permissions ▸ Camera), then try again.');
        } else {
          camMsg('Could not start the camera (' + (e.message || e.name) + ').');
        }
        return;
      }
      if (current() !== 'camera') { stopStream(); return; } // user left while waiting for permission
      video.srcObject = cam.stream;
      video.classList.toggle('mirror', cam.facing === 'user');
      try { await video.play(); } catch (e) { /* autoplay is allowed for muted inline video */ }
      cam.track = cam.stream.getVideoTracks()[0];
      const caps = (cam.track && cam.track.getCapabilities) ? cam.track.getCapabilities() : {};
      cam.torch = false;
      $('cam-torch').hidden = !caps.torch;
      drawTorch();
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        $('cam-switch').hidden = devs.filter((d) => d.kind === 'videoinput').length < 2;
      } catch (e) { $('cam-switch').hidden = false; }
    } finally { cam.starting = false; }
  }

  function stopStream() {
    if (cam.stream) {
      if (cam.torch && cam.track) { try { cam.track.applyConstraints({ advanced: [{ torch: false }] }); } catch (e) { /* ignore */ } }
      cam.stream.getTracks().forEach((t) => t.stop());
    }
    cam.stream = null; cam.track = null; cam.torch = false;
    if (video) video.srcObject = null;
  }

  function drawTorch() {
    $('cam-torch').setAttribute('aria-pressed', cam.torch ? 'true' : 'false');
    $('cam-torch').textContent = cam.torch ? '⚡ On' : '⚡ Off';
  }
  $('cam-torch').addEventListener('click', async () => {
    if (!cam.track) return;
    const want = !cam.torch;
    try {
      await cam.track.applyConstraints({ advanced: [{ torch: want }] });
      cam.torch = want; // iPhone reports a stale value in getSettings(), so we track it ourselves
    } catch (e) { toast('Light is not available on this camera'); }
    drawTorch();
  });

  $('cam-switch').addEventListener('click', () => {
    cam.facing = cam.facing === 'environment' ? 'user' : 'environment';
    startStream();
  });

  function updateCamCounter(thumb) {
    $('cam-count').textContent = cam.count;
    $('cam-count').hidden = cam.count === 0;
    if (thumb) {
      const img = $('cam-last-img');
      if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
      img.dataset.url = URL.createObjectURL(thumb);
      img.src = img.dataset.url; img.hidden = false;
    } else if (cam.count === 0) { $('cam-last-img').hidden = true; }
  }

  $('cam-shutter').addEventListener('click', async () => {
    if (!cam.track || !video.videoWidth) return;
    const w = video.videoWidth, h = video.videoHeight;
    const takenAt = Date.now();
    const stage = getStage(currentJob.id);
    const fl = $('cam-flash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 60);
    if (navigator.vibrate) navigator.vibrate(25);
    try {
      const { blob, thumb, view } = await makePhoto(video, w, h);
      cam.count++;
      updateCamCounter(thumb);
      await addPhoto({ blob, thumb, view, takenAt, stage, mime: 'image/jpeg' });
    } catch (e) { toast('Could not take photo: ' + e.message); }
  });

  $('cam-done').addEventListener('click', () => { stopStream(); back(); if (cam.count) toast(cam.count + ' photo' + (cam.count > 1 ? 's' : '') + ' added — uploading'); });
  $('cam-last').addEventListener('click', () => { stopStream(); back(); });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (current() === 'camera') stopStream(); }
    else {
      if (current() === 'camera' && !cam.stream) startStream();
      kickQueue();
      updateQueueUI(); // re-asks to keep the screen awake if photos are still uploading
    }
  });

  /* ---------------- upload queue (with automatic retry) ---------------- */
  let busy = false, retryTimer = null;
  const queueCounts = { waiting: 0, uploading: 0, done: 0 };

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  // A job made with no signal is created in Drive once, even when 3 photos upload at the same time.
  const jobSync = new Map();
  function ensureServerJob(p) {
    if (!String(p.jobId).startsWith('local-')) return Promise.resolve(p.jobId);
    const mapped = LS.get('jobmap_' + p.jobId, null);
    if (mapped) return Promise.resolve(mapped);
    if (!jobSync.has(p.jobId)) {
      jobSync.set(p.jobId, createServerJob(p).finally(() => jobSync.delete(p.jobId)));
    }
    return jobSync.get(p.jobId);
  }
  async function createServerJob(p) {
    const lj = await DB.get('jobs', p.jobId);
    if (!lj) throw Object.assign(new Error('Job missing on this phone'), { code: 'error' });
    const r = await api('createJob', { customer: lj.customer, address: lj.address }, { pin: lj.pin || p.pin, timeout: 30000 });
    const serverId = r.job.id;
    LS.set('jobmap_' + lj.id, serverId);
    // Move every photo of this job to the real Drive folder id.
    const all = await DB.all('photos');
    for (const x of all) if (x.jobId === lj.id) { x.jobId = serverId; await DB.put('photos', x); }
    await DB.del('jobs', lj.id);
    LS.set('stage_' + serverId, getStage(lj.id));
    const j = { id: serverId, name: r.job.name, customer: r.job.customer, address: r.job.address, url: r.job.url };
    LS.set('jobs', [j].concat(jobsCache().filter((x) => x.id !== serverId)));
    keepJob(serverId);
    if (currentJob && currentJob.id === lj.id) currentJob = j;
    if (current() === 'jobs') drawJobList();
    return serverId;
  }

  async function uploadOne(p) {
    p.status = 'uploading'; await DB.put('photos', p); updateQueueUI();
    try {
      const jobId = await ensureServerJob(p);
      p = (await DB.get('photos', p.id)) || p;
      p.jobId = jobId; p.status = 'uploading';
      const retry = !!p.sent; // tells the server to check for a copy that already arrived
      if (!p.sent) { p.sent = true; await DB.put('photos', p); }
      if (p.kind === 'video') { await uploadVideo(p, jobId, retry); return; }
      const data = await blobToBase64(p.blob);
      const thumb = p.thumb && p.view ? await blobToBase64(p.thumb) : '';
      const view = p.thumb && p.view ? await blobToBase64(p.view) : '';
      const r = await api('upload', {
        jobId, clientId: p.id, takenAt: p.takenAt, mime: p.mime, note: p.note, stage: p.stage || '', retry, data, thumb, view,
      }, { pin: p.pin, timeout: 120000 });
      p.status = 'done'; p.blob = null; p.view = null; p.fileName = r.fileName; p.uploadedAt = Date.now(); p.error = '';
      await DB.put('photos', p);
    } catch (e) {
      p = (await DB.get('photos', p.id)) || p;
      p.attempts = (p.attempts || 0) + 1;
      p.status = 'error';
      p.error = e.message;
      if (e.code === 'bad_pin') {
        p.error = 'PIN of ' + (p.worker || 'this worker') + ' is no longer valid';
        p.nextTry = Date.now() + 60 * 60 * 1000;
        if (session && p.pin === session.pin) { await DB.put('photos', p); forceLogout(); return; }
      } else if (/deleted in Drive/.test(e.message)) {
        p.error = 'This customer was deleted';
        p.nextTry = Date.now() + 24 * 3600 * 1000;
      } else if (e.code === 'restart') {
        p.nextTry = 0;
      } else {
        p.nextTry = Date.now() + Math.min(60000, 4000 * Math.pow(2, Math.min(p.attempts, 4)));
      }
      await DB.put('photos', p);
    }
  }

  /* Videos go straight from the phone to Google Drive in 8 MB pieces, so a 1 GB video works
     and a lost signal only repeats the last piece. */
  const CHUNK = 8 * 1024 * 1024;
  const videoProgress = new Map();
  let lastProgressDraw = 0;
  function setVideoProgress(id, frac) {
    videoProgress.set(id, frac);
    if (Date.now() - lastProgressDraw > 400) { lastProgressDraw = Date.now(); updateQueueUI(); }
  }
  function putChunk(url, blob, start, end, total, onProgress) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('PUT', url, true);
      x.timeout = 10 * 60 * 1000;
      x.setRequestHeader('Content-Range', blob ? 'bytes ' + start + '-' + (end - 1) + '/' + total : 'bytes */' + total);
      if (blob && x.upload) x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(start + e.loaded); };
      x.onload = () => {
        let range = null;
        try { if (/^range:/im.test(x.getAllResponseHeaders())) range = x.getResponseHeader('Range'); } catch (e) { /* not readable */ }
        resolve({ status: x.status, range: range, text: x.responseText });
      };
      x.onerror = () => reject(Object.assign(new Error('No connection'), { code: 'network' }));
      x.ontimeout = () => reject(Object.assign(new Error('Timed out (weak signal?)'), { code: 'network' }));
      x.send(blob || null);
    });
  }
  async function uploadVideo(p, jobId, retry) {
    let fileId = null;
    if (!p.uploadUrl) {
      const r = await api('startVideo', {
        jobId, clientId: p.id, takenAt: p.takenAt, mime: p.mime, size: p.size || p.blob.size, name: p.name, note: p.note, stage: p.stage || '', retry, origin: location.origin,
      }, { pin: p.pin, timeout: 60000 });
      if (r.done) fileId = r.fileId;
      else { p.uploadUrl = r.uploadUrl; p.offset = 0; p.offsetUnsure = false; p.fileName = r.fileName; await DB.put('photos', p); }
    }
    const total = p.blob ? p.blob.size : p.size;
    while (!fileId) {
      if (p.offsetUnsure) { // ask Drive how much it already has
        const s = await putChunk(p.uploadUrl, null, 0, 0, total);
        if (s.status === 200 || s.status === 201) { fileId = JSON.parse(s.text).id; break; }
        if (s.status === 404 || s.status === 410) { p.uploadUrl = null; p.offset = 0; await DB.put('photos', p); throw Object.assign(new Error('Upload expired — starting this video again'), { code: 'restart' }); }
        if (s.status === 308) { const m = /bytes=0-(\d+)/.exec(s.range || ''); if (m) p.offset = Number(m[1]) + 1; else if (s.range === null && !p.offset) p.offset = 0; }
        p.offsetUnsure = false; await DB.put('photos', p);
      }
      const start = p.offset || 0, end = Math.min(start + CHUNK, total);
      let r;
      try {
        r = await putChunk(p.uploadUrl, p.blob.slice(start, end), start, end, total, (sent) => setVideoProgress(p.id, sent / total));
      } catch (e) { p.offsetUnsure = true; await DB.put('photos', p); throw e; }
      if (r.status === 200 || r.status === 201) { fileId = JSON.parse(r.text).id; break; }
      if (r.status === 308) {
        const m = /bytes=0-(\d+)/.exec(r.range || '');
        p.offset = m ? Number(m[1]) + 1 : end;
        await DB.put('photos', p);
        setVideoProgress(p.id, p.offset / total);
        continue;
      }
      if (r.status === 404 || r.status === 410) { p.uploadUrl = null; p.offset = 0; await DB.put('photos', p); throw Object.assign(new Error('Upload expired — starting this video again'), { code: 'restart' }); }
      // Drive refused this piece: next try sends the video again from the start (same upload address).
      p.offset = 0; p.offsetUnsure = r.status >= 500; await DB.put('photos', p);
      throw Object.assign(new Error('Drive error ' + r.status), { code: 'network' });
    }
    const thumb = p.thumb && p.view ? await blobToBase64(p.thumb) : '';
    const view = p.thumb && p.view ? await blobToBase64(p.view) : '';
    await api('finishVideo', { fileId, thumb, view }, { pin: p.pin, timeout: 90000 });
    videoProgress.delete(p.id);
    p = (await DB.get('photos', p.id)) || p;
    p.status = 'done'; p.blob = null; p.view = null; p.uploadUrl = null; p.uploadedAt = Date.now(); p.error = '';
    await DB.put('photos', p);
  }

  // Up to 3 photos upload at the same time (Google takes a few seconds per photo). One video at a time.
  const MAX_PARALLEL = 3;
  const active = new Set(), activeVideos = new Set();
  let pumping = false, pumpAgain = false;
  async function processQueue() {
    if (pumping) { pumpAgain = true; return; }
    pumping = true;
    clearTimeout(retryTimer);
    try {
      do {
        pumpAgain = false;
        if (!apiReady() || navigator.onLine === false) break;
        const all = await DB.all('photos');
        const ready = all.filter((p) => p.status !== 'done' && !active.has(p.id) && (p.nextTry || 0) <= Date.now())
          .sort((a, b) => a.createdAt - b.createdAt);
        for (const p of ready) {
          if (active.size >= MAX_PARALLEL) break;
          if (p.kind === 'video' && [...active].some((id) => activeVideos.has(id))) continue;
          if (p.kind === 'video') activeVideos.add(p.id);
          active.add(p.id);
          uploadOne(p).catch((e) => console.error(e)).finally(() => {
            active.delete(p.id); activeVideos.delete(p.id);
            updateQueueUI();
            processQueue();
          });
        }
      } while (pumpAgain);
    } catch (e) {
      console.error(e);
    } finally {
      pumping = false;
      updateQueueUI();
      if (!active.size) scheduleRetry();
    }
  }
  async function scheduleRetry() {
    clearTimeout(retryTimer);
    const left = (await DB.all('photos')).filter((p) => p.status !== 'done');
    if (!left.length) return;
    const soonest = Math.min.apply(null, left.map((p) => p.nextTry || 0));
    const wait = Math.max(3000, Math.min(30000, soonest - Date.now()));
    retryTimer = setTimeout(processQueue, wait);
  }
  function kickQueue() { setTimeout(processQueue, 50); }

  // Keep the screen awake while photos upload (phones pause web apps when the screen turns off).
  let wakeLock = null;
  async function setAwake(on) {
    try {
      if (on && !wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } else if (!on && wakeLock) {
        const w = wakeLock; wakeLock = null; await w.release();
      }
    } catch (e) { wakeLock = null; /* not supported or not allowed — fine */ }
  }

  window.addEventListener('online', () => { toast('Signal is back — uploading'); resetRetryTimes().then(kickQueue); updateQueueUI(); });
  window.addEventListener('offline', updateQueueUI);
  setInterval(processQueue, 30000);

  async function resetRetryTimes() {
    const all = await DB.all('photos');
    for (const p of all) if (p.status !== 'done' && p.nextTry > Date.now() && !/no longer valid/.test(p.error)) { p.nextTry = 0; await DB.put('photos', p); }
  }

  let uiPending = false;
  function updateQueueUI() {
    if (uiPending) return;
    uiPending = true;
    setTimeout(async () => {
      uiPending = false;
      const all = await DB.all('photos');
      queueCounts.waiting = all.filter((p) => p.status !== 'done').length;
      queueCounts.videos = all.filter((p) => p.status !== 'done' && p.kind === 'video').length;
      const upv = all.find((p) => p.kind === 'video' && p.status === 'uploading');
      queueCounts.videoPct = upv ? videoProgress.get(upv.id) || 0 : null;
      queueCounts.uploading = all.filter((p) => p.status === 'uploading').length;
      queueCounts.done = all.filter((p) => p.status === 'done').length;
      drawUpBar();
      const pill = $('btn-queue');
      if (queueCounts.waiting) {
        pill.hidden = false; pill.className = 'pill';
        pill.textContent = (navigator.onLine === false ? 'No signal · ' : '⬆ ') + queueCounts.waiting + ' waiting';
      } else if (queueCounts.done) {
        pill.hidden = false; pill.className = 'pill ok'; pill.textContent = 'All uploaded ✓';
      } else pill.hidden = true;
      const scr = current();
      if (scr === 'job') renderJobPhotos();
      if (scr === 'uploads') renderUploads();
    }, 120);
  }

  let upBarDoneTimer = null, upBarHadWork = false;
  function drawUpBar() {
    const bar = $('upbar');
    const n = queueCounts.waiting;
    const hideHere = ['login', 'camera'].includes(current());
    if (n) {
      upBarHadWork = true; clearTimeout(upBarDoneTimer);
      const offline = navigator.onLine === false;
      bar.className = 'upbar' + (offline ? ' offline' : '');
      const nv = queueCounts.videos || 0;
      const pct = queueCounts.videoPct != null ? ' (video ' + Math.floor(queueCounts.videoPct * 100) + '%)' : '';
      $('upbar-text').innerHTML = offline
        ? '<b>No signal</b> · ' + countLabel(n - nv, nv) + ' saved on this phone. They upload when signal returns — just open the app.'
        : '<b>Uploading ' + countLabel(n - nv, nv) + pct + '…</b> Keep the app open.';
      bar.hidden = hideHere;
      setAwake(!offline);
    } else {
      setAwake(false);
      if (upBarHadWork) {
        upBarHadWork = false;
        bar.className = 'upbar done';
        $('upbar-text').innerHTML = '<b>✓ All uploaded.</b> Safe to close the app.';
        bar.hidden = hideHere;
        upBarDoneTimer = setTimeout(() => { bar.hidden = true; }, 5000);
      } else if (!upBarDoneTimer) bar.hidden = true;
    }
  }
  $('upbar').addEventListener('click', () => { if (current() !== 'uploads') go('uploads'); });

  async function renderUploads() {
    const all = (await DB.all('photos')).sort((a, b) => b.createdAt - a.createdAt);
    const waiting = all.filter((p) => p.status === 'pending' || p.status === 'error').length;
    const up = all.filter((p) => p.status === 'uploading').length;
    const done = all.filter((p) => p.status === 'done').length;
    $('up-summary').innerHTML = '<div><b>' + waiting + '</b><span>Waiting</span></div><div><b>' + up + '</b><span>Uploading</span></div><div><b>' + done + '</b><span>Uploaded</span></div>';
    $('btn-retry').hidden = waiting === 0;
    $('up-list').innerHTML = all.slice(0, 200).map((p) =>
      '<li class="up-item"><img src="' + thumbUrl(p) + '" alt=""><div class="t"><b>' + (p.kind === 'video' ? '<span class="vid">VIDEO ' + fmtMB(p.size || 0) + '</span>' : '') + esc((p.jobName || '').split(' - ')[0]) + '</b><span>' +
      esc(fmtTime(p.takenAt)) + ' · ' + esc(p.worker || '') + (p.note ? ' · “' + esc(p.note) + '”' : '') + '</span>' +
      (p.status === 'error' ? '<br><span style="color:#c63d3d">' + esc(p.error) + '</span>' : '') +
      '</div><span class="status ' + p.status + '">' + (p.kind === 'video' && p.status === 'uploading' ? Math.floor((videoProgress.get(p.id) || 0) * 100) + '%' : statusLabel(p)) + '</span></li>').join('') ||
      '<li class="muted">Nothing on this phone yet.</li>';
  }
  $('btn-retry').addEventListener('click', async () => { await resetRetryTimes(); kickQueue(); toast('Retrying…'); });

  async function cleanup() {
    const all = await DB.all('photos');
    const weekAgo = Date.now() - 3 * 24 * 3600 * 1000;
    for (const p of all) {
      if (p.status === 'uploading') { p.status = 'pending'; if (p.uploadUrl) p.offsetUnsure = true; await DB.put('photos', p); } // app was closed mid-upload
      else if (p.status === 'done' && p.uploadedAt < weekAgo) await DB.del('photos', p.id);
    }
  }

  /* ---------------- all photos (grouped by job) ---------------- */
  const thumbCache = new Map();
  let galObserver = null, galJobs = [];
  async function loadGallery() {
    $('gal-status').textContent = 'Loading…';
    $('gal-jobs').innerHTML = '';
    try {
      const r = await api('jobs');
      galJobs = r.jobs;
      $('gal-status').textContent = galJobs.length ? galJobs.length + ' jobs' : 'No jobs yet.';
      drawGallery();
    } catch (e) {
      if (e.code === 'bad_pin') return forceLogout();
      $('gal-status').textContent = e.code === 'network' ? 'No signal. Try again when you have signal.' : e.message;
    }
  }
  function drawGallery() {
    const q = $('gal-search').value.trim().toLowerCase();
    if (galObserver) galObserver.disconnect();
    galObserver = new IntersectionObserver((entries) => {
      entries.forEach((en) => { if (en.isIntersecting) { galObserver.unobserve(en.target); loadJobPhotos(en.target); } });
    }, { rootMargin: '300px' });
    $('gal-jobs').innerHTML = galJobs.filter((j) => !q || j.name.toLowerCase().includes(q)).map((j) =>
      '<section class="gal-job" data-id="' + esc(j.id) + '"><h3>' + esc(j.customer) + '</h3><p class="addr">' + esc(j.address) +
      '</p><div class="meta"><span class="count">Loading photos…</span><span class="links">' + (session.admin ? '<a href="#" data-share="' + esc(j.id) + '">Customer link</a>' : '') + '<a href="' + esc(j.url) + '" target="_blank" rel="noopener">Drive ↗</a></span></div><div class="days"></div></section>').join('');
    $('gal-jobs').querySelectorAll('.gal-job').forEach((el) => galObserver.observe(el));
  }
  $('gal-search').addEventListener('input', drawGallery);
  $('gal-refresh').addEventListener('click', () => { thumbCache.clear(); loadGallery(); });

  async function loadJobPhotos(el) {
    try {
      const r = await api('jobPhotos', { jobId: el.dataset.id }, { timeout: 45000 });
      const photos = r.job.photos;
      const nvid = photos.filter((p) => p.isVideo).length;
      el.querySelector('.count').textContent = countLabel(photos.length - nvid, nvid);
      const byDay = {};
      photos.forEach((p) => { (byDay[p.date] = byDay[p.date] || []).push(p); });
      el.querySelector('.days').innerHTML = Object.keys(byDay).sort().reverse().map((d) =>
        '<div class="gal-day">' + esc(d) + ' · ' + byDay[d].length + '</div><div class="thumb-grid">' +
        byDay[d].map((p) => '<button class="thumb' + (p.isVideo ? ' video' : '') + '" data-pid="' + esc(p.id) + '" data-info="' + esc(JSON.stringify(p)) + '"><img alt="" data-tid="' + esc(p.id) + '">' + (p.isVideo ? '<span class="play">▶</span>' : '') + '</button>').join('') +
        '</div>').join('');
      queueThumbs(photos.map((p) => p.id));
    } catch (e) {
      el.querySelector('.count').textContent = e.code === 'network' ? 'No signal' : e.message;
    }
  }

  const thumbQueue = []; let thumbActive = 0;
  function queueThumbs(ids) {
    ids.forEach((id) => { if (thumbCache.has(id)) setThumb(id, thumbCache.get(id)); else thumbQueue.push(id); });
    pumpThumbs();
  }
  function setThumb(id, src) { document.querySelectorAll('img[data-tid="' + id + '"]').forEach((img) => { if (src) img.src = src; }); }
  async function pumpThumbs() {
    while (thumbActive < 2 && thumbQueue.length) {
      const batch = thumbQueue.splice(0, 8);
      thumbActive++;
      api('thumbs', { ids: batch }, { timeout: 60000 }).then((r) => {
        Object.keys(r.thumbs).forEach((id) => { thumbCache.set(id, r.thumbs[id]); setThumb(id, r.thumbs[id]); });
      }).catch(() => {}).finally(() => { thumbActive--; pumpThumbs(); });
    }
  }

  $('gal-jobs').addEventListener('click', async (e) => {
    const sl = e.target.closest('[data-share]');
    if (sl) { e.preventDefault(); const j = galJobs.find((x) => x.id === sl.dataset.share); if (j) openShare(j); return; }
    const b = e.target.closest('.thumb[data-pid]'); if (!b) return;
    const p = JSON.parse(b.dataset.info);
    $('viewer-img').src = thumbCache.get(p.id) || '';
    $('viewer-info').innerHTML = '<b>' + esc(p.worker) + '</b> · ' + esc(p.date) + ' ' + esc(p.time) +
      (p.note ? '<br>“' + esc(p.note) + '”' : '') +
      (p.isVideo ? '<br><a class="play-link" href="' + esc(p.url) + '" target="_blank" rel="noopener">▶ Play video in Google Drive</a>'
        : '<br><a href="' + esc(p.url) + '" target="_blank" rel="noopener">Open in Google Drive ↗</a>') +
      (session && session.admin ? '<button type="button" class="viewer-del" id="viewer-del">🗑 Delete</button>' : '');
    $('viewer').hidden = false;
    const vd = $('viewer-del');
    if (vd) vd.onclick = () => {
      const sec = b.closest('.gal-job'); const job = galJobs.find((x) => sec && x.id === sec.dataset.id);
      askDeletePhoto(p, job, () => {
        $('viewer').hidden = true; $('viewer-img').src = '';
        const grid = b.parentElement; b.remove();
        if (grid && !grid.children.length) { const day = grid.previousElementSibling; if (day && day.classList.contains('gal-day')) day.remove(); grid.remove(); }
        if (sec) { const left = [...sec.querySelectorAll('.thumb[data-info]')].map((x) => JSON.parse(x.dataset.info)); const nv = left.filter((x) => x.isVideo).length; sec.querySelector('.count').textContent = countLabel(left.length - nv, nv); }
      });
    };
    if (p.isVideo) return;
    try { const r = await api('image', { id: p.id }, { timeout: 60000 }); if (!$('viewer').hidden) $('viewer-img').src = r.image; } catch (err) { /* keep thumbnail */ }
  });
  $('viewer-close').addEventListener('click', () => { $('viewer').hidden = true; $('viewer-img').src = ''; });

  /* ---------------- delete one photo / video (owners) ---------------- */
  let delpBusy = false;
  function askDeletePhoto(p, job, done) {
    if (delpBusy) return;
    const what = p.isVideo ? 'video' : 'photo';
    $('delp-title').textContent = 'Delete this ' + what + '?';
    $('delp-thumb').src = thumbCache.get(p.id) || '';
    $('delp-text').textContent = 'It is removed from ' + (job && job.customer ? job.customer + '’s' : 'this customer’s') + ' photos' +
      (p.shown ? ' and from the customer’s page' : '') + ', and goes to Google Drive’s Trash. You can restore it from the Trash for 30 days.';
    const yes = $('delp-yes'); yes.disabled = false; yes.textContent = 'Delete ' + what;
    $('toast').hidden = true;
    $('delp-sheet').hidden = false;
    const close = () => { $('delp-sheet').hidden = true; yes.onclick = null; };
    $('delp-no').onclick = close;
    $('delp-sheet').onclick = (e) => { if (e.target === $('delp-sheet') && !delpBusy) close(); };
    yes.onclick = async () => {
      delpBusy = true; yes.disabled = true; yes.textContent = 'Deleting…';
      try {
        await api('deletePhoto', { id: p.id }, { timeout: 45000 });
        thumbCache.delete(p.id);
        close(); done(); toast((p.isVideo ? 'Video' : 'Photo') + ' deleted · in Google Drive’s Trash for 30 days');
      } catch (err) {
        if (err.code === 'bad_pin') { close(); return forceLogout(); }
        yes.disabled = false; yes.textContent = 'Delete ' + what;
        $('delp-text').textContent = err.code === 'network' ? 'No signal — nothing was deleted. Try again.' : 'Could not delete: ' + err.message;
      } finally { delpBusy = false; }
    };
  }

  /* ---------------- customer link (owners) ---------------- */
  let shareJob = null, sharePhotos = [], shareToken = '';
  // Short customer link:  https://…/v#k3Xa9QmB
  const customerUrl = (t) => (CFG.CUSTOMER_LINK_BASE || new URL('v', location.href).href.split('#')[0]) + '#' + t;

  $('btn-share').addEventListener('click', () => {
    if (!currentJob || String(currentJob.id).startsWith('local-')) { toast('This job is not in Drive yet. Try again when it has uploaded.'); return; }
    openShare(currentJob);
  });

  async function openShare(j) {
    shareJob = j; sharePhotos = []; shareToken = '';
    $('share-job').textContent = j.customer + (j.address ? ' · ' + j.address : '');
    $('share-photos').innerHTML = ''; $('share-count').textContent = '';
    $('share-on').hidden = true; $('share-create').hidden = true;
    $('share-status').hidden = false; $('share-status').textContent = 'Loading…';
    go('share');
    try {
      const r = await api('jobPhotos', { jobId: j.id }, { timeout: 45000 });
      if (shareJob !== j) return;
      sharePhotos = r.job.photos; shareToken = r.job.shareToken || '';
      drawShareLink(); drawSharePhotos();
      backfillPreviews(j, sharePhotos.filter((p) => !p.hasPreview && !p.isVideo));
    } catch (e) {
      if (e.code === 'bad_pin') return forceLogout();
      $('share-status').textContent = e.code === 'network' ? 'No signal. Try again when you have signal.' : e.message;
    }
  }
  // Older photos (uploaded before previews existed) get their previews made here, on the owner's phone.
  let backfillRun = 0;
  async function backfillPreviews(job, list) {
    const run = ++backfillRun;
    if (!list.length) { $('share-prep').hidden = true; return; }
    let done = 0;
    const status = () => { $('share-prep').hidden = false; $('share-prep').textContent = 'Speeding up older photos for the customer page… ' + done + ' of ' + list.length; };
    status();
    const queue = list.slice();
    const worker = async () => {
      while (queue.length && run === backfillRun && shareJob === job) {
        const p = queue.shift();
        try {
          const r = await api('image', { id: p.id }, { timeout: 90000 });
          const img = new Image(); img.src = r.image; await img.decode();
          const c = drawScaled(img, img.naturalWidth, img.naturalHeight, 1600);
          const { view, thumb } = await makePreviews(c);
          c.width = c.height = 0;
          await api('setPreviews', { id: p.id, thumb: await blobToBase64(thumb), view: await blobToBase64(view) }, { timeout: 90000 });
          p.hasPreview = true;
        } catch (e) { /* try again next time the screen opens */ }
        done++; if (run === backfillRun) status();
      }
    };
    await Promise.all([worker(), worker()]);
    if (run === backfillRun) {
      $('share-prep').textContent = done === list.length ? '✓ All photos are ready for a fast customer page.' : 'Some older photos could not be prepared. They will be tried again next time.';
      setTimeout(() => { if (run === backfillRun) $('share-prep').hidden = true; }, 5000);
    }
  }

  function drawShareLink() {
    $('share-status').hidden = !!shareToken;
    $('share-status').textContent = shareToken ? '' : 'No customer link yet. Create one, then pick the photos the customer can see.';
    $('share-on').hidden = !shareToken; $('share-create').hidden = !!shareToken;
    if (shareToken) { const u = customerUrl(shareToken); $('share-url').value = u; $('share-preview').href = u; }
  }
  function drawShareCount() {
    const n = sharePhotos.filter((p) => p.shown).length;
    const nv = sharePhotos.filter((p) => p.isVideo).length;
    $('share-count').textContent = sharePhotos.length ? n + ' of ' + countLabel(sharePhotos.length - nv, nv) + ' visible to the customer' : 'No photos in this job yet.';
  }
  function drawSharePhotos() {
    drawShareCount();
    const groups = [['before', 'Before'], ['during', 'During'], ['after', 'After'], ['', 'No stage']];
    $('share-photos').innerHTML = groups.map(([k, label]) => {
      const ps = sharePhotos.filter((p) => (p.stage || '') === k);
      if (!ps.length) return '';
      return '<div class="gal-day">' + label + ' · ' + ps.length + '</div><div class="thumb-grid">' + ps.map((p) =>
        '<div class="sh-cell"><div class="sh-tile' + (p.shown ? ' shown' : '') + (p.isVideo ? ' video' : '') + '" data-pid="' + esc(p.id) + '" role="button" aria-pressed="' + p.shown + '"><img alt="" data-tid="' + esc(p.id) + '">' + (p.isVideo ? '<span class="play">▶</span>' : '') +
        '<span class="eye">' + (p.shown ? '✓ Visible' : 'Hidden') + '</span></div><button class="stage-chip" data-for="' + esc(p.id) + '">✎ Change stage</button>' +
        '<button class="del-chip" data-del="' + esc(p.id) + '" aria-label="Delete this ' + (p.isVideo ? 'video' : 'photo') + '">🗑 Delete</button></div>').join('') + '</div>';
    }).join('');
    queueThumbs(sharePhotos.map((p) => p.id));
  }
  async function savePhotoChange(p, change) {
    const old = { stage: p.stage, shown: p.shown };
    Object.assign(p, change);
    const tileEl = () => $('share-photos').querySelector('.sh-tile[data-pid="' + p.id + '"]');
    if ('stage' in change) drawSharePhotos();
    else {
      const t = tileEl();
      if (t) { t.classList.toggle('shown', p.shown); t.setAttribute('aria-pressed', p.shown); t.querySelector('.eye').textContent = p.shown ? '✓ Visible' : 'Hidden'; }
      drawShareCount();
    }
    if (tileEl()) tileEl().classList.add('busy');
    try {
      const r = await api('setPhoto', Object.assign({ id: p.id }, change), { timeout: 30000 });
      Object.assign(p, { stage: r.photo.stage, shown: r.photo.shown });
    } catch (err) {
      Object.assign(p, old);
      toast(err.code === 'network' ? 'No signal — change not saved' : 'Could not save: ' + err.message);
      drawSharePhotos();
    } finally { if (tileEl()) tileEl().classList.remove('busy'); }
  }

  // Tapping a photo only shows/hides it. Changing the stage needs the separate button + a choice,
  // so a tap near the bottom of a photo can never move it by accident.
  let stagePhoto = null;
  $('share-photos').addEventListener('click', (e) => {
    const del = e.target.closest('.del-chip');
    if (del) {
      const p = sharePhotos.find((x) => x.id === del.dataset.del); if (!p) return;
      askDeletePhoto(p, shareJob, () => { sharePhotos = sharePhotos.filter((x) => x.id !== p.id); drawSharePhotos(); queueThumbs(sharePhotos.map((x) => x.id)); });
      return;
    }
    const chip = e.target.closest('.stage-chip');
    const tile = chip ? $('share-photos').querySelector('.sh-tile[data-pid="' + chip.dataset.for + '"]') : e.target.closest('.sh-tile');
    if (!tile || tile.classList.contains('busy')) return;
    const p = sharePhotos.find((x) => x.id === tile.dataset.pid); if (!p) return;
    if (chip) {
      stagePhoto = p;
      document.querySelectorAll('#stage-choices button').forEach((b) => b.classList.toggle('on', b.dataset.s === (p.stage || '')));
      $('toast').hidden = true;
      $('stage-sheet').hidden = false;
      return;
    }
    savePhotoChange(p, { shown: !p.shown });
  });
  $('stage-choices').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-s]'); if (!b || !stagePhoto) return;
    const p = stagePhoto; stagePhoto = null;
    $('stage-sheet').hidden = true;
    if ((p.stage || '') !== b.dataset.s) savePhotoChange(p, { stage: b.dataset.s });
  });
  $('stage-cancel').addEventListener('click', () => { stagePhoto = null; $('stage-sheet').hidden = true; });
  $('stage-sheet').addEventListener('click', (e) => { if (e.target === $('stage-sheet')) { stagePhoto = null; $('stage-sheet').hidden = true; } });

  $('share-create').addEventListener('click', async () => {
    $('share-create').disabled = true;
    try {
      const r = await api('share', { jobId: shareJob.id });
      shareToken = r.token; drawShareLink();
      toast(sharePhotos.some((p) => p.shown) ? 'Link created' : 'Link created. Now tap the photos the customer should see.', 4000);
    } catch (e) { toast(e.code === 'network' ? 'No signal. Try again.' : e.message); }
    finally { $('share-create').disabled = false; }
  });
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); return true; } catch (e) {
      const i = $('share-url'); i.focus(); i.select();
      try { return document.execCommand('copy'); } catch (e2) { return false; }
    }
  }
  $('share-copy').addEventListener('click', async () => { toast((await copyText(customerUrl(shareToken))) ? 'Link copied' : 'Press and hold the link to copy it'); });
  $('share-send').addEventListener('click', async () => {
    if (!sharePhotos.some((p) => p.shown) && !confirm('No photos are visible to the customer yet. Send the link anyway?')) return;
    const url = customerUrl(shareToken);
    const text = 'Hi ' + shareJob.customer + ', here are the photos of your project from Attic Safe:';
    if (navigator.share) {
      try { await navigator.share({ title: 'Your Attic Safe project photos', text, url }); } catch (e) { /* cancelled */ }
    } else {
      location.href = 'sms:?&body=' + encodeURIComponent(text + ' ' + url);
    }
  });
  $('share-off').addEventListener('click', async () => {
    if (!confirm('Turn off this link? The customer will not be able to open it anymore. (You can make a new link later.)')) return;
    try { await api('unshare', { jobId: shareJob.id }); shareToken = ''; drawShareLink(); toast('Link turned off'); }
    catch (e) { toast(e.code === 'network' ? 'No signal. Try again.' : e.message); }
  });

  /* ---------------- start ---------------- */
  function startApp() { setRoot('jobs'); updateQueueUI(); kickQueue(); openPendingJob(); }
  takeJobLink();

  drawPin();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  DB.open().then(cleanup).catch(() => {}).finally(() => {
    if (!apiReady()) {
      setRoot('login');
      $('login-error').textContent = 'Setup needed: paste the Web app URL into config.js';
    } else if (session) startApp();
    else setRoot('login');
  });

  // for automated tests
  window.__atticsafe = { DB, processQueue, queueCounts, get session() { return session; } };
})();
