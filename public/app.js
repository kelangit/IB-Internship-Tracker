import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  setDoc,
  deleteDoc,
  addDoc,
  query,
  where,
  onSnapshot
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';

const standaloneUrl = new URL(window.location.href);
if (standaloneUrl.hostname === '127.0.0.1') {
  standaloneUrl.hostname = 'localhost';
  window.location.replace(standaloneUrl.toString());
}

const STATUS_META = {
  saved: { label: 'Saved' },
  applied: { label: 'Applied' },
  hirevue: { label: 'HireVue / OA' },
  first_round: { label: 'First Round' },
  superday: { label: 'Superday' },
  offer: { label: 'Offer' },
  rejected: { label: 'Rejected' }
};

const PIPELINE_COLS = ['saved', 'applied', 'hirevue', 'first_round', 'superday', 'offer'];

const state = {
  postings: [],
  customPostings: [],
  applications: new Map(),
  meta: null,
  user: null,
  cycle: 'All',
  tier: 'All',
  region: 'All',
  windowFilter: 'All',
  statusFilter: 'All',
  search: '',
  sort: 'deadline',
  view: 'grid'
};

let db = null;
let auth = null;
let unsubApps = null;
let unsubCustom = null;
let toastTimer = null;

function handleFirestoreError(error, operationType, path) {
  const u = auth?.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid || null,
      email: u?.email || null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId || null,
      providerInfo: u?.providerData?.map((p) => ({
        providerId: p.providerId,
        email: p.email
      })) || []
    }
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  showBanner(`Sync error: ${errInfo.error}`, true);
  throw new Error(JSON.stringify(errInfo));
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '#';
  } catch {
    return '#';
  }
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function showBanner(message, isError = false, includeOpenLink = false) {
  const slot = document.getElementById('bannerSlot');
  if (!slot) return;
  if (!message) {
    slot.innerHTML = '';
    return;
  }
  const action = includeOpenLink
    ? `<a class="btn btn-sm btn-primary" href="${escapeHtml(standaloneUrl.toString())}" target="_blank" rel="noopener noreferrer">Open in Browser to Sign In</a>`
    : `<button type="button" class="btn btn-sm btn-ghost" id="dismissBannerBtn">Dismiss</button>`;
  slot.innerHTML = `<div class="notice-banner${isError ? ' error' : ''}"><span>${escapeHtml(message)}</span>${action}</div>`;
  document.getElementById('dismissBannerBtn')?.addEventListener('click', () => {
    slot.innerHTML = '';
  });
}

function daysUntil(isoDate) {
  if (!isoDate) return null;
  const target = Date.parse(`${isoDate}T23:59:59Z`);
  if (Number.isNaN(target)) return null;
  return Math.ceil((target - Date.now()) / (1000 * 60 * 60 * 24));
}

function deadlineBadgeInfo(p) {
  const d = daysUntil(p.deadlineDate);
  if (d === null) return { text: p.windowStatus || 'Rolling', urgent: false };
  if (d < 0) return { text: 'Check portal', urgent: false };
  if (d === 0) return { text: 'Due Today', urgent: true };
  if (d <= 30) return { text: `${d}d left`, urgent: true };
  if (d <= 90) return { text: `${d}d left`, urgent: false };
  return { text: p.deadlineDate, urgent: false };
}

function windowBadgeClass(status) {
  if (status === 'Open Now') return 'badge-open';
  if (status === 'Opening Soon') return 'badge-soon';
  if (status === 'Rolling') return 'badge-brass';
  return '';
}

function getAllPostings() {
  const custom = state.customPostings.map((c) => ({
    id: `custom_${c.id}`,
    customDocId: c.id,
    isCustom: true,
    bank: c.bank,
    tier: c.tier,
    title: c.title,
    region: c.region,
    location: c.location || c.region,
    cycle: c.cycle,
    programType: 'Custom IB Internship',
    group: c.group || 'Investment Banking',
    windowStatus: 'Open Now',
    deadlineDate: c.deadlineDate || '',
    deadlineLabel: c.deadlineLabel || (c.deadlineDate ? `Due ${c.deadlineDate}` : 'Custom deadline'),
    graduationTarget: `Cycle ${c.cycle}`,
    compensation: 'See posting',
    languages: 'See posting',
    assessment: 'Check official portal',
    requirements: c.requirementsText ? c.requirementsText.split(/\n+/).filter(Boolean) : ['Custom posting added to your tracker.'],
    url: c.url,
    monogram: (c.bank || 'IB').slice(0, 3).toUpperCase(),
    color: '#0b1628'
  }));
  return [...custom, ...state.postings];
}

function getApp(postingId) {
  return state.applications.get(postingId) || null;
}

function getFilteredPostings() {
  const all = getAllPostings();
  const q = state.search.trim().toLowerCase();
  const list = all.filter((p) => {
    if (state.cycle !== 'All' && p.cycle !== state.cycle) return false;
    if (state.tier !== 'All' && p.tier !== state.tier) return false;
    if (state.region !== 'All' && p.region !== state.region) return false;
    if (state.windowFilter !== 'All' && p.windowStatus !== state.windowFilter) return false;
    const app = getApp(p.id);
    if (state.statusFilter === 'tracked' && !app) return false;
    if (state.statusFilter !== 'All' && state.statusFilter !== 'tracked' && app?.status !== state.statusFilter) return false;
    if (q) {
      const hay = [
        p.bank, p.tier, p.title, p.region, p.location, p.cycle, p.group,
        p.deadlineLabel, p.graduationTarget, p.languages, p.assessment,
        ...(p.requirements || []),
        app?.notes || ''
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const regionOrder = {
    'United States': 1,
    Canada: 2,
    'Hong Kong': 3,
    Singapore: 4,
    'Shanghai / China': 5,
    Taiwan: 6
  };

  list.sort((a, b) => {
    if (state.sort === 'bank') {
      return a.bank.localeCompare(b.bank) || a.region.localeCompare(b.region);
    }
    if (state.sort === 'region') {
      return (regionOrder[a.region] || 9) - (regionOrder[b.region] || 9) || a.bank.localeCompare(b.bank);
    }
    if (state.sort === 'cycle') {
      return a.cycle.localeCompare(b.cycle) || (a.deadlineDate || '9999').localeCompare(b.deadlineDate || '9999');
    }
    // deadline soonest first
    const da = a.deadlineDate || '9999-12-31';
    const dbDate = b.deadlineDate || '9999-12-31';
    if (da !== dbDate) return da.localeCompare(dbDate);
    return a.bank.localeCompare(b.bank);
  });

  return list;
}

function updateKPIs(filtered) {
  const all = getAllPostings();
  const byRegionTier = all.filter((p) => {
    if (state.region !== 'All' && p.region !== state.region) return false;
    if (state.tier !== 'All' && p.tier !== state.tier) return false;
    return true;
  });

  const setTxt = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };

  setTxt('cyc-All', byRegionTier.length);
  setTxt('cyc-2027', byRegionTier.filter((p) => p.cycle === '2027').length);
  setTxt('cyc-2028', byRegionTier.filter((p) => p.cycle === '2028').length);
  setTxt('cyc-2029', byRegionTier.filter((p) => p.cycle === '2029').length);

  const openCount = filtered.filter((p) => p.windowStatus === 'Open Now' || p.windowStatus === 'Rolling').length;
  const totalOpen = all.filter((p) => p.windowStatus === 'Open Now' || p.windowStatus === 'Rolling').length;
  const apps = [...state.applications.values()];
  const appliedCount = apps.filter((a) => ['applied', 'hirevue', 'first_round', 'superday', 'offer'].includes(a.status)).length;
  const superdayCount = apps.filter((a) => a.status === 'superday' || a.status === 'offer').length;

  setTxt('openNowTag', `${totalOpen} Open / Rolling Now`);
  setTxt('kpiTotal', filtered.length);
  setTxt('kpiTotalSub', `of ${all.length} IB internships`);
  setTxt('kpiOpen', openCount);
  setTxt('kpiTracked', apps.length);
  setTxt('kpiApplied', appliedCount);
  setTxt('kpiSuperdaySub', `${superdayCount} superday / offer`);
  setTxt('kpiBanks', new Set(filtered.map((p) => p.bank)).size);

  const resEl = document.getElementById('resultsSummary');
  if (resEl) {
    resEl.innerHTML = `Showing <strong>${filtered.length}</strong> of ${all.length} Investment Banking internships`;
  }
}

function statusSelectHtml(postingId, currentStatus) {
  const opts = [['', 'Track…'], ...Object.entries(STATUS_META).map(([k, v]) => [k, v.label])];
  return `
    <select class="status-select" data-posting-status="${escapeHtml(postingId)}" data-status="${escapeHtml(currentStatus || '')}" aria-label="Application status">
      ${opts.map(([val, lbl]) => `<option value="${escapeHtml(val)}"${val === (currentStatus || '') ? ' selected' : ''}>${escapeHtml(lbl)}</option>`).join('')}
    </select>
  `;
}

function renderCards(list) {
  return `<div class="cards-grid">${list.map((p) => {
    const app = getApp(p.id);
    const dl = deadlineBadgeInfo(p);
    const topReqs = (p.requirements || []).slice(0, 2);
    return `
      <article class="ib-card" data-open-posting="${escapeHtml(p.id)}">
        <div class="card-head">
          <div class="bank-block">
            <div class="monogram" style="background:${escapeHtml(p.color || '#0b1628')}">${escapeHtml(p.monogram || 'IB')}</div>
            <div style="min-width:0;">
              <div class="bank-name">${escapeHtml(p.bank)}</div>
              <div class="bank-loc">${escapeHtml(p.region)} · ${escapeHtml(p.location)}</div>
            </div>
          </div>
          <span class="badge ${windowBadgeClass(p.windowStatus)}">${escapeHtml(p.windowStatus)}</span>
        </div>

        <h3 class="role-title">${escapeHtml(p.title)}</h3>

        <div class="badge-row">
          <span class="badge badge-cycle">${escapeHtml(p.cycle)}</span>
          <span class="badge badge-brass">${escapeHtml(p.tier)}</span>
          <span class="badge">${escapeHtml(p.group)}</span>
          ${p.compensation && p.compensation !== 'See posting' ? `<span class="badge">${escapeHtml(p.compensation)}</span>` : ''}
        </div>

        <div class="deadline-box">
          <span class="deadline-label">Deadline: ${escapeHtml(p.deadlineLabel)}</span>
          <span class="deadline-mono${dl.urgent ? ' urgent' : ''}">${escapeHtml(dl.text)}</span>
        </div>

        <ul class="req-preview">
          ${topReqs.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
        </ul>

        <div class="card-foot">
          ${statusSelectHtml(p.id, app?.status || '')}
          <a class="btn btn-primary btn-sm" href="${escapeHtml(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer" data-stop-prop>Apply ↗</a>
        </div>
      </article>
    `;
  }).join('')}</div>`;
}

function renderTable(list) {
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Bank / Tier</th>
            <th>Program &amp; Group</th>
            <th>Region / City</th>
            <th>Cycle</th>
            <th>Deadline</th>
            <th>Key Requirements</th>
            <th>Status</th>
            <th>Portal</th>
          </tr>
        </thead>
        <tbody>
          ${list.map((p) => {
            const app = getApp(p.id);
            const dl = deadlineBadgeInfo(p);
            return `
              <tr data-open-posting="${escapeHtml(p.id)}">
                <td>
                  <strong style="color:var(--text)">${escapeHtml(p.bank)}</strong>
                  <div style="font-size:0.72rem;color:var(--brass-text);font-weight:600;">${escapeHtml(p.tier)}</div>
                </td>
                <td>
                  <strong style="color:var(--text)">${escapeHtml(p.title)}</strong>
                  <div style="font-size:0.74rem;color:var(--text-muted);">${escapeHtml(p.group)}</div>
                </td>
                <td>
                  <strong style="color:var(--text)">${escapeHtml(p.region)}</strong>
                  <div style="font-size:0.73rem;color:var(--text-muted);">${escapeHtml(p.location)}</div>
                </td>
                <td><span class="badge badge-cycle">${escapeHtml(p.cycle)}</span></td>
                <td>
                  <span class="badge ${windowBadgeClass(p.windowStatus)}" style="margin-bottom:4px;">${escapeHtml(dl.text)}</span>
                  <div style="font-size:0.74rem;color:var(--text-secondary);">${escapeHtml(p.deadlineLabel)}</div>
                </td>
                <td style="max-width:250px;font-size:0.76rem;">
                  ${escapeHtml((p.requirements || [])[0] || p.graduationTarget)}
                </td>
                <td>${statusSelectHtml(p.id, app?.status || '')}</td>
                <td><a class="btn btn-primary btn-sm" href="${escapeHtml(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer" data-stop-prop>Apply ↗</a></td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderPipeline() {
  if (!state.user) {
    return `
      <div class="empty-state">
        <h3>Sign in to sync your Investment Banking pipeline</h3>
        <p style="margin-bottom:14px;">Track Saved, Applied, HireVue/OA, First Round, Superday, and Offer stages across your phone and laptop.</p>
        <button type="button" class="btn btn-primary" id="pipelineSignInBtn">Sign in with Google</button>
      </div>
    `;
  }
  const byId = new Map(getAllPostings().map((p) => [p.id, p]));
  return `<div class="pipeline-board">${PIPELINE_COLS.map((st) => {
    const items = [...state.applications.values()]
      .filter((a) => a.status === st)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return `
      <div class="pipeline-col">
        <div class="pipeline-col-head">
          <span>${STATUS_META[st].label}</span>
          <span class="count-pill">${items.length}</span>
        </div>
        ${items.length ? items.map((app) => {
          const p = byId.get(app.postingId);
          return `
            <div class="pipeline-item" data-open-posting="${escapeHtml(app.postingId)}">
              <div style="font-size:0.72rem;font-weight:700;color:var(--brass-text);">${escapeHtml(p?.bank || app.bank || 'Bank')}</div>
              <div style="font-size:0.82rem;font-weight:700;color:var(--text);line-height:1.28;">${escapeHtml(p?.title || app.title || app.postingId)}</div>
              ${app.nextStepDate ? `<div style="font-size:0.71rem;color:var(--green);font-weight:600;">Next: ${escapeHtml(app.nextStepDate)}</div>` : ''}
              ${app.notes ? `<div style="font-size:0.71rem;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(app.notes)}</div>` : ''}
            </div>
          `;
        }).join('') : `<div class="pipeline-empty">No roles in ${STATUS_META[st].label}</div>`}
      </div>
    `;
  }).join('')}</div>`;
}

function render() {
  const filtered = getFilteredPostings();
  updateKPIs(filtered);
  const vp = document.getElementById('postingsViewport');
  if (!vp) return;

  if (state.view === 'pipeline') {
    vp.innerHTML = renderPipeline();
    document.getElementById('pipelineSignInBtn')?.addEventListener('click', ensureSignedIn);
  } else if (!filtered.length) {
    vp.innerHTML = `
      <div class="empty-state">
        <h3>No Investment Banking internships match your filters</h3>
        <p>Try widening your cycle year, region, bank tier, or search keyword.</p>
      </div>
    `;
  } else {
    vp.innerHTML = state.view === 'grid' ? renderCards(filtered) : renderTable(filtered);
  }

  vp.querySelectorAll('[data-open-posting]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-stop-prop]') || e.target.closest('.status-select')) return;
      openDetailDrawer(el.dataset.openPosting);
    });
  });

  vp.querySelectorAll('.status-select').forEach((sel) => {
    sel.addEventListener('click', (e) => e.stopPropagation());
    sel.addEventListener('change', async (e) => {
      const id = sel.dataset.postingStatus;
      const val = e.target.value;
      const p = getAllPostings().find((x) => x.id === id);
      if (!val) {
        await removeApplication(id);
      } else {
        await saveApplication(p, { status: val });
      }
      sel.dataset.status = val;
    });
  });
}

async function ensureSignedIn() {
  if (!auth) {
    showBanner('Authentication is not configured in this environment.', true);
    return null;
  }
  if (auth.currentUser) return auth.currentUser;
  if (window.self !== window.top) {
    showBanner('Sign in opens in a standalone browser window when embedded.', false, true);
  }
  try {
    const cred = await signInWithPopup(auth, new GoogleAuthProvider());
    showToast(`Signed in as ${cred.user.displayName || cred.user.email}`);
    showBanner('');
    return cred.user;
  } catch (err) {
    const code = err?.code || '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      showBanner('Pop-up sign-in was blocked or cancelled. Open this page in your browser to sign in with Google.', false, true);
    } else {
      showBanner(`Sign-in failed: ${err?.message || code}`, true);
    }
    return null;
  }
}

async function saveApplication(posting, updates) {
  const user = await ensureSignedIn();
  if (!user || !db || !posting) return;
  const docId = `${user.uid}__${posting.id}`;
  const existing = getApp(posting.id) || {};
  const payload = {
    ownerId: user.uid,
    postingId: posting.id,
    bank: String(posting.bank || '').slice(0, 120),
    title: String(posting.title || '').slice(0, 240),
    status: updates.status || existing.status || 'saved',
    notes: String(updates.notes ?? existing.notes ?? '').slice(0, 2000),
    appliedDate: String(updates.appliedDate ?? existing.appliedDate ?? (updates.status === 'applied' ? new Date().toISOString().slice(0, 10) : '')).slice(0, 20),
    nextStepDate: String(updates.nextStepDate ?? existing.nextStepDate ?? '').slice(0, 20),
    updatedAt: new Date().toISOString()
  };
  try {
    await setDoc(doc(db, 'applications', docId), payload, { merge: true });
    state.applications.set(posting.id, payload);
    showToast(`Saved: ${STATUS_META[payload.status]?.label || 'Updated'}`);
    render();
  } catch (err) {
    handleFirestoreError(err, 'write', `applications/${docId}`);
  }
}

async function removeApplication(postingId) {
  if (!state.user || !db) return;
  const docId = `${state.user.uid}__${postingId}`;
  try {
    await deleteDoc(doc(db, 'applications', docId));
    state.applications.delete(postingId);
    showToast('Removed from pipeline');
    render();
  } catch (err) {
    handleFirestoreError(err, 'delete', `applications/${docId}`);
  }
}

async function deleteCustomPosting(customDocId) {
  if (!state.user || !db || !customDocId) return;
  try {
    await deleteDoc(doc(db, 'customPostings', customDocId));
    state.applications.delete(`custom_${customDocId}`);
    closeDetailDrawer();
    showToast('Custom posting deleted');
  } catch (err) {
    handleFirestoreError(err, 'delete', `customPostings/${customDocId}`);
  }
}

function openDetailDrawer(postingId) {
  const p = getAllPostings().find((x) => x.id === postingId);
  if (!p) return;
  const app = getApp(postingId);
  const dl = deadlineBadgeInfo(p);

  document.getElementById('drawerBank').textContent = `${p.bank} · ${p.tier} · ${p.region}`;
  document.getElementById('drawerTitle').textContent = p.title;

  document.getElementById('drawerBody').innerHTML = `
    <div class="badge-row">
      <span class="badge ${windowBadgeClass(p.windowStatus)}">${escapeHtml(p.windowStatus)}</span>
      <span class="badge badge-cycle">Cycle ${escapeHtml(p.cycle)}</span>
      <span class="badge badge-brass">${escapeHtml(p.group)}</span>
    </div>

    <div class="deadline-box">
      <span class="deadline-label">Deadline: ${escapeHtml(p.deadlineLabel)}</span>
      <span class="deadline-mono${dl.urgent ? ' urgent' : ''}">${escapeHtml(dl.text)}</span>
    </div>

    <div class="detail-kv">
      <div><span>Office / City</span><strong>${escapeHtml(p.location)}</strong></div>
      <div><span>Target Class</span><strong>${escapeHtml(p.graduationTarget)}</strong></div>
      <div><span>Compensation</span><strong>${escapeHtml(p.compensation)}</strong></div>
      <div><span>Languages</span><strong>${escapeHtml(p.languages)}</strong></div>
      <div style="grid-column:1 / -1;"><span>Process &amp; Assessment</span><strong>${escapeHtml(p.assessment)}</strong></div>
    </div>

    <div>
      <div style="font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--text-muted);margin-bottom:8px;">Job Requirements</div>
      <ul class="req-full-list">
        ${(p.requirements || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
      </ul>
    </div>

    <hr class="divider" />

    <div class="field">
      <label for="dStatus">My Pipeline Stage</label>
      <select id="dStatus" class="select">
        <option value="">Not tracked</option>
        ${Object.entries(STATUS_META).map(([k, v]) => `<option value="${k}"${app?.status === k ? ' selected' : ''}>${v.label}</option>`).join('')}
      </select>
    </div>

    <div class="form-grid">
      <div class="field">
        <label for="dApplied">Applied Date</label>
        <input id="dApplied" class="input" type="date" value="${escapeHtml(app?.appliedDate || '')}" />
      </div>
      <div class="field">
        <label for="dNextStep">HireVue / Superday Date</label>
        <input id="dNextStep" class="input" type="date" value="${escapeHtml(app?.nextStepDate || '')}" />
      </div>
    </div>

    <div class="field">
      <label for="dNotes">Networking, Coffee Chats &amp; Prep Notes</label>
      <textarea id="dNotes" class="textarea" maxlength="2000" placeholder="Banker contacts, referral status, technical prep notes...">${escapeHtml(app?.notes || '')}</textarea>
    </div>
  `;

  document.getElementById('drawerFoot').innerHTML = `
    ${p.isCustom ? `<button type="button" class="btn btn-ghost" style="margin-right:auto;color:var(--crimson);" id="drawerDeleteBtn">Delete</button>` : ''}
    <button type="button" class="btn" id="drawerSaveBtn">Save Tracking</button>
    <a class="btn btn-primary" href="${escapeHtml(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer">Apply on Official Portal ↗</a>
  `;

  document.getElementById('drawerSaveBtn').addEventListener('click', async () => {
    const st = document.getElementById('dStatus').value;
    if (!st) {
      await removeApplication(p.id);
    } else {
      await saveApplication(p, {
        status: st,
        appliedDate: document.getElementById('dApplied').value,
        nextStepDate: document.getElementById('dNextStep').value,
        notes: document.getElementById('dNotes').value
      });
    }
    closeDetailDrawer();
  });

  document.getElementById('drawerDeleteBtn')?.addEventListener('click', () => {
    deleteCustomPosting(p.customDocId);
  });

  const ov = document.getElementById('detailOverlay');
  ov.classList.add('open');
  ov.setAttribute('aria-hidden', 'false');
}

function closeDetailDrawer() {
  const ov = document.getElementById('detailOverlay');
  ov.classList.remove('open');
  ov.setAttribute('aria-hidden', 'true');
}

function openCustomModal() {
  const ov = document.getElementById('customModalOverlay');
  ov.classList.add('open');
  ov.setAttribute('aria-hidden', 'false');
}

function closeCustomModal() {
  const ov = document.getElementById('customModalOverlay');
  ov.classList.remove('open');
  ov.setAttribute('aria-hidden', 'true');
}

function exportCsv() {
  const rows = getFilteredPostings();
  if (!rows.length) {
    showToast('No postings to export');
    return;
  }
  const cols = ['Bank', 'Tier', 'Title', 'Cycle', 'Region', 'Location', 'Group', 'Window', 'Deadline', 'Graduation Target', 'Compensation', 'My Status', 'Applied Date', 'Notes', 'URL'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.map(esc).join(',')];
  for (const p of rows) {
    const app = getApp(p.id);
    lines.push([
      p.bank, p.tier, p.title, p.cycle, p.region, p.location, p.group,
      p.windowStatus, p.deadlineLabel, p.graduationTarget, p.compensation,
      app?.status || '', app?.appliedDate || '', app?.notes || '', p.url
    ].map(esc).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `ib-internships-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast(`Exported ${rows.length} IB postings`);
}

function setView(mode) {
  state.view = mode;
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === mode));
  document.querySelectorAll('.mobile-nav-btn').forEach((b) => {
    if (['grid', 'table', 'pipeline'].includes(b.dataset.mob)) {
      b.classList.toggle('active', b.dataset.mob === mode);
    }
  });
  render();
}

function renderAuthArea(user) {
  const wrap = document.getElementById('authArea');
  if (!wrap) return;
  if (!user) {
    wrap.innerHTML = `<button type="button" class="btn btn-primary btn-sm" id="signInBtn">Sign in</button>`;
    document.getElementById('signInBtn')?.addEventListener('click', ensureSignedIn);
    return;
  }
  const initial = (user.displayName || user.email || 'U').slice(0, 1).toUpperCase();
  const avatar = user.photoURL
    ? `<img src="${escapeHtml(user.photoURL)}" alt="" class="user-avatar" />`
    : `<span class="user-avatar">${escapeHtml(initial)}</span>`;
  const first = (user.displayName || user.email || 'Account').split(' ')[0];
  wrap.innerHTML = `
    <button type="button" class="user-pill" id="signOutBtn" title="Sign out (${escapeHtml(user.email || '')})">
      ${avatar}
      <span class="hide-mobile">${escapeHtml(first)}</span>
    </button>
  `;
  document.getElementById('signOutBtn')?.addEventListener('click', async () => {
    await signOut(auth);
    showToast('Signed out');
  });
}

async function loadCatalog() {
  try {
    const res = await fetch('/api/postings');
    const data = await res.json();
    state.postings = Array.isArray(data.postings) ? data.postings : [];
    state.meta = data.meta || null;
    render();
  } catch (err) {
    showBanner('Could not load IB postings. Please refresh.', true);
    console.error(err);
  }
}

async function initFirebase() {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) return;
    const cfg = await res.json();
    const app = initializeApp(cfg);
    auth = getAuth(app);
    db = getFirestore(app, cfg.firestoreDatabaseId);

    onAuthStateChanged(auth, (user) => {
      state.user = user;
      renderAuthArea(user);

      unsubApps?.();
      unsubCustom?.();
      unsubApps = null;
      unsubCustom = null;

      if (!user) {
        state.applications.clear();
        state.customPostings = [];
        render();
        return;
      }

      const appsQ = query(collection(db, 'applications'), where('ownerId', '==', user.uid));
      unsubApps = onSnapshot(
        appsQ,
        (snap) => {
          state.applications.clear();
          snap.forEach((d) => {
            const data = d.data();
            if (data.postingId) state.applications.set(data.postingId, data);
          });
          render();
        },
        (err) => handleFirestoreError(err, 'list', 'applications')
      );

      const customQ = query(collection(db, 'customPostings'), where('ownerId', '==', user.uid));
      unsubCustom = onSnapshot(
        customQ,
        (snap) => {
          state.customPostings = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
          render();
        },
        (err) => handleFirestoreError(err, 'list', 'customPostings')
      );
    });
  } catch (err) {
    console.warn('Firebase init warning:', err.message);
  }
}

function initTheme() {
  const saved = localStorage.getItem('ib_theme');
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  document.documentElement.setAttribute('data-theme', saved || (prefersDark ? 'dark' : 'light'));
  document.getElementById('themeToggle')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('ib_theme', next);
  });
}

function bindEvents() {
  document.querySelectorAll('#cycleTabs .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.cycle = btn.dataset.cycle;
      document.querySelectorAll('#cycleTabs .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });

  document.querySelectorAll('#tierTabs .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tier = btn.dataset.tier;
      document.querySelectorAll('#tierTabs .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });

  document.querySelectorAll('#regionChips .chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.region = btn.dataset.region;
      document.querySelectorAll('#regionChips .chip').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });

  document.getElementById('searchInput')?.addEventListener('input', (e) => {
    state.search = e.target.value;
    render();
  });

  document.getElementById('windowFilter')?.addEventListener('change', (e) => {
    state.windowFilter = e.target.value;
    render();
  });

  document.getElementById('statusFilter')?.addEventListener('change', (e) => {
    state.statusFilter = e.target.value;
    render();
  });

  document.getElementById('sortSelect')?.addEventListener('change', (e) => {
    state.sort = e.target.value;
    render();
  });

  document.getElementById('resetBtn')?.addEventListener('click', () => {
    state.cycle = 'All';
    state.tier = 'All';
    state.region = 'All';
    state.windowFilter = 'All';
    state.statusFilter = 'All';
    state.search = '';
    state.sort = 'deadline';
    document.getElementById('searchInput').value = '';
    document.getElementById('windowFilter').value = 'All';
    document.getElementById('statusFilter').value = 'All';
    document.getElementById('sortSelect').value = 'deadline';
    document.querySelectorAll('#cycleTabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.cycle === 'All'));
    document.querySelectorAll('#tierTabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.tier === 'All'));
    document.querySelectorAll('#regionChips .chip').forEach((b) => b.classList.toggle('active', b.dataset.region === 'All'));
    render();
  });

  document.getElementById('exportCsvBtn')?.addEventListener('click', exportCsv);
  document.getElementById('addCustomBtn')?.addEventListener('click', openCustomModal);
  document.getElementById('signInBtn')?.addEventListener('click', ensureSignedIn);

  document.getElementById('closeDrawerBtn')?.addEventListener('click', closeDetailDrawer);
  document.getElementById('detailOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'detailOverlay') closeDetailDrawer();
  });

  document.getElementById('closeCustomModalBtn')?.addEventListener('click', closeCustomModal);
  document.getElementById('cancelCustomBtn')?.addEventListener('click', closeCustomModal);
  document.getElementById('customModalOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'customModalOverlay') closeCustomModal();
  });

  document.getElementById('customForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const user = await ensureSignedIn();
    if (!user || !db) return;
    const now = new Date().toISOString();
    const data = {
      ownerId: user.uid,
      bank: document.getElementById('cBank').value.trim().slice(0, 120),
      tier: document.getElementById('cTier').value,
      title: document.getElementById('cTitle').value.trim().slice(0, 240),
      region: document.getElementById('cRegion').value,
      location: document.getElementById('cLocation').value.trim().slice(0, 160),
      cycle: document.getElementById('cCycle').value,
      group: document.getElementById('cGroup').value.trim().slice(0, 100),
      deadlineDate: document.getElementById('cDeadlineDate').value.trim().slice(0, 20),
      deadlineLabel: document.getElementById('cDeadlineLabel').value.trim().slice(0, 120),
      url: document.getElementById('cUrl').value.trim().slice(0, 1000),
      requirementsText: document.getElementById('cReqs').value.trim().slice(0, 1500),
      createdAt: now,
      updatedAt: now
    };
    try {
      await addDoc(collection(db, 'customPostings'), data);
      e.target.reset();
      closeCustomModal();
      showToast('Custom IB posting saved');
    } catch (err) {
      handleFirestoreError(err, 'create', 'customPostings');
    }
  });

  document.querySelectorAll('.mobile-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.mob;
      if (['grid', 'table', 'pipeline'].includes(m)) setView(m);
      if (m === 'add') openCustomModal();
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDetailDrawer();
      closeCustomModal();
    }
  });
}

initTheme();
bindEvents();
loadCatalog();
initFirebase();
