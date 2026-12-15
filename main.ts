// Fastest Nested JSON Flattener to Dotted CSV (Node.js 22, stdlib only).
//
// Strategy, from profiling the practice case (812 KB in, 912 columns,
// 1.46 MB out; parse ~13 ms, flatten ~7 ms, assemble ~17 ms locally):
//  - JSON.parse does all decoding in native code (escapes, unicode,
//    canonical numbers), so no hand-written scanner can beat it safely.
//  - A per-path cache (nested Maps keyed by each object key) turns every
//    distinct dotted column name into a small integer id exactly once;
//    rows are flat [id, cell, id, cell, ...] arrays. for-in + array-shaped
//    cache nodes measured fastest of the flatten variants tried.
//  - Assembly is sparse: each row's few cells are insertion-sorted by
//    header position and joined with ','.repeat runs for the empty spans,
//    instead of filling and joining a full-width cell array per row
//    (the wide sparse table is the expensive shape). Very dense rows
//    fall back to a reused full-width array.
//  - CSV escaping checks the four special characters with indexOf,
//    which measured faster than a regex test on these short cells.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';

let inPath;
let outPath;
if (process.argv[2]) {
  inPath = process.argv[2];
  outPath = process.argv[3];
} else {
  const file = readdirSync('/input')[0];
  inPath = '/input/' + file;
  outPath = '/output/' + (file.endsWith('.in') ? file.slice(0, -3) : file) + '.out';
}

const rows = JSON.parse(readFileSync(inPath, 'utf8'));

// Column registry: dotted name -> id, id -> dotted name. The name map also
// merges a dotted key ("a.b") with the nested path a.b into one column.
const colNames = [];
const colIdByName = new Map();

// Path cache node: [dottedName, columnIdOrMinusOne, kidsMapOrNull].
// A node may be a leaf in one row (id >= 0) and an object in another (kids).
const rootKids = new Map();
const flatRows = new Array(rows.length);

function flatten(obj, kids, prefix, pairs) {
  for (const key in obj) {
    let node = kids.get(key);
    if (node === undefined) {
      node = [prefix === '' ? key : prefix + '.' + key, -1, null];
      kids.set(key, node);
    }
    const value = obj[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      // Nested plain object: flatten into dotted sub-columns. An empty
      // object contributes no column, which falls out naturally.
      if (node[2] === null) node[2] = new Map();
      flatten(value, node[2], node[0], pairs);
    } else {
      if (node[1] < 0) {
        let id = colIdByName.get(node[0]);
        if (id === undefined) {
          id = colNames.length;
          colIdByName.set(node[0], id);
          colNames.push(node[0]);
        }
        node[1] = id;
      }
      // String as-is; array as compact JSON; number/boolean via ''+v
      // (same text as JSON.stringify for every finite JSON number);
      // null is an empty cell that still names its column.
      pairs.push(
        node[1],
        value === null
          ? ''
          : typeof value === 'string'
            ? value
            : typeof value === 'object'
              ? JSON.stringify(value)
              : '' + value,
      );
    }
  }
}

for (let r = 0; r < rows.length; r++) {
  const pairs = [];
  flatten(rows[r], rootKids, '', pairs);
  flatRows[r] = pairs;
}

// Header order: JavaScript's default string sort (UTF-16 code units).
const sortedNames = colNames.slice().sort();
const nCols = sortedNames.length;
const posById = new Array(nCols);
for (let i = 0; i < nCols; i++) posById[colIdByName.get(sortedNames[i])] = i;

function escapeCell(s) {
  if (s.length === 0) return s;
  if (
    s.indexOf(',') === -1 &&
    s.indexOf('"') === -1 &&
    s.indexOf('\n') === -1 &&
    s.indexOf('\r') === -1
  ) {
    return s;
  }
  return '"' + s.replaceAll('"', '""') + '"';
}

let out = sortedNames.map(escapeCell).join(',') + '\n';
let denseCells = null; // allocated lazily, only if a dense row appears

for (let r = 0; r < flatRows.length; r++) {
  const pairs = flatRows[r];
  const m = pairs.length / 2;
  if (m > 64 && nCols < m * 4) {
    // Dense row: place into the reused full-width array and join it.
    if (denseCells === null) denseCells = new Array(nCols).fill('');
    for (let i = 0; i < pairs.length; i += 2) {
      denseCells[posById[pairs[i]]] = escapeCell(pairs[i + 1]);
    }
    out += denseCells.join(',') + '\n';
    for (let i = 0; i < pairs.length; i += 2) denseCells[posById[pairs[i]]] = '';
    continue;
  }
  // Sparse row: order the cells by header position. Insertion sort is
  // cheapest for the usual handful of cells; native sort for many.
  const idx = new Array(m);
  for (let i = 0; i < m; i++) idx[i] = i;
  if (m <= 64) {
    for (let i = 1; i < m; i++) {
      const v = idx[i];
      const pv = posById[pairs[2 * v]];
      let j = i - 1;
      while (j >= 0 && posById[pairs[2 * idx[j]]] > pv) {
        idx[j + 1] = idx[j];
        j--;
      }
      idx[j + 1] = v;
    }
  } else {
    idx.sort((a, b) => posById[pairs[2 * a]] - posById[pairs[2 * b]]);
  }
  let line = '';
  let prev = -1;
  for (let i = 0; i < m; i++) {
    const p = posById[pairs[2 * idx[i]]];
    const commas = p - prev - 1 + (i ? 1 : 0);
    if (commas === 1) line += ',';
    else if (commas > 1) line += ','.repeat(commas);
    line += escapeCell(pairs[2 * idx[i] + 1]);
    prev = p;
  }
  const tail = m ? nCols - 1 - prev : nCols - 1;
  if (tail === 1) line += ',';
  else if (tail > 1) line += ','.repeat(tail);
  out += line + '\n';
}

writeFileSync(outPath, out);
