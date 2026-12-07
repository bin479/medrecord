/* 의학용어 퍼지 매칭: 한글로 잘못 받아쓴 영어 용어(잔토크로미아 → xanthochromia)와
   띄어쓰기/오탈자가 섞인 한글 용어(지주 막하출혈 → 지주막하출혈)를 찾아 후보를 제안한다. */
(function (g) {
  'use strict';

  // ---------- 한글 분해 ----------
  const CHO_CLS = ['K','K','N','T','T','L','M','P','P','S','S','','C','C','C','K','T','P',''];
  const JONG_CLS = ['','K','K','K','N','N','N','T','L','L','L','L','L','L','L','L','M','P','P','S','S','N','C','C','K','T','P',''];
  const CHO_J = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
  const JUNG_J = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ';
  const JONG_J = ['','ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];

  const isHangul = (c) => c >= 0xac00 && c <= 0xd7a3;
  const hasHangul = (s) => /[가-힣]/.test(s);
  const hasLatin = (s) => /[A-Za-z]/.test(s);

  function jamo(s) {
    let out = '';
    for (const ch of s) {
      const c = ch.charCodeAt(0);
      if (isHangul(c)) {
        const i = c - 0xac00;
        out += CHO_J[Math.floor(i / 588)] + JUNG_J[Math.floor((i % 588) / 28)] + JONG_J[i % 28];
      } else if (/[A-Za-z0-9]/.test(ch)) out += ch.toLowerCase();
    }
    return out;
  }

  // 한글 → 자음 골격 (모음·ㅇ·ㅎ 무시, 비슷한 소리는 한 부류)
  function hangulSkel(s) {
    let out = '';
    for (const ch of s) {
      const c = ch.charCodeAt(0);
      if (!isHangul(c)) continue;
      const i = c - 0xac00;
      out += CHO_CLS[Math.floor(i / 588)] + JONG_CLS[i % 28];
    }
    return collapse(out);
  }

  // 영어 → 같은 자음 골격
  function latinSkel(s) {
    let w = s.toLowerCase().replace(/[^a-z]/g, ' ').trim();
    w = w.split(/\s+/).map((t) => t.replace(/^x/, 'z').replace(/^ps/, 's').replace(/^pn/, 'n').replace(/^mn/, 'n').replace(/^kn/, 'n').replace(/^gn/, 'n')).join('');
    w = w
      .replace(/sch/g, 'sk').replace(/ch/g, 'k').replace(/ck/g, 'k')
      .replace(/ph/g, 'f').replace(/th/g, 't').replace(/sh/g, 's')
      .replace(/tion/g, 'sn').replace(/sion/g, 'sn')
      .replace(/c(?=[eiy])/g, 's').replace(/g(?=[eiy])/g, 'j')
      .replace(/x/g, 'ks').replace(/q/g, 'k').replace(/ng/g, 'N');
    const map = { g: 'K', k: 'K', c: 'K', d: 'T', t: 'T', b: 'P', p: 'P', f: 'P', v: 'P', j: 'C', z: 'C', s: 'S', r: 'L', l: 'L', m: 'M', n: 'N', N: 'N' };
    let out = '';
    for (const ch of w) out += map[ch] || '';
    return collapse(out);
  }

  function collapse(s) { return s.replace(/(.)\1+/g, '$1'); }

  function lev(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m) return n; if (!n) return m;
    let prev = new Array(n + 1), cur = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
      cur[0] = i;
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      [prev, cur] = [cur, prev];
    }
    return prev[n];
  }
  const sim = (a, b) => 1 - lev(a, b) / Math.max(a.length, b.length, 1);

  // 문장 끝 조사 떼기 (토크로미아가 → 토크로미아)
  const PARTICLES = ['에서는','에서','으로','에는','이라고','라고','이고','이나','이랑','하고','까지','부터','처럼','보다','은','는','이','가','을','를','의','에','로','와','과','도','만','랑','요'];
  function stripParticle(t) {
    const out = [t];
    for (const p of PARTICLES) if (t.length > p.length + 1 && t.endsWith(p)) { out.push(t.slice(0, -p.length)); break; }
    return out;
  }

  // 일상어가 의학용어로 오인되는 것을 막는 금지어
  const STOP = new Set('그러니까 그래가지고 그렇죠 그런데 그러면 그리고 그래서 그러나 그러니 이렇게 저렇게 어떻게 그렇게 굉장히 사실은 일단은 여러분 선생님 말하자면 그다음에 다음에 왜냐하면 때문에 해가지고 거예요 합니다 됩니다 있습니다 없습니다 이거는 저거는 그거는 이런거 그런거 했는데 하는데 있는데 없는데 나오는 나오고 생각하면 생각해 보면 중요한 중요합니다 기억하세요 시험에'.split(' '));

  /** 용어 목록을 매칭용으로 준비 */
  function prepareTerms(list) {
    const seen = new Set();
    const out = [];
    for (const raw of list) {
      const term = String(raw || '').trim();
      if (!term || seen.has(term.toLowerCase())) continue;
      seen.add(term.toLowerCase());
      if (hasHangul(term)) {
        const j = jamo(term.replace(/\s+/g, ''));
        if (j.length >= 6) out.push({ term, kind: 'ko', key: j, syl: term.replace(/[^가-힣]/g, '').length });
      } else if (hasLatin(term)) {
        const sk = latinSkel(term);
        if (sk.length >= 3) out.push({ term, kind: 'en', key: sk, low: term.toLowerCase().replace(/[^a-z0-9]/g, '') });
      }
    }
    return out;
  }

  /** 텍스트에서 교정 후보 찾기 → [{start,end,from,cands:[{term,score}]}] (겹침 없음) */
  function suggest(text, terms, opts) {
    opts = opts || {};
    const minEn = opts.minEn || 0.8, minKo = opts.minKo || 0.8;
    const toks = [];
    const re = /\S+/g; let m;
    while ((m = re.exec(text))) toks.push({ s: m.index, e: m.index + m[0].length, t: m[0].replace(/[.,!?;:"'()\[\]…·~]+$/g, '') });
    const found = [];
    for (let i = 0; i < toks.length; i++) {
      for (let n = 1; n <= 3 && i + n <= toks.length; n++) {
        const span = toks.slice(i, i + n);
        const joined = span.map((x) => x.t).join(' ');
        if (!joined) continue;
        const start = span[0].s, end = span[n - 1].s + span[n - 1].t.length;
        const cands = [];
        const hk = hasHangul(joined), lt = hasLatin(joined);
        if (hk && !lt) {
          if (n === 1 && STOP.has(joined)) continue;
          for (const v0 of stripParticle(joined)) {
            const v = v0.trimEnd();
            const vs = v.replace(/\s+/g, '');
            const sk = hangulSkel(vs);
            const jm = jamo(vs);
            for (const t of terms) {
              let sc = 0;
              if (t.kind === 'en' && sk.length >= 3 && Math.abs(sk.length - t.key.length) <= 2) {
                sc = sim(sk, t.key);
                if (sk.length < 4 && sc < 1) sc = 0;
                if (sc < minEn) sc = 0;
              } else if (t.kind === 'ko' && Math.abs(vs.length - t.syl) <= 1 && v !== t.term) {
                sc = sim(jm, t.key);
                if (sc < minKo) sc = 0;
              }
              if (sc > 0) cands.push({ term: t.term, score: sc, cut: v.length < joined.length ? joined.length - v.length : 0 });
            }
          }
        } else if (lt && !hk) {
          const low = joined.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (low.length < 5) continue;
          for (const t of terms) {
            if (t.kind !== 'en' || t.low === low) continue;
            if (Math.abs(t.low.length - low.length) > 3) continue;
            const sc = sim(low, t.low);
            if (sc >= 0.82) cands.push({ term: t.term, score: sc, cut: 0 });
          }
        }
        if (cands.length) {
          cands.sort((a, b) => b.score - a.score);
          const uniq = []; const u = new Set();
          for (const c of cands) if (!u.has(c.term)) { u.add(c.term); uniq.push(c); }
          const best = uniq[0];
          // 조사는 남겨두고 앞부분만 바꾼다
          found.push({ start, end: end - best.cut, from: text.slice(start, end - best.cut), cands: uniq.slice(0, 4).map(({ term, score }) => ({ term, score })), score: best.score + n * 0.001 });
        }
      }
    }
    found.sort((a, b) => b.score - a.score);
    const taken = [];
    for (const f of found) if (!taken.some((x) => f.start < x.end && x.start < f.end)) taken.push(f);
    return taken.sort((a, b) => a.start - b.start);
  }

  // ---------- 강의안 텍스트에서 용어 뽑기 ----------
  const EN_STOP = new Set('the and for with from that this are was were have has had not but you your our their which what when where who will can may must should could would into onto than then there these those such also only more most less very each other some any all both between after before during about over under using used use case cases page figure table slide lecture prof patient patients normal level high low increase decrease left right type types first second third include including example see note common usually usual rare often well due per etc vs via one two three four five six seven eight nine ten year years day days week weeks month months hour hours min max total part pre post test tests result results sign signs treatment diagnosis therapy disease diseases syndrome cause causes prevent prevents prevented show shows shown seen make makes made give gives given take takes found find present presents presented occur occurs related associated'.split(' '));
  const KO_STOP = new Set('있습니다 합니다 됩니다 때문에 그리고 그러나 경우에는 경우에 가지고 있는 하는 되는 대한 위해 위한 통해 따라 이상 이하 미만 초과 정도 사용 증가 감소 환자 치료 진단 검사 소견 원인 증상 질환 교수님 강의 학습부 기출 문제 정답 해설 보기 다음 중 옳은 것은 아닌 것은 가장 적절한'.split(' '));

  function extractTerms(text, opts) {
    opts = opts || {};
    const max = opts.max || 600;
    const cnt = new Map();
    const add = (t, w) => cnt.set(t, (cnt.get(t) || 0) + (w || 1));
    // 영어 단어/약어
    const enWords = text.match(/[A-Za-z][A-Za-z0-9\-']{1,}/g) || [];
    const lowerCount = new Map();
    for (const w of enWords) {
      const clean = w.replace(/^[-']+|[-']+$/g, '');
      if (clean.length < 2) continue;
      const low = clean.toLowerCase();
      if (EN_STOP.has(low)) continue;
      if (/^[A-Z][A-Z0-9\-]{1,7}$/.test(clean)) { add(clean, 1.5); continue; } // 약어 (SAH, CSF, MRI)
      if (clean.length < 4) continue;
      lowerCount.set(low, (lowerCount.get(low) || 0) + 1);
    }
    for (const [low, c] of lowerCount) add(low, c);
    // 영어 2~3단어 구 (2회 이상)
    const lines = text.split(/[\n.;:,()\[\]·•\-–—]/);
    const phr = new Map();
    for (const line of lines) {
      const ws = (line.match(/[A-Za-z][A-Za-z0-9']+/g) || []).map((x) => x.toLowerCase());
      for (let n = 2; n <= 3; n++) for (let i = 0; i + n <= ws.length; i++) {
        const seg = ws.slice(i, i + n);
        if (seg.some((x) => x.length < 3) || EN_STOP.has(seg[0]) || EN_STOP.has(seg[n - 1])) continue;
        const k = seg.join(' ');
        phr.set(k, (phr.get(k) || 0) + 1);
      }
    }
    for (const [k, c] of phr) if (c >= 2) add(k, c * 1.2);
    // 한글 용어 (3글자 이상, 2회 이상, 조사 제거)
    const koCount = new Map();
    for (const w of text.match(/[가-힣]{3,}/g) || []) {
      const base = stripParticle(w).pop();
      if (base.length < 3 || KO_STOP.has(base)) continue;
      koCount.set(base, (koCount.get(base) || 0) + 1);
    }
    for (const [k, c] of koCount) if (c >= 2) add(k, c);
    return [...cnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map((x) => x[0]);
  }

  /** 사용자 교정사전 적용 (긴 것부터) */
  function applyDict(text, dict) {
    const keys = Object.keys(dict || {}).filter(Boolean).sort((a, b) => b.length - a.length);
    let out = text;
    for (const k of keys) out = out.split(k).join(dict[k]);
    return out;
  }

  const api = { jamo, hangulSkel, latinSkel, lev, sim, prepareTerms, suggest, extractTerms, applyDict, stripParticle };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  g.MedFuzzy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
