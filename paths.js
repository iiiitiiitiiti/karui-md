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

/**
 * 入力欄で Enter を押したときのリストの続き。箇条書き・番号付き・チェックボックスの行なら、
 * 次の行に同じ字下げと次の印を入れる差し替えを返す（{ from, to, text }：[from, to) を text に替える）。
 * 印だけで中身の無い行なら、その印を消してリストを終える。リストの行でなければ null。
 */
export function continueList(value, start, end) {
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  let lineEnd = value.indexOf("\n", end);
  if (lineEnd === -1) lineEnd = value.length;
  if (value.slice(lineStart, end).includes("\n")) return null;
  const line = value.slice(lineStart, lineEnd).replace(/\r$/, "");
  const m = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/.exec(line);
  if (!m || start - lineStart < m[0].length) return null;
  const before = value.slice(lineStart + m[0].length, start);
  const after = value.slice(end, lineStart + line.length);
  if (before.trim() === "" && after.trim() === "") return { from: lineStart, to: lineStart + line.length, text: "" };
  const marker = m[2] ?? `${Number(m[3]) + 1}${m[4]}`;
  return { from: start, to: end, text: `\n${m[1]}${marker}${m[5]}${m[6] ? "[ ] " : ""}` };
}
