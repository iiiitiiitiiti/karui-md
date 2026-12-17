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
