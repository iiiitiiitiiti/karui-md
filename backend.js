// 開くファイルは FileSystemFileHandle（Chrome のファイル選択・「アプリで開く」・ドロップ）か File（それ以外のブラウザ）で受け取る。

const MD_TYPES = [{ description: "Markdown", accept: { "text/markdown": [".md", ".markdown"] } }];

export async function readText(item) {
  const file = typeof item.getFile === "function" ? await item.getFile() : item;
  return { text: await file.text(), sig: `${file.lastModified}:${file.size}` };
}

export function canWatch(item) {
  return typeof item.getFile === "function";
}

/** 2つの項目が同じファイルを指すか。handle 同士は isSameEntry、File は名前・大きさ・更新日時で比べる。 */
export async function isSameFile(a, b) {
  if (a === b) return true;
  if (typeof a.isSameEntry === "function" && typeof b.isSameEntry === "function") {
    return a.isSameEntry(b);
  }
  if (a instanceof File && b instanceof File) {
    return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
  }
  return false;
}

export async function pickFiles() {
  if (typeof window.showOpenFilePicker === "function") {
    try {
      return await window.showOpenFilePicker({ multiple: true, types: MD_TYPES });
    } catch (err) {
      if (err.name === "AbortError") return [];
      throw err;
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".md,.markdown,text/markdown";
    input.multiple = true;
    input.addEventListener("change", () => resolve([...input.files]));
    input.addEventListener("cancel", () => resolve([]));
    input.click();
  });
}

export function canPickFolder() {
  return typeof window.showDirectoryPicker === "function";
}

/** フォルダを選んでもらう。開いているファイルの場所から始める。やめたら null。 */
export async function pickFolder(startIn) {
  try {
    return await window.showDirectoryPicker({ id: "karui-md", mode: "read", ...(startIn ? { startIn } : {}) });
  } catch (err) {
    if (err.name === "AbortError") return null;
    throw err;
  }
}

/** フォルダの中でのファイルの位置（名前の配列）。フォルダの外なら null。 */
export async function pathInFolder(dir, item) {
  if (!dir || typeof item.getFile !== "function") return null;
  return dir.resolve(item);
}

/** フォルダの中のパスから FileSystemFileHandle を得る。無ければ例外。 */
export async function fileInFolder(dir, path) {
  let cur = dir;
  for (const name of path.slice(0, -1)) cur = await cur.getDirectoryHandle(name);
  return cur.getFileHandle(path[path.length - 1]);
}

/** ドロップされた項目を handle（取れなければ File）の配列にする。 */
export async function droppedFiles(dataTransfer) {
  const items = [...dataTransfer.items].filter((i) => i.kind === "file");
  const out = await Promise.all(
    items.map(async (i) => {
      if (typeof i.getAsFileSystemHandle === "function") {
        const h = await i.getAsFileSystemHandle();
        if (h?.kind === "file") return h;
        if (h) return null;
      }
      return i.getAsFile();
    }),
  );
  return out.filter(Boolean);
}

/** 「アプリで開く」（md のダブルクリック）で届いたファイルを handler へ渡す。 */
export function onLaunchFiles(handler) {
  if (!("launchQueue" in window)) return;
  window.launchQueue.setConsumer((params) => {
    if (params.files?.length) handler(params.files);
  });
}

// 2026-12-18 の版は書き換えを許可したファイルを IndexedDB の karui-md に残していた（decisions/004）。
// 許可の窓は減らなかったので取りやめ、残っている分を消す。無いときは何も起きない。
try {
  indexedDB.deleteDatabase("karui-md");
} catch {
  // IndexedDB が使えない環境では残っているものも無い
}

// ---- 再読み込み（Ctrl+F5 など）の前後で開いていたファイルを引き継ぐ ----
// 閉じる直前（pagehide）に書くと、書き終わる前にページが消えて残らなかった。そこでタブが変わるたびに
// IndexedDB へ窓ごとに置き、次に開いたときに自分の窓の分を取り出して消す。
// 読む許可はタブを全部閉じるまで続くので、再読み込みのあとは聞かれずに読める。

const RELOAD_DB = "karui-md-reload";

function openReloadDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(RELOAD_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("state");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("state", mode);
    const req = fn(tx.objectStore("state"));
    tx.oncomplete = () => resolve(req?.result ?? null);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** 窓 id の分として置く。files の item は FileSystemFileHandle だけにする。空なら消す。 */
export async function saveReloadState(id, state) {
  const db = await openReloadDb();
  try {
    await run(db, "readwrite", (store) => (state.files.length ? store.put(state, id) : store.delete(id)));
  } finally {
    db.close();
  }
}

const STALE_MS = 24 * 60 * 60 * 1000;

/** 窓 id の分を取り出して消す。閉じた窓の分は残り続けるので、1日より古いものもここで消す。無ければ null。 */
export async function takeReloadState(id) {
  const db = await openReloadDb();
  try {
    const state = id ? await run(db, "readonly", (store) => store.get(id)) : null;
    await run(db, "readwrite", (store) => {
      if (id) store.delete(id);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        if (!(Date.now() - (cur.value?.at ?? 0) < STALE_MS)) cur.delete();
        cur.continue();
      };
      return null;
    });
    return state;
  } finally {
    db.close();
  }
}

/** 読む許可があるか。granted なら聞かずに読める。ask が真なら許可を求める（クリックの中で呼ぶ）。 */
export async function canRead(handle, ask = false) {
  const opts = { mode: "read" };
  if ((await handle.queryPermission?.(opts)) === "granted") return true;
  return ask && (await handle.requestPermission?.(opts)) === "granted";
}

/** 書き換えてよいか。まだなら許可を求める（クリックやキー操作の中で呼ぶ）。File は書き換えられない。 */
export async function ensureWritable(item) {
  if (typeof item.createWritable !== "function") return false;
  const opts = { mode: "readwrite" };
  if ((await item.queryPermission(opts)) === "granted") return true;
  return (await item.requestPermission(opts)) === "granted";
}

/** ファイルを書き換え、書いたあとの印（更新日時と大きさ）を返す。 */
export async function writeText(item, text) {
  const w = await item.createWritable();
  await w.write(text);
  await w.close();
  const file = await item.getFile();
  return `${file.lastModified}:${file.size}`;
}
