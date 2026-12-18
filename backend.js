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

/**
 * 書き換えてよいか。まだなら許可を求める（クリックやキー操作の中で呼ぶ）。File は書き換えられない。
 *
 * 前に書き換えを許可したファイルは、IndexedDB に残した handle で許可を求める。Chrome は
 * 保存から戻した handle のときだけ「毎回許可」を選べる窓を出し、選ぶとこのオリジンの許可が
 * 続くようになる。アプリが github.io の下の階層にあるため、インストール済みでも Chrome は
 * 許可を続けてくれない（オリジンの直下でアプリを探すため）。
 */
export async function ensureWritable(item) {
  if (typeof item.createWritable !== "function") return false;
  const opts = { mode: "readwrite" };
  if ((await item.queryPermission(opts)) === "granted") return true;

  const saved = await findSavedHandle(item).catch(() => null);
  if (saved) {
    if ((await saved.requestPermission(opts)) !== "granted") return false;
    if ((await item.queryPermission(opts)) !== "granted" && (await item.requestPermission(opts)) !== "granted") {
      return false;
    }
  } else if ((await item.requestPermission(opts)) !== "granted") {
    return false;
  }
  saveHandle(item).catch((err) => console.error(err));
  return true;
}

// ---- 書き換えを許可したファイルの handle を残す ----

const DB_NAME = "karui-md";
const STORE = "writable-handles";
const KEEP = 100;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** 残した handle を古い順に [{ key, handle }] で返す。 */
async function savedHandles(db) {
  const tx = db.transaction(STORE, "readonly");
  const store = tx.objectStore(STORE);
  const [keys, handles] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
  return keys.map((key, i) => ({ key, handle: handles[i] }));
}

async function findSavedHandle(item) {
  const db = await openDb();
  try {
    for (const { handle } of (await savedHandles(db)).reverse()) {
      if (await handle.isSameEntry(item).catch(() => false)) return handle;
    }
    return null;
  } finally {
    db.close();
  }
}

/** 同じファイルの古い handle を消してから新しく残す。多すぎたら古いものから消す。 */
async function saveHandle(item) {
  const db = await openDb();
  try {
    const all = await savedHandles(db);
    const drop = [];
    for (const { key, handle } of all) {
      if (await handle.isSameEntry(item).catch(() => false)) drop.push(key);
    }
    const rest = all.length - drop.length;
    for (const { key } of all.filter((e) => !drop.includes(e.key)).slice(0, Math.max(0, rest + 1 - KEEP))) {
      drop.push(key);
    }
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const key of drop) store.delete(key);
    store.add(item);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** ファイルを書き換え、書いたあとの印（更新日時と大きさ）を返す。 */
export async function writeText(item, text) {
  const w = await item.createWritable();
  await w.write(text);
  await w.close();
  const file = await item.getFile();
  return `${file.lastModified}:${file.size}`;
}
