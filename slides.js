/* 슬라이드 ↔ 녹취 짝짓기
   - 실시간: 최근 몇 문장과 각 슬라이드 글자를 비교해 지금 슬라이드를 추정 (순서상 다음 장을 우대)
   - 녹음 후: 전체 문장을 한 번에 보고 슬라이드 순서를 고려한 최적 배정(비터비) */
(function (g) {
  'use strict';
  const F = g.MedFuzzy || (typeof require !== 'undefined' ? require('./fuzzy.js') : null);

  const EN_STOP = new Set('the and for with from that this are was were have has had not but you your our their which what when where who will can may must should could would into than then there these those such also only more most less very each other some any all both between after before during about over under use used using page slide figure table'.split(' '));

  function tokens(text) {
    const out = [];
    for (const w of text.match(/[A-Za-z][A-Za-z0-9\-]*|[가-힣]+/g) || []) {
      if (/^[A-Za-z]/.test(w)) {
        if (/^[A-Z][A-Z0-9]{1,6}$/.test(w)) { out.push(w.toLowerCase()); continue; }
        const l = w.toLowerCase().replace(/-+$/, '');
        if (l.length >= 3 && !EN_STOP.has(l)) out.push(l);
        // guillain-barre 같은 하이픈 단어는 부분도
        if (l.includes('-')) for (const part of l.split('-')) if (part.length >= 4) out.push(part);
      } else {
        const base = F ? F.stripParticle(w).pop() : w;
        if (base.length >= 2) out.push(base);
      }
    }
    return out;
  }

  /** pages: [텍스트] → 색인 */
  function buildIndex(pages) {
    const P = pages.length;
    const tf = pages.map((t) => {
      const m = new Map();
      for (const k of tokens(t || '')) m.set(k, (m.get(k) || 0) + 1);
      return m;
    });
    const df = new Map();
    for (const m of tf) for (const k of m.keys()) df.set(k, (df.get(k) || 0) + 1);
    const w = tf.map((m) => {
      const norm = Math.sqrt(m.size + 5);
      const out = new Map();
      for (const [k, c] of m) out.set(k, (Math.log(1 + P / df.get(k)) * (1 + Math.log(c))) / norm);
      return out;
    });
    return { P, w, vocab: df };
  }

  /** 문장 하나의 슬라이드별 점수 (extra: 교정 후보로 얻은 추가 토큰) */
  function segScores(idx, text, extra) {
    const toks = new Set(tokens(text));
    if (extra) for (const e of extra) for (const t of tokens(e)) toks.add(t);
    const s = new Float64Array(idx.P);
    let known = 0;
    for (const t of toks) {
      if (!idx.vocab.has(t)) continue;
      known++;
      for (let p = 0; p < idx.P; p++) { const v = idx.w[p].get(t); if (v) s[p] += v; }
    }
    return { s, known, n: toks.size };
  }

  function trans(a, b) {
    const d = b - a;
    if (d === 0) return 0;
    if (d === 1) return 0.12;
    if (d > 1 && d <= 3) return 0.35 + 0.05 * d;
    if (d > 3) return 0.8;
    if (d === -1) return 0.45;
    return 0.85;
  }

  /** 전체 배정: rows = segScores 결과 배열, anchors = {segIndex: page} → {page[], off[]} */
  function align(idx, rows, anchors) {
    const N = rows.length, P = idx.P;
    if (!N || !P) return { page: [], off: [] };
    anchors = anchors || {};
    // 문장마다 먼저 0~1로 맞춘 뒤(한 문장이 이웃을 끌고 가지 않게) 앞뒤와 살짝 섞는다
    const rn = rows.map((r) => {
      let mx = 0; for (let p = 0; p < P; p++) mx = Math.max(mx, r.s[p]);
      const out = new Float64Array(P);
      if (mx > 0) { const conf = Math.min(1, mx / 0.4); for (let p = 0; p < P; p++) out[p] = (r.s[p] / mx) * conf; }
      return out;
    });
    const em = [];
    for (let i = 0; i < N; i++) {
      const e = new Float64Array(P);
      const wts = [[i - 2, 0.1], [i - 1, 0.3], [i, 1], [i + 1, 0.3], [i + 2, 0.1]];
      for (const [j, wt] of wts) if (j >= 0 && j < N) for (let p = 0; p < P; p++) e[p] += wt * rn[j][p];
      if (anchors[i] != null) for (let p = 0; p < P; p++) e[p] = p === anchors[i] ? 5 : -1e9;
      em.push(e);
    }
    let score = new Float64Array(P);
    for (let p = 0; p < P; p++) score[p] = em[0][p] - (p === 0 ? 0 : 0.2 + 0.02 * Math.min(p, 10));
    const back = [];
    for (let i = 1; i < N; i++) {
      const ns = new Float64Array(P), bk = new Int32Array(P);
      for (let p = 0; p < P; p++) {
        let best = -Infinity, arg = 0;
        for (let q = 0; q < P; q++) { const v = score[q] - trans(q, p); if (v > best) { best = v; arg = q; } }
        ns[p] = best + em[i][p]; bk[p] = arg;
      }
      back.push(bk); score = ns;
    }
    let p = 0; for (let q = 1; q < P; q++) if (score[q] > score[p]) p = q;
    const page = new Array(N);
    page[N - 1] = p;
    for (let i = N - 1; i > 0; i--) { p = back[i - 1][p]; page[i - 1] = p; }
    const off = rows.map((r, i) => r.n >= 3 && r.s[page[i]] === 0);
    return { page, off };
  }

  /** 실시간 추정기 */
  function liveTracker(idx, start) {
    let cur = start || 0;
    const win = [];
    return {
      get page() { return cur; },
      set(p) { cur = Math.max(0, Math.min(idx.P - 1, p)); win.length = 0; },
      push(row) {
        win.push(row); if (win.length > 4) win.shift();
        const s = new Float64Array(idx.P);
        const wts = [0.35, 0.55, 0.8, 1];
        win.forEach((r, k) => { const wt = wts[wts.length - win.length + k]; for (let p = 0; p < idx.P; p++) s[p] += wt * r.s[p]; });
        let best = cur, bv = -1;
        for (let p = 0; p < idx.P; p++) {
          const d = p - cur;
          // 지금 장과 다음 장은 우대, 멀리 뛰는 건 더 강한 근거가 필요
          const mult = d === 0 ? 1.25 : d === 1 ? 1.15 : d > 1 && d <= 3 ? 0.95 : d === -1 ? 0.85 : 0.7;
          const v = s[p] * mult;
          if (v > bv) { bv = v; best = p; }
        }
        if (best !== cur && s[best] > 0.25 && s[best] > s[cur] * 1.2) {
          cur = best;
          // 장이 바뀌면 이전 장 얘기가 끌어당기지 않게 최근 것만 남김
          win.splice(0, win.length - 1);
          return true;
        }
        return false;
      },
    };
  }

  const api = { tokens, buildIndex, segScores, align, liveTracker };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  g.MedSlides = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
