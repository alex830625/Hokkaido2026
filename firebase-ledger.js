// Shared two-person ledger backed by Firebase Auth + Firestore.
// The existing page keeps its index-based UI model; this module syncs it to
// per-document Firestore collections (people / expenses / history) so both
// travellers can add expenses concurrently without overwriting each other.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect,
  getRedirectResult, onAuthStateChanged, signOut,
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import {
  initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, collection, getDoc, onSnapshot, writeBatch, serverTimestamp, updateDoc, setDoc,
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import {
  cloudToLocal, planSync, planIsEmpty, personIdForName,
  expenseFingerprint, historyFingerprint,
} from './ledger-core.js';

const firebaseConfig = {
  apiKey: 'AIzaSyD5xd9IeyVuULxwJUVU5I_plimNMx1C94U',
  authDomain: 'hokkaido2026-10001.firebaseapp.com',
  projectId: 'hokkaido2026-10001',
  storageBucket: 'hokkaido2026-10001.firebasestorage.app',
  messagingSenderId: '350833479072',
  appId: '1:350833479072:web:7663399c42d9f3674228c5',
};
const OWNER_EMAIL = 'alex830625@gmail.com';
const TRIP_ID = 'hokkaido2026';
const IMPORT_SOURCE_KEY = 'hakodate-aomori-cloud-import-source-v1';

const bridge = window.__hokkaidoLedger;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let auth; let db;
try {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch (e) {
    db = getFirestore(app); // offline persistence unsupported: fall back to memory cache
  }
} catch (e) {
  console.error('Firebase init failed', e);
}

const tripRef = () => doc(db, 'trips', TRIP_ID);
const colRef = (name) => collection(db, 'trips', TRIP_ID, name);
const docRef = (name, id) => doc(db, 'trips', TRIP_ID, name, id);

let user = null;
let tripData = null; // null = unknown, false = does not exist
let memberRole = null;
let members = [];
let cloudActive = false;
let localBackup = null; // local ledger snapshot kept while cloud data is shown
let importSource = null;
let unsubs = [];
let cloudDocs = { people: new Map(), expenses: new Map(), history: new Map() };
let baseline = { people: new Map(), expenses: new Map(), history: new Map() };
let dirty = new Set(); // "collection:id" with queued/unacked writes
let pushing = false;
let pushQueued = false;
let syncTimer = null;
let statusText = '本機模式（未登入）';
let pendingRender = false;
let firstLoad = new Set();

function setStatus(text) {
  statusText = text;
  const el = $('cloudStatus');
  if (el) el.textContent = text;
}
function syncStatus() {
  if (!cloudActive) return;
  if (!navigator.onLine) setStatus('☁️ 離線中：變更會先存在這台裝置，連線後自動同步');
  else if (dirty.size || pushing) setStatus('☁️ 同步中…');
  else setStatus('☁️ 已同步（兩人共同帳本）');
}

function renderCloudCard() {
  const box = $('cloudCardBody');
  if (!box) return;
  const email = user?.email || '';
  let html = `<p class="hint" id="cloudStatus" style="margin:0 0 8px">${esc(statusText)}</p>`;
  if (!db) {
    html += '<p class="hint">Firebase 載入失敗，目前使用本機記帳。</p>';
  } else if (!user) {
    html += `<p class="hint">登入後可與旅伴共同記帳、即時同步。未登入時行程與本機記帳仍可使用。</p>
      <button id="cloudSignInBtn" class="btn full" type="button">使用 Google 登入共同帳本</button>`;
  } else if (tripData === false && email.toLowerCase() === OWNER_EMAIL) {
    html += `<p class="hint">已登入 ${esc(email)}。共同帳本尚未建立。</p>
      <button id="cloudCreateBtn" class="btn full" type="button">建立共同帳本</button>`;
  } else if (tripData === false) {
    html += `<p class="hint">已登入 ${esc(email)}，但共同帳本尚未由帳本擁有者建立。</p>`;
  } else if (tripData && !memberRole) {
    if (tripData.partnerEmail && tripData.partnerEmail === email.toLowerCase()) {
      html += `<p class="hint">已登入 ${esc(email)}，你已被邀請加入共同帳本。</p>
        <button id="cloudJoinBtn" class="btn full" type="button">加入共同帳本</button>`;
    } else if (email.toLowerCase() === OWNER_EMAIL) {
      html += `<p class="hint">已登入 ${esc(email)}，成員資料不完整，可修復後繼續。</p>
        <button id="cloudRepairBtn" class="btn full" type="button">修復擁有者成員資料</button>`;
    } else {
      html += `<p class="hint">已登入 ${esc(email)}，但此帳號尚未被邀請加入共同帳本。請請擁有者在帳本中設定你的 Google 信箱。</p>`;
    }
  } else if (memberRole) {
    const memberLine = members.length
      ? members.map((m) => `${esc(m.displayName || m.email)}（${m.role === 'owner' ? '擁有者' : '旅伴'}）`).join('、')
      : esc(email);
    html += `<p class="hint">成員：${memberLine}</p>`;
    const remaining = importRemaining();
    if (remaining.expenses || remaining.history) {
      html += `<button id="cloudImportBtn" class="btn secondary full" type="button" style="margin-bottom:8px">匯入這台裝置的本機帳目到雲端（支出 ${remaining.expenses} 筆、結清 ${remaining.history} 筆）</button>
        <p class="hint">匯入會略過雲端已有的相同帳目，不會刪除本機資料。</p>`;
    }
    if (memberRole === 'owner') {
      const partner = members.find((m) => m.role === 'partner');
      html += `<div class="field" style="margin-top:10px"><label for="partnerEmailInput">旅伴 Google 信箱（邀請加入）</label>
        <input id="partnerEmailInput" type="email" inputmode="email" autocomplete="email"
          placeholder="partner@example.com" value="${esc(tripData?.partnerEmail || '')}"></div>
        <div class="toolbar"><button id="partnerSaveBtn" class="btn secondary" type="button">儲存邀請信箱</button>
        ${partner ? '<button id="partnerRemoveBtn" class="btn danger" type="button">移除旅伴</button>' : ''}</div>
        <p class="hint">旅伴用這個信箱登入後即可加入；換信箱不會自動移除已加入的旅伴。</p>`;
    }
  }
  if (user) {
    html += `<button id="cloudSignOutBtn" class="btn ghost full" type="button" style="margin-top:8px">登出（${esc(email)}）</button>`;
  }
  box.innerHTML = html;
  $('cloudSignInBtn')?.addEventListener('click', signIn);
  $('cloudSignOutBtn')?.addEventListener('click', signOutAndReload);
  $('cloudCreateBtn')?.addEventListener('click', createTrip);
  $('cloudRepairBtn')?.addEventListener('click', repairOwnerMember);
  $('cloudJoinBtn')?.addEventListener('click', joinTrip);
  $('cloudImportBtn')?.addEventListener('click', importLocal);
  $('partnerSaveBtn')?.addEventListener('click', savePartnerEmail);
  $('partnerRemoveBtn')?.addEventListener('click', removePartner);
}

async function signIn() {
  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (['auth/popup-blocked', 'auth/cancelled-popup-request', 'auth/operation-not-supported-in-this-environment'].includes(e.code)) {
      setStatus('登入視窗被阻擋，改用重新導向登入…');
      await signInWithRedirect(auth, provider);
    } else if (e.code !== 'auth/popup-closed-by-user') {
      setStatus(`登入失敗：${e.code || e.message}`);
      bridge.toast('Google 登入失敗');
    }
  }
}

async function signOutAndReload() {
  if (dirty.size && !confirm('尚有未同步的變更，登出後可能遺失。確定登出？')) return;
  stopListeners();
  await signOut(auth);
  location.reload(); // back to the untouched local ledger
}

async function createTrip() {
  try {
    // Sequential writes: security rules cannot see a trip document created
    // in the same batch when evaluating the member document.
    await setDoc(tripRef(), {
      ownerEmail: OWNER_EMAIL, ownerUid: user.uid, partnerEmail: null,
      schemaVersion: 1, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await setDoc(docRef('members', user.uid), {
      email: OWNER_EMAIL, role: 'owner',
      displayName: user.displayName || '', joinedAt: serverTimestamp(),
    });
    bridge.toast('共同帳本已建立');
    await checkAccess();
  } catch (e) { setStatus(`建立失敗：${e.code || e.message}`); }
}

async function repairOwnerMember() {
  try {
    await setDoc(docRef('members', user.uid), {
      email: OWNER_EMAIL, role: 'owner',
      displayName: user.displayName || '', joinedAt: serverTimestamp(),
    });
    await checkAccess();
  } catch (e) { setStatus(`修復失敗：${e.code || e.message}`); }
}

async function joinTrip() {
  try {
    await setDoc(docRef('members', user.uid), {
      email: user.email.toLowerCase(), role: 'partner',
      displayName: user.displayName || '', joinedAt: serverTimestamp(),
    });
    bridge.toast('已加入共同帳本');
    await checkAccess();
  } catch (e) { setStatus(`加入失敗：${e.code || e.message}`); }
}

async function savePartnerEmail() {
  const value = $('partnerEmailInput').value.trim().toLowerCase();
  if (value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) { alert('請輸入正確的電子郵件地址。'); return; }
  if (value === OWNER_EMAIL) { alert('旅伴信箱不能與擁有者相同。'); return; }
  try {
    await updateDoc(tripRef(), { partnerEmail: value || null, updatedAt: serverTimestamp() });
    tripData = { ...tripData, partnerEmail: value || null };
    bridge.toast(value ? '已儲存邀請信箱' : '已清除邀請信箱');
    renderCloudCard(); syncStatus();
  } catch (e) { setStatus(`儲存失敗：${e.code || e.message}`); }
}

async function removePartner() {
  const partner = members.find((m) => m.role === 'partner');
  if (!partner || !confirm(`確定移除旅伴 ${partner.email}？對方將無法再讀寫共同帳本。`)) return;
  try {
    const batch = writeBatch(db);
    batch.delete(docRef('members', partner.id));
    batch.update(tripRef(), { partnerEmail: null, updatedAt: serverTimestamp() });
    await batch.commit();
    bridge.toast('已移除旅伴');
  } catch (e) { setStatus(`移除失敗：${e.code || e.message}`); }
}

function captureLocalLedger() {
  const s = bridge.getState();
  const snapshot = {
    people: [...s.people], peopleIds: [...(s.peopleIds || [])],
    expenses: structuredClone(s.expenses), history: structuredClone(s.history),
    rate: s.rate, capturedAt: new Date().toISOString(),
  };
  localBackup = snapshot;
  importSource = snapshot;
  try { localStorage.setItem(IMPORT_SOURCE_KEY, JSON.stringify(snapshot)); } catch (e) { /* ignore */ }
  window.__cloudActive = true;
  window.__localLedgerBackup = snapshot;
}

function stopListeners() {
  unsubs.forEach((u) => { try { u(); } catch (e) { /* ignore */ } });
  unsubs = [];
}

async function checkAccess() {
  if (!user) return;
  setStatus('☁️ 檢查共同帳本權限…');
  try {
    const tripSnap = await getDoc(tripRef());
    tripData = tripSnap.exists() ? tripSnap.data() : false;
    memberRole = null;
    if (tripData) {
      const memberSnap = await getDoc(docRef('members', user.uid));
      if (memberSnap.exists()) memberRole = memberSnap.data().role;
    }
  } catch (e) {
    tripData = null;
    setStatus(navigator.onLine
      ? `☁️ 無法讀取共同帳本（${e.code || e.message}）。若規則尚未部署，請先部署 firestore.rules。`
      : '☁️ 離線中，無法檢查共同帳本權限；目前使用本機記帳。');
    renderCloudCard();
    return;
  }
  if (memberRole) startListeners();
  else { stopListeners(); setStatus('☁️ 已登入，尚未加入共同帳本'); }
  renderCloudCard();
  if (memberRole) syncStatus();
}

function startListeners() {
  stopListeners();
  if (!cloudActive) firstLoad = new Set();
  const onErr = (e) => setStatus(`☁️ 同步錯誤：${e.code || e.message}`);
  unsubs.push(onSnapshot(tripRef(), (snap) => {
    if (snap.exists()) { tripData = snap.data(); renderCloudCard(); syncStatus(); }
  }, onErr));
  unsubs.push(onSnapshot(colRef('members'), (snap) => {
    members = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (cloudActive && user && !members.some((m) => m.id === user.uid)) {
      bridge.toast('你已被移出共同帳本，將回到本機模式');
      stopListeners();
      setTimeout(() => location.reload(), 1500);
      return;
    }
    renderCloudCard(); syncStatus();
  }, onErr));
  for (const name of ['people', 'expenses', 'history']) {
    unsubs.push(onSnapshot(colRef(name), { includeMetadataChanges: true }, (snap) => {
      firstLoad.add(name);
      cloudDocs[name] = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
      // Refresh baseline from server truth except for our unacked writes.
      for (const [id, data] of cloudDocs[name]) {
        if (!dirty.has(`${name}:${id}`)) baseline[name].set(id, data);
      }
      for (const id of [...baseline[name].keys()]) {
        if (!cloudDocs[name].has(id) && !dirty.has(`${name}:${id}`)) baseline[name].delete(id);
      }
      maybeApplyCloud();
      syncStatus();
    }, onErr));
  }
}

function currentLocal() {
  const s = bridge.getState();
  return { people: s.people, peopleIds: s.peopleIds || [], expenses: s.expenses, history: s.history };
}

function maybeApplyCloud() {
  // Do not clobber unsynced local edits; they will be pushed, then the
  // resulting snapshot (containing both sides) is applied.
  if (dirty.size || pushing) return;
  if (!cloudActive && firstLoad.size < 3) return; // wait for all collections once
  const plan = planSync(baseline, currentLocal(), bridge.getState().rate);
  if (cloudActive && !planIsEmpty(plan)) { schedulePush(); return; }
  if (!cloudActive) captureLocalLedger();
  cloudActive = true;
  const local = cloudToLocal(
    [...cloudDocs.people.values()], [...cloudDocs.expenses.values()], [...cloudDocs.history.values()],
  );
  bridge.applyCloud(local);
  baseline = {
    people: new Map(cloudDocs.people), expenses: new Map(cloudDocs.expenses),
    history: new Map(cloudDocs.history),
  };
  renderLedgerGuarded();
  renderCloudCard();
  syncStatus();
}

function renderLedgerGuarded() {
  const active = document.activeElement;
  const editing = active && (active.closest?.('#expenseForm') || active.closest?.('#peopleSettings')
    || active.id === 'manualRate' || active.id === 'partnerEmailInput');
  if (editing) { pendingRender = true; return; }
  bridge.render();
}
document.addEventListener('focusout', () => {
  if (pendingRender) { pendingRender = false; setTimeout(() => bridge.render(), 50); }
});

function schedulePush() {
  if (!cloudActive) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(pushChanges, 700);
  syncStatus();
}
// Called by the page whenever it saves local state.
window.__cloudNotify = schedulePush;
window.addEventListener('online', () => { syncStatus(); schedulePush(); });
window.addEventListener('offline', syncStatus);

async function pushChanges() {
  if (!cloudActive || !user) return;
  if (pushing) { pushQueued = true; return; }
  const plan = planSync(baseline, currentLocal(), bridge.getState().rate);
  // Keep generated people ids aligned with the UI model.
  const s = bridge.getState();
  if (JSON.stringify(s.peopleIds || []) !== JSON.stringify(plan.peopleIds)) {
    s.peopleIds = plan.peopleIds;
  }
  if (planIsEmpty(plan)) { syncStatus(); return; }
  pushing = true;
  syncStatus();
  const batch = writeBatch(db);
  const touched = [];
  const stamp = (name, upsert, extra = {}) => {
    const prev = baseline[name].get(upsert.id);
    const body = {
      ...upsert.body, ...extra,
      createdBy: prev?.createdBy || user.uid,
      createdAt: prev?.createdAt || serverTimestamp(),
      updatedBy: user.uid, updatedAt: serverTimestamp(),
    };
    if (prev) {
      // Partial update so server-side createdBy/createdAt/source are preserved
      // exactly (rules require them immutable).
      const { createdBy, createdAt, ...patch } = body;
      batch.update(docRef(name, upsert.id), patch);
    } else {
      batch.set(docRef(name, upsert.id), body);
    }
    touched.push(`${name}:${upsert.id}`);
    baseline[name].set(upsert.id, { id: upsert.id, ...body, createdAt: prev?.createdAt || new Date() });
  };
  plan.peopleUpserts.forEach((u) => stamp('people', u));
  plan.expenseUpserts.forEach((u) => stamp('expenses', u, { source: baseline.expenses.get(u.id)?.source || 'app' }));
  plan.historyUpserts.forEach((u) => stamp('history', u, { source: baseline.history.get(u.id)?.source || 'app' }));
  const deletes = [
    ...plan.peopleDeletes.map((id) => ['people', id]),
    ...plan.expenseDeletes.map((id) => ['expenses', id]),
    ...plan.historyDeletes.map((id) => ['history', id]),
  ];
  for (const [name, id] of deletes) {
    batch.delete(docRef(name, id));
    touched.push(`${name}:${id}`);
    baseline[name].delete(id);
  }
  touched.forEach((k) => dirty.add(k));
  try {
    await batch.commit(); // resolves after server ack; offline writes stay queued
    touched.forEach((k) => dirty.delete(k));
  } catch (e) {
    touched.forEach((k) => dirty.delete(k));
    console.error('Cloud sync failed', e);
    setStatus(`☁️ 同步失敗（${e.code || e.message}），已還原為雲端資料`);
    bridge.toast('雲端同步失敗');
    baseline = {
      people: new Map(cloudDocs.people), expenses: new Map(cloudDocs.expenses),
      history: new Map(cloudDocs.history),
    };
    bridge.applyCloud(cloudToLocal(
      [...cloudDocs.people.values()], [...cloudDocs.expenses.values()], [...cloudDocs.history.values()],
    ));
    renderLedgerGuarded();
  } finally {
    pushing = false;
    syncStatus();
    if (pushQueued) { pushQueued = false; schedulePush(); }
    else maybeApplyCloud();
  }
}

// --- One-time import of the pre-cloud local ledger -------------------------
function importPlan() {
  if (!importSource) return { expenses: [], history: [], peopleToCreate: [] };
  const cloudPeopleByName = new Map(
    [...cloudDocs.people.values()].map((p) => [String(p.name).trim().toLowerCase(), p.id]),
  );
  const idForSourcePerson = (i) => {
    const name = importSource.people[i] || '';
    return cloudPeopleByName.get(String(name).trim().toLowerCase())
      || importSource.peopleIds?.[i] || personIdForName(name);
  };
  const peopleToCreate = [];
  importSource.people.forEach((name, i) => {
    const id = idForSourcePerson(i);
    if (!cloudDocs.people.has(id) && !peopleToCreate.some((p) => p.id === id)) {
      peopleToCreate.push({ id, name, order: cloudDocs.people.size + peopleToCreate.length });
    }
  });
  const cloudName = (id) => cloudDocs.people.get(id)?.name
    || peopleToCreate.find((p) => p.id === id)?.name || '';
  const existingExpenseFp = new Set([...cloudDocs.expenses.values()].map((e) => expenseFingerprint({
    date: e.date, title: e.title, amount: e.amount, currency: e.currency,
    payerName: cloudName(e.payerId), settled: e.settled,
    shares: (e.shares || []).map((sh) => ({ name: cloudName(sh.personId), amount: sh.amount })),
  })));
  const expenses = (importSource.expenses || []).filter((e) => {
    if (cloudDocs.expenses.has(e.id)) return false;
    const fp = expenseFingerprint({
      date: e.date, title: e.title, amount: e.amount, currency: e.currency,
      payerName: importSource.people[e.payer], settled: e.settled,
      shares: (e.shares || []).map((sh) => ({ name: importSource.people[sh.person], amount: sh.amount })),
    });
    return !existingExpenseFp.has(fp);
  }).map((e) => ({ ...e, payerId: idForSourcePerson(e.payer),
    participantIds: (e.participants || []).map(idForSourcePerson),
    shares: (e.shares || []).map((sh) => ({ personId: idForSourcePerson(sh.person), amount: sh.amount })) }));

  const existingHistoryFp = new Set([...cloudDocs.history.values()].map((h) => historyFingerprint({
    at: h.at, title: h.title,
    transfers: (h.transfers || []).map((t) => ({
      fromName: cloudName(t.fromId), toName: cloudName(t.toId), twd: t.twd })),
  })));
  const history = (importSource.history || []).filter((h) => {
    if (cloudDocs.history.has(h.id)) return false;
    const fp = historyFingerprint({
      at: h.at, title: h.title,
      transfers: (h.transfers || []).map((t) => ({
        fromName: importSource.people[t.from], toName: importSource.people[t.to], twd: t.twd })),
    });
    return !existingHistoryFp.has(fp);
  }).map((h) => ({ ...h, transfers: (h.transfers || []).map((t) => ({
    fromId: idForSourcePerson(t.from), toId: idForSourcePerson(t.to),
    twd: Number(t.twd || 0), jpy: Number(t.jpy || 0) })) }));
  return { expenses, history, peopleToCreate };
}

function importRemaining() {
  if (!cloudActive || !importSource || firstLoad.size < 3) return { expenses: 0, history: 0 };
  const plan = importPlan();
  return { expenses: plan.expenses.length, history: plan.history.length };
}

async function importLocal() {
  const plan = importPlan();
  const total = plan.expenses.length + plan.history.length;
  if (!total) { bridge.toast('沒有需要匯入的本機帳目'); renderCloudCard(); return; }
  if (!confirm(`將匯入支出 ${plan.expenses.length} 筆、結清紀錄 ${plan.history.length} 筆到共同帳本。雲端已有的相同帳目會略過，本機資料不會刪除。確定匯入？`)) return;
  try {
    const batch = writeBatch(db);
    for (const p of plan.peopleToCreate) {
      batch.set(docRef('people', p.id), {
        name: String(p.name).slice(0, 20), order: p.order,
        createdBy: user.uid, updatedBy: user.uid,
        createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      });
    }
    for (const e of plan.expenses) {
      batch.set(docRef('expenses', e.id), {
        date: e.date || '', title: String(e.title || '').slice(0, 60),
        amount: Number(e.amount || 0), currency: e.currency === 'TWD' ? 'TWD' : 'JPY',
        payerId: e.payerId, method: String(e.method || '其他').slice(0, 20),
        participantIds: e.participantIds, splitMode: e.splitMode === 'custom' ? 'custom' : 'equal',
        shares: e.shares, memo: String(e.memo || '').slice(0, 100),
        settled: !!e.settled,
        rate: Number(e.rate) > 0 ? Number(e.rate) : Number(importSource.rate) || 0.218,
        source: 'local-import',
        createdBy: user.uid, updatedBy: user.uid,
        createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      });
    }
    for (const h of plan.history) {
      batch.set(docRef('history', h.id), {
        at: h.at || '', title: String(h.title || '').slice(0, 80),
        transfers: h.transfers, source: 'local-import',
        createdBy: user.uid, updatedBy: user.uid,
        createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
    bridge.toast(`已匯入 ${total} 筆本機帳目`);
  } catch (e) {
    setStatus(`匯入失敗：${e.code || e.message}`);
    bridge.toast('匯入失敗');
  }
}

// --- Boot -------------------------------------------------------------------
try {
  const raw = localStorage.getItem(IMPORT_SOURCE_KEY);
  if (raw) importSource = JSON.parse(raw);
} catch (e) { /* ignore */ }

if (db) {
  getRedirectResult(auth).catch((e) => setStatus(`登入失敗：${e.code || e.message}`));
  onAuthStateChanged(auth, (u) => {
    user = u;
    if (!u) {
      stopListeners();
      memberRole = null; tripData = null; members = [];
      setStatus('本機模式（未登入）');
      renderCloudCard();
      return;
    }
    checkAccess();
  });
}
renderCloudCard();
