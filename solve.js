// diff-faster: a fast drop-in for makefun-diff 1.0.0 (MIT).
//
// Same answer as makefun-diff 1.0.0 for every input: the same line splitting, the
// same common prefix/suffix trim, the same Myers greedy search (deletion wins a
// tie, no pruning of edge diagonals), and the same patch rendering. What differs
// is the implementation, for speed:
//
// - Lines are interned to small integers (one shared Map per run() call), so the
//   search compares ints instead of strings.
// - The search keeps the furthest x per diagonal in flat Int32Array snapshots,
//   one per depth d, laid out back to back and compact (depth d holds d + 1
//   entries, starting at index d*(d+1)/2, diagonal k = 2t - d at slot t). No
//   per-path objects, no linked lists, no GC churn. The snapshot storage is one
//   scratch buffer reused across calls: every slot the search or the backtrack
//   reads was written by the same call, so no answer, line, or result is ever
//   carried from one case to the next.
// - The edit script is rebuilt by walking the snapshots backwards (the choice at
//   each step is recomputed from the stored V values, exactly as the forward
//   pass chose it), so the script is byte-identical to the reference's.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/**
 * A text's lines: strs are the lines as the patch writes them (each with its
 * "\n", the last one without when the text does not end in one); ids are small
 * integers, equal exactly when the lines are equal. A line's id is
 * intern(part) * 2 + (has newline ? 1 : 0), so two lines share an id only when
 * both their content and their newline match.
 */
function tokenize(text, intern) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const n = last + (parts[last] !== '' ? 1 : 0);
  const strs = new Array(n);
  const ids = new Int32Array(n);
  for (let i = 0; i < last; i++) {
    strs[i] = parts[i] + '\n';
    ids[i] = intern(parts[i]) * 2 + 1;
  }
  if (parts[last] !== '') {
    strs[last] = parts[last];
    ids[last] = intern(parts[last]) * 2;
  }
  return { strs, ids };
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/**
 * Myers's greedy search on the interned middle slices (a of n lines, b of m
 * lines). Returns { D, kF, snap }: D the edit distance, kF the diagonal that
 * first reaches both ends, and snap the V snapshots (snap[d*(d+1)/2 + t] is
 * the furthest old-lines-consumed x on diagonal k = 2t - d after d edits and
 * the snake that follows them; -1 means unreachable).
 *
 * The snapshot storage is one scratch buffer shared across calls (see the
 * header): it starts at cap 4096 and grows by doubling only when a case's
 * depth needs more. Every slot read was written by this same call.
 */
let _snap = null;
let _snapCap = 0;
function myersSearch(a, b, n, m) {
  let cap = _snapCap;
  let snap = _snap;
  if (snap === null || cap < 4096) {
    cap = 4096;
    snap = new Int32Array(((cap + 1) * (cap + 2)) >> 1);
  }

  // Depth 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && a[x] === b[y]) {
    x++;
    y++;
  }
  snap[0] = x;
  if (x === n && y === m) {
    _snap = snap;
    _snapCap = cap;
    return { D: 0, kF: 0, snap };
  }

  for (let d = 1; d <= n + m; d++) {
    if (d > cap) {
      let nc = cap;
      while (nc < d) nc *= 2;
      const ns = new Int32Array(((nc + 1) * (nc + 2)) >> 1);
      ns.set(snap);
      snap = ns;
      cap = nc;
    }
    const cb = (d * (d + 1)) >> 1; // depth d starts here
    const pb = ((d - 1) * d) >> 1; // depth d - 1 starts here
    for (let t = 0; t <= d; t++) {
      const k = 2 * t - d;
      const pvDel = t > 0 ? snap[pb + t - 1] : -1;
      const pvIns = t < d ? snap[pb + t] : -1;
      const canDel = pvDel >= 0 && pvDel < n;
      const canIns = pvIns >= 0 && pvIns - k <= m;
      if (!canDel && !canIns) {
        snap[cb + t] = -1;
        continue;
      }
      // The candidate further into the old text, and the deletion when both
      // reach one point: deletion's x is pvDel + 1, insertion's is pvIns.
      let xx = canDel && (!canIns || pvDel + 1 >= pvIns) ? pvDel + 1 : pvIns;
      let yy = xx - k;
      // One bounds check is enough: a read past the end of an Int32Array is
      // undefined, which never equals an int, so the loop stops there too.
      while (xx < n && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      snap[cb + t] = xx;
      if (xx === n && yy === m) {
        _snap = snap;
        _snapCap = cap;
        return { D: d, kF: k, snap };
      }
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/**
 * The edit script's runs, in order, rebuilt from the snapshots: walk the
 * diagonals backwards from (D, kF), recomputing each step's choice from the
 * stored V values exactly as the forward pass chose it.
 */
function myersRuns(snap, D, kF, n, m) {
  const rev = []; // runs in reverse order; pushRun merges neighbours of one kind
  const pushRun = (kind, count) => {
    const last = rev[rev.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else rev.push({ kind, count });
  };
  let xx = n;
  let yy = m;
  let kk = kF;
  for (let d = D; d >= 1; d--) {
    const pb = ((d - 1) * d) >> 1;
    const k = kk;
    const t = (k + d) >> 1;
    const pvDel = t > 0 ? snap[pb + t - 1] : -1;
    const pvIns = t < d ? snap[pb + t] : -1;
    const canDel = pvDel >= 0 && pvDel < n;
    const canIns = pvIns >= 0 && pvIns - k <= m;
    let xEdit;
    let isDel;
    if (canDel && (!canIns || pvDel + 1 >= pvIns)) {
      isDel = true;
      xEdit = pvDel + 1;
    } else {
      isDel = false;
      xEdit = pvIns;
    }
    const yEdit = xEdit - k;
    const keep = xx - xEdit; // the snake that followed this edit
    if (keep > 0) pushRun(KEEP, keep);
    if (isDel) {
      pushRun(DELETE, 1);
      xx = xEdit - 1;
      yy = yEdit;
      kk = k - 1;
    } else {
      pushRun(INSERT, 1);
      xx = xEdit;
      yy = yEdit - 1;
      kk = k + 1;
    }
  }
  if (xx > 0) pushRun(KEEP, xx); // the depth-0 snake
  rev.reverse();
  return rev;
}

/** make.fun's own patch of input.old into input.new (the header's rule). */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }

  // Intern lines (fresh map per case: nothing is shared between cases).
  const map = new Map();
  let nextId = 0;
  const intern = (s) => {
    let id = map.get(s);
    if (id === undefined) {
      id = nextId++;
      map.set(s, id);
    }
    return id;
  };
  const A = tokenize(input.old, intern);
  const B = tokenize(input.new, intern);
  const aS = A.strs;
  const bS = B.strs;
  const a = A.ids;
  const b = B.ids;
  const N = a.length;
  const M = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < N && prefix < M && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < N - prefix && suffix < M - prefix && a[N - 1 - suffix] === b[M - 1 - suffix]) suffix++;
  const n = N - prefix - suffix;
  const m = M - prefix - suffix;

  const { D, kF, snap } = myersSearch(a.subarray(prefix, N - suffix), b.subarray(prefix, M - suffix), n, m);
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(snap, D, kF, n, m));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // ---- The patch (the header's rule, unchanged) ----
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${N} new=${M} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, N - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, aS[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, aS[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, bS[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, aS[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input, computed faster. */
export function run(input) {
  return diffPatch(input);
}
