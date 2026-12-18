// ファイルの中身や置き場所の計算。DOM を使わないので node のテストでも動く。

const FRONT_MATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** 先頭の YAML front matter と本文を分ける。無ければ front は null。 */
export function splitFrontMatter(text) {
  const m = FRONT_MATTER.exec(text);
  if (!m) return { front: null, body: text };
  return { front: m[1], body: text.slice(m[0].length) };
}

export function isExternalHref(href) {
  return /^(https?:|mailto:)/i.test(href);
}

/** URL の形をしているもの（javascript: なども含む）。フォルダ内のファイルとしては扱わない。 */
function hasScheme(ref) {
  return /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("//");
}

/**
 * 開いているファイルのフォルダ内の位置（ファイル名まで含む配列）から、相対の参照を解決する。
 * 戻り値は { path: フォルダ内のパスの配列, hash }。外部の URL・フォルダの外・空の参照は null。
 */
export function resolveRelative(basePath, ref) {
  if (typeof ref !== "string" || !ref || hasScheme(ref)) return null;
  const hashAt = ref.indexOf("#");
  const hash = hashAt >= 0 ? ref.slice(hashAt + 1) : "";
  let pathPart = hashAt >= 0 ? ref.slice(0, hashAt) : ref;
  const queryAt = pathPart.indexOf("?");
  if (queryAt >= 0) pathPart = pathPart.slice(0, queryAt);
  if (!pathPart) return null;
  const segments = pathPart.startsWith("/") ? [] : basePath.slice(0, -1);
  for (const raw of pathPart.split("/")) {
    let seg;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!segments.length) return null;
      segments.pop();
    } else {
      segments.push(seg);
    }
  }
  if (!segments.length) return null;
  return { path: segments, hash: safeDecode(hash) };
}

export function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function isMarkdownName(name) {
  return /\.(md|markdown|mdown|mkd)$/i.test(name);
}

/** 本文（front matter の後ろ）が全体の何行目から始まるか。 */
export function bodyLineOffset(text) {
  const { body } = splitFrontMatter(text);
  const head = text.slice(0, text.length - body.length);
  return head.split("\n").length - 1;
}

/** 行の範囲 [start, end) の文字。改行は \n にそろえて返す。 */
export function sliceLines(text, start, end) {
  return text.split("\n").slice(start, end).map((l) => l.replace(/\r$/, "")).join("\n");
}

/** 部分の元の文を、入力欄に出す本体と、後ろの空行に分ける。箇条書きなどは行の範囲に後ろの空行を含むため。 */
export function splitTrailingBlank(source) {
  const tail = source.match(/(?:\n[ \t]*)*$/)[0];
  return { body: source.slice(0, source.length - tail.length), tail };
}

/** 入力欄の文に、元の後ろの空行を付け直す。全部消したときは空行も残さない。 */
export function joinEdited(edited, tail) {
  const body = edited.replace(/(\r?\n)+$/, "");
  return body === "" ? "" : body + tail;
}

/**
 * 行 at の手前に body を新しい部分として差し込んだ全文。前後の部分とつながらないよう、
 * 前後が空行でなければ空行を1つずつ足す。ファイルの改行を保つ。
 */
export function insertLines(text, at, body) {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const blank = (k) => k < 0 || k >= lines.length || lines[k].trim() === "";
  const isEofMark = at === lines.length - 1 && lines[at] === "";
  const before = at > 0 && !blank(at - 1) ? "\n" : "";
  const after = at < lines.length && !blank(at) && !isEofMark ? "\n" : "";
  return replaceLines(text, at, at, before + body + after);
}

/** 行の範囲 [start, end) を source で置き換えた全文。ファイルの改行（\r\n か \n）を保つ。 */
export function replaceLines(text, start, end, source) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split("\n");
  const added = source === "" ? [] : source.replace(/\r\n/g, "\n").split("\n").map((l, k, a) =>
    eol === "\r\n" && (k < a.length - 1 || end < lines.length) ? `${l}\r` : l);
  lines.splice(start, end - start, ...added);
  return lines.join("\n");
}

// ---- 入力欄のキー操作 ----
// どの関数も差し替え { from, to, text } を返す（[from, to) を text に替える）。
// selStart・selEnd があれば、差し替えたあとの選択の範囲。何もしないときは null。

const ITEM_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;
const QUOTE_RE = /^(?:[ \t]*>[ \t]?)*/;
const URL_RE = /^https?:\/\/\S+$/;

/** 行の先頭の引用の印（> ）とリストの印。どちらも無ければ null。 */
function linePrefix(line) {
  const quote = QUOTE_RE.exec(line)[0];
  const m = ITEM_RE.exec(line.slice(quote.length));
  if (m) {
    const marker = m[2] ?? `${Number(m[3]) + 1}${m[4]}`;
    return { quote, item: m, length: quote.length + m[0].length, next: `${quote}${m[1]}${marker}${m[5]}${m[6] ? "[ ] " : ""}` };
  }
  if (quote) return { quote, item: null, length: quote.length, next: quote };
  return null;
}

/**
 * Enter を押したときのリストと引用の続き。箇条書き・番号付き・チェックボックス・引用の行なら、
 * 次の行に同じ字下げと次の印を入れる。印だけで中身の無い行なら、その印を消してリストや引用を終える。
 */
export function continueList(value, start, end) {
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  let lineEnd = value.indexOf("\n", end);
  if (lineEnd === -1) lineEnd = value.length;
  if (value.slice(lineStart, end).includes("\n")) return null;
  const line = value.slice(lineStart, lineEnd).replace(/\r$/, "");
  const p = linePrefix(line);
  if (!p || start - lineStart < p.length) return null;
  const before = value.slice(lineStart + p.length, start);
  const after = value.slice(end, lineStart + line.length);
  if (before.trim() === "" && after.trim() === "") {
    // 引用の中のリストは、リストだけ終えて引用は続ける
    return { from: lineStart, to: lineStart + line.length, text: p.item ? p.quote : "" };
  }
  return { from: start, to: end, text: `\n${p.next}` };
}

/** 印だけの行の末尾で Backspace を押したら、印をまとめて消す。字下げと引用の印は残す。 */
export function removeMarker(value, start, end) {
  if (start !== end) return null;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  let lineEnd = value.indexOf("\n", start);
  if (lineEnd === -1) lineEnd = value.length;
  const line = value.slice(lineStart, lineEnd);
  const p = linePrefix(line);
  if (!p?.item || line.length !== p.length || start !== lineEnd) return null;
  return { from: lineStart, to: lineEnd, text: p.quote + p.item[1] };
}

const leadOf = (line) => /^[ \t]*/.exec(line)[0];

/** done の末尾から上へ、字下げが indent のリストの行を探す。浅い行に当たったら諦める。 */
function findItemAt(done, indent) {
  for (let j = done.length - 1; j >= 0; j--) {
    const l = done[j];
    if (l.trim() === "") continue;
    const w = leadOf(l).length;
    if (w > indent) continue;
    return w === indent ? ITEM_RE.exec(l) : null;
  }
  return null;
}

/** done の末尾から上へ、字下げが indent より浅いリストの行（親の項目）を探す。 */
function findParent(done, indent) {
  for (let j = done.length - 1; j >= 0; j--) {
    const l = done[j];
    if (l.trim() === "") continue;
    const w = leadOf(l).length;
    if (w < indent) return ITEM_RE.exec(l);
  }
  return null;
}

/** リストの行の字下げを newIndent に替える。番号付きなら、新しい段の前の項目に続く番号にする。 */
function moveItem(m, line, newIndent, done, outdent) {
  const rest = line.slice(m[1].length);
  if (!m[3]) return " ".repeat(newIndent) + rest;
  const prev = findItemAt(done, newIndent);
  let num = Number(m[3]);
  if (prev?.[3]) num = Number(prev[3]) + 1;
  else if (!outdent) num = 1;
  return " ".repeat(newIndent) + rest.replace(/^\d{1,9}/, String(num));
}

/**
 * Tab と Shift+Tab。選んだ行（選んでいなければカーソルの行）の字下げを1段深くする・戻す。
 * リストの行は、1つ上の同じ段の項目の中へ入れる・親の項目と同じ段へ戻す。
 * リストでない行でカーソルだけなら、カーソルの位置に空白を2つ入れる。
 */
export function indentLines(value, start, end, outdent) {
  const from = value.lastIndexOf("\n", start - 1) + 1;
  const last = end > start && value[end - 1] === "\n" ? end - 1 : end;
  let to = value.indexOf("\n", last);
  if (to === -1) to = value.length;
  const lines = value.slice(from, to).split("\n");
  if (!outdent && start === end && !ITEM_RE.test(lines[0])) {
    return { from: start, to: end, text: "  ", selStart: start + 2, selEnd: start + 2 };
  }
  const done = value.slice(0, from).split("\n");
  done.pop();
  const out = lines.map((line) => {
    let next = line;
    const lead = leadOf(line);
    const m = ITEM_RE.exec(line);
    if (line.trim() === "") next = line;
    else if (lead.includes("\t")) next = outdent ? line.slice(1) : `\t${line}`;
    else if (m) {
      const own = lead.length;
      const width = (m[2] ?? m[3] + m[4]).length + m[5].length;
      let indent;
      if (outdent) {
        const parent = findParent(done, own);
        indent = parent ? parent[1].length : Math.max(0, own - width);
      } else {
        const sibling = findItemAt(done, own);
        indent = sibling ? own + (sibling[2] ?? sibling[3] + sibling[4]).length + sibling[5].length : own + width;
      }
      next = indent === own ? line : moveItem(m, line, indent, done, outdent);
    } else next = outdent ? line.slice(Math.min(2, lead.length)) : `  ${line}`;
    done.push(next);
    return next;
  });
  if (out.every((l, i) => l === lines[i])) return null;
  const firstDelta = out[0].length - lines[0].length;
  const total = out.join("\n").length - (to - from);
  const selStart = Math.min(Math.max(from, start + firstDelta), from + out[0].length);
  const selEnd = start === end ? selStart : Math.max(selStart, end + total);
  return { from, to, text: out.join("\n"), selStart, selEnd };
}

/** 前後に続く * の数。i から dir（-1 は前・1 は後ろ）の向きに数える。 */
function starRun(text, i, dir) {
  let k = 0;
  while (text[dir < 0 ? i - 1 - k : i + k] === "*") k++;
  return k;
}

/** 太字（**）・斜体（*）を付ける・外す。選んでいなければ印の対を入れて、間にカーソルを置く。 */
export function toggleWrap(value, start, end, mark) {
  const sel = value.slice(start, end);
  const n = mark.length;
  const isOn = (k) => (mark === "**" ? k >= 2 : k % 2 === 1);
  if (start !== end) {
    const outside = Math.min(starRun(value, start, -1), starRun(value, end, 1));
    if (isOn(outside)) return { from: start - n, to: end + n, text: sel, selStart: start - n, selEnd: end - n };
    const inside = Math.min(starRun(sel, 0, 1), starRun(sel, sel.length, -1));
    if (sel.length > 2 * n && isOn(inside)) {
      const inner = sel.slice(n, sel.length - n);
      return { from: start, to: end, text: inner, selStart: start, selEnd: start + inner.length };
    }
  }
  return { from: start, to: end, text: mark + sel + mark, selStart: start + n, selEnd: end + n };
}

/** 選んだ文字を open と close で囲む。( や [ を打ったときに使う。 */
export function wrapWith(value, start, end, open, close) {
  const sel = value.slice(start, end);
  return { from: start, to: end, text: open + sel + close, selStart: start + open.length, selEnd: end + open.length };
}

/** Ctrl+K。選んだ文字をリンクの文字にし、カーソルをリンク先の欄に置く。URL を選んでいたら、リンクの文字の欄に置く。 */
export function makeLink(value, start, end) {
  const sel = value.slice(start, end);
  if (URL_RE.test(sel)) return { from: start, to: end, text: `[](${sel})`, selStart: start + 1, selEnd: start + 1 };
  const at = start + sel.length + (sel ? 3 : 1);
  return { from: start, to: end, text: `[${sel}]()`, selStart: at, selEnd: at };
}

/** 文字を選んで URL を貼ったら、選んだ文字をその URL へのリンクにする。 */
export function pasteLink(value, start, end, pasted) {
  const sel = value.slice(start, end);
  const url = pasted.trim();
  if (start === end || sel.includes("\n") || /^https?:\/\//.test(sel) || !URL_RE.test(url)) return null;
  const text = `[${sel}](${url})`;
  return { from: start, to: end, text, selStart: start + text.length, selEnd: start + text.length };
}
