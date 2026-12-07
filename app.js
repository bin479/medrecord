{
'use strict';
const $ = (id) => document.getElementById(id);
const F = window.MedFuzzy;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (sec) => {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// ---------------- 저장소 (IndexedDB) ----------------
const DB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('medrecord', 2);
    r.onupgradeneeded = (e) => {
      const d = r.result;
      if (e.oldVersion < 1) {
        d.createObjectStore('sessions', { keyPath: 'id' });
        d.createObjectStore('chunks', { keyPath: ['sid', 'i'] });
      }
      if (e.oldVersion < 2) {
        d.createObjectStore('decks', { keyPath: 'id' });
        d.createObjectStore('thumbs', { keyPath: ['did', 'i'] });
      }
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out && 'result' in out ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    putSession: (s) => tx('sessions', 'readwrite', (st) => st.put(s)),
    getSession: (id) => tx('sessions', 'readonly', (st) => st.get(id)),
    allSessions: () => tx('sessions', 'readonly', (st) => st.getAll()),
    delSession: async (id) => {
      await tx('sessions', 'readwrite', (st) => st.delete(id));
      await tx('chunks', 'readwrite', (st) => st.delete(IDBKeyRange.bound([id, 0], [id, Infinity])));
    },
    putChunk: (sid, i, blob) => tx('chunks', 'readwrite', (st) => st.put({ sid, i, blob })),
    chunks: (sid) => tx('chunks', 'readonly', (st) => st.getAll(IDBKeyRange.bound([sid, 0], [sid, Infinity]))),
    putDeck: (d) => tx('decks', 'readwrite', (st) => st.put(d)),
    getDeck: (id) => tx('decks', 'readonly', (st) => st.get(id)),
    allDecks: () => tx('decks', 'readonly', (st) => st.getAll()),
    delDeck: async (id) => {
      await tx('decks', 'readwrite', (st) => st.delete(id));
      await tx('thumbs', 'readwrite', (st) => st.delete(IDBKeyRange.bound([id, 0], [id, Infinity])));
    },
    putThumb: (did, i, blob) => tx('thumbs', 'readwrite', (st) => st.put({ did, i, blob })),
    thumbs: (did) => tx('thumbs', 'readonly', (st) => st.getAll(IDBKeyRange.bound([did, 0], [did, Infinity]))),
  };
})();

const LS = {
  get(k, d) { try { const v = localStorage.getItem('mr.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mr.' + k, JSON.stringify(v)); } catch {} },
};

// ---------------- 상태 ----------------
let cur = null;            // 현재 세션 {id,title,created,duration,segments:[{start,end,text}],mime}
let terms = [];            // 준비된 용어
let dict = {};             // 들린 말 → 바꿀 말
let ignore = new Set(LS.get('ignore', []));
let audioUrl = null;

const status = (msg, err, ms) => {
  const el = $('status');
  el.textContent = msg || '';
  el.className = 'status' + (msg ? ' show' : '') + (err ? ' err' : '');
  clearTimeout(status.t);
  if (msg && ms !== 0) status.t = setTimeout(() => status(''), ms || 5000);
};

// ---------------- 용어 / 사전 ----------------
function loadVocab() {
  $('terms').value = LS.get('terms', '');
  const d = LS.get('dict', {});
  $('dict').value = Object.entries(d).map(([a, b]) => `${a} => ${b}`).join('\n');
  parseVocab();
}
function parseVocab() {
  const list = $('terms').value.split('\n').map((s) => s.trim()).filter(Boolean);
  terms = F.prepareTerms(list);
  dict = {};
  for (const line of $('dict').value.split('\n')) {
    const m = line.split(/\s*=>\s*/);
    if (m.length === 2 && m[0].trim() && m[1].trim()) dict[m[0].trim()] = m[1].trim();
  }
  $('termCount').textContent = list.length ? `${list.length}개` : '';
  $('dictCount').textContent = Object.keys(dict).length ? `${Object.keys(dict).length}개` : '';
}
function saveVocab() {
  parseVocab();
  LS.set('terms', $('terms').value);
  LS.set('dict', dict);
}
function addDict(from, to) {
  dict[from] = to;
  $('dict').value = Object.entries(dict).map(([a, b]) => `${a} => ${b}`).join('\n');
  saveVocab();
}
let vocabT;
$('terms').addEventListener('input', () => { clearTimeout(vocabT); vocabT = setTimeout(() => { saveVocab(); render(); }, 500); });
$('dict').addEventListener('input', () => { clearTimeout(vocabT); vocabT = setTimeout(() => { saveVocab(); render(); }, 500); });
$('clearTerms').addEventListener('click', () => ask('용어 목록 비우기', '용어 목록을 모두 지울까요?', '비우기', () => { $('terms').value = ''; saveVocab(); render(); }));
$('clearDict').addEventListener('click', () => ask('교정 사전 비우기', '자동 교정 사전을 모두 지울까요?', '비우기', () => { $('dict').value = ''; saveVocab(); render(); }));

// PDF / 텍스트 → 용어 추출
let pdfjsP;
function loadPdfJs() {
  return pdfjsP || (pdfjsP = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'vendor/pdf.min.js';
    s.onload = () => {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
      res(window.pdfjsLib);
    };
    s.onerror = () => { pdfjsP = null; rej(new Error('PDF 읽기 도구를 불러오지 못했어요')); };
    document.head.appendChild(s);
  }));
}
// 쪽별 글자 (onPage: 쪽 그림을 만들 때 쓰는 콜백)
async function readPages(file, infoEl, onPage) {
  if (/\.txt$/i.test(file.name) || file.type.startsWith('text/')) return [await file.text()];
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer(), cMapUrl: new URL('vendor/cmaps/', location.href).href, cMapPacked: true, standardFontDataUrl: new URL('vendor/standard_fonts/', location.href).href }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    infoEl.textContent = `${file.name} 읽는 중… ${p}/${doc.numPages}쪽`;
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    let out = '', line = '', lastY = null;
    for (const it of tc.items) {
      const y = it.transform ? it.transform[5] : null;
      if (lastY != null && y != null && Math.abs(y - lastY) > 2) { out += line + '\n'; line = ''; }
      line += it.str + (it.hasEOL ? '\n' : ' ');
      lastY = y;
    }
    pages.push(out + line);
    if (onPage) await onPage(page, p - 1);
  }
  return pages;
}
async function readFileText(file, infoEl) { return (await readPages(file, infoEl)).join('\n'); }
function addTermsFrom(text) {
  const found = F.extractTerms(text, { max: 800 });
  const have = new Set($('terms').value.split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean));
  const add = found.filter((t) => !have.has(t.toLowerCase()));
  $('terms').value = ($('terms').value.trim() ? $('terms').value.trim() + '\n' : '') + add.join('\n');
  saveVocab();
  return add.length;
}
$('pdfIn').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  const drop = $('drop');
  drop.classList.add('busy');
  try {
    let text = '';
    for (const f of files) text += (await readFileText(f, $('pdfInfo'))) + '\n';
    const n = addTermsFrom(text);
    render();
    $('pdfInfo').textContent = `${files.map((f) => f.name).join(', ')} → 용어 ${n}개 추가`;
    if (!text.trim()) status('PDF에서 글자를 못 찾았어요. 스캔본(그림) PDF는 글자 추출이 안 됩니다.', true);
  } catch (err) {
    $('pdfInfo').textContent = '읽기 실패';
    status(err.message || String(err), true);
  } finally { drop.classList.remove('busy'); }
});

// ---------------- 강의안 슬라이드 (쪽 그림 + 짝짓기) ----------------
const MS = window.MedSlides;
let deck = null;       // {id,name,created,texts:[쪽별 글자]}
let deckIdx = null;    // 짝짓기 색인
let thumbUrl = [];     // 쪽 그림 주소
let tracker = null;    // 실시간 추정기

async function loadDeck(id) {
  const d = await DB.getDeck(id).catch(() => null);
  if (!d) return false;
  thumbUrl.forEach((u) => u && URL.revokeObjectURL(u));
  thumbUrl = [];
  for (const t of await DB.thumbs(id)) thumbUrl[t.i] = URL.createObjectURL(t.blob);
  deck = d;
  deckIdx = MS.buildIndex(d.texts);
  LS.set('deckId', id);
  $('deckInfo').textContent = `${d.name} · ${d.texts.length}장`;
  renderDecks();
  return true;
}

async function renderDecks() {
  const all = (await DB.allDecks()).sort((a, b) => b.created - a.created);
  $('decks').innerHTML = all.map((d) => `<li class="${deck && deck.id === d.id ? 'cur' : ''}"><button class="open" data-deck="${esc(d.id)}">${esc(d.name)}<small>${d.texts.length}장${deck && deck.id === d.id ? ' · 사용 중' : ''}</small></button><button class="del" data-deldeck="${esc(d.id)}" aria-label="강의안 삭제">삭제</button></li>`).join('');
}
$('decks').addEventListener('click', (e) => {
  const o = e.target.closest('[data-deck]'), d = e.target.closest('[data-deldeck]');
  if (o) loadDeck(o.dataset.deck).then(() => { deckChanged(); });
  if (d) ask('강의안 삭제', '이 강의안(슬라이드 그림)을 지울까요? 녹음은 남지만 슬라이드별 보기는 안 됩니다.', '삭제', async () => {
    const id = d.dataset.deldeck;
    await DB.delDeck(id);
    if (deck && deck.id === id) { deck = null; deckIdx = null; thumbUrl = []; LS.set('deckId', null); $('deckInfo').textContent = '강의 슬라이드 PDF를 고르세요'; showLive(null); render(); }
    renderDecks();
  }, true);
});

function deckChanged() {
  if (rec.on) {
    cur.deckId = deck.id;
    tracker = MS.liveTracker(deckIdx, 0);
    showLive(0);
  } else if (cur && cur.segments.length && cur.deckId !== deck.id) {
    ask('이 녹음에 슬라이드 연결', `지금 열린 녹음을 “${deck.name}”에 맞춰 슬라이드별로 정리할까요?`, '연결하기', () => {
      cur.deckId = deck.id; cur.segments.forEach((s) => { delete s.pin; }); alignAll(); render(); saveNow();
    });
  }
  render();
}

$('deckIn').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const box = $('deckDrop');
  box.classList.add('busy');
  try {
    const id = uid();
    const pages = await readPages(file, $('deckInfo'), async (page, i) => {
      const vp1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(2, 900 / vp1.width) });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.72));
      if (blob) await DB.putThumb(id, i, blob);
      c.width = c.height = 0;
    });
    const name = file.name.replace(/\.pdf$/i, '');
    await DB.putDeck({ id, name, created: Date.now(), texts: pages });
    const n = addTermsFrom(pages.join('\n'));
    await loadDeck(id);
    const empty = pages.filter((t) => t.replace(/\s/g, '').length < 5).length;
    status(`${name}: 슬라이드 ${pages.length}장, 용어 ${n}개 추가.` + (empty > pages.length / 2 ? ' 글자가 거의 없는 PDF라(스캔본?) 자동 짝짓기는 어려워요.' : ''), empty > pages.length / 2);
    deckChanged();
  } catch (err) {
    $('deckInfo').textContent = '읽기 실패';
    status(err.message || String(err), true);
  } finally { box.classList.remove('busy'); }
});

function rowFor(text) {
  const extra = terms.length ? F.suggest(text, terms).map((x) => x.cands[0].term) : null;
  return MS.segScores(deckIdx, text, extra);
}

function alignAll() {
  if (!deckIdx || !cur || !cur.segments.length) return;
  const S = cur.segments;
  const anchors = {};
  for (const a of cur.anchors || []) {
    const i = S.findIndex((s) => s.start >= a.t - 0.5);
    if (i >= 0) anchors[i] = a.page;
  }
  S.forEach((s, i) => { if (s.pin != null) anchors[i] = s.pin; });
  const r = MS.align(deckIdx, S.map((s) => rowFor(s.text)), anchors);
  S.forEach((s, i) => { s.page = r.page[i]; s.off = r.off[i]; });
}

function moveSegs(a, b, d) {
  if (!deck) return;
  const P = deck.texts.length;
  for (let k = a; k <= b; k++) {
    const s = cur.segments[k];
    s.page = Math.max(0, Math.min(P - 1, (s.page ?? 0) + d));
    s.pin = s.page;
    s.off = false;
  }
  render(); saveNow();
}

// 실시간 슬라이드 띠
let livePage = null;
function showLive(p) {
  const el = $('live');
  if (p == null || !deck) { el.hidden = true; livePage = null; return; }
  livePage = p;
  el.hidden = false;
  const img = $('liveImg');
  if (thumbUrl[p]) { img.src = thumbUrl[p]; img.hidden = false; } else img.hidden = true;
  $('liveNo').textContent = `슬라이드 ${p + 1} / ${deck.texts.length}`;
  $('liveHint').textContent = rec.on ? '말하는 내용으로 자동으로 따라가요 · 틀리면 ◀ ▶' : '재생 중인 부분의 슬라이드';
}
function liveStep(d) {
  if (livePage == null || !deck) return;
  const p = Math.max(0, Math.min(deck.texts.length - 1, livePage + d));
  if (rec.on && tracker) {
    tracker.set(p);
    cur.anchors = cur.anchors || [];
    cur.anchors.push({ t: now(), page: p });
  }
  showLive(p);
}
$('livePrev').addEventListener('click', () => liveStep(-1));
$('liveNext').addEventListener('click', () => liveStep(1));
$('liveThumb').addEventListener('click', () => livePage != null && showBig(livePage));

function updateLiveForPlayback(idx) {
  if (rec.on) return;
  if (!cur || !deck || cur.deckId !== deck.id || slideMode()) { showLive(null); return; }
  if (idx == null) idx = Math.max(0, cur.segments.findIndex((s) => s.start >= audio.currentTime) - 1);
  const s = cur.segments[idx];
  showLive(s && s.page != null ? s.page : 0);
}

function showBig(p) {
  const url = thumbUrl[p];
  const segs = cur ? cur.segments.filter((s) => s.page === p) : [];
  modal(`슬라이드 ${p + 1}`, (url ? `<img class="bigimg" src="${url}" alt="슬라이드 ${p + 1}">` : `<p>${esc(deck.texts[p] || '')}</p>`) +
    (segs.length ? `<p class="bighint">이 슬라이드에서 한 말 ${segs.length}문장 · ${fmt(segs[0].start)}부터</p>` : ''),
    segs.length ? [['여기부터 듣기', () => { playFrom(segs[0].start); }, true]] : []);
}

// 슬라이드 정리본(HTML) 저장: 그림 + 녹취를 한 파일로
const blobToData = (b) => new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(b); });
$('exportSlides').addEventListener('click', async () => {
  if (!cur || !cur.segments.length || !slideMode()) return status('강의안을 연결한 녹음에서 “슬라이드별”을 켠 뒤 저장할 수 있어요.');
  status('정리본 만드는 중…', false, 0);
  const th = {};
  for (const t of await DB.thumbs(deck.id)) th[t.i] = await blobToData(t.blob);
  let body = '', i = 0;
  const S = cur.segments;
  while (i < S.length) {
    const p = S[i].page ?? 0;
    let j = i; while (j + 1 < S.length && (S[j + 1].page ?? 0) === p) j++;
    body += `<section><div class="s"><img src="${th[p] || ''}" alt=""><b>슬라이드 ${p + 1}</b></div><div class="t">` +
      S.slice(i, j + 1).map((s) => `<p class="${s.off ? 'off' : ''}"><span>${fmt(s.start)}</span>${s.off ? '<em>슬라이드 밖</em> ' : ''}${esc(s.text)}</p>`).join('') + '</div></section>';
    i = j + 1;
  }
  const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(cur.title)}</title><style>
body{margin:0;font:16px/1.65 system-ui,-apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;color:#14201f;background:#fff}
h1{font-size:24px;margin:24px 20px 4px}.meta{color:#617472;margin:0 20px 16px}
section{display:grid;grid-template-columns:minmax(0,42%) minmax(0,1fr);gap:20px;padding:18px 20px;border-top:1px solid #dfe5e3;break-inside:avoid}
.s img{width:100%;border:1px solid #dfe5e3;border-radius:6px}.s b{display:block;color:#617472;font-size:14px;margin-top:4px}
.t p{margin:0 0 6px}.t span{color:#617472;font-size:13px;margin-right:8px;font-variant-numeric:tabular-nums}
.off{background:#fff6d6;border-radius:4px;padding:2px 4px}em{font-style:normal;font-size:12px;color:#8a5a00;font-weight:700}
@media(max-width:700px){section{grid-template-columns:1fr}}</style></head><body>
<h1>${esc(cur.title)}</h1><p class="meta">${new Date(cur.created).toLocaleString('ko-KR')} · ${fmt(cur.duration || 0)} · ${esc(deck.name)}</p>${body}</body></html>`;
  status('');
  saveFile(new Blob([html], { type: 'text/html;charset=utf-8' }), safeName() + ' 슬라이드정리.html');
});

function slideSummaryPrompt() {
  const S = cur.segments;
  let parts = '', last = -1;
  for (const s of S) {
    if (s.page !== last) {
      last = s.page;
      const st = (deck.texts[s.page] || '').replace(/\s+/g, ' ').trim().slice(0, 600);
      parts += `\n\n### 슬라이드 ${s.page + 1}\n[슬라이드 글자] ${st || '(글자 없음)'}\n[녹취]\n`;
    }
    parts += `[${fmt(s.start)}] ${s.off ? '(슬라이드 밖) ' : ''}${s.text}\n`;
  }
  return `아래는 의대 강의 녹취를 슬라이드별로 나눈 거야. 녹취는 음성인식이라 의학용어 오인식이 있을 수 있으니 슬라이드 글자를 참고해서 바로잡아 읽어줘.\n슬라이드마다 다음 형식으로 정리해줘:\n- **슬라이드 N**\n  - 슬라이드 핵심 (한두 줄)\n  - 교수님이 덧붙인 설명 (슬라이드에 없는 내용 위주, 숫자·기준·예외 빠짐없이)\n  - 강조/시험 언급 ("중요", "시험", "꼭" 같은 말을 한 부분, 시각 표시)\n"(슬라이드 밖)" 표시된 말 중 의학 내용이 있으면 가장 가까운 슬라이드에 넣고, 잡담은 빼.${parts}`;
}

// ---------------- 녹음 + 실시간 받아쓰기 ----------------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const rec = { on: false, t0: 0, stream: null, mr: null, chunkI: 0, chunks: [], sr: null, gen: 0, pend: {}, wake: null, ac: null, raf: 0, srFails: 0 };
const now = () => (performance.now() - rec.t0) / 1000;

if ('SpeechRecognitionPhrase' in window && SR && 'phrases' in SR.prototype) {
  $('boostRow').hidden = false;
  $('boost').checked = LS.get('boost', false);
  $('boost').addEventListener('change', () => LS.set('boost', $('boost').checked));
}

function pickMime() {
  const opts = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return window.MediaRecorder ? opts.find((m) => MediaRecorder.isTypeSupported(m)) || '' : '';
}

async function startRec() {
  if (!window.MediaRecorder || !navigator.mediaDevices) { status('이 브라우저는 녹음을 지원하지 않아요. 크롬(안드로이드) 또는 사파리(아이패드)로 열어주세요.', true, 0); return; }
  if (!window.isSecureContext) { status('https 주소로 열어야 마이크를 쓸 수 있어요.', true, 0); return; }
  const srOnly = $('srOnly').checked;
  rec.stream = null;
  if (!srOnly) {
    try {
      rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      status('마이크 권한이 필요해요. 브라우저 설정에서 마이크를 허용해 주세요.', true, 0); return;
    }
  }
  if (cur && cur.segments.length) newSession(); // 이미 내용 있는 세션이면 새로
  if (!cur) newSession();
  cur.title = $('title').value.trim() || cur.title;
  rec.chunkI = 0; rec.chunks = []; rec.mr = null;
  if (rec.stream) {
    const mime = pickMime();
    rec.mr = new MediaRecorder(rec.stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    cur.mime = rec.mr.mimeType || mime || 'audio/webm';
    rec.mr.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      rec.chunks.push(e.data);
      DB.putChunk(cur.id, rec.chunkI++, e.data).catch(() => {});
    };
    rec.mr.onstop = finishRec;
  } else cur.mime = '';
  rec.t0 = performance.now();
  cur.deckId = deck ? deck.id : null;
  cur.anchors = [];
  tracker = deckIdx ? MS.liveTracker(deckIdx, 0) : null;
  showLive(tracker ? 0 : null);
  if (rec.mr) rec.mr.start(5000);
  rec.on = true;
  setRecUI(true);
  if (rec.stream) meter();
  if (srOnly) status('받아쓰기 우선 모드: 음성은 저장되지 않아요 (문장 눌러 재생 불가).', false);
  try { rec.wake = await navigator.wakeLock?.request('screen'); } catch {}
  await DB.putSession(cur);
  renderSessions();
  diag.tried = new Set(); diag.results = 0; diag.errs = {}; diag.ev = ''; diag.warned = false; diag.heard = 0; diag.lastAct = performance.now(); diag.lastErr = ''; diag.netHandled = false; diag.noticed = false; rec.srDead = false;
  diag.mode = LS.get('srMode', 'plain');
  showDiag();
  if ($('liveSR').checked) { startSR(); setTimeout(srWatchdog, 2000); }
  else { diag.ev = '꺼짐 (녹음만)'; showDiag(); }
  tick();
}

// 받아쓰기 방식: plain = 브라우저 기본(구글/애플 서버), local = 기기 안에서 인식(인터넷 불필요, 최신 크롬),
// track = 녹음 중인 마이크를 넘김. 기기마다 되는 방식이 달라 오류를 보고 자동으로 바꾼다.
const SR_MODES = ['plain', 'local', 'track', 'localtrack'];
const MODE_NAME = { plain: '기본', local: '기기 내', track: '마이크 공유', localtrack: '기기 내+마이크 공유' };
const diag = { mode: LS.get('srMode', 'plain'), ev: '', results: 0, errs: {}, tried: new Set(), heard: 0, lastAct: 0, starts: 0, lastErr: '' };
if (!MODE_NAME[diag.mode]) diag.mode = 'plain';
function browserName() {
  const ua = navigator.userAgent;
  if (/SamsungBrowser/.test(ua)) return '삼성 인터넷';
  if (/Whale/.test(ua)) return '웨일';
  if (/Edg\//.test(ua)) return '엣지';
  if (/OPR\//.test(ua)) return '오페라';
  if (/KAKAOTALK/.test(ua)) return '카카오톡 브라우저';
  if (/NAVER/.test(ua)) return '네이버 앱';
  if (/CriOS/.test(ua)) return '크롬(iOS)';
  if (/Firefox|FxiOS/.test(ua)) return '파이어폭스';
  if (/Chrome\//.test(ua)) return '크롬';
  if (/Safari/.test(ua)) return '사파리';
  return '알 수 없음';
}
function showDiag() {
  const errs = Object.entries(diag.errs).map(([k, v]) => `${k}×${v}`).join(' ');
  $('diag').textContent = rec.on ? `받아쓰기: ${diag.ev || '준비'} · 결과 ${diag.results}${errs ? ' · 오류 ' + errs : ''} · 방식 ${MODE_NAME[diag.mode]} · ${browserName()}` : '';
}
function statusAction(msg, label, fn, err = true) {
  status(msg, err, 0);
  const b = document.createElement('button');
  b.className = 'primary'; b.textContent = label; b.style.marginLeft = '10px';
  b.onclick = fn;
  $('status').appendChild(b);
}
function switchMode(next, why) {
  diag.tried.add(diag.mode);
  diag.mode = next;
  diag.lastAct = performance.now();
  if (why) status(why, false);
  restartSR();
}
const localPossible = () => !!(SR && (SR.available || SR.availableOnDevice));
function nextMode() { return SR_MODES.find((m) => !diag.tried.has(m) && m !== diag.mode && (!m.startsWith('local') || localPossible()) && (!m.endsWith('track') || rec.stream)); }
async function localStatus() {
  try {
    if (SR.available) return await SR.available({ langs: ['ko-KR'], processLocally: true });
    if (SR.availableOnDevice) return await SR.availableOnDevice('ko-KR');
  } catch {}
  return 'unavailable';
}
async function installLocal() {
  try {
    if (SR.install) return await SR.install({ langs: ['ko-KR'], processLocally: true });
    if (SR.installOnDevice) return await SR.installOnDevice('ko-KR');
  } catch {}
  return false;
}
// 구글 음성 서버에 못 닿을 때: 기기 내 인식이 되면 그쪽으로, 아니면 이유 안내
async function onNetworkFail() {
  if (diag.netHandled) return;
  diag.netHandled = true;
  if (!diag.mode.startsWith('local') && localPossible() && !diag.tried.has('local')) {
    const st = await localStatus();
    if (st === 'available') return switchMode('local', '인터넷 인식이 안 돼서 기기 안에서 인식하는 방식으로 바꿉니다…');
    if (st === 'downloadable' || st === 'downloading') {
      return statusAction('인터넷 인식 서버에 연결이 안 돼요. 한국어 인식 모델을 기기에 받으면 인터넷 없이 받아쓸 수 있어요. (녹음은 계속됨)', '한국어 모델 받기', async (e) => {
        e.target.textContent = '받는 중…'; e.target.disabled = true;
        const ok = await installLocal();
        if (ok !== false) switchMode('local', '설치 완료. 기기 안에서 인식합니다.');
        else status('설치하지 못했어요. ' + netHelp(), true, 0);
      });
    }
  }
  srNotice();
}
// 실시간 미리보기가 불안정할 때: 녹음은 정상이니 겁주지 않고 한 번만 알린다
function srNotice() {
  if (diag.noticed) return;
  diag.noticed = true;
  if (LS.get('groqKey', '')) status('실시간 미리보기가 끊기고 있어요. 녹음은 정상이니 끝나고 “정밀 받아쓰기”를 누르면 됩니다.', false, 8000);
  else statusAction('실시간 미리보기가 끊기고 있어요. 녹음은 정상이에요. 끝나고 정밀 받아쓰기(Whisper)를 쓰려면 자료 패널에서 Groq 키를 넣어주세요.', '설정 열기', () => { status(''); openPanel('groqKey'); }, false);
}
function netHelp() {
  const b = browserName();
  if (!['크롬', '사파리', '크롬(iOS)'].includes(b)) return `지금 브라우저(${b})는 음성 인식 서버를 쓸 수 없어요. 같은 주소를 크롬(안드로이드) 또는 사파리(아이패드)로 열어주세요. (녹음은 계속됨)`;
  return '받아쓰기 연결이 안 돼요 (녹음은 계속됨). “원인 확인 테스트”로 마이크 충돌인지 인터넷/구글 앱 문제인지 확인할 수 있어요.';
}
function srWatchdog() {
  if (!rec.on || rec.srDead) return;
  const t = performance.now();
  // 마이크엔 소리가 있는데 인식 쪽이 10초간 오류도 결과도 없이 조용함
  if (diag.heard > 0 && t - diag.lastAct > 10000 && t - diag.heard < 3000 && !diag.lastErr) {
    const next = nextMode();
    if (next) switchMode(next, '받아쓰기가 반응이 없어 다른 방식으로 다시 연결합니다…');
    else if (!diag.warned) { diag.warned = true; srNotice(); }
  }
  setTimeout(srWatchdog, 2000);
}
function srHelp() {
  const ua = navigator.userAgent;
  if (/iPad|iPhone|Macintosh/.test(ua) && 'ontouchend' in document) return '받아쓰기가 응답하지 않아요 (녹음은 계속됨). 아이패드: 설정 → 일반 → 키보드 → “받아쓰기 활성화”를 켜고, Siri 언어가 한국어인지 확인한 뒤 사파리로 다시 열어주세요.';
  if (browserName() !== '크롬') return netHelp();
  return '받아쓰기가 응답하지 않아요 (녹음은 계속됨). 크롬을 최신으로 업데이트하고, 설정 → Google → 음성에서 한국어가 켜져 있는지 확인해 주세요.';
}
function androidHelp() {
  return `<ol class="help"><li>와이파이를 끄고 <b>모바일 데이터나 휴대폰 핫스팟</b>으로 다시 테스트 (학교·병원 와이파이가 막는 경우가 많아요)</li>
<li>Play 스토어에서 <b>Google</b> 앱과 <b>Speech Recognition & Synthesis(음성 인식 및 합성)</b> 업데이트</li>
<li>설정 → 애플리케이션 → <b>Google</b> → 권한 → <b>마이크 허용</b> (Google 앱이 ‘사용 안 함’이면 ‘사용’으로)</li>
<li>설정 → 애플리케이션 → Google → 배터리 → <b>제한 없음</b>, 데이터 절약 모드 끄기</li></ol>`;
}
function srTest() {
  if (rec.on) { status('녹음을 멈춘 뒤 테스트할 수 있어요.'); return; }
  if (!SR) { status(`지금 브라우저(${browserName()})는 받아쓰기를 지원하지 않아요.`, true, 0); return; }
  const out = { text: '', errs: [], events: [] };
  modal('받아쓰기 테스트', `<p>녹음 없이 받아쓰기만 켜서 확인해요. <b>“지주막하출혈 의심 환자입니다”</b>라고 말해 보세요. (12초)</p><p class="testlive" id="tLive">듣는 중…</p><p id="tEv" class="testev"></p><div id="tRes"></div>`, []);
  const sr = new SR();
  sr.lang = 'ko-KR'; sr.continuous = true; sr.interimResults = true;
  const evs = () => { const el = $('tEv'); if (el) el.textContent = out.events.join(' → ') + (out.errs.length ? ' · 오류 ' + out.errs.join(', ') : ''); };
  ['start', 'audiostart', 'soundstart', 'speechstart'].forEach((n) => { sr['on' + n] = () => { out.events.push({ start: '연결', audiostart: '마이크', soundstart: '소리', speechstart: '말' }[n]); evs(); }; });
  sr.onresult = (e) => {
    let t = '';
    for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
    out.text = t; const el = $('tLive'); if (el) el.textContent = t;
  };
  sr.onerror = (e) => { out.errs.push(e.error); evs(); };
  let done = false;
  const finish = () => {
    if (done) return; done = true;
    try { sr.stop(); } catch {}
    const res = $('tRes'); if (!res) return;
    if (out.text) {
      res.innerHTML = `<p class="ok">✓ 받아쓰기 자체는 정상이에요.</p><p>그런데 녹음할 때만 안 되면, <b>녹음과 받아쓰기가 마이크를 동시에 쓰지 못하는 것</b>이 원인이에요. 오른쪽 자료 아래 <b>“받아쓰기 우선”</b>을 켜면 받아쓰기는 되지만 음성 파일은 저장되지 않아요(문장 눌러 재생 불가). 녹음 버튼을 누르면 다른 연결 방식도 자동으로 시도합니다.</p>`;
      const b = document.createElement('button'); b.className = 'primary'; b.textContent = '받아쓰기 우선 켜기';
      b.onclick = () => { $('srOnly').checked = true; LS.set('srOnly', true); $('modal').hidden = true; status('받아쓰기 우선 모드를 켰어요. 녹음 버튼을 눌러보세요.'); };
      res.appendChild(b);
    } else if (out.errs.includes('network')) {
      res.innerHTML = `<p class="bad">✕ 마이크 충돌이 아니라 <b>받아쓰기 서버 연결</b> 문제예요 (network).</p><p>갤럭시탭 크롬은 받아쓰기를 기기의 <b>Google 앱</b>을 통해 해요. 아래를 순서대로 해 보세요:</p>${androidHelp()}`;
    } else if (out.errs.some((x) => x === 'not-allowed' || x === 'service-not-allowed')) {
      res.innerHTML = `<p class="bad">✕ 받아쓰기 권한이 막혀 있어요.</p><p>크롬 주소창 왼쪽 아이콘 → 권한 → 마이크 허용을 확인하고, 아래도 확인해 주세요:</p>${androidHelp()}`;
    } else {
      res.innerHTML = `<p class="bad">✕ 12초 동안 결과가 없었어요${out.events.includes('말') ? ' (말은 감지됨)' : ''}.</p>${/Android/.test(navigator.userAgent) ? androidHelp() : `<p>${esc(srHelp())}</p>`}`;
    }
  };
  sr.onend = () => { if (!done && !out.text && out.errs.length) finish(); };
  setTimeout(finish, 12000);
  try { sr.start(); } catch (e) { out.errs.push(e.name); finish(); }
}
$('srTestBtn').addEventListener('click', srTest);
$('srOnly').checked = LS.get('srOnly', false);
$('srOnly').addEventListener('change', () => LS.set('srOnly', $('srOnly').checked));

function restartSR() {
  rec.gen++;
  try { rec.sr && rec.sr.abort(); } catch {}
  rec.srFails = 0; diag.lastErr = ''; diag.netHandled = false;
  setTimeout(() => rec.on && startSR(), 300);
}

function startSR() {
  if (!SR) { status(`지금 브라우저(${browserName()})는 실시간 받아쓰기를 지원하지 않아요. 녹음만 진행합니다. 안드로이드는 크롬, 아이패드는 사파리로 열어주세요.`, true, 0); return; }
  const sr = new SR();
  const gen = ++rec.gen;
  diag.starts++;
  sr.lang = 'ko-KR';
  sr.continuous = true;
  sr.interimResults = true;
  sr.maxAlternatives = 1;
  if (diag.mode.startsWith('local')) { try { sr.processLocally = true; } catch {} }
  if (!$('boostRow').hidden && $('boost').checked) {
    try {
      sr.processLocally = true;
      const list = $('terms').value.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 300);
      sr.phrases = list.map((t) => new window.SpeechRecognitionPhrase(t, 5.0));
    } catch (e) { status('용어 가중치를 쓸 수 없어 일반 모드로 받아씁니다.', false); }
  }
  const ev = (name, active) => () => { if (gen !== rec.gen) return; diag.ev = name; if (active) diag.lastAct = performance.now(); showDiag(); };
  sr.onstart = ev('연결됨');
  sr.onaudiostart = ev('마이크 받는 중');
  sr.onsoundstart = ev('소리 감지');
  sr.onspeechstart = ev('말 감지', true);
  sr.onresult = (e) => {
    if (gen !== rec.gen) return;
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      const key = gen + ':' + i;
      if (!rec.pend[key]) rec.pend[key] = { start: Math.max(0, now() - 1.5) };
      const txt = r[0].transcript.trim();
      if (r.isFinal) {
        if (txt) addSegment(rec.pend[key].start, now(), txt);
        delete rec.pend[key];
      } else interim += txt + ' ';
    }
    $('interim').textContent = F.applyDict(interim.trim(), dict);
    rec.srFails = 0;
    diag.results++; diag.ev = '받아쓰는 중'; diag.lastAct = performance.now(); diag.lastErr = '';
    if (LS.get('srMode', 'plain') !== diag.mode) LS.set('srMode', diag.mode); // 되는 방식 기억
    if (diag.warned || diag.netHandled) { diag.warned = false; diag.netHandled = false; status(''); }
    showDiag();
  };
  sr.onerror = (e) => {
    if (gen !== rec.gen) return;
    diag.errs[e.error] = (diag.errs[e.error] || 0) + 1;
    if (e.error !== 'no-speech' && e.error !== 'aborted') diag.lastErr = e.error;
    showDiag();
    if (e.error === 'no-speech' || e.error === 'aborted') return;
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      // 마이크 공유·기기 내 방식이 막힌 거면 다른 방식으로 (기본 방식이 막힌 건 진짜 권한 문제)
      if (diag.mode !== 'plain') {
        diag.tried.add(diag.mode);
        const next = !diag.tried.has('plain') ? 'plain' : nextMode();
        if (next) return switchMode(next);
      }
      status('받아쓰기 권한이 막혀 있어요 (녹음은 계속됨). 주소창 왼쪽 자물쇠 → 권한 → 마이크 허용을 확인해 주세요. ' + (['크롬', '사파리'].includes(browserName()) ? '' : netHelp()), true, 0);
      rec.srDead = true; return;
    }
    if (e.error === 'audio-capture') {
      const next = nextMode();
      if (next) return switchMode(next);
      status('이 기기는 녹음과 받아쓰기를 동시에 못 하고 있어요. 녹음은 계속됩니다.', true, 0);
    }
    if (e.error === 'network') onNetworkFail();
    if (e.error === 'language-not-supported') {
      if (diag.mode.startsWith('local')) { diag.tried.add('local'); diag.tried.add('localtrack'); return switchMode('plain', '이 기기는 한국어 기기 내 인식이 안 돼서 기본 방식으로 바꿉니다.'); }
      status('이 기기에서 한국어 인식을 쓸 수 없어요. “기기 내 인식” 옵션을 꺼 주세요.', true, 0);
    }
  };
  sr.onend = () => {
    if (gen !== rec.gen) return;
    $('interim').textContent = '';
    diag.ev = rec.srDead ? '중단됨' : '다시 연결 중'; showDiag();
    if (rec.on && !rec.srDead) {
      rec.srFails++;
      // 오류로 끝났으면 간격을 늘려 다시 시도 (네트워크 오류 등)
      const wait = diag.lastErr ? Math.min(10000, 1000 * rec.srFails) : rec.srFails > 5 ? 2000 : 150;
      setTimeout(() => rec.on && gen === rec.gen && startSR(), wait);
    }
  };
  rec.sr = sr;
  const track = rec.stream && rec.stream.getAudioTracks()[0];
  try {
    if (diag.mode.endsWith('track') && track) sr.start(track); else sr.start();
  } catch (e) {
    diag.errs[e.name || 'start'] = (diag.errs[e.name || 'start'] || 0) + 1; showDiag();
    if (diag.mode.endsWith('track')) { diag.tried.add(diag.mode); diag.mode = 'plain'; try { sr.processLocally = false; sr.start(); } catch {} }
    else if (diag.mode === 'local') { diag.tried.add('local'); diag.mode = 'plain'; try { sr.processLocally = false; sr.start(); } catch {} }
  }
}

function addSegment(start, end, raw) {
  const text = F.applyDict(raw, dict);
  const seg = { start, end, text };
  if (tracker) {
    const moved = tracker.push(rowFor(text));
    seg.page = tracker.page;
    if (moved || $('slideView').checked) { showLive(tracker.page); if ($('slideView').checked) { cur.segments.push(seg); render(); scrollEnd(); saveSoon(); return; } }
  }
  cur.segments.push(seg);
  appendSegEl(cur.segments.length - 1);
  saveSoon();
}

function stopRec() {
  if (!rec.on) return;
  rec.on = false;
  rec.gen++;
  try { rec.sr && rec.sr.stop(); } catch {}
  // 아직 끝나지 않은 문장은 그대로 붙여둔다
  const left = $('interim').textContent.trim();
  if (left) addSegment(Math.max(0, now() - 4), now(), left);
  $('interim').textContent = '';
  cur.duration = now();
  if (!rec.mr) { finishRec(); return; }
  try { rec.mr.state !== 'inactive' ? rec.mr.stop() : finishRec(); } catch { finishRec(); }
}

async function finishRec() {
  rec.stream && rec.stream.getTracks().forEach((t) => t.stop());
  cancelAnimationFrame(rec.raf);
  try { rec.ac && rec.ac.state !== 'closed' && rec.ac.close(); } catch {}
  rec.ac = null;
  try { rec.wake && rec.wake.release(); } catch {}
  rec.wake = null; rec.pend = {}; rec.srDead = false;
  setRecUI(false);
  showDiag();
  tracker = null;
  if (deckIdx && deck && cur.deckId === deck.id) { alignAll(); render(); }
  updateLiveForPlayback(0);
  await DB.putSession(cur);
  setAudio(rec.chunks.length ? new Blob(rec.chunks, { type: cur.mime }) : null);
  renderSessions();
  status(`저장됨 · ${fmt(cur.duration)} · 문장 ${cur.segments.length}개. ` + (rec.chunks.length ? (LS.get('groqKey', '') ? '“정밀 받아쓰기”를 누르면 Whisper로 다시 정확하게 받아써요.' : '문장을 누르면 그 지점부터 재생됩니다.') : '(받아쓰기 우선 모드라 음성은 없어요)') + (cur.deckId ? ' 위의 “슬라이드별”을 켜면 슬라이드마다 정리돼요.' : ''));
}

function setRecUI(on) {
  $('recBtn').classList.toggle('on', on);
  $('recLabel').textContent = on ? '정지' : '녹음';
  $('recBtn').setAttribute('aria-label', on ? '녹음 정지' : '녹음 시작');
  $('title').disabled = false;
  if (!on) { $('meterFill').style.width = '0'; }
  if (on) $('player').hidden = true;
}

function tick() {
  if (!rec.on) return;
  $('clock').textContent = fmt(now());
  setTimeout(tick, 500);
}

function meter() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    rec.ac = new AC();
    const src = rec.ac.createMediaStreamSource(rec.stream);
    const an = rec.ac.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const buf = new Uint8Array(an.fftSize);
    const loop = () => {
      an.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      $('meterFill').style.width = Math.min(100, (peak / 64) * 100) + '%';
      if (peak > 10) diag.heard = performance.now();
      rec.raf = requestAnimationFrame(loop);
    };
    loop();
  } catch {}
}

$('recBtn').addEventListener('click', () => (rec.on ? stopRec() : startRec()));

document.addEventListener('visibilitychange', () => {
  if (document.hidden && rec.on) saveNow();
  if (!document.hidden && rec.on) {
    status('화면을 벗어나면 받아쓰기가 멈출 수 있어요. 녹음 중엔 이 화면을 켜두세요.');
    if (!rec.wake) navigator.wakeLock?.request('screen').then((w) => (rec.wake = w)).catch(() => {});
  }
});
window.addEventListener('pagehide', () => saveNow());
window.addEventListener('beforeunload', (e) => { if (rec.on) { saveNow(); e.preventDefault(); e.returnValue = ''; } });

// ---------------- 세션 ----------------
let saveT;
const saveSoon = () => { clearTimeout(saveT); saveT = setTimeout(saveNow, 1500); };
const saveNow = () => { if (cur) { cur.title = $('title').value.trim() || cur.title; DB.putSession(cur).catch(() => {}); } };

function newSession() {
  const d = new Date();
  cur = { id: uid(), created: d.getTime(), title: $('title').value.trim() || `녹음 ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, duration: 0, segments: [], mime: '' };
  $('title').value = '';
  $('title').placeholder = cur.title;
  setAudio(null);
  $('clock').textContent = '00:00';
  render();
}

async function openSession(id) {
  if (rec.on) { status('녹음 중에는 다른 녹음을 열 수 없어요.', true); return; }
  const s = await DB.getSession(id);
  if (!s) return;
  cur = s;
  $('title').value = s.title;
  $('clock').textContent = fmt(s.duration || 0);
  if (s.deckId && (!deck || deck.id !== s.deckId)) await loadDeck(s.deckId);
  showLive(s.deckId && deck && deck.id === s.deckId ? (s.segments[0]?.page ?? 0) : null);
  render();
  const ch = await DB.chunks(id);
  setAudio(ch.length ? new Blob(ch.sort((a, b) => a.i - b.i).map((c) => c.blob), { type: s.mime || 'audio/webm' }) : null);
  renderSessions();
  closePanel();
}

async function renderSessions() {
  const all = (await DB.allSessions()).sort((a, b) => b.created - a.created);
  $('sessions').innerHTML = all.length ? all.map((s) => {
    const d = new Date(s.created);
    return `<li class="${cur && cur.id === s.id ? 'cur' : ''}"><button class="open" data-id="${esc(s.id)}">${esc(s.title)}<small>${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()} · ${fmt(s.duration || 0)} · 문장 ${s.segments.length}</small></button><button class="del" data-del="${esc(s.id)}" aria-label="삭제">삭제</button></li>`;
  }).join('') : '<li class="none">아직 녹음이 없어요.</li>';
}
$('sessions').addEventListener('click', (e) => {
  const o = e.target.closest('[data-id]'), d = e.target.closest('[data-del]');
  if (o) openSession(o.dataset.id);
  if (d) {
    const id = d.dataset.del;
    if (rec.on && cur && cur.id === id) return;
    ask('녹음 삭제', '이 녹음과 받아쓴 내용을 지울까요? 되돌릴 수 없어요.', '삭제', async () => {
      await DB.delSession(id);
      if (cur && cur.id === id) newSession();
      renderSessions();
    }, true);
  }
});
$('newBtn').addEventListener('click', () => { if (!rec.on) { newSession(); renderSessions(); closePanel(); } });
$('title').addEventListener('input', () => { if (cur && cur.segments.length) { saveSoon(); clearTimeout(renderSessions.t); renderSessions.t = setTimeout(renderSessions, 1600); } });

// ---------------- 화면 그리기 ----------------
const sugCache = new Map();
function sugFor(text) {
  if (!$('showSug').checked || !terms.length) return [];
  const k = text;
  if (sugCache.has(k)) return sugCache.get(k);
  const r = F.suggest(text, terms).filter((s) => !ignore.has(s.from));
  if (sugCache.size > 3000) sugCache.clear();
  sugCache.set(k, r);
  return r;
}
function segHTML(i) {
  const s = cur.segments[i];
  const sug = sugFor(s.text);
  let html = '', p = 0;
  sug.forEach((g, k) => {
    html += esc(s.text.slice(p, g.start)) + `<mark class="sug" data-k="${k}">${esc(s.text.slice(g.start, g.end))}</mark>`;
    p = g.end;
  });
  html += esc(s.text.slice(p));
  const edit = $('editMode').checked;
  const sv = slideMode();
  const off = sv && s.off ? '<span class="offtag">슬라이드 밖</span>' : '';
  const mv = sv && edit ? `<span class="segmv"><button class="mini" data-segmv="-1">↑ 앞 장</button><button class="mini" data-segmv="1">↓ 다음 장</button></span>` : '';
  return `<div class="seg${sv && s.off ? ' off' : ''}" data-i="${i}"><div class="tcol"><button class="ts" tabindex="-1">${fmt(s.start)}</button>${off}</div><p class="tx"${edit ? ' contenteditable="true"' : ''}>${html}</p>${mv}</div>`;
}
function grpHead(p, i0, i1) {
  const url = thumbUrl[p];
  return `<div class="gside"><button class="thumb" data-big="${p}" aria-label="슬라이드 ${p + 1} 크게 보기">${url ? `<img src="${url}" alt="">` : `<span>${p + 1}</span>`}</button>` +
    `<div class="gmeta"><b>슬라이드 ${p + 1}</b><span class="gmv"><button class="mini" data-gmv="-1" data-a="${i0}" data-b="${i1}" aria-label="앞 슬라이드로">◀</button><button class="mini" data-gmv="1" data-a="${i0}" data-b="${i1}" aria-label="다음 슬라이드로">▶</button></span></div></div>`;
}
function slideMode() { return $('slideView').checked && !!deck && !!cur && cur.deckId === deck.id; }
function render() {
  sugCache.clear();
  const t = $('transcript');
  if (!cur || !cur.segments.length) {
    t.innerHTML = '';
    t.appendChild(emptyEl);
    return;
  }
  t.classList.toggle('sv', slideMode());
  if (!slideMode()) { t.innerHTML = cur.segments.map((_, i) => segHTML(i)).join(''); return; }
  let html = '', i = 0;
  const S = cur.segments;
  while (i < S.length) {
    const p = S[i].page ?? 0;
    let j = i;
    while (j + 1 < S.length && (S[j + 1].page ?? 0) === p) j++;
    let segs = '';
    for (let k = i; k <= j; k++) segs += segHTML(k);
    html += `<section class="grp" data-p="${p}">${grpHead(p, i, j)}<div class="gsegs">${segs}</div></section>`;
    i = j + 1;
  }
  t.innerHTML = html;
}
function scrollEnd() { const t = $('transcript'); if ($('follow').checked) t.scrollTop = t.scrollHeight; }
const emptyEl = $('empty');
function appendSegEl(i) {
  if (slideMode()) { render(); scrollEnd(); return; }
  const t = $('transcript');
  if (emptyEl.parentNode) emptyEl.remove();
  const atBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 120;
  t.insertAdjacentHTML('beforeend', segHTML(i));
  if (atBottom || $('follow').checked) t.scrollTop = t.scrollHeight;
}
function rerenderSeg(i) {
  const el = document.querySelector(`.seg[data-i="${i}"]`);
  if (el) el.outerHTML = segHTML(i);
}

['showSug', 'editMode'].forEach((id) => $(id).addEventListener('change', render));
$('slideView').addEventListener('change', () => {
  LS.set('slideView', $('slideView').checked);
  if ($('slideView').checked && cur && cur.segments.length && !cur.deckId && deck) {
    ask('이 녹음에 슬라이드 연결', `이 녹음은 강의안 없이 녹음됐어요. 지금 불러온 “${deck.name}”에 맞춰 정리할까요?`, '연결하기', () => { cur.deckId = deck.id; alignAll(); render(); saveNow(); showLive(null); });
  }
  render();
  updateLiveForPlayback();
});

// 문장 누르기 → 재생, 밑줄 누르기 → 교정
$('transcript').addEventListener('click', (e) => {
  const big = e.target.closest('[data-big]');
  if (big) { showBig(+big.dataset.big); return; }
  const gm = e.target.closest('[data-gmv]');
  if (gm) { moveSegs(+gm.dataset.a, +gm.dataset.b, +gm.dataset.gmv); return; }
  const seg = e.target.closest('.seg');
  if (!seg) return;
  const i = +seg.dataset.i;
  const m = e.target.closest('mark.sug');
  if (m && !$('editMode').checked) { openPop(m, i, +m.dataset.k); return; }
  const sm = e.target.closest('[data-segmv]');
  if (sm) { moveSegs(i, i, +sm.dataset.segmv); return; }
  if ($('editMode').checked && !e.target.closest('.ts')) return;
  playFrom(cur.segments[i].start);
});
$('transcript').addEventListener('focusout', (e) => {
  const tx = e.target.closest('.tx[contenteditable]');
  if (!tx) return;
  const i = +tx.closest('.seg').dataset.i;
  const v = tx.textContent.replace(/\s+/g, ' ').trim();
  if (v !== cur.segments[i].text) { cur.segments[i].text = v; saveNow(); }
});

// ---------------- 교정 팝업 ----------------
let popCtx = null;
function openPop(mark, i, k) {
  const g = sugFor(cur.segments[i].text)[k];
  if (!g) return;
  popCtx = { i, g };
  const pop = $('pop');
  pop.innerHTML = `<p class="from">“${esc(g.from)}” →</p>` +
    g.cands.map((c, j) => `<button class="c" data-j="${j}">${esc(c.term)} <small>${Math.round(c.score * 100)}%</small></button>`).join('') +
    `<div class="row"><input type="text" id="popCustom" placeholder="직접 입력" autocomplete="off"><button class="ghost" id="popOk">바꾸기</button></div>` +
    `<label><input type="checkbox" id="popRemember" checked> 다음부터 자동으로 바꾸기</label>` +
    `<div class="row"><button class="ghost" id="popIgnore">그대로 두기</button><button class="ghost" id="popPlay">이 부분 듣기</button></div>`;
  pop.hidden = false;
  const r = mark.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let x = Math.min(window.innerWidth - w - 8, Math.max(8, r.left));
  let y = r.bottom + 6;
  if (y + h > window.innerHeight - 8) y = Math.max(8, r.top - h - 6);
  pop.style.left = x + 'px'; pop.style.top = y + 'px';
  pop.querySelector('button.c')?.focus();
}
function closePop() { $('pop').hidden = true; popCtx = null; }
function applyFix(to) {
  if (!popCtx || !to) return;
  const { i, g } = popCtx;
  const remember = $('popRemember').checked;
  const s = cur.segments[i];
  s.text = s.text.slice(0, g.start) + to + s.text.slice(g.end);
  if (remember && g.from !== to) {
    addDict(g.from, to);
    // 이 녹음의 다른 문장에도 바로 적용
    cur.segments.forEach((x) => { x.text = x.text.split(g.from).join(to); });
    render();
  } else rerenderSeg(i);
  saveNow();
  closePop();
}
$('pop').addEventListener('click', (e) => {
  const c = e.target.closest('button.c');
  if (c) return applyFix(popCtx.g.cands[+c.dataset.j].term);
  if (e.target.id === 'popOk') return applyFix($('popCustom').value.trim());
  if (e.target.id === 'popIgnore') {
    ignore.add(popCtx.g.from); LS.set('ignore', [...ignore].slice(-2000));
    const i = popCtx.i; closePop(); sugCache.clear(); rerenderSeg(i); return;
  }
  if (e.target.id === 'popPlay') { playFrom(cur.segments[popCtx.i].start); }
});
$('pop').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'popCustom') applyFix(e.target.value.trim()); });
document.addEventListener('pointerdown', (e) => { if (!$('pop').hidden && !e.target.closest('#pop') && !e.target.closest('mark.sug')) closePop(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closePop(); closePanel(); } });

// ---------------- 재생 ----------------
const audio = $('audio');
function setAudio(blob) {
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = blob && blob.size ? URL.createObjectURL(blob) : null;
  if (audioUrl) { audio.src = audioUrl; $('player').hidden = false; } else { audio.removeAttribute('src'); $('player').hidden = true; }
  curBlob = audioUrl ? blob : null;
}
let curBlob = null;
function playFrom(t) {
  if (rec.on) { status('녹음이 끝난 뒤 재생할 수 있어요.'); return; }
  if (!audioUrl) { status('이 녹음에는 음성 파일이 없어요.'); return; }
  const go = () => { audio.currentTime = Math.max(0, t - 0.8); audio.play().catch(() => {}); };
  // webm은 길이 정보가 없어 처음 탐색이 느릴 수 있어 metadata 이후 이동
  if (audio.readyState >= 1) go(); else audio.addEventListener('loadedmetadata', go, { once: true });
}
let lastNow = -1;
audio.addEventListener('timeupdate', () => {
  if (!cur) return;
  const t = audio.currentTime + 0.3;
  let idx = -1;
  for (let i = 0; i < cur.segments.length; i++) { if (cur.segments[i].start <= t) idx = i; else break; }
  if (idx === lastNow) return;
  document.querySelector('.seg.now')?.classList.remove('now');
  const el = document.querySelector(`.seg[data-i="${idx}"]`);
  updateLiveForPlayback(idx);
  if (el) {
    el.classList.add('now');
    if ($('follow').checked && !audio.paused) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  lastNow = idx;
});
document.querySelectorAll('.rate').forEach((b) => b.addEventListener('click', () => {
  audio.playbackRate = +b.dataset.r;
  document.querySelectorAll('.rate').forEach((x) => x.classList.toggle('on', x === b));
}));

// ---------------- 내보내기 ----------------
function transcriptText(withHeader) {
  if (!cur) return '';
  const head = withHeader ? `${cur.title}\n${new Date(cur.created).toLocaleString('ko-KR')} · ${fmt(cur.duration || 0)}\n\n` : '';
  if (cur.deckId && cur.segments.some((s) => s.page != null) && withHeader) {
    let out = head, last = -1;
    for (const s of cur.segments) {
      if (s.page !== last) { out += `\n## 슬라이드 ${(s.page ?? 0) + 1}\n`; last = s.page; }
      out += `[${fmt(s.start)}] ${s.off ? '(슬라이드 밖) ' : ''}${s.text}\n`;
    }
    return out;
  }
  return head + cur.segments.map((s) => `[${fmt(s.start)}] ${s.text}`).join('\n');
}
async function saveFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] }) && /iPad|iPhone|Android/i.test(navigator.userAgent)) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const safeName = () => (cur?.title || 'medrecord').replace(/[\\/:*?"<>|]+/g, '_');
$('exportTxt').addEventListener('click', () => {
  if (!cur || !cur.segments.length) return status('저장할 내용이 없어요.');
  saveFile(new Blob([transcriptText(true)], { type: 'text/plain;charset=utf-8' }), safeName() + '.txt');
});
$('exportAudio').addEventListener('click', () => {
  if (!curBlob) return status('저장할 음성이 없어요.');
  const ext = /mp4/.test(curBlob.type) ? 'm4a' : /ogg/.test(curBlob.type) ? 'ogg' : 'webm';
  saveFile(curBlob, safeName() + '.' + ext);
});

// Claude 교정: 프롬프트 복사 → Claude 앱에 붙여넣기 → 결과 붙여넣기
$('claudeBtn').addEventListener('click', () => {
  if (!cur || !cur.segments.length) return status('먼저 녹음하거나 녹음을 열어주세요.');
  const termList = $('terms').value.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 400).join(', ');
  const prompt = `아래는 의대 강의를 음성인식으로 받아쓴 녹취록이야. 음성인식이 의학용어를 소리 나는 대로 잘못 적은 부분(예: 잔토크로미아 → xanthochromia, 지주 막하출혈 → 지주막하출혈)만 고쳐줘.\n규칙:\n- 내용을 요약하거나 문장을 다듬지 말고, 잘못 들린 단어만 바꿔.\n- 각 줄 앞의 [시각]은 그대로 두고, 줄 수와 순서도 그대로 유지해.\n- 영어 의학용어는 영어 철자로, 한글 의학용어는 표준 용어로.\n- 확실하지 않으면 원래대로 둬.\n- 결과는 녹취록만 출력해 (설명 없이).\n\n강의 용어 참고: ${termList || '(없음)'}\n\n녹취록:\n${transcriptText(false)}`;
  modal('Claude로 교정하기',
    `<p>① <b>프롬프트 복사</b> → Claude 앱 새 대화에 붙여넣기 (강의안 PDF도 같이 첨부하면 더 정확해요)<br>② Claude가 준 결과를 아래 칸에 붙여넣고 <b>적용</b>${slideMode() ? '<br>슬라이드별 요약은 복사해서 Claude에 붙여넣으면 끝 (여기 붙여넣을 필요 없음)' : ''}</p><textarea id="fixIn" rows="10" placeholder="[00:12] 교정된 문장…"></textarea>`,
    [['프롬프트 복사', async (btn) => {
      try { await navigator.clipboard.writeText(prompt); btn.textContent = '복사됨 ✓'; }
      catch { $('fixIn').value = prompt; $('fixIn').select(); btn.textContent = '칸에 넣었어요. 직접 복사하세요'; }
    }, false], ...(slideMode() ? [['슬라이드별 요약 프롬프트 복사', async (btn) => {
      const sp = slideSummaryPrompt();
      try { await navigator.clipboard.writeText(sp); btn.textContent = '복사됨 ✓ (Claude에 붙여넣기)'; }
      catch { $('fixIn').value = sp; $('fixIn').select(); btn.textContent = '칸에 넣었어요. 직접 복사하세요'; }
    }, false]] : []), ['적용', () => applyClaude($('fixIn').value), true]]);
});
function applyClaude(txt) {
  const lines = txt.split('\n').map((l) => l.match(/^\s*\[(\d+(?::\d+){1,2})\]\s?(.*)$/)).filter(Boolean);
  if (!lines.length) { status('[시각] 형식의 줄을 찾지 못했어요.', true); return false; }
  const toSec = (t) => t.split(':').reduce((a, b) => a * 60 + +b, 0);
  let n = 0, j = 0;
  for (const [, t, body] of lines) {
    const sec = toSec(t);
    // 같은 시각의 문장을 순서대로 찾아 교체
    while (j < cur.segments.length && Math.floor(cur.segments[j].start) < sec) j++;
    if (j < cur.segments.length && Math.floor(cur.segments[j].start) === sec) {
      if (cur.segments[j].text !== body.trim()) { cur.segments[j].text = body.trim(); n++; }
      j++;
    }
  }
  saveNow(); render();
  status(`${n}개 문장이 교정됐어요.`);
}


// ---------------- 정밀 받아쓰기 (Groq · Whisper large-v3) ----------------
// 녹음 파일을 Groq에 보내 Whisper로 다시 받아쓴다. 강의 용어를 prompt로 넘겨 철자를 맞춘다.
const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MAX_UPLOAD = 24 * 1024 * 1024;
$('groqKey').value = LS.get('groqKey', '');
$('groqKey').addEventListener('change', () => { LS.set('groqKey', $('groqKey').value.trim()); });
$('liveSR').checked = LS.get('liveSR', true);
$('liveSR').addEventListener('change', () => LS.set('liveSR', $('liveSR').checked));

function whisperPrompt() {
  // 슬라이드에서 뽑힌 영어 용어·약어 우선, 한글 용어 조금 (Whisper prompt는 약 224토큰까지)
  const list = $('terms').value.split('\n').map((x) => x.trim()).filter(Boolean);
  const en = list.filter((t) => /[A-Za-z]/.test(t)), ko = list.filter((t) => /[가-힣]/.test(t));
  let out = `${(cur && cur.title) || '의대 강의'}. 의학 강의 녹취. `;
  for (const t of [...en.slice(0, 60), ...ko.slice(0, 15)]) {
    if ((out + t).length > 420) break;
    out += t + ', ';
  }
  return out.replace(/, $/, '.');
}

function encodeWav(f32, rate) {
  const buf = new ArrayBuffer(44 + f32.length * 2), v = new DataView(buf);
  const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + f32.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, f32.length * 2, true);
  for (let i = 0; i < f32.length; i++) { const x = Math.max(-1, Math.min(1, f32[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

// 큰 파일은 16kHz로 풀어서 10분씩 잘라 보낸다
async function audioParts(blob) {
  const ext = /mp4/.test(blob.type) ? 'm4a' : /ogg/.test(blob.type) ? 'ogg' : 'webm';
  if (blob.size <= MAX_UPLOAD) return [{ blob, offset: 0, name: 'lecture.' + ext }];
  status('녹음이 길어서 나눠 보내려고 준비 중… (잠시 걸려요)', false, 0);
  const ctx = new OfflineAudioContext(1, 16000, 16000);
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
  const data = buf.getChannelData(0), rate = buf.sampleRate, step = rate * 600;
  const parts = [];
  for (let i = 0; i < data.length; i += step) parts.push({ blob: encodeWav(data.subarray(i, Math.min(data.length, i + step)), rate), offset: i / rate, name: `part${parts.length + 1}.wav` });
  return parts;
}

// Whisper가 조용한 구간에서 지어내는 말 걸러내기
const HALLU = /^(감사합니다\.?|시청해\s?주셔서 감사합니다\.?|구독과 좋아요.*|MBC 뉴스.*|자막.*제공.*|다음 영상에서 만나요\.?|\.+)$/;
function cleanSegs(segs) {
  const out = [];
  for (const g of segs) {
    const text = (g.text || '').trim();
    if (!text) continue;
    if (g.no_speech_prob > 0.6 && g.avg_logprob < -1) continue;
    if (g.compression_ratio > 2.6) continue;
    if (HALLU.test(text) && (g.no_speech_prob > 0.2 || g.end - g.start < 3)) continue;
    const last = out[out.length - 1];
    if (last && last.text === text) { last.end = g.end; continue; }
    out.push({ start: g.start, end: g.end, text });
  }
  return out;
}

async function groqOnce(part, key, prompt) {
  const fd = new FormData();
  fd.append('file', part.blob, part.name);
  fd.append('model', 'whisper-large-v3');
  fd.append('language', 'ko');
  fd.append('response_format', 'verbose_json');
  fd.append('temperature', '0');
  fd.append('prompt', prompt);
  let res;
  try { res = await fetch(GROQ_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: fd }); }
  catch { throw new Error('Groq 서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.'); }
  if (res.ok) return res.json();
  let msg = '';
  try { msg = (await res.json()).error?.message || ''; } catch {}
  if (res.status === 401) throw new Error('Groq 키가 맞지 않아요. 자료 패널에서 키를 다시 넣어주세요.');
  if (res.status === 413) throw new Error('파일이 너무 커요. (' + msg + ')');
  if (res.status === 429) { const e = new Error('Groq 무료 한도에 걸렸어요. ' + (res.headers.get('retry-after') ? `${res.headers.get('retry-after')}초 뒤` : '조금 뒤') + ' 다시 눌러주세요. (' + msg + ')'); e.retry = +res.headers.get('retry-after') || 0; throw e; }
  throw new Error(`Groq 오류 ${res.status}: ${msg}`);
}

let whisperBusy = false;
async function whisperRun() {
  if (whisperBusy) return;
  if (rec.on) return status('녹음이 끝난 뒤 할 수 있어요.');
  if (!cur || !curBlob) return status('음성이 있는 녹음을 먼저 열어주세요. (받아쓰기 우선 모드로 녹음한 건 음성이 없어요)');
  const key = LS.get('groqKey', '');
  if (!key) { status('Groq 키를 먼저 넣어주세요 (무료).', true); openPanel('groqKey'); return; }
  whisperBusy = true;
  $('whisperBtn').disabled = true;
  const t0 = performance.now();
  const timer = setInterval(() => { $('whisperBtn').textContent = `받아쓰는 중 ${Math.round((performance.now() - t0) / 1000)}초`; }, 1000);
  try {
    const parts = await audioParts(curBlob);
    const prompt = whisperPrompt();
    let segs = [];
    for (let i = 0; i < parts.length; i++) {
      status(`정밀 받아쓰기 중… ${parts.length > 1 ? `(${i + 1}/${parts.length}) ` : ''}녹음 ${fmt(cur.duration || audio.duration || 0)} 분량은 보통 1분 안쪽이에요.`, false, 0);
      let r;
      try { r = await groqOnce(parts[i], key, prompt); }
      catch (e) { if (e.retry && e.retry <= 30) { await new Promise((ok) => setTimeout(ok, e.retry * 1000)); r = await groqOnce(parts[i], key, prompt); } else throw e; }
      segs = segs.concat((r.segments || []).map((g) => ({ ...g, start: g.start + parts[i].offset, end: g.end + parts[i].offset })));
    }
    const clean = cleanSegs(segs);
    if (!clean.length) throw new Error('받아쓴 내용이 없어요. 녹음에 소리가 들어갔는지 확인해 주세요.');
    if (!cur.liveSegments) cur.liveSegments = cur.segments;
    cur.segments = clean.map((g) => ({ start: g.start, end: g.end, text: F.applyDict(g.text, dict) }));
    cur.whisper = true;
    if (deck && cur.deckId === deck.id) alignAll();
    render(); saveNow(); renderSessions();
    statusAction(`정밀 받아쓰기 완료 · 문장 ${cur.segments.length}개 (${Math.round((performance.now() - t0) / 1000)}초)`, '실시간 결과로 되돌리기', () => {
      if (!cur.liveSegments) return;
      cur.segments = cur.liveSegments; delete cur.liveSegments; cur.whisper = false;
      if (deck && cur.deckId === deck.id) alignAll();
      render(); saveNow(); status('실시간 결과로 되돌렸어요.');
    }, false);
  } catch (e) {
    status(e.message || String(e), true, 0);
  } finally {
    clearInterval(timer);
    whisperBusy = false;
    $('whisperBtn').disabled = false;
    $('whisperBtn').textContent = '정밀 받아쓰기';
  }
}
$('whisperBtn').addEventListener('click', whisperRun);

// ---------------- 패널 / 모달 ----------------
const panel = $('panel');
function closePanel() { panel.classList.remove('open'); }
function openPanel(focusId) {
  panel.classList.add('open');
  if (focusId) setTimeout(() => { const el = $(focusId); el.scrollIntoView({ block: 'center' }); el.focus(); }, 250);
}
$('panelBtn').addEventListener('click', () => openPanel());
$('panelClose').addEventListener('click', closePanel);

function modal(title, bodyHTML, btns) {
  $('mTitle').textContent = title;
  $('mBody').innerHTML = bodyHTML;
  const box = $('mBtns');
  box.innerHTML = '';
  const close = () => { $('modal').hidden = true; };
  const cancel = document.createElement('button');
  cancel.className = 'ghost'; cancel.textContent = '닫기'; cancel.onclick = close;
  box.appendChild(cancel);
  for (const [label, fn, primary, danger] of btns) {
    const b = document.createElement('button');
    b.className = primary ? 'primary' + (danger ? ' danger' : '') : 'ghost';
    b.textContent = label;
    b.onclick = async () => { const keep = await fn(b); if (primary && keep !== false) close(); };
    box.appendChild(b);
  }
  $('modal').hidden = false;
}
function ask(title, msg, okLabel, fn, danger) {
  modal(title, `<p>${esc(msg)}</p>`, [[okLabel, fn, true, danger]]);
}
$('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('modal').hidden = true; });

// ---------------- 시작 ----------------
loadVocab();
$('slideView').checked = LS.get('slideView', true);
newSession();
const lastDeck = LS.get('deckId', null);
if (lastDeck) loadDeck(lastDeck).then(() => render());
renderDecks();
renderSessions().then(async () => {
  // 지난번에 녹음 도중 꺼졌던 세션 복구 안내
  const all = await DB.allSessions();
  const broken = all.find((s) => !s.duration && s.segments.length);
  if (broken) status(`정지하지 못하고 꺼진 녹음이 있어요: “${broken.title}”. 목록에서 열 수 있습니다.`, false, 10000);
});
if (!SR) status('이 브라우저는 실시간 받아쓰기를 지원하지 않아요. 안드로이드는 크롬, 아이패드는 사파리로 열어주세요.', true, 0);
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
