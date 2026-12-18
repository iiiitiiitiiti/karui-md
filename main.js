import {
  canPickFolder,
  canRead,
  canWatch,
  droppedFiles,
  ensureWritable,
  fileInFolder,
  isSameFile,
  onLaunchFiles,
  pathInFolder,
  pickFiles,
  pickFolder,
  readText,
  saveReloadState,
  takeReloadState,
  writeText,
} from "./backend.js";
import {
  bodyLineOffset,
  continueList,
  indentLines,
  isExternalHref,
  isMarkdownName,
  insertLines,
  joinEdited,
  makeLink,
  pasteLink,
  removeMarker,
  replaceLines,
  resolveRelative,
  safeDecode,
  sliceLines,
  splitFrontMatter,
  splitTrailingBlank,
  toggleWrap,
  wrapWith,
} from "./paths.js";
import { renderMarkdown } from "./vendor/render.js";

const APP_NAME = "Karui MD";
const WATCH_MS = 1000;

const $ = (id) => document.getElementById(id);
const tabsEl = $("tabs");
const docsEl = $("docs");
const emptyEl = $("empty");
const tocEl = $("toc");
const tocListEl = $("tocList");
const tocBtn = $("tocBtn");
const themeBtn = $("themeBtn");
const folderBtn = $("folderBtn");
const toastEl = $("toast");

const tabs = [];
let activeTab = null;
let dragTab = null;

// ---- 設定（明るさ・目次）----

const prefs = {
  get theme() {
    return localStorage.getItem("karuimd.theme") === "light" ? "light" : "dark";
  },
  set theme(v) {
    localStorage.setItem("karuimd.theme", v);
  },
  get showToc() {
    return localStorage.getItem("karuimd.toc") !== "off";
  },
  set showToc(v) {
    localStorage.setItem("karuimd.toc", v ? "on" : "off");
  },
};

function applyTheme() {
  const theme = prefs.theme;
  document.documentElement.dataset.theme = theme;
  // アプリの窓の上の帯の色を、画面の上の列（--bg-sub）に合わせる
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#26282c" : "#f4f5f7");
  themeBtn.textContent = theme === "dark" ? "ライト" : "ダーク";
  if (activeTab) drawDiagrams(activeTab);
}

function applyTocVisibility() {
  const show = prefs.showToc;
  tocEl.hidden = !show;
  tocBtn.setAttribute("aria-pressed", String(show));
}

// ---- トースト ----

let toastTimer = 0;
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("is-shown");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("is-shown"), 3500);
}

// ---- 本文 ----

function frontMatterBox(front) {
  const box = document.createElement("details");
  box.className = "front-matter";
  const summary = document.createElement("summary");
  summary.textContent = "ファイルの情報";
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = front;
  pre.append(code);
  box.append(summary, pre);
  return box;
}

/** 表示中の見出しと、その見出しの画面上の位置。描き直したあと同じ場所へ戻すのに使う。 */
function scrollAnchor(tab) {
  const top = tab.docEl.getBoundingClientRect().top;
  let found = null;
  for (const h of tab.mdEl?.querySelectorAll("h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]") ?? []) {
    if (h.getBoundingClientRect().top - top > 40) break;
    found = h;
  }
  return found ? { id: found.id, offset: found.getBoundingClientRect().top - top } : null;
}

function restoreScroll(tab, anchor, scrollTop) {
  if (!anchor) {
    tab.docEl.scrollTop = scrollTop;
    return;
  }
  const h = findById(tab, anchor.id);
  if (!h) {
    tab.docEl.scrollTop = scrollTop;
    return;
  }
  const top = tab.docEl.getBoundingClientRect().top;
  tab.docEl.scrollTop += h.getBoundingClientRect().top - top - anchor.offset;
}

/** 見出しの id はタブをまたいで重なりうるので、文書全体ではなくそのタブの本文の中だけで探す。 */
function findById(tab, id) {
  if (!tab.mdEl || !id) return null;
  return tab.mdEl.querySelector(`[id="${CSS.escape(id)}"]`);
}

/** 折りたたみの見出しの文字と、同じ文字の何番目か。描き直しの前後で同じ折りたたみを見つけるのに使う。 */
function detailsKeys(root) {
  const seen = new Map();
  return [...root.querySelectorAll("details")].map((d) => {
    const label = d.querySelector(":scope > summary")?.textContent.trim() ?? "";
    const n = seen.get(label) ?? 0;
    seen.set(label, n + 1);
    return [`${label}\u0000${n}`, d];
  });
}

/**
 * reopen は編集した部分の折りたたみの開閉（{ start, opens }）。見出しの文字を直しても開いたままにするため、
 * 同じ行から始まる部分の折りたたみへ順に当てる。
 */
function renderDoc(tab, text, reopen = null) {
  const isRedraw = Boolean(tab.mdEl);
  const anchor = isRedraw && !tab.docEl.hidden ? scrollAnchor(tab) : null;
  const scrollTop = tab.docEl.scrollTop;
  const wasOpen = isRedraw ? new Map(detailsKeys(tab.mdEl).map(([k, d]) => [k, d.open])) : null;

  const { front, body } = splitFrontMatter(text);
  const md = document.createElement("article");
  md.className = "md";
  if (front !== null) md.append(frontMatterBox(front));
  const content = renderMarkdown(body);

  for (const url of tab.blobUrls) URL.revokeObjectURL(url);
  tab.blobUrls = [];
  tab.needsFolder = false;
  // 画面の文書へ移す前に差し替える。移した時点で画像の読み込みが始まるため
  prepareLinks(tab, content);
  prepareImages(tab, content);
  prepareDiagrams(content);
  prepareCodeCopy(content);
  md.append(content);
  addFirstWriteButton(tab, md);

  tab.text = text;
  tab.lineOffset = bodyLineOffset(text);
  tab.diagramTheme = null;
  if (wasOpen) {
    for (const [k, d] of detailsKeys(md)) if (wasOpen.has(k)) d.open = wasOpen.get(k);
  }
  if (reopen?.opens.length) {
    const block = md.querySelector(`.md-block[data-l0="${reopen.start - tab.lineOffset}"]`);
    block?.querySelectorAll("details").forEach((d, i) => {
      if (i < reopen.opens.length) d.open = reopen.opens[i];
    });
  }
  if (tab.mdEl) tab.mdEl.replaceWith(md);
  else tab.docEl.append(md);
  if (blockTools.parentElement === tab.docEl) hideEditBtn();
  tab.mdEl = md;

  if (isRedraw && !tab.docEl.hidden) restoreScroll(tab, anchor, scrollTop);
  if (tab === activeTab) {
    renderToc();
    drawDiagrams(tab);
    updateFolderButton();
  }
}

function prepareLinks(tab, md) {
  for (const a of md.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href");
    if (href.startsWith("#") || isExternalHref(href)) continue;
    const target = resolveRelative(tab.basePath ?? [tab.name], href);
    if (!target) {
      a.classList.add("is-unavailable");
      continue;
    }
    if (!tab.dir) tab.needsFolder = true;
  }
}

function prepareImages(tab, md) {
  for (const img of md.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    if (/^(https:|data:|blob:)/i.test(src)) continue;
    const target = resolveRelative(tab.basePath ?? [tab.name], src);
    if (!target || !tab.dir) {
      if (target) tab.needsFolder = true;
      img.replaceWith(missingImage(img, src));
      continue;
    }
    // 相対のままだとアプリの置き場所へ取りに行ってしまうので、フォルダから読むまで外しておく
    img.removeAttribute("src");
    img.removeAttribute("srcset");
    loadFolderImage(tab, img, target.path);
  }
}

function missingImage(img, src) {
  const span = document.createElement("span");
  span.className = "img-missing";
  const name = img.getAttribute("alt") || src.split("/").pop() || "画像";
  span.textContent = `画像: ${name}`;
  return span;
}

async function loadFolderImage(tab, img, path) {
  try {
    const handle = await fileInFolder(tab.dir, path);
    const file = await handle.getFile();
    const url = URL.createObjectURL(file);
    tab.blobUrls.push(url);
    img.src = url;
  } catch {
    img.replaceWith(missingImage(img, path.join("/")));
  }
}

// ---- Mermaid の図 ----

function prepareDiagrams(md) {
  for (const pre of md.querySelectorAll("pre.mermaid-block")) {
    const fig = document.createElement("figure");
    fig.className = "mermaid-figure";
    fig.dataset.src = pre.textContent;
    fig.textContent = "図を描いています…";
    pre.replaceWith(fig);
  }
}

const COPY_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
const COPIED_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5 10 17.5 19 7"/></svg>';

/** コードの箱の右上にコピーのボタンを置く。横に流れるコードと一緒に動かないよう、箱の外側を包んで置く。 */
function prepareCodeCopy(md) {
  for (const pre of md.querySelectorAll("pre:not(.mermaid-block)")) {
    const code = pre.querySelector(":scope > code");
    if (!code) continue;
    const box = document.createElement("div");
    box.className = "code-box";
    pre.replaceWith(box);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "code-copy-btn";
    setCopyLabel(btn, false);
    btn.addEventListener("click", () => copyCode(btn, code));
    box.append(pre, btn);
  }
}

function setCopyLabel(btn, copied) {
  const label = copied ? "コピーしました" : "コードをコピー";
  btn.innerHTML = copied ? COPIED_ICON : COPY_ICON;
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.classList.toggle("is-copied", copied);
}

async function copyCode(btn, code) {
  if (!(await copyText(code.textContent.replace(/\n$/, "")))) {
    toast("コピーできませんでした");
    return;
  }
  setCopyLabel(btn, true);
  clearTimeout(btn.resetTimer);
  btn.resetTimer = setTimeout(() => setCopyLabel(btn, false), 1500);
}

let mermaidLoading = null;
function loadMermaid() {
  mermaidLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/mermaid.min.js";
    s.onload = () => resolve(window.mermaid);
    s.onerror = () => {
      mermaidLoading = null;
      reject(new Error("Mermaid を読み込めませんでした"));
    };
    document.head.append(s);
  });
  return mermaidLoading;
}

let diagramSeq = 0;
/** 図は表示中のタブでだけ描く。隠れた箱の中では寸法が 0 になり崩れるため。 */
async function drawDiagrams(tab) {
  const figs = [...(tab.mdEl?.querySelectorAll("figure.mermaid-figure") ?? [])];
  const theme = prefs.theme;
  if (!figs.length || tab.docEl.hidden || tab.diagramTheme === theme) return;
  tab.diagramTheme = theme;
  const mdEl = tab.mdEl;
  let mermaid;
  try {
    mermaid = await loadMermaid();
  } catch (err) {
    for (const fig of figs) showDiagramError(fig, err.message);
    return;
  }
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: theme === "dark" ? "dark" : "default",
    fontFamily: getComputedStyle(document.body).fontFamily,
  });
  for (const fig of figs) {
    if (tab.mdEl !== mdEl || tab.diagramTheme !== theme) return;
    const id = `karui-mermaid-${++diagramSeq}`;
    try {
      const { svg } = await mermaid.render(id, fig.dataset.src);
      if (tab.mdEl !== mdEl || tab.diagramTheme !== theme) return;
      fig.innerHTML = svg;
    } catch (err) {
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
      showDiagramError(fig, err?.message ?? String(err));
    }
  }
}

function showDiagramError(fig, message) {
  const box = document.createElement("div");
  box.className = "mermaid-error";
  box.textContent = `図を描けませんでした: ${message}`;
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = fig.dataset.src;
  pre.append(code);
  fig.replaceChildren(box, pre);
}

// ---- 目次 ----

function renderToc() {
  tocListEl.replaceChildren();
  const tab = activeTab;
  if (!tab?.mdEl) return;
  const heads = [...tab.mdEl.querySelectorAll("h1[id],h2[id],h3[id]")];
  if (!heads.length) {
    const p = document.createElement("li");
    p.className = "toc-empty";
    p.textContent = "見出しがありません";
    tocListEl.append(p);
    return;
  }
  const top = Math.min(...heads.map((h) => Number(h.tagName[1])));
  for (const h of heads) {
    const li = document.createElement("li");
    li.className = `lv${Number(h.tagName[1]) - top + 1}`;
    const a = document.createElement("a");
    a.href = `#${h.id}`;
    a.dataset.id = h.id;
    a.textContent = h.textContent;
    a.addEventListener("click", (e) => {
      e.preventDefault();
      scrollToId(tab, h.id);
    });
    li.append(a);
    tocListEl.append(li);
  }
  markCurrentHeading();
}

function markCurrentHeading() {
  const tab = activeTab;
  if (!tab?.mdEl) return;
  const current = scrollAnchor(tab)?.id;
  let currentLink = null;
  for (const a of tocListEl.querySelectorAll("a")) {
    const on = a.dataset.id === current;
    a.classList.toggle("is-current", on);
    if (on) currentLink = a;
  }
  currentLink?.scrollIntoView({ block: "nearest" });
}

function scrollToId(tab, id) {
  const el = findById(tab, id);
  if (el) el.scrollIntoView({ block: "start" });
  else toast(`見出しが見つかりません: ${id}`);
}

// ---- フォルダ ----

function updateFolderButton() {
  folderBtn.hidden = !(activeTab?.needsFolder && canPickFolder() && canWatch(activeTab.item));
}

async function readFolder() {
  const tab = activeTab;
  if (!tab) return;
  let dir;
  try {
    dir = await pickFolder(tab.item);
  } catch (err) {
    console.error(err);
    toast("フォルダを開けませんでした");
    return;
  }
  if (!dir) return;
  const path = await pathInFolder(dir, tab.item);
  if (!path) {
    toast("開いているファイルが入っているフォルダを選んでください");
    return;
  }
  // 同じフォルダの中にあるほかのタブにも使う。許可はこの窓を閉じるまで（どこにも残さない）
  for (const t of tabs) {
    if (t.dir) continue;
    const p = t === tab ? path : await pathInFolder(dir, t.item);
    if (!p) continue;
    t.dir = dir;
    t.basePath = p;
    renderDoc(t, t.text);
  }
}

// ---- リンク ----

/** 本文のリンクは全部ここで受ける。放っておくとアプリの画面ごと移ってタブが消えるため。 */
async function onDocClick(e) {
  const a = e.target.closest?.(".md a[href]");
  if (!a) return;
  e.preventDefault();
  const tab = activeTab;
  if (!tab) return;
  const href = a.getAttribute("href");
  if (href.startsWith("#")) {
    scrollToId(tab, safeDecode(href.slice(1)));
    return;
  }
  if (isExternalHref(href)) {
    window.open(href, "_blank", "noopener,noreferrer");
    return;
  }
  const target = resolveRelative(tab.basePath ?? [tab.name], href);
  if (!target) {
    toast("このリンクは開けません");
    return;
  }
  const name = target.path[target.path.length - 1];
  if (!isMarkdownName(name)) {
    toast(`Markdown 以外のファイルは開けません: ${name}`);
    return;
  }
  if (!tab.dir) {
    toast("［フォルダを読む］を押すと、リンク先を開けます");
    return;
  }
  let handle;
  try {
    handle = await fileInFolder(tab.dir, target.path);
  } catch {
    toast(`見つかりません: ${target.path.join("/")}`);
    return;
  }
  const opened = await openFile(handle, { dir: tab.dir, basePath: target.path });
  if (opened && target.hash) scrollToId(opened, target.hash);
}

// ---- タブ ----

// ---- タブの右クリック（Windows だけ） ----
// ブラウザのアプリはファイルの場所を知れない。そこで Windows に入れた補助（tools/windows）を karuimd: のリンクで呼び、
// 補助が「最近使った項目」から名前・大きさ・更新日時の一致するファイルを探して、パスのコピーかエクスプローラーでの表示をする。

const IS_WINDOWS = /Windows/.test(navigator.userAgent);
let tabMenu = null;

function closeTabMenu() {
  if (!tabMenu) return;
  tabMenu.remove();
  tabMenu = null;
  document.removeEventListener("pointerdown", onMenuOutside, true);
  window.removeEventListener("blur", closeTabMenu);
  window.removeEventListener("resize", closeTabMenu);
}

function onMenuOutside(e) {
  if (tabMenu && !tabMenu.contains(e.target)) closeTabMenu();
}

function openTabMenu(tab, x, y) {
  closeTabMenu();
  const menu = document.createElement("div");
  menu.className = "tab-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `${tab.name} の操作`);
  for (const [text, action] of [["パスをコピー", "copy"], ["エクスプローラーで開く", "reveal"]]) {
    const item = document.createElement("button");
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.textContent = text;
    item.addEventListener("click", () => {
      closeTabMenu();
      askHelper(tab, action);
    });
    menu.append(item);
  }
  menu.addEventListener("keydown", (e) => {
    const items = [...menu.querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "Escape") {
      e.preventDefault();
      closeTabMenu();
      tab.tabEl.querySelector(".tab-label").focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
    } else if (e.key === "Tab") {
      closeTabMenu();
    }
  });
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  tabMenu = menu;
  document.addEventListener("pointerdown", onMenuOutside, true);
  window.addEventListener("blur", closeTabMenu);
  window.addEventListener("resize", closeTabMenu);
  menu.querySelector("button").focus();
}

const TAB_GAP = 2; // .tabs の gap と同じ

/**
 * 右クリックした所のタブを返す。タブの上の余白（タブは帯の上端から少し下がっている）や、
 * タブとタブの隙間で押したときも、横の位置が重なるか隣り合うタブを選ぶ。
 */
function tabAtPoint(e) {
  const direct = tabs.find((t) => t.tabEl.contains(e.target));
  if (direct) return direct;
  let best = null;
  let bestDist = Infinity;
  for (const t of tabs) {
    const r = t.tabEl.getBoundingClientRect();
    const d = e.clientX < r.left ? r.left - e.clientX : e.clientX > r.right ? e.clientX - r.right : 0;
    if (d < bestDist) {
      best = t;
      bestDist = d;
    }
  }
  return bestDist <= TAB_GAP ? best : null;
}

if (IS_WINDOWS) {
  tabsEl.addEventListener("contextmenu", (e) => {
    const tab = tabAtPoint(e);
    if (!tab) return;
    e.preventDefault();
    const r = tab.tabEl.querySelector(".tab-label").getBoundingClientRect();
    // キーボード（アプリケーションキー・Shift+F10）で開いたときは座標が 0 になるので、タブの下に出す
    const fromKey = e.clientX === 0 && e.clientY === 0;
    openTabMenu(tab, fromKey ? r.left : e.clientX, fromKey ? r.bottom : e.clientY);
  });
}

async function askHelper(tab, action) {
  let file;
  try {
    file = typeof tab.item.getFile === "function" ? await tab.item.getFile() : tab.item;
  } catch (err) {
    console.error(err);
    toast(`ファイルを読めませんでした: ${tab.name}`);
    return;
  }
  const link = document.createElement("a");
  link.href = `karuimd:${action}?name=${encodeURIComponent(file.name)}&size=${file.size}&mtime=${file.lastModified}`;
  link.click();
  if (action === "copy") toast("パスをコピーしました");
}

function renderTabButton(tab) {
  const wrap = document.createElement("div");
  wrap.className = "tab";
  const label = document.createElement("button");
  label.type = "button";
  label.className = "tab-label";
  label.setAttribute("role", "tab");
  label.textContent = tab.name;
  label.title = tab.name;
  label.addEventListener("click", () => activate(tab));
  label.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      cycleTab(e.key === "ArrowRight" ? 1 : -1, true);
    }
  });
  const close = document.createElement("button");
  close.type = "button";
  close.className = "tab-close";
  close.tabIndex = -1;
  close.textContent = "×";
  close.setAttribute("aria-label", `${tab.name} を閉じる`);
  close.title = "閉じる";
  close.addEventListener("click", () => closeTab(tab));
  wrap.append(label, close);
  wrap.draggable = true;
  wrap.addEventListener("dragstart", (e) => {
    dragTab = tab;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/x-karui-tab", tab.name);
    wrap.classList.add("is-dragging");
  });
  wrap.addEventListener("dragend", () => {
    dragTab = null;
    wrap.classList.remove("is-dragging");
    clearDropMarks();
  });
  tabsEl.append(wrap);
  return wrap;
}

// ---- タブの並べ替え（ドラッグ）----

/** 落とす位置。マウスより右に中心があるタブの手前に入れる。無ければ最後。 */
function dropIndex(x) {
  const i = tabs.findIndex((t) => {
    const r = t.tabEl.getBoundingClientRect();
    return x < r.left + r.width / 2;
  });
  return i < 0 ? tabs.length : i;
}

function clearDropMarks() {
  for (const t of tabs) t.tabEl.classList.remove("is-drop-before", "is-drop-after");
}

function onTabDragOver(e) {
  if (!dragTab) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
  clearDropMarks();
  const i = dropIndex(e.clientX);
  if (i < tabs.length) tabs[i].tabEl.classList.add("is-drop-before");
  else tabs[tabs.length - 1]?.tabEl.classList.add("is-drop-after");
}

function onTabDrop(e) {
  if (!dragTab) return;
  e.preventDefault();
  e.stopPropagation();
  const moving = dragTab;
  let i = dropIndex(e.clientX);
  const from = tabs.indexOf(moving);
  clearDropMarks();
  if (from < 0) return;
  tabs.splice(from, 1);
  if (i > from) i--;
  tabs.splice(i, 0, moving);
  for (const t of tabs) tabsEl.append(t.tabEl);
  scheduleSave();
}

function activate(tab, focusTab = false) {
  if (activeTab && activeTab !== tab && activeTab.editing) finishEdit(activeTab);
  activeTab = tab;
  for (const t of tabs) {
    const on = t === tab;
    t.tabEl.classList.toggle("is-active", on);
    t.tabEl.querySelector(".tab-label").setAttribute("aria-selected", String(on));
    t.docEl.hidden = !on;
  }
  emptyEl.hidden = Boolean(tab);
  document.title = tab ? `${tab.name} — ${APP_NAME}` : APP_NAME;
  scheduleSave();
  renderToc();
  updateFolderButton();
  if (tab) {
    tab.tabEl.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focusTab) tab.tabEl.querySelector(".tab-label").focus();
    drawDiagrams(tab);
    checkForChanges(tab);
  }
}

function cycleTab(step, focusTab = false) {
  if (tabs.length < 2 || !activeTab) return;
  const i = tabs.indexOf(activeTab);
  activate(tabs[(i + step + tabs.length) % tabs.length], focusTab);
}

async function closeTab(tab) {
  if (tab.editing) await finishEdit(tab);
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  tabs.splice(i, 1);
  for (const url of tab.blobUrls) URL.revokeObjectURL(url);
  tab.docEl.remove();
  tab.tabEl.remove();
  if (activeTab === tab) activate(tabs[Math.min(i, tabs.length - 1)] ?? null);
  scheduleSave();
}

async function findTab(item) {
  for (const t of tabs) {
    if (await isSameFile(t.item, item)) return t;
  }
  return null;
}

/** ファイルをタブで開き、そのタブを返す。開けなければ null。 */
async function openFile(item, { dir = null, basePath = null } = {}) {
  const existing = await findTab(item);
  if (existing) {
    activate(existing);
    return existing;
  }
  const name = item.name;
  if (!isMarkdownName(name)) {
    toast(`Markdown のファイルではないため開けません: ${name}`);
    return null;
  }
  let read;
  try {
    read = await readText(item);
  } catch (err) {
    console.error(err);
    toast(`開けませんでした: ${name}`);
    return null;
  }
  const docEl = document.createElement("div");
  docEl.className = "doc";
  docEl.hidden = true;
  docEl.addEventListener("scroll", onDocScroll, { passive: true });
  docsEl.append(docEl);
  const tab = {
    item, name, docEl, tabEl: null, mdEl: null, text: "", sig: read.sig, pendingSig: null,
    dir, basePath, blobUrls: [], needsFolder: false, diagramTheme: null, checking: false,
    lineOffset: 0, editing: null, undo: null,
  };
  tab.tabEl = renderTabButton(tab);
  tabs.push(tab);
  renderDoc(tab, read.text);
  activate(tab);
  return tab;
}

async function openFiles(items) {
  for (const item of items) await openFile(item);
}

let scrollFrame = 0;
// 隠れているタブの本文は scrollTop が 0 と読めるので、最後に見えていたときの位置を覚えておく
const lastScroll = new WeakMap();
function onDocScroll(e) {
  lastScroll.set(e.currentTarget, e.currentTarget.scrollTop);
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    markCurrentHeading();
  });
  scheduleSave();
}

// ---- ほかのアプリで直したら描き直す ----

/** 保存の途中を読まないよう、変わったのを見てから次の回でも同じだったときに描き直す。 */
async function checkForChanges(tab) {
  if (!tab || tab.checking || tab.editing || !canWatch(tab.item) || !tabs.includes(tab)) return;
  tab.checking = true;
  try {
    const file = await tab.item.getFile();
    const sig = `${file.lastModified}:${file.size}`;
    if (sig === tab.sig) {
      tab.pendingSig = null;
      return;
    }
    if (tab.pendingSig !== sig) {
      tab.pendingSig = sig;
      return;
    }
    const text = await file.text();
    if (tab.editing) return;
    tab.sig = sig;
    tab.pendingSig = null;
    tab.undo = null;
    if (tabs.includes(tab)) renderDoc(tab, text);
  } catch {
    // 保存のための置き換えの途中などで読めないことがある。次の回にまた見る
  } finally {
    tab.checking = false;
  }
}

setInterval(() => {
  if (!document.hidden) checkForChanges(activeTab);
}, WATCH_MS);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) checkForChanges(activeTab);
});

// ---- 部分ごとの編集 ----

// ダブルクリックは文字を選ぶ操作なので、編集の始まりには使わない。
const ICON = (d) => `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;

function toolButton(label, icon) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "block-edit-btn";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.innerHTML = icon;
  btn.addEventListener("pointerdown", (e) => e.preventDefault()); // 選んだ文字を外さない
  return btn;
}

const editBtn = toolButton("この部分を編集", ICON('<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>'));
const addBtn = toolButton("この下に文章を足す", ICON('<path d="M12 5v14"/><path d="M5 12h14"/>'));
const blockTools = document.createElement("div");
blockTools.className = "block-tools";
blockTools.append(editBtn, addBtn);
blockTools.hidden = true;
let editBtnBlock = null;

/** 本文の最上位の部分（編集できる単位）を返す。 */
function blockOf(tab, node) {
  const block = node?.closest?.(".md-block");
  return block && block.parentElement === tab.mdEl ? block : null;
}

function hideEditBtn() {
  blockTools.hidden = true;
  editBtnBlock = null;
}

/**
 * ボタンを部分の右上の余白に置く。文書と一緒に流れるよう、文書のスクロールの箱の中に入れる。
 * 窓が狭くて余白に収まらないときは、横にはみ出さないよう本文の側へ寄せる。
 */
function showEditBtn(tab, block) {
  if (blockTools.parentElement !== tab.docEl) tab.docEl.append(blockTools);
  blockTools.hidden = false;
  const box = tab.docEl.getBoundingClientRect();
  const r = block.getBoundingClientRect();
  const left = r.right - box.left + tab.docEl.scrollLeft + 6;
  const maxLeft = tab.docEl.scrollLeft + tab.docEl.clientWidth - blockTools.offsetWidth - 4;
  blockTools.style.top = `${r.top - box.top + tab.docEl.scrollTop}px`;
  blockTools.style.left = `${Math.min(left, maxLeft)}px`;
  editBtnBlock = block;
}

function onDocPointerMove(e) {
  const tab = activeTab;
  if (blockTools.contains(e.target)) return;
  if (!tab?.mdEl || tab.editing || e.buttons || !canWatch(tab.item)) {
    hideEditBtn();
    return;
  }
  const block = blockOf(tab, e.target);
  if (block) {
    if (block !== editBtnBlock) showEditBtn(tab, block);
    return;
  }
  // 部分からボタンへ動かす途中（部分の右の余白）では消さない
  if (editBtnBlock?.isConnected) {
    const r = editBtnBlock.getBoundingClientRect();
    const b = blockTools.getBoundingClientRect();
    if (e.clientY >= r.top && e.clientY <= Math.max(r.bottom, b.bottom) && e.clientX >= r.left && e.clientX <= Math.max(r.right, b.right)) return;
  }
  hideEditBtn();
}

/** 書き換えの許可を確かめてから、編集か書き足しの入力欄を開く。 */
async function beginWriting(tab, open) {
  if (!canWatch(tab.item)) {
    toast("このファイルは書き換えられません");
    return;
  }
  let ok = false;
  try {
    ok = await ensureWritable(tab.item);
  } catch (err) {
    console.error(err);
  }
  if (!ok) {
    toast("編集するには、ファイルの書き換えを許可してください");
    return;
  }
  if (tab.editing || tab !== activeTab) return;
  window.getSelection()?.removeAllRanges();
  open();
}

/** 鉛筆のボタンで、その部分の元の文を入力欄で直す。＋のボタンで、その部分の下に新しい文を書き足す。 */
function onBlockToolClick(insert) {
  const tab = activeTab;
  const block = editBtnBlock;
  hideEditBtn();
  if (!tab?.mdEl || tab.editing || !block?.isConnected || block.parentElement !== tab.mdEl) return;
  beginWriting(tab, () => {
    if (!block.isConnected) return;
    if (insert) startInsert(tab, block, insertPointAfter(tab, block));
    else startEdit(tab, block);
  });
}

/** 部分の本体のすぐ後ろの行（後ろの空行は含めない）。 */
function insertPointAfter(tab, block) {
  const start = tab.lineOffset + Number(block.dataset.l0);
  const end = tab.lineOffset + Number(block.dataset.l1);
  const { body } = splitTrailingBlank(sliceLines(tab.text, start, end));
  return start + body.split("\n").length;
}

/** 文の末尾に足すときの行の位置。最後の改行の後ろの空の行を指す。 */
function endLine(text) {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** 部分が1つも無い文書（空のファイルなど）に、書き始めるボタンを置く。 */
function addFirstWriteButton(tab, md) {
  if (!canWatch(tab.item) || md.querySelector(".md-block")) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "write-first-btn";
  btn.textContent = "文章を書く";
  btn.addEventListener("click", () => {
    if (tab.editing) return;
    beginWriting(tab, () => {
      if (btn.isConnected) startInsert(tab, btn, endLine(tab.text), true);
    });
  });
  md.append(btn);
}

function makeEditor(tab, value, label) {
  const area = document.createElement("textarea");
  area.className = "block-editor";
  area.value = value;
  area.spellcheck = false;
  area.setAttribute("aria-label", label);
  area.addEventListener("input", () => fitEditor(area));
  area.addEventListener("keydown", (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
      e.preventDefault();
      e.stopPropagation();
      finishEdit(tab);
      return;
    }
    // 日本語入力の変換中（isComposing・keyCode 229）のキーは入力欄に任せる
    if (e.isComposing || e.keyCode === 229) return;
    const edit = editorKeyEdit(area, e);
    if (!edit) return;
    e.preventDefault();
    replaceInEditor(area, edit);
  });
  area.addEventListener("paste", (e) => {
    const edit = pasteLink(area.value, area.selectionStart, area.selectionEnd, e.clipboardData?.getData("text/plain") ?? "");
    if (!edit) return;
    e.preventDefault();
    replaceInEditor(area, edit);
  });
  area.addEventListener("blur", () => finishEdit(tab));
  return area;
}

const WRAP_KEYS = { "*": ["*", "*"], _: ["_", "_"], "`": ["`", "`"], "~": ["~", "~"], "(": ["(", ")"], "[": ["[", "]"] };

/** 入力欄のキー操作に当たる差し替え。当たらなければ null。 */
function editorKeyEdit(area, e) {
  const v = area.value;
  const s = area.selectionStart;
  const t = area.selectionEnd;
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === "Tab" && !mod && !e.altKey) {
    // 何も変わらなくても、Tab で入力欄から出ないようにする（出るのは Esc）
    e.preventDefault();
    return indentLines(v, s, t, e.shiftKey);
  }
  if (e.altKey) return null;
  if (e.key === "Enter" && !mod && !e.shiftKey) return continueList(v, s, t);
  if (e.key === "Backspace" && !mod && !e.shiftKey) return removeMarker(v, s, t);
  if (mod && !e.shiftKey) {
    const key = e.key.toLowerCase();
    if (key === "b") return toggleWrap(v, s, t, "**");
    if (key === "i") return toggleWrap(v, s, t, "*");
    if (key === "k") return makeLink(v, s, t);
    return null;
  }
  if (!mod && s !== t && WRAP_KEYS[e.key]) return wrapWith(v, s, t, ...WRAP_KEYS[e.key]);
  return null;
}

/** 入力欄の [from, to) を text に替える。Ctrl+Z で戻せるよう、できれば入力と同じ扱いで入れる。 */
function replaceInEditor(area, { from, to, text, selStart, selEnd }) {
  area.focus();
  area.setSelectionRange(from, to);
  const ok = text === "" ? from === to || document.execCommand("delete") : document.execCommand("insertText", false, text);
  if (!ok) {
    area.setRangeText(text, from, to, "end");
    fitEditor(area);
  }
  if (selStart !== undefined) area.setSelectionRange(selStart, selEnd);
}

function startEdit(tab, block) {
  const start = tab.lineOffset + Number(block.dataset.l0);
  const end = tab.lineOffset + Number(block.dataset.l1);
  const source = sliceLines(tab.text, start, end);
  const { body, tail } = splitTrailingBlank(source);
  const area = makeEditor(tab, body, "この部分の Markdown");
  tab.editing = { block, area, start, end, source, tail, sig: tab.sig, finishing: false };
  block.replaceWith(area);
  fitEditor(area);
  area.focus();
  area.setSelectionRange(0, 0);
}

/** anchor の下に空の入力欄を開き、閉じたら行 at に差し込む。replace なら anchor を入力欄に置き換える。 */
function startInsert(tab, anchor, at, replace = false) {
  const area = makeEditor(tab, "", "足す文の Markdown");
  area.placeholder = "ここに書く（Esc で閉じて保存）";
  tab.editing = { block: replace ? anchor : null, area, insert: true, at, sig: tab.sig, finishing: false };
  if (replace) anchor.replaceWith(area);
  else anchor.after(area);
  fitEditor(area);
  area.focus();
}

function fitEditor(area) {
  area.style.height = "auto";
  area.style.height = `${area.scrollHeight + 2}px`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 窓が前に無いときなどは clipboard が断られる。選択してコピーする古いやり方で試す
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    const back = document.activeElement;
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    back?.focus?.({ preventScroll: true });
    return ok;
  }
}

/** 入力欄を閉じて保存する。保存の前にほかのアプリで変わっていたら、上書きせず編集した文をコピーする。 */
async function finishEdit(tab) {
  const ed = tab.editing;
  if (!ed || ed.finishing) return;
  ed.finishing = true;
  const next = ed.insert
    ? ed.area.value.replace(/^([ \t]*\r?\n)+/, "").replace(/(\r?\n)+$/, "")
    : joinEdited(ed.area.value, ed.tail);
  if (ed.insert ? next.trim() === "" : next === ed.source) {
    tab.editing = null;
    if (ed.block) ed.area.replaceWith(ed.block);
    else ed.area.remove();
    return;
  }
  try {
    const file = await tab.item.getFile();
    const sig = `${file.lastModified}:${file.size}`;
    if (sig !== ed.sig) {
      const copied = await copyText(next);
      toast(copied
        ? "編集中にほかのアプリでファイルが変わったので保存しませんでした。直した文はコピーしてあります"
        : "編集中にほかのアプリでファイルが変わったので保存しませんでした");
      const latest = await file.text();
      tab.editing = null;
      tab.sig = sig;
      tab.pendingSig = null;
      tab.undo = null;
      putBackBlock(ed);
      if (tabs.includes(tab)) renderDoc(tab, latest);
      return;
    }
    const before = tab.text;
    const text = ed.insert ? insertLines(before, ed.at, next) : replaceLines(before, ed.start, ed.end, next);
    const newSig = await writeText(tab.item, text);
    tab.editing = null;
    tab.sig = newSig;
    tab.pendingSig = null;
    tab.undo = before;
    const opens = ed.block && !ed.insert ? [...ed.block.querySelectorAll("details")].map((d) => d.open) : [];
    putBackBlock(ed);
    if (tabs.includes(tab)) renderDoc(tab, text, { start: ed.start, opens });
  } catch (err) {
    console.error(err);
    const copied = await copyText(next);
    toast(copied ? "保存できませんでした。直した文はコピーしてあります" : "保存できませんでした");
    tab.editing = null;
    putBackBlock(ed);
    if (tabs.includes(tab)) renderDoc(tab, tab.text);
  }
}

/** 入力欄を元の部分に戻す。描き直す前に戻しておくと、ほかの折りたたみと同じく開閉を引き継げる。 */
function putBackBlock(ed) {
  if (ed.block && ed.area.isConnected) ed.area.replaceWith(ed.block);
}

/** 直前の1回の編集を戻す。そのあとほかのアプリで変わっていたら戻さない。 */
async function undoLast(tab) {
  if (!tab || tab.editing) return;
  if (tab.undo === null) {
    toast("戻せる編集がありません");
    return;
  }
  try {
    const file = await tab.item.getFile();
    if (`${file.lastModified}:${file.size}` !== tab.sig) {
      tab.undo = null;
      toast("ほかのアプリで変わったので戻せません");
      return;
    }
    const prev = tab.undo;
    tab.sig = await writeText(tab.item, prev);
    tab.undo = null;
    tab.pendingSig = null;
    renderDoc(tab, prev);
    toast("1つ前に戻しました");
  } catch (err) {
    console.error(err);
    toast("戻せませんでした");
  }
}

// ---- ドロップ・キー操作 ----

function onDragOver(e) {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
}

async function onDrop(e) {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  await openFiles(await droppedFiles(e.dataTransfer));
}

function onKeydown(e) {
  if (!(e.ctrlKey || e.metaKey)) return;
  const key = e.key.toLowerCase();
  let handled = true;
  if (key === "o" && !e.shiftKey) openDialog();
  else if (key === "w" && !e.shiftKey) activeTab && closeTab(activeTab);
  else if (key === "tab") cycleTab(e.shiftKey ? -1 : 1);
  else if (key === "z" && !e.shiftKey && !e.target.closest?.("textarea, input")) undoLast(activeTab);
  else handled = false;
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
}

async function openDialog() {
  try {
    await openFiles(await pickFiles());
  } catch (err) {
    console.error(err);
    toast("ファイルを選べませんでした");
  }
}

// ---- 再読み込み（Ctrl+F5 など）の前後 ----

// 窓ごとの印。sessionStorage は再読み込みでは残り、窓を閉じると消える
const WINDOW_KEY = "karui-md-window";
const savedWindowId = sessionStorage.getItem(WINDOW_KEY);
const windowId = savedWindowId ?? crypto.randomUUID();
sessionStorage.setItem(WINDOW_KEY, windowId);
let restored = false;
let saveTimer = 0;

/** 開いているファイルを少し待ってから置く。開き直しが終わるまでは置かない（空で上書きしないため）。 */
function scheduleSave() {
  if (!restored) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}

function saveNow() {
  clearTimeout(saveTimer);
  if (!restored) return;
  const files = tabs
    .filter((t) => canWatch(t.item))
    .map((t) => ({ item: t.item, scrollTop: t.docEl.hidden ? (lastScroll.get(t.docEl) ?? 0) : t.docEl.scrollTop, active: t === activeTab }));
  saveReloadState(windowId, { at: Date.now(), files }).catch((err) => console.error(err));
}

/** フォルダの許可は残さない決まりなので、置くのはファイルだけ。画像を出すには［フォルダを読む］を押し直す。 */
async function reopenSaved(f) {
  const tab = await openFile(f.item);
  if (tab) tab.docEl.scrollTop = f.scrollTop;
  return tab;
}

/** 再読み込みの前に開いていたファイルを開き直す。許可が切れていたものは、押して開き直すボタンを出す。 */
async function restoreAfterReload() {
  let state = null;
  try {
    state = await takeReloadState(savedWindowId);
  } catch (err) {
    console.error(err);
  }
  try {
    if (performance.getEntriesByType("navigation")[0]?.type === "reload" && state?.files?.length) await reopenAll(state.files);
  } finally {
    restored = true;
    saveNow();
  }
}

async function reopenAll(files) {
  const waiting = [];
  let active = null;
  for (const f of files) {
    if (!(await canRead(f.item).catch(() => false))) {
      waiting.push(f);
      continue;
    }
    const tab = await reopenSaved(f);
    if (f.active) active = tab;
  }
  if (active) activate(active);
  if (waiting.length) offerReopen(waiting);
}

function offerReopen(files) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "reopen-btn";
  btn.textContent = `前に開いていたファイルを開く（${files.length}件）`;
  btn.addEventListener("click", async () => {
    btn.remove();
    for (const f of files) {
      if (await canRead(f.item, true).catch(() => false)) await reopenSaved(f);
    }
  });
  emptyEl.append(btn);
  if (tabs.length) toast(`${files.length}件のファイルは開き直せませんでした。［開く］から開いてください`);
}

// ---- 起動 ----

$("openBtn").addEventListener("click", openDialog);
folderBtn.addEventListener("click", readFolder);
tocBtn.addEventListener("click", () => {
  prefs.showToc = !prefs.showToc;
  applyTocVisibility();
});
themeBtn.addEventListener("click", () => {
  prefs.theme = prefs.theme === "dark" ? "light" : "dark";
  applyTheme();
});
docsEl.addEventListener("click", onDocClick);
docsEl.addEventListener("pointermove", onDocPointerMove);
docsEl.addEventListener("pointerleave", hideEditBtn);
editBtn.addEventListener("click", () => onBlockToolClick(false));
addBtn.addEventListener("click", () => onBlockToolClick(true));
window.addEventListener("resize", hideEditBtn);
tabsEl.addEventListener("dragover", onTabDragOver);
tabsEl.addEventListener("drop", onTabDrop);
tabsEl.addEventListener("dragleave", (e) => {
  if (!tabsEl.contains(e.relatedTarget)) clearDropMarks();
});
docsEl.addEventListener("auxclick", (e) => {
  if (e.target.closest?.(".md a[href]")) e.preventDefault();
});
window.addEventListener("keydown", onKeydown, true);
window.addEventListener("dragover", onDragOver, true);
window.addEventListener("drop", onDrop, true);

applyTheme();
applyTocVisibility();
activate(null);
// 「アプリで開く」のファイルが再読み込みで届き直しても、開き直しと二重に開かないよう後に回す
const restoring = restoreAfterReload();
onLaunchFiles(async (files) => {
  await restoring;
  await openFiles(files);
});
window.addEventListener("pagehide", saveNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveNow();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch((err) => console.error(err));
}

// 手元のサーバーで動かすときだけ、確かめ用に開く処理を出す
if (["localhost", "127.0.0.1"].includes(location.hostname)) window.karuiMd = { openFile, tabs };
