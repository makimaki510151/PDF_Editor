/* Folio — build-free PDF editor. Runs as static files on GitHub Pages. */
(function () {
  "use strict";

  const TEXT_PAD_X = 4;
  const TEXT_PAD_Y = 2;
  const LINE_HEIGHT = 1.25;
  const FONT_FAMILY = '"Noto Sans JP", "Hiragino Sans", "Yu Gothic", Meiryo, sans-serif';

  const $ = (sel) => document.querySelector(sel);
  const uid = () => Math.random().toString(36).slice(2, 10);
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

  const state = {
    docName: "無題",
    pdfBytes: null,
    pdfJs: null,
    renderScale: 2,
    pages: [],
    pageIndex: 0,
    zoom: 1,
    tool: "select",
    selection: null,
    editingId: null,
    viewToken: 0,
    loadGen: 0,
    hintedLift: false,
  };

  const history = { past: [], future: [] };
  const bitmapCache = new Map();
  const imageCache = new Map();
  let session = null;
  let lastDown = { key: "", t: 0 };
  let openedEditAt = 0;
  let spaceDown = false;
  let propsPushed = false;
  let measureCtx = null;
  let viewTask = null;
  let viewPaintGen = 0;
  let renderQueue = Promise.resolve();

  const pageEl = () => $("#page");
  const viewportEl = () => $("#viewport");

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function toast(message) {
    const el = $("#toast");
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3400);
  }

  function showLoading(text) {
    $("#loadingText").textContent = text || "読み込んでいます";
    $("#loading").hidden = false;
  }
  function setLoading(text) { $("#loadingText").textContent = text; }
  function hideLoading() { $("#loading").hidden = true; }

  function isTyping(el) {
    if (!el || !el.closest) return false;
    if (el.closest("[data-editing='1']")) return true;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
  }

  function currentPage() {
    return state.pages[state.pageIndex] || null;
  }

  function getObject(id) {
    const page = currentPage();
    return page ? page.objects.find((o) => o.id === id) || null : null;
  }

  function selectedObjects() {
    if (state.selection?.kind !== "object") return [];
    return state.selection.ids.map(getObject).filter(Boolean);
  }

  function fontCss(obj) {
    return `${obj.bold ? 700 : 400} ${obj.fontSize}px ${FONT_FAMILY}`;
  }

  function measureWidth(text, fontSize, bold) {
    if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
    measureCtx.font = `${bold ? 700 : 400} ${fontSize}px ${FONT_FAMILY}`;
    return measureCtx.measureText(text || "").width;
  }

  function boundsOf(obj) {
    if (obj.type === "line") {
      const x = Math.min(obj.x1, obj.x2);
      const y = Math.min(obj.y1, obj.y2);
      return {
        x, y,
        w: Math.max(1, Math.abs(obj.x2 - obj.x1)),
        h: Math.max(1, Math.abs(obj.y2 - obj.y1)),
      };
    }
    return { x: obj.x, y: obj.y, w: obj.w, h: obj.h };
  }

  function unionBounds(objs) {
    const boxes = objs.map(boundsOf);
    const x = Math.min(...boxes.map((b) => b.x));
    const y = Math.min(...boxes.map((b) => b.y));
    const r = Math.max(...boxes.map((b) => b.x + b.w));
    const btm = Math.max(...boxes.map((b) => b.y + b.h));
    return { x, y, w: r - x, h: btm - y };
  }

  function moveObjectBy(obj, dx, dy) {
    if (obj.type === "line") {
      obj.x1 += dx; obj.y1 += dy; obj.x2 += dx; obj.y2 += dy;
    } else {
      obj.x += dx; obj.y += dy;
    }
  }

  function snapshot() {
    return JSON.stringify({
      docName: state.docName,
      pageIndex: state.pageIndex,
      pages: state.pages.map((p) => ({
        id: p.id,
        width: p.width,
        height: p.height,
        bg: p.bg,
        textRuns: p.textRuns,
        covers: p.covers,
        objects: p.objects,
        colored: !!p.colored,
      })),
    });
  }

  function pushHistory() {
    history.past.push(snapshot());
    if (history.past.length > 40) history.past.shift();
    history.future = [];
    updateHistoryUi();
  }

  function resetHistory() {
    history.past = [];
    history.future = [];
    updateHistoryUi();
  }

  function updateHistoryUi() {
    $("#undo").disabled = history.past.length === 0;
    $("#redo").disabled = history.future.length === 0;
  }

  function restore(json) {
    const data = JSON.parse(json);
    state.docName = data.docName;
    state.pages = data.pages;
    state.pageIndex = data.pageIndex;
    state.selection = null;
    state.editingId = null;
    session = null;
    showPage(state.pageIndex);
  }

  function undo() {
    commitActiveEdit();
    if (!history.past.length) return;
    history.future.push(snapshot());
    restore(history.past.pop());
    updateHistoryUi();
  }

  function redo() {
    commitActiveEdit();
    if (!history.future.length) return;
    history.past.push(snapshot());
    restore(history.future.pop());
    updateHistoryUi();
  }

  function confirmDiscard() {
    if (!history.past.length) return true;
    return confirm("編集中の内容を破棄しますか？");
  }

  function clearBitmaps() {
    viewPaintGen += 1;
    if (viewTask) {
      try { viewTask.cancel(); } catch (err) { /* ignore */ }
      viewTask = null;
    }
    const canvas = $("#pageBg");
    if (canvas) canvas.dataset.view = "";
    for (const rec of bitmapCache.values()) {
      if (rec.url) URL.revokeObjectURL(rec.url);
    }
    bitmapCache.clear();
  }

  function enqueueRender(job) {
    const run = renderQueue.then(job, job);
    renderQueue = run.then(() => {}, () => {});
    return run;
  }

  function blankPage(w, h) {
    return {
      id: uid(),
      width: w,
      height: h,
      bg: { type: "blank", color: "#fffdf8" },
      textRuns: [],
      covers: [],
      objects: [],
      colored: true,
    };
  }

  function updateDocChrome() {
    const has = state.pages.length > 0;
    $("#empty").hidden = has;
    $("#viewport").hidden = !has;
    $("#docName").disabled = !has;
    if (document.activeElement !== $("#docName")) $("#docName").value = state.docName;
    $("#btnExport").disabled = !has;
    $("#addPage").disabled = !has;
    $("#pageCount").textContent = String(state.pages.length);
  }

  function setTool(tool) {
    state.tool = tool;
    document.body.dataset.tool = tool;
    document.querySelectorAll(".tool").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tool === tool);
    });
    renderStatus();
  }

function setZoom(next, clientX, clientY) {
  const page = currentPage();
  if (!page) return;
  next = clamp(next, 0.1, 3);
  const vp = viewportEl();
  const rect = pageEl().getBoundingClientRect();
  const ax = clientX == null ? rect.left + rect.width / 2 : clientX;
  const ay = clientY == null ? rect.top + rect.height / 2 : clientY;
  const px = (ax - rect.left) / (state.zoom || 1);
  const py = (ay - rect.top) / (state.zoom || 1);
  state.zoom = next;
  layoutWorld();
  const rect2 = pageEl().getBoundingClientRect();
  vp.scrollLeft += rect2.left + px * next - ax;
  vp.scrollTop += rect2.top + py * next - ay;
  updateZoomUi();
  paintView();
}

  function updateZoomUi() {
    const pct = Math.round(state.zoom * 100);
    $("#zoomLabel").textContent = pct + "%";
    const range = $("#zoomRange");
    if (document.activeElement !== range) range.value = String(pct);
  }

  function fitZoom() {
    const page = currentPage();
    const vp = viewportEl();
    if (!page || vp.clientWidth < 40 || vp.clientHeight < 40) return;
    const z = Math.min((vp.clientWidth - 48) / page.width, (vp.clientHeight - 48) / page.height);
    state.zoom = clamp(z, 0.1, 3);
    layoutWorld();
    updateZoomUi();
    paintView();
  }

  function layoutWorld() {
    const page = currentPage();
    if (!page) return;
    const z = state.zoom;
    const world = $("#world");
    world.style.width = page.width * z + "px";
    world.style.height = page.height * z + "px";
    const el = pageEl();
    el.style.width = page.width * z + "px";
    el.style.height = page.height * z + "px";
    el.style.transform = "none";
    el.style.setProperty("--z", String(z));
    const overlay = $("#overlay");
    if (!overlay) return;
    overlay.style.width = page.width + "px";
    overlay.style.height = page.height + "px";
    overlay.style.transform = `scale(${z})`;
    overlay.style.setProperty("--z", String(z));
  }

  function renderStatus(extra) {
    const page = currentPage();
    const hints = {
      select: "文字はドラッグで字形のまま移動。ダブルクリックで書き換え",
      text: "ドラッグしてテキスト枠を作る。クリックだけでも置けます",
      rect: "ドラッグして四角を描く",
      ellipse: "ドラッグして楕円を描く",
      line: "ドラッグして線を引く",
      image: "画像を選ぶと、ページの中央に置きます",
    };
    const right = page
      ? `${Math.round(page.width)} × ${Math.round(page.height)} pt　　${state.pageIndex + 1} / ${state.pages.length}`
      : "";
    $("#status").innerHTML = `<span>${esc(extra || hints[state.tool] || "")}</span><span>${esc(right)}</span>`;
  }

  function repeatedDown(key) {
    const now = performance.now();
    const again = lastDown.key === key && now - lastDown.t < 450;
    lastDown = { key, t: now };
    return again;
  }

  function eventToPage(e) {
    const rect = pageEl().getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / state.zoom,
      y: (e.clientY - rect.top) / state.zoom,
    };
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
  }

  function cacheImage(src) {
    let img = imageCache.get(src);
    if (!img) {
      img = new Image();
      img.src = src;
      img.addEventListener("load", () => state.pages.forEach(paintThumb), { once: true });
      imageCache.set(src, img);
    }
    return img;
  }

  async function ensureBitmap(page) {
    if (!page || page.bg.type !== "pdf" || !state.pdfJs) return null;
    const key = page.bg.pageNumber;
    let rec = bitmapCache.get(key);
    if (!rec) {
      await enqueueRender(async () => {
        if (bitmapCache.has(key) || !state.pdfJs) return;
        const pdfPage = await state.pdfJs.getPage(key);
        const scale = state.renderScale || 2;
        const viewport = pdfPage.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await pdfPage.render({ canvasContext: ctx, viewport }).promise;
        const blob = await new Promise((res) => canvas.toBlob(res, "image/png"));
        const url = URL.createObjectURL(blob);
        const img = await loadImage(url);
        bitmapCache.set(key, { url, img, canvas, scale });
      });
      rec = bitmapCache.get(key) || null;
    }
    if (rec && !page.colored && rec.canvas) {
      colorizePage(page, rec.canvas, rec.scale);
      page.colored = true;
    }
    return rec;
  }

  function colorizePage(page, canvas, scale) {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    for (const run of page.textRuns) {
      const colors = sampleRunColors(ctx, canvas, run, scale);
      run.bg = colors.bg;
      run.color = colors.fg;
    }
  }

  function sampleRunColors(ctx, canvas, run, scale) {
    const bgCounts = new Map();
    const fgCounts = new Map();
    const items = run.items && run.items.length ? run.items : [run];
    for (const item of items) accumulateRing(ctx, canvas, item, scale, bgCounts);
    const bg = modeColor(bgCounts) || "#ffffff";
    for (const item of items) accumulateInner(ctx, canvas, item, scale, bg, fgCounts);
    const fg = modeColor(fgCounts) || (luma(bg) > 150 ? "#1c1915" : "#ffffff");
    return { bg, fg };
  }

  function accumulateRing(ctx, canvas, item, scale, counts) {
    if (!item.w || !item.h) return;
    const pad = Math.max(2, scale * 1.4);
    const x = item.x * scale - pad;
    const y = item.y * scale - pad;
    const w = item.w * scale + pad * 2;
    const h = item.h * scale + pad * 2;
    const region = readRegion(ctx, canvas, x, y, w, h);
    if (!region) return;
    const ix0 = item.x * scale;
    const iy0 = item.y * scale;
    const ix1 = ix0 + item.w * scale;
    const iy1 = iy0 + item.h * scale;
    for (let py = 0; py < region.h; py += 2) {
      for (let px = 0; px < region.w; px += 2) {
        const ax = region.x0 + px;
        const ay = region.y0 + py;
        if (ax >= ix0 && ax < ix1 && ay >= iy0 && ay < iy1) continue;
        const i = (py * region.w + px) * 4;
        addCount(counts, region.data[i], region.data[i + 1], region.data[i + 2]);
      }
    }
  }

  function accumulateInner(ctx, canvas, item, scale, bg, counts) {
    if (!item.w || !item.h) return;
    const region = readRegion(ctx, canvas, item.x * scale, item.y * scale, item.w * scale, item.h * scale);
    if (!region) return;
    const br = hexRgb(bg);
    for (let py = 0; py < region.h; py += 1) {
      for (let px = 0; px < region.w; px += 1) {
        const i = (py * region.w + px) * 4;
        const r = region.data[i], g = region.data[i + 1], b = region.data[i + 2];
        const dist = Math.hypot(r - br.r, g - br.g, b - br.b);
        if (dist < 70) continue;
        addCount(counts, r, g, b);
      }
    }
  }

  function readRegion(ctx, canvas, x, y, w, h) {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(canvas.width, Math.ceil(x + w));
    const y1 = Math.min(canvas.height, Math.ceil(y + h));
    if (x1 <= x0 || y1 <= y0) return null;
    try {
      return { data: ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data, w: x1 - x0, h: y1 - y0, x0, y0 };
    } catch (err) {
      return null;
    }
  }

function addCount(counts, r, g, b) {
  const q = (v) => Math.min(255, Math.round(v / 4) * 4);
  const key = `${q(r)},${q(g)},${q(b)}`;
  counts.set(key, (counts.get(key) || 0) + 1);
}

  function modeColor(counts) {
    let best = null;
    let n = 0;
    for (const [k, v] of counts) {
      if (v > n) { n = v; best = k; }
    }
    if (!best || n < 3) return null;
    const [r, g, b] = best.split(",").map(Number);
    return rgbHex(r, g, b);
  }

  function rgbHex(r, g, b) {
    const h = (v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0");
    return `#${h(r)}${h(g)}${h(b)}`;
  }

  function hexRgb(hex) {
    const n = parseInt(String(hex).replace("#", ""), 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function luma(hex) {
    const c = hexRgb(hex);
    return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  }

  async function extractRuns(pdfPage, viewport) {
    let textContent;
    try {
      textContent = await pdfPage.getTextContent();
    } catch (err) {
      console.warn(err);
      return [];
    }
    let measured = null;
    try {
      measured = await measureWithTextLayer(textContent, viewport);
    } catch (err) {
      console.warn("text layer measure failed", err);
    }
    if (!measured) measured = measureTextByMath(textContent, viewport);
    return groupMeasured(measured);
  }

  async function measureWithTextLayer(textContent, viewport) {
    const geoms = textContent.items.filter((it) => typeof it.str === "string");
    if (!geoms.length) return [];
    const host = document.createElement("div");
    host.className = "textLayer measure-host";
    host.style.width = viewport.width + "px";
    host.style.height = viewport.height + "px";
    host.style.visibility = "hidden";
    host.style.setProperty("--scale-factor", String(viewport.scale || 1));
    document.body.appendChild(host);
    try {
      const task = pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: host,
        viewport,
      });
      await (task.promise || task);
      const spans = [...host.querySelectorAll("span[role='presentation']")];
      if (spans.length !== geoms.length) return null;
      const hostRect = host.getBoundingClientRect();
      const measured = geoms.map((geom, i) => {
        const span = spans[i];
        const rect = span.getBoundingClientRect();
        const style = getComputedStyle(span);
        const fontSize = parseFloat(style.fontSize) || rect.height || 12;
        const transform = span.style.transform || "";
        const rot = /rotate\(([-\d.]+)deg\)/.exec(transform);
        const deg = rot ? Math.abs(parseFloat(rot[1])) : 0;
        const vertical = geom.dir === "ttb" || !!(textContent.styles && textContent.styles[geom.fontName] && textContent.styles[geom.fontName].vertical);
        return {
          str: geom.str,
          left: rect.left - hostRect.left,
          top: rect.top - hostRect.top,
          width: Math.max(0, rect.width),
          height: Math.max(fontSize, rect.height || fontSize),
          fontSize,
          eol: !!geom.hasEOL,
          skip: vertical || (deg > 2 && Math.abs(deg - 360) > 2),
        };
      });
      const usable = measured.filter((item) => item.str && item.str.trim() && !item.skip);
      if (usable.length && usable.every((item) => item.width < 0.5)) return null;
      return measured;
    } finally {
      host.remove();
    }
  }

  function measureTextByMath(textContent, viewport) {
    const styles = textContent.styles || {};
    const items = [];
    for (const geom of textContent.items) {
      if (typeof geom.str !== "string") continue;
      const tx = pdfjsLib.Util.transform(viewport.transform, geom.transform);
      const angle = Math.atan2(tx[1], tx[0]);
      const fontHeight = Math.hypot(tx[2], tx[3]) || geom.height || 12;
      const style = styles[geom.fontName] || {};
      let ascent = 0.8;
      if (typeof style.ascent === "number" && style.ascent > 0.4 && style.ascent < 1.15) ascent = style.ascent;
      items.push({
        str: geom.str,
        left: tx[4] + fontHeight * ascent * Math.sin(angle),
        top: tx[5] - fontHeight * ascent * Math.cos(angle),
        width: Math.max(0, (style.vertical ? geom.height : geom.width) * (viewport.scale || 1)),
        height: fontHeight,
        fontSize: fontHeight,
        eol: !!geom.hasEOL,
        skip: Math.abs(angle) > 0.08 || !!style.vertical,
      });
    }
    return items;
  }

  function groupMeasured(items) {
    const runs = [];
    let line = [];
    const flush = () => {
      if (!line.length) return;
      const text = joinLine(line);
      if (text.trim()) {
        const x = Math.min(...line.map((i) => i.left));
        const y = Math.min(...line.map((i) => i.top));
        const r = Math.max(...line.map((i) => i.left + Math.max(i.width, 0.5)));
        const b = Math.max(...line.map((i) => i.top + Math.max(i.height, i.fontSize || 1)));
        const sizes = line.map((i) => i.fontSize).filter((n) => n > 0).sort((a, c) => a - c);
        const fontSize = sizes[Math.floor(sizes.length / 2)] || 16;
        runs.push({
          id: uid(),
          text,
          x, y, w: Math.max(1, r - x), h: Math.max(1, b - y),
          fontSize,
          color: "#1c1915",
          bg: "#ffffff",
          items: line.map((i) => ({
            x: i.left,
            y: i.top,
            w: Math.max(0.4, i.width),
            h: Math.max(i.fontSize || 1, i.height || 1),
          })),
        });
      }
      line = [];
    };
    for (const item of items) {
      if (!item || item.skip) {
        if (item && item.eol) flush();
        continue;
      }
      if (!item.str) {
        if (item.eol) flush();
        continue;
      }
      if (line.length) {
        const prev = line[line.length - 1];
        const prevMid = prev.top + prev.height / 2;
        const mid = item.top + item.height / 2;
        const band = Math.max(prev.height, item.height, 4);
        const sameBand = Math.abs(mid - prevMid) < band * 0.65;
        const gap = item.left - (prev.left + prev.width);
        const splitGap = gap > Math.max(prev.fontSize, 8) * 2.3;
        const backwards = gap < -Math.max(prev.fontSize, 8) * 0.35;
        if (!sameBand || splitGap || backwards) flush();
      }
      line.push(item);
      if (item.eol) flush();
    }
    flush();
    return runs;
  }

  function joinLine(items) {
    let text = "";
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (i > 0) {
        const prev = items[i - 1];
        const gap = it.left - (prev.left + prev.width);
        const thresh = Math.max(1.15, prev.fontSize * 0.2);
        if (gap > thresh && !/\s$/.test(prev.str) && !/^\s/.test(it.str)) text += " ";
      }
      text += it.str;
    }
    return text;
  }

  async function prefetch(gen) {
    for (const page of state.pages) {
      if (gen !== state.loadGen) return;
      if (page.bg.type === "pdf" && !page.colored) {
        try { await ensureBitmap(page); } catch (err) { console.error(err); }
        if (gen !== state.loadGen) return;
        paintThumb(page);
      }
    }
  }

async function openPdf(buffer, name, opts) {
  if (!(opts && opts.skipConfirm) && !confirmDiscard()) return;
    const gen = ++state.loadGen;
    showLoading("PDFを読み込んでいます");
    try {
      if (state.pdfJs) {
        try { await state.pdfJs.destroy(); } catch (err) { /* ignore */ }
      }
      clearBitmaps();
      const pdf = await pdfjsLib.getDocument({ data: buffer.slice(0) }).promise;
      if (gen !== state.loadGen) {
        pdf.destroy();
        return;
      }
      state.pdfBytes = buffer.slice(0);
      state.pdfJs = pdf;
      state.renderScale = pdf.numPages > 40 ? 1.5 : pdf.numPages > 20 ? 2 : 3;
      const pages = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        if (gen !== state.loadGen) return;
        setLoading(`ページ ${i} / ${pdf.numPages} の文字を読んでいます`);
        const pdfPage = await pdf.getPage(i);
        const viewport = pdfPage.getViewport({ scale: 1 });
        const textRuns = await extractRuns(pdfPage, viewport);
        pages.push({
          id: uid(),
          width: viewport.width,
          height: viewport.height,
          bg: { type: "pdf", pageNumber: i, rotation: pdfPage.rotate || 0 },
          textRuns,
          covers: [],
          objects: [],
          colored: false,
        });
        pdfPage.cleanup();
      }
      state.pages = pages;
      state.pageIndex = 0;
      state.docName = (name || "文書").replace(/\.pdf$/i, "");
      state.selection = null;
      state.editingId = null;
      resetHistory();
      updateDocChrome();
      await showPage(0, { fit: true });
      prefetch(gen);
    } catch (err) {
      console.error(err);
      const password = err && (err.name === "PasswordException" || /password/i.test(String(err.message || "")));
      toast(password ? "パスワード付きのPDFには対応していません。" : "PDFを開けませんでした。");
    } finally {
      hideLoading();
    }
  }

  async function openFile(file) {
    if (!file) return;
    const buf = await file.arrayBuffer();
    await openPdf(buf, file.name);
    $("#file").value = "";
  }

  function newDocument(kind) {
    if (!confirmDiscard()) return;
    if (state.pdfJs) {
      state.pdfJs.destroy().catch(() => {});
      state.pdfJs = null;
    }
    clearBitmaps();
    state.pdfBytes = null;
    state.loadGen++;
    const size = kind === "a4" ? { w: 595.28, h: 841.89 } : { w: 960, h: 540 };
    state.pages = [blankPage(size.w, size.h)];
    state.pageIndex = 0;
    state.docName = "無題";
    state.selection = null;
    state.editingId = null;
    resetHistory();
    updateDocChrome();
    showPage(0, { fit: true });
  }

async function openSample() {
  if (!confirmDiscard()) return;
  showLoading("サンプルを作っています");
  try {
    const bytes = await buildSamplePdf();
    hideLoading();
    await openPdf(bytes, "サンプル.pdf", { skipConfirm: true });
      const page = state.pages[0];
      if (!page) return;
      page.objects.push({
        id: uid(),
        type: "text",
        x: 64,
        y: 340,
        w: 520,
        h: 78,
        text: "ここに日本語を書けます。\n図形や画像も、スライドのように重ねられます。",
        fontSize: 20,
        color: "#241f1b",
        bold: false,
        align: "left",
        opacity: 1,
      });
      resetHistory();
      renderObjects();
      renderProps();
      scheduleThumb(page);
      toast("英語の行はPDFから拾った文字です。ドラッグすると移動できます。");
    } catch (err) {
      console.error(err);
      hideLoading();
      toast("サンプルを作れませんでした。");
    }
  }

  async function buildSamplePdf() {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const ink = rgb(0.14, 0.12, 0.1);
    const muted = rgb(0.32, 0.27, 0.22);
    const teal = rgb(0.122, 0.435, 0.408);
    const cream = rgb(1, 0.992, 0.973);
    const persimmon = rgb(0.847, 0.353, 0.165);

    const drawSlide = (titleLines) => {
      const page = pdf.addPage([960, 540]);
      const H = 540;
      page.drawRectangle({ x: 0, y: 0, width: 960, height: 540, color: cream });
      page.drawRectangle({ x: 0, y: 0, width: 18, height: 540, color: teal });
      page.drawEllipse({ x: 860, y: 78, xScale: 46, yScale: 46, color: persimmon });
      return { page, H, font, bold, ink, muted, teal };
    };

    const s1 = drawSlide();
    const base = (top, size) => s1.H - top - size * 0.78;
    s1.page.drawText("Quarterly Review", {
      x: 64, y: base(86, 40), size: 40, font: bold, color: ink,
    });
    s1.page.drawText("Drag this line anywhere on the page.", {
      x: 64, y: base(156, 18), size: 18, font, color: muted,
    });
    s1.page.drawText("Double-click a line to rewrite it.", {
      x: 64, y: base(190, 18), size: 18, font, color: muted,
    });
    s1.page.drawText("Shapes and photos stay on top of the page.", {
      x: 64, y: base(224, 18), size: 18, font, color: muted,
    });
    s1.page.drawRectangle({ x: 64, y: s1.H - 300, width: 250, height: 36, color: teal });
    s1.page.drawText("White text on a chip", {
      x: 76, y: s1.H - 288, size: 15, font: bold, color: rgb(1, 1, 1),
    });

    const s2 = drawSlide();
    const base2 = (top, size) => s2.H - top - size * 0.78;
    s2.page.drawText("Notes", {
      x: 64, y: base2(90, 36), size: 36, font: bold, color: ink,
    });
    const notes = [
      "Each line can move on its own.",
      "Unedited text stays as real PDF text.",
      "Moved text keeps its original shapes.",
      "Add a page when the slide is full.",
    ];
    notes.forEach((line, i) => {
      s2.page.drawText(line, {
        x: 64, y: base2(160 + i * 36, 18), size: 18, font, color: muted,
      });
    });
    pdf.setTitle("Folio sample");
    pdf.setCreator("Folio");
    return pdf.save();
  }

  async function showPage(index, opts) {
    commitActiveEdit();
    session = null;
    clearGuides();
    hideDraft();
    if (!state.pages.length) {
      updateDocChrome();
      renderProps();
      renderStatus();
      return;
    }
    state.pageIndex = clamp(index, 0, state.pages.length - 1);
    state.selection = null;
    state.editingId = null;
    updateDocChrome();
    layoutWorld();
    syncBackground();
    renderCovers();
    renderNatives();
    renderObjects();
    renderThumbs();
    renderProps();
    renderStatus();
    const page = currentPage();
    const token = ++state.viewToken;
    if (page.bg.type === "pdf" && !page.colored) {
      pageEl().classList.add("waiting");
      try { await ensureBitmap(page); } catch (err) { console.error(err); }
      if (token !== state.viewToken) return;
      pageEl().classList.remove("waiting");
      syncBackground();
      paintThumb(page);
    }
    if (opts && opts.fit) requestAnimationFrame(() => requestAnimationFrame(fitZoom));
    document.querySelector(`.thumb[data-id="${page.id}"]`)?.scrollIntoView({ block: "nearest" });
  }

  function syncBackground() {
    const page = currentPage();
    const canvas = $("#pageBg");
    if (!page || !canvas) return;
    if (page.bg.type === "blank") {
      canvas.hidden = true;
      canvas.dataset.view = "";
      pageEl().style.background = page.bg.color || "#fffdf8";
      return;
    }
    canvas.hidden = false;
    pageEl().style.background = "#ffffff";
    paintView();
  }

  function paintView() {
    const page = currentPage();
    const canvas = $("#pageBg");
    if (!page || page.bg.type !== "pdf" || !state.pdfJs || !canvas) return Promise.resolve();
    const token = ++viewPaintGen;
    if (viewTask) {
      try { viewTask.cancel(); } catch (err) { /* ignore */ }
      viewTask = null;
      canvas.dataset.view = "";
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = clamp(state.zoom * dpr, 0.5, 4);
    const pageNumber = page.bg.pageNumber;
    const sigBase = pageNumber + "@" + scale.toFixed(4);
    if (canvas.dataset.view === sigBase) return Promise.resolve();
    return enqueueRender(async () => {
      if (token !== viewPaintGen || !state.pdfJs) return;
      const current = currentPage();
      if (!current || current.bg.type !== "pdf" || current.bg.pageNumber !== pageNumber) return;
      if (canvas.dataset.view === sigBase) return;
      let pdfPage;
      try {
        pdfPage = await state.pdfJs.getPage(pageNumber);
      } catch (err) {
        console.error(err);
        return;
      }
      if (token !== viewPaintGen) return;
      const view = pdfPage.getViewport({ scale });
      const w = Math.max(1, Math.ceil(view.width));
      const h = Math.max(1, Math.ceil(view.height));
      const resized = canvas.width !== w || canvas.height !== h;
      if (resized) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext("2d", { alpha: false });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      if (resized) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
      }
      canvas.dataset.view = "";
      try {
        const task = pdfPage.render({ canvasContext: ctx, viewport: view });
        viewTask = task;
        await task.promise;
        if (token === viewPaintGen) canvas.dataset.view = sigBase;
      } catch (err) {
        if (err && err.name === "RenderingCancelledException") return;
        console.error(err);
      } finally {
        if (token === viewPaintGen) viewTask = null;
      }
    });
  }

  function renderCovers() {
    const page = currentPage();
    const host = $("#covers");
    host.innerHTML = "";
    if (!page) return;
    for (const cover of page.covers) {
      const el = document.createElement("div");
      el.className = "cover";
      el.dataset.cover = cover.id;
      el.style.left = cover.x + "px";
      el.style.top = cover.y + "px";
      el.style.width = cover.w + "px";
      el.style.height = cover.h + "px";
      el.style.background = cover.color || "#fff";
      host.appendChild(el);
    }
  }

  function renderNatives() {
    const page = currentPage();
    const host = $("#natives");
    host.innerHTML = "";
    if (!page) return;
    for (const run of page.textRuns) {
      const el = document.createElement("div");
      el.className = "native-run";
      el.dataset.run = run.id;
      el.title = run.text;
      el.style.left = run.x + "px";
      el.style.top = run.y + "px";
      el.style.width = run.w + "px";
      el.style.height = run.h + "px";
      host.appendChild(el);
    }
    refreshSelection();
  }

  function renderObjects() {
    if (state.editingId) return;
    const page = currentPage();
    const host = $("#objects");
    host.innerHTML = "";
    if (!page) return;
    const singleId = state.selection?.kind === "object" && state.selection.ids.length === 1
      ? state.selection.ids[0]
      : null;
    for (const obj of page.objects) {
      host.appendChild(buildObjectEl(obj, obj.id === singleId));
    }
    refreshSelection();
  }

  function buildObjectEl(obj, handlesOn) {
    const el = document.createElement("div");
    el.className = "obj";
    el.dataset.obj = obj.id;
    el.dataset.type = obj.type;
    if (obj.type === "image" && obj.native) el.dataset.preserve = "1";
    el.appendChild(buildVisual(obj));
    el.insertAdjacentHTML("beforeend", handlesMarkup(obj, handlesOn));
    placeObject(obj, el);
    return el;
  }

  function buildVisual(obj) {
    if (obj.type === "text") {
      const div = document.createElement("div");
      div.className = "obj-visual obj-text";
      div.dataset.editing = "0";
      div.textContent = obj.text || "";
      return div;
    }
    if (obj.type === "image") {
      const wrap = document.createElement("div");
      wrap.className = "obj-visual";
      const img = document.createElement("img");
      img.alt = "";
      img.draggable = false;
      img.src = obj.src;
      cacheImage(obj.src);
      wrap.appendChild(img);
      return wrap;
    }
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "obj-visual");
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "100%");
    if (obj.type === "line") {
      const hit = document.createElementNS("http://www.w3.org/2000/svg", "line");
      hit.setAttribute("stroke", "transparent");
      hit.setAttribute("stroke-linecap", "round");
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("stroke-linecap", "round");
      svg.append(hit, line);
    } else if (obj.type === "ellipse") {
      const ell = document.createElementNS("http://www.w3.org/2000/svg", "ellipse");
      ell.setAttribute("cx", "50%");
      ell.setAttribute("cy", "50%");
      ell.setAttribute("rx", "50%");
      ell.setAttribute("ry", "50%");
      svg.appendChild(ell);
    } else {
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", "0");
      rect.setAttribute("y", "0");
      rect.setAttribute("width", "100%");
      rect.setAttribute("height", "100%");
      svg.appendChild(rect);
    }
    return svg;
  }

  function handlesMarkup(obj, on) {
    if (obj.type === "line") {
      const f = lineFrame(obj);
      return `<div class="handles" ${on ? "" : "hidden"}>
        <div class="handle" data-handle="p1" style="left:${obj.x1 - f.x}px;top:${obj.y1 - f.y}px"></div>
        <div class="handle" data-handle="p2" style="left:${obj.x2 - f.x}px;top:${obj.y2 - f.y}px"></div>
      </div>`;
    }
    const spots = ["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((h) => {
      const x = h.includes("w") ? "0%" : h.includes("e") ? "100%" : "50%";
      const y = h.includes("n") ? "0%" : h.includes("s") ? "100%" : "50%";
      return `<div class="handle" data-handle="${h}" style="left:${x};top:${y}"></div>`;
    }).join("");
    return `<div class="handles" ${on ? "" : "hidden"}>${spots}</div>`;
  }

  function lineFrame(obj) {
    const pad = Math.max(8, (obj.strokeWidth || 2) + 4);
    const x = Math.min(obj.x1, obj.x2) - pad;
    const y = Math.min(obj.y1, obj.y2) - pad;
    return {
      x, y, pad,
      w: Math.abs(obj.x2 - obj.x1) + pad * 2,
      h: Math.abs(obj.y2 - obj.y1) + pad * 2,
    };
  }

  function objectEl(id) {
    return document.querySelector(`#objects [data-obj="${CSS.escape(id)}"]`);
  }

  function placeObject(obj, el) {
    el = el || objectEl(obj.id);
    if (!el) return;
    const visual = el.querySelector(".obj-visual");
    if (obj.type === "line") {
      const f = lineFrame(obj);
      el.style.left = f.x + "px";
      el.style.top = f.y + "px";
      el.style.width = f.w + "px";
      el.style.height = f.h + "px";
      const lines = el.querySelectorAll("line");
      const x1 = obj.x1 - f.x;
      const y1 = obj.y1 - f.y;
      const x2 = obj.x2 - f.x;
      const y2 = obj.y2 - f.y;
      lines.forEach((line, idx) => {
        line.setAttribute("x1", x1);
        line.setAttribute("y1", y1);
        line.setAttribute("x2", x2);
        line.setAttribute("y2", y2);
        line.setAttribute("stroke-width", String(idx === 0 ? (obj.strokeWidth || 2) + 10 : (obj.strokeWidth || 2)));
        if (idx === 1) line.setAttribute("stroke", obj.stroke || "#241f1b");
      });
      const h1 = el.querySelector('[data-handle="p1"]');
      const h2 = el.querySelector('[data-handle="p2"]');
      if (h1) { h1.style.left = x1 + "px"; h1.style.top = y1 + "px"; }
      if (h2) { h2.style.left = x2 + "px"; h2.style.top = y2 + "px"; }
    } else {
      el.style.left = obj.x + "px";
      el.style.top = obj.y + "px";
      el.style.width = obj.w + "px";
      el.style.height = obj.h + "px";
    }
    if (visual) visual.style.opacity = String(obj.opacity == null ? 1 : obj.opacity);
    if (obj.type === "text" && visual && visual.dataset.editing !== "1") {
      visual.style.fontFamily = FONT_FAMILY;
      visual.style.fontWeight = obj.bold ? "700" : "400";
      visual.style.fontSize = obj.fontSize + "px";
      visual.style.lineHeight = String(LINE_HEIGHT);
      visual.style.color = obj.color || "#241f1b";
      visual.style.textAlign = obj.align || "left";
      if (visual.textContent !== (obj.text || "")) visual.textContent = obj.text || "";
    }
    if (obj.type === "rect") {
      const rect = el.querySelector("rect");
      if (rect) {
        rect.setAttribute("fill", obj.fill || "none");
        rect.setAttribute("stroke", obj.stroke && obj.strokeWidth ? obj.stroke : "none");
        rect.setAttribute("stroke-width", String(obj.strokeWidth || 0));
        rect.setAttribute("rx", String(obj.radius || 0));
      }
    }
    if (obj.type === "ellipse") {
      const ell = el.querySelector("ellipse");
      if (ell) {
        ell.setAttribute("fill", obj.fill || "none");
        ell.setAttribute("stroke", obj.stroke && obj.strokeWidth ? obj.stroke : "none");
        ell.setAttribute("stroke-width", String(obj.strokeWidth || 0));
      }
    }
  }

  function refreshSelection() {
    const ids = state.selection?.kind === "object" ? state.selection.ids : [];
    const single = ids.length === 1;
    document.querySelectorAll("#objects [data-obj]").forEach((el) => {
      const on = ids.includes(el.dataset.obj);
      el.classList.toggle("selected", on);
      const handles = el.querySelector(".handles");
      if (handles) handles.hidden = !(on && single) || state.editingId === el.dataset.obj;
    });
    const runId = state.selection?.kind === "native" ? state.selection.runId : null;
    document.querySelectorAll("#natives [data-run]").forEach((el) => {
      el.classList.toggle("selected", el.dataset.run === runId);
    });
  }

  function selectObjects(ids) {
    state.selection = ids.length ? { kind: "object", ids: ids.slice() } : null;
    refreshSelection();
    renderProps();
  }

  function selectNative(runId) {
    state.selection = { kind: "native", runId };
    refreshSelection();
    renderProps();
  }

  function clearSelection() {
    state.selection = null;
    refreshSelection();
  }

  function renderThumbs() {
    const host = $("#thumbs");
    host.innerHTML = "";
    state.pages.forEach((page, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "thumb" + (index === state.pageIndex ? " selected" : "");
      btn.dataset.id = page.id;
      btn.draggable = true;
      const frame = document.createElement("div");
      frame.className = "thumb-frame";
      const num = document.createElement("span");
      num.className = "thumb-num";
      num.textContent = String(index + 1);
      btn.append(frame, num);
      btn.addEventListener("click", () => {
        if (index !== state.pageIndex) showPage(index);
      });
      btn.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/plain", String(index));
        e.dataTransfer.effectAllowed = "move";
      });
      btn.addEventListener("dragover", (e) => {
        e.preventDefault();
        btn.classList.add("drag-over");
      });
      btn.addEventListener("dragleave", () => btn.classList.remove("drag-over"));
      btn.addEventListener("drop", (e) => {
        e.preventDefault();
        btn.classList.remove("drag-over");
        const from = Number(e.dataTransfer.getData("text/plain"));
        if (!Number.isNaN(from)) movePage(from, index);
      });
      host.appendChild(btn);
      paintThumb(page);
    });
  }

  function scheduleThumb(page) {
    const target = page || currentPage();
    if (!target) return;
    clearTimeout(scheduleThumb._t);
    scheduleThumb._page = target;
    scheduleThumb._t = setTimeout(() => paintThumb(scheduleThumb._page), 40);
  }

  function paintThumb(page) {
    if (!page) return;
    const btn = document.querySelector(`.thumb[data-id="${page.id}"]`);
    if (!btn) return;
    const frame = btn.querySelector(".thumb-frame");
    const tw = frame.clientWidth || 152;
    const th = Math.max(28, Math.round(page.height * (tw / page.width)));
    frame.style.height = th + "px";
    const canvas = document.createElement("canvas");
    const dpr = 2;
    canvas.width = Math.max(1, Math.round(tw * dpr));
    canvas.height = Math.max(1, Math.round(th * dpr));
    const ctx = canvas.getContext("2d");
    const s = canvas.width / page.width;
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.fillStyle = page.bg.type === "blank" ? (page.bg.color || "#fff") : "#ffffff";
    ctx.fillRect(0, 0, page.width, page.height);
    if (page.bg.type === "pdf") {
      const rec = bitmapCache.get(page.bg.pageNumber);
      if (rec && rec.img) ctx.drawImage(rec.img, 0, 0, page.width, page.height);
    }
    for (const cover of page.covers) {
      ctx.fillStyle = cover.color || "#fff";
      ctx.fillRect(cover.x, cover.y, cover.w, cover.h);
    }
    for (const obj of page.objects) drawThumbObject(ctx, obj);
    frame.querySelectorAll("canvas, img").forEach((n) => n.remove());
    frame.prepend(canvas);
    if ((page.objects.length || page.covers.length) && !frame.querySelector(".thumb-badge")) {
      const badge = document.createElement("span");
      badge.className = "thumb-badge";
      badge.textContent = "編集";
      frame.appendChild(badge);
    }
    if (!page.objects.length && !page.covers.length) {
      frame.querySelector(".thumb-badge")?.remove();
    }
  }

  function drawThumbObject(ctx, obj) {
    ctx.save();
    ctx.globalAlpha = obj.opacity == null ? 1 : obj.opacity;
    if (obj.type === "rect" || obj.type === "ellipse") {
      ctx.beginPath();
      if (obj.type === "ellipse") {
        ctx.ellipse(obj.x + obj.w / 2, obj.y + obj.h / 2, Math.max(0.5, obj.w / 2), Math.max(0.5, obj.h / 2), 0, 0, Math.PI * 2);
      } else if (obj.radius && ctx.roundRect) {
        ctx.roundRect(obj.x, obj.y, obj.w, obj.h, obj.radius);
      } else {
        ctx.rect(obj.x, obj.y, obj.w, obj.h);
      }
      if (obj.fill) { ctx.fillStyle = obj.fill; ctx.fill(); }
      if (obj.stroke && obj.strokeWidth) {
        ctx.strokeStyle = obj.stroke;
        ctx.lineWidth = obj.strokeWidth;
        ctx.stroke();
      }
    } else if (obj.type === "line") {
      ctx.beginPath();
      ctx.moveTo(obj.x1, obj.y1);
      ctx.lineTo(obj.x2, obj.y2);
      ctx.strokeStyle = obj.stroke || "#241f1b";
      ctx.lineWidth = obj.strokeWidth || 2;
      ctx.lineCap = "round";
      ctx.stroke();
    } else if (obj.type === "image") {
      const img = imageCache.get(obj.src);
      if (img && img.complete && img.naturalWidth) ctx.drawImage(img, obj.x, obj.y, obj.w, obj.h);
      else {
        ctx.fillStyle = "#efe8dc";
        ctx.fillRect(obj.x, obj.y, obj.w, obj.h);
      }
    } else if (obj.type === "text") {
      ctx.beginPath();
      ctx.rect(obj.x, obj.y, obj.w, obj.h);
      ctx.clip();
      ctx.fillStyle = obj.color || "#241f1b";
      ctx.font = `${obj.bold ? 700 : 400} ${obj.fontSize}px sans-serif`;
      ctx.textBaseline = "top";
      String(obj.text || "").split("\n").forEach((line, i) => {
        ctx.fillText(line, obj.x + TEXT_PAD_X, obj.y + TEXT_PAD_Y + i * obj.fontSize * LINE_HEIGHT);
      });
    }
    ctx.restore();
  }

  function renderProps() {
    const host = $("#props");
    const page = currentPage();
    if (!page) {
      host.innerHTML = `<h2>プロパティ</h2><p class="note">PDFを開くか、白紙のスライドを作ると、ここで色や文字や位置を変えられます。</p>`;
      return;
    }
    if (state.selection?.kind === "native") {
      const run = page.textRuns.find((r) => r.id === state.selection.runId);
      if (!run) { host.innerHTML = ""; return; }
      host.innerHTML = `
        <h2>ページ上の文字</h2>
        <div class="field"><label>内容</label><textarea readonly>${esc(run.text)}</textarea></div>
        <div class="field"><label>検出したサイズ</label><input type="text" readonly value="${esc(Math.round(run.fontSize * 10) / 10)} pt"></div>
        <p class="note">ドラッグや矢印キーでは、字形を保ったまま移動します。ダブルクリックか「編集する」で書き換えると、書体が置き換わります。まだ動かしていない文字は、書き出し時も元のPDFの文字のままです。</p>
        <button type="button" class="primary" data-action="edit-native">編集する</button>
        <button type="button" class="text-btn danger" data-action="delete-native">この文字を消す</button>`;
      return;
    }
    const objs = selectedObjects();
    if (objs.length > 1) {
      host.innerHTML = `
        <h2>${objs.length}個を選択中</h2>
        ${alignButtons()}
        <div class="row-actions">
          <button type="button" class="text-btn" data-action="duplicate">複製</button>
          <button type="button" class="text-btn danger" data-action="delete-selection">削除</button>
        </div>
        <div class="row-actions">
          <button type="button" class="text-btn" data-action="backward">背面へ</button>
          <button type="button" class="text-btn" data-action="forward">前面へ</button>
        </div>`;
      return;
    }
    if (objs.length === 1) {
      host.innerHTML = objectProps(objs[0]);
      return;
    }
    const bg = page.bg.type === "blank"
      ? `<div class="field"><label>背景色</label><input class="swatch" type="color" data-field="bgColor" value="${esc(page.bg.color || "#fffdf8")}"></div>`
      : "";
    host.innerHTML = `
      <h2>ページ ${state.pageIndex + 1}</h2>
      <p class="note">${Math.round(page.width)} × ${Math.round(page.height)} pt　拾える文字 ${page.textRuns.length} 行</p>
      ${bg}
      <button type="button" class="text-btn" data-action="lift-all">このページの文字を編集用テキストに置き換える</button>
      <button type="button" class="text-btn" data-action="duplicate-page">ページを複製</button>
      <button type="button" class="text-btn danger" data-action="delete-page">ページを削除</button>
      <p class="note">文字の上にポインタを置くと、動かせる行がわかります。移動しても字形は変わりません。スキャンPDFのように文字情報がないページは、上から書き足すだけになります。</p>`;
  }

  function alignButtons() {
    return `<div class="field"><span class="field-label">ページに揃える</span>
      <div class="seg">
        <button type="button" data-action="align" data-align="left">左</button>
        <button type="button" data-action="align" data-align="center">中央</button>
        <button type="button" data-action="align" data-align="right">右</button>
      </div>
      <div class="seg" style="margin-top:6px">
        <button type="button" data-action="align" data-align="top">上</button>
        <button type="button" data-action="align" data-align="middle">中</button>
        <button type="button" data-action="align" data-align="bottom">下</button>
      </div>
    </div>`;
  }

  function objectProps(obj) {
    const num = (field, label, value) => `<div class="field"><label>${label}</label><input type="number" data-field="${field}" value="${esc(Math.round(value * 10) / 10)}"></div>`;
    let body = "";
    if (obj.type === "line") {
      body += `<div class="grid-2">${num("x1", "始点 X", obj.x1)}${num("y1", "始点 Y", obj.y1)}${num("x2", "終点 X", obj.x2)}${num("y2", "終点 Y", obj.y2)}</div>`;
    } else {
      body += `<div class="grid-2">${num("x", "X", obj.x)}${num("y", "Y", obj.y)}${num("w", "幅", obj.w)}${num("h", "高さ", obj.h)}</div>`;
    }
    if (obj.type === "text") {
      body += `<div class="field"><label>内容</label><textarea data-field="text">${esc(obj.text || "")}</textarea></div>`;
      body += `<div class="grid-2">
        <div class="field"><label>サイズ</label><input type="number" min="6" max="320" data-field="fontSize" value="${esc(obj.fontSize)}"></div>
        <div class="field"><label>文字色</label><input class="swatch" type="color" data-field="color" value="${esc(obj.color || "#241f1b")}"></div>
      </div>`;
      body += `<div class="field"><span class="field-label">スタイル</span><div class="inline">
        <button type="button" class="text-btn ${obj.bold ? "on" : ""}" data-action="bold" style="width:auto;${obj.bold ? "background:#241f1b;color:#fff" : ""}">太字</button>
        <div class="seg" style="flex:1">
          <button type="button" data-action="text-align" data-align="left" class="${obj.align === "left" ? "on" : ""}">左</button>
          <button type="button" data-action="text-align" data-align="center" class="${obj.align === "center" ? "on" : ""}">中</button>
          <button type="button" data-action="text-align" data-align="right" class="${obj.align === "right" ? "on" : ""}">右</button>
        </div>
      </div></div>`;
      if (obj.coverIds && obj.coverIds.length) {
        body += `<div class="field"><label>動かした跡の下地</label><input class="swatch" type="color" data-field="coverColor" value="${esc(obj.coverColor || "#ffffff")}"></div>`;
        body += `<button type="button" class="text-btn" data-action="restore-native">元の文字に戻す</button>`;
      }
    }
    if (obj.type === "image" && obj.native) {
      body += `<p class="note">元の字形のまま動かしています。書き換えると書体が置き換わります。</p>`;
      if (obj.coverIds && obj.coverIds.length) {
        body += `<div class="field"><label>動かした跡の下地</label><input class="swatch" type="color" data-field="coverColor" value="${esc(obj.coverColor || "#ffffff")}"></div>`;
      }
      body += `<button type="button" class="text-btn" data-action="rewrite-native">書き換える</button>`;
      body += `<button type="button" class="text-btn" data-action="restore-native">元の位置に戻す</button>`;
    }
    if (obj.type === "rect" || obj.type === "ellipse") {
      body += colorRow("塗り", "fill", obj.fill);
      body += colorRow("線", "stroke", obj.stroke);
      body += rangeRow("線の太さ", "strokeWidth", obj.strokeWidth || 0, 0, 24, 1);
      if (obj.type === "rect") body += rangeRow("角丸", "radius", obj.radius || 0, 0, 80, 1);
    }
    if (obj.type === "line") {
      body += colorRow("線", "stroke", obj.stroke);
      body += rangeRow("太さ", "strokeWidth", obj.strokeWidth || 1, 1, 24, 1);
    }
    body += rangeRow("不透明度", "opacity", Math.round((obj.opacity == null ? 1 : obj.opacity) * 100), 0, 100, 1, "%");
    body += alignButtons();
    body += `<div class="row-actions">
      <button type="button" class="text-btn" data-action="duplicate">複製</button>
      <button type="button" class="text-btn danger" data-action="delete-selection">削除</button>
    </div>
    <div class="row-actions">
      <button type="button" class="text-btn" data-action="backward">背面へ</button>
      <button type="button" class="text-btn" data-action="forward">前面へ</button>
    </div>`;
    const titles = {
      text: "テキスト",
      rect: "四角",
      ellipse: "楕円",
      line: "線",
      image: obj.native ? "元の文字" : "画像",
    };
    return `<h2>${titles[obj.type] || "オブジェクト"}</h2>${body}`;
  }

function colorRow(label, field, value) {
  const clearLabel = field === "stroke" ? "線なし" : "塗りなし";
  return `<div class="field"><label>${label}</label><div class="inline">
      <input class="swatch" type="color" data-field="${field}" value="${esc(value || "#ffffff")}">
      <button type="button" class="text-btn" style="width:auto" data-action="clear-paint" data-paint="${field}">${clearLabel}</button>
    </div></div>`;
}

  function rangeRow(label, field, value, min, max, step, suffix) {
    return `<div class="field"><label>${label}</label><div class="range-row">
      <input type="range" min="${min}" max="${max}" step="${step}" data-field="${field}" value="${esc(value)}">
      <span>${esc(value)}${suffix || ""}</span>
    </div></div>`;
  }

  function applyField(field, raw) {
    const page = currentPage();
    if (!page) return;
    if (field === "bgColor" && page.bg.type === "blank") {
      page.bg.color = raw;
      syncBackground();
      scheduleThumb(page);
      return;
    }
    const obj = selectedObjects().length === 1 ? selectedObjects()[0] : null;
    if (!obj) return;
    const num = Number(raw);
    if (["x", "y", "w", "h", "x1", "y1", "x2", "y2"].includes(field)) {
      obj[field] = num;
      if (field === "w") obj.w = Math.max(8, num);
      if (field === "h") obj.h = Math.max(8, num);
    } else if (field === "fontSize") {
      obj.fontSize = clamp(num || 12, 6, 320);
    } else if (field === "text") {
      obj.text = raw;
    } else if (field === "opacity") {
      obj.opacity = clamp(num, 0, 100) / 100;
    } else if (field === "strokeWidth" || field === "radius") {
      obj[field] = Math.max(0, num);
    } else if (field === "coverColor") {
      obj.coverColor = raw;
      for (const id of obj.coverIds || []) {
        const cover = page.covers.find((c) => c.id === id);
        if (cover) cover.color = raw;
      }
      renderCovers();
    } else if (field === "fill" || field === "stroke" || field === "color") {
      obj[field] = raw;
    }
    placeObject(obj);
    scheduleThumb(page);
    const range = document.querySelector(`#props input[type="range"][data-field="${field}"]`);
    if (range && range.nextElementSibling) {
      const suffix = field === "opacity" ? "%" : "";
      range.nextElementSibling.textContent = `${raw}${suffix}`;
    }
  }

  function addCoversForRun(page, run) {
    const pad = Math.min(2.2, Math.max(0.9, run.fontSize * 0.1));
    const ids = [];
    const pieces = run.items && run.items.length ? run.items : [run];
    for (const item of pieces) {
      const cover = {
        id: uid(),
        x: item.x - pad,
        y: item.y - pad,
        w: item.w + pad * 2,
        h: item.h + pad * 2,
        color: run.bg || "#ffffff",
      };
      page.covers.push(cover);
      ids.push(cover.id);
    }
    return ids;
  }

  function nativeSnapshot(run) {
    return {
      text: run.text,
      fontSize: run.fontSize,
      color: run.color,
      bg: run.bg,
      x: run.x, y: run.y, w: run.w, h: run.h,
      items: run.items,
    };
  }

  function textFromNative(native, coverIds, coverColor) {
    const fontSize = clamp(Math.round(native.fontSize * 10) / 10, 6, 320);
    const measured = measureWidth(native.text, fontSize, false);
    const halfLeading = fontSize * (LINE_HEIGHT - 1) / 2;
    return {
      id: uid(),
      type: "text",
      x: native.x - TEXT_PAD_X,
      y: native.y - TEXT_PAD_Y - halfLeading,
      w: Math.max(24, native.w + TEXT_PAD_X * 2, measured + TEXT_PAD_X * 2 + 2),
      h: Math.max(native.h + TEXT_PAD_Y * 2, fontSize * LINE_HEIGHT + TEXT_PAD_Y * 2 + 1),
      text: native.text,
      fontSize,
      color: native.color || "#1c1915",
      bold: false,
      align: "left",
      opacity: 1,
      coverIds,
      coverColor: coverColor || native.bg || "#ffffff",
      native,
    };
  }

  function colorDist(r, g, b, bg) {
    const dr = r - bg.r;
    const dg = g - bg.g;
    const db = b - bg.b;
    return Math.sqrt(dr * dr + dg * dg + db * db);
  }

  function spriteFromRun(page, run) {
    const rec = bitmapCache.get(page.bg.pageNumber);
    if (!rec || !rec.canvas) return null;
    const scale = rec.scale;
    const pad = Math.max(0.5, Math.min(2, run.fontSize * 0.06));
    const x0 = Math.max(0, run.x - pad);
    const y0 = Math.max(0, run.y - pad);
    const x1 = Math.min(page.width, run.x + run.w + pad);
    const y1 = Math.min(page.height, run.y + run.h + pad);
    if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null;
    const sx = Math.max(0, Math.floor(x0 * scale));
    const sy = Math.max(0, Math.floor(y0 * scale));
    const sw = Math.max(1, Math.min(rec.canvas.width - sx, Math.ceil((x1 - x0) * scale)));
    const sh = Math.max(1, Math.min(rec.canvas.height - sy, Math.ceil((y1 - y0) * scale)));
    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(rec.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    const image = ctx.getImageData(0, 0, sw, sh);
    const data = image.data;
    const bg = hexRgb(run.bg || "#ffffff");
    const fg = hexRgb(run.color || "#1c1915");
    const bgLuma = 0.2126 * bg.r + 0.7152 * bg.g + 0.0722 * bg.b;
    const fgLuma = 0.2126 * fg.r + 0.7152 * fg.g + 0.0722 * fg.b;
    const lightOnDark = fgLuma > bgLuma + 40;
    const probes = [
      0,
      Math.max(0, sw - 1) * 4,
      Math.max(0, sh - 1) * sw * 4,
      (Math.max(0, sh - 1) * sw + Math.max(0, sw - 1)) * 4,
    ];
    let varied = false;
    for (const i of probes) {
      if (i + 2 >= data.length) continue;
      if (colorDist(data[i], data[i + 1], data[i + 2], bg) > 42) {
        varied = true;
        break;
      }
    }
    if (!varied && !lightOnDark) {
      for (let i = 0; i < data.length; i += 4) {
        const d = colorDist(data[i], data[i + 1], data[i + 2], bg);
        if (d <= 16) data[i + 3] = 0;
        else if (d < 52) data[i + 3] = Math.round(((d - 16) / 36) * 255);
        else data[i + 3] = 255;
      }
      ctx.putImageData(image, 0, 0);
    }
    return {
      x: sx / scale,
      y: sy / scale,
      w: sw / scale,
      h: sh / scale,
      src: canvas.toDataURL("image/png"),
    };
  }

  function liftRun(page, runId) {
    const index = page.textRuns.findIndex((r) => r.id === runId);
    if (index < 0) return null;
    const run = page.textRuns[index];
    page.textRuns.splice(index, 1);
    const coverIds = addCoversForRun(page, run);
    const obj = textFromNative(nativeSnapshot(run), coverIds, run.bg || "#ffffff");
    page.objects.push(obj);
    if (!state.hintedLift) {
      state.hintedLift = true;
      toast("書き換えのため、書体は Noto Sans JP に置き換わります。");
    }
    return obj;
  }

  function detachRun(page, runId) {
    const index = page.textRuns.findIndex((r) => r.id === runId);
    if (index < 0) return null;
    const run = page.textRuns[index];
    const sprite = spriteFromRun(page, run);
    if (!sprite) return liftRun(page, runId);
    page.textRuns.splice(index, 1);
    const obj = {
      id: uid(),
      type: "image",
      x: sprite.x,
      y: sprite.y,
      w: sprite.w,
      h: sprite.h,
      src: sprite.src,
      opacity: 1,
      coverIds: addCoversForRun(page, run),
      coverColor: run.bg || "#ffffff",
      native: nativeSnapshot(run),
    };
    page.objects.push(obj);
    cacheImage(obj.src);
    return obj;
  }

  function beginEdit(id) {
    const obj = getObject(id);
    const el = document.querySelector(`[data-obj="${CSS.escape(id)}"] .obj-text`);
    if (!obj || !el) return;
    el.dataset.prev = obj.text || "";
    el.dataset.hist = obj.fresh ? "0" : "1";
    if (!obj.fresh) pushHistory();
    el.contentEditable = "true";
    el.dataset.editing = "1";
    state.editingId = id;
    refreshSelection();
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = getSelection();
    sel.removeAllRanges();
    if (obj.text) sel.addRange(range);
  }

  function commitActiveEdit() {
    const el = document.querySelector(".obj-text[data-editing='1']");
    if (el) commitEdit(el);
  }

  function commitEdit(el) {
    const id = el.closest("[data-obj]")?.dataset.obj;
    const obj = id && getObject(id);
    state.editingId = null;
    el.contentEditable = "false";
    el.dataset.editing = "0";
    if (!obj) return;
    let text = el.innerText.replace(/\u00a0/g, " ");
    if (text.endsWith("\n")) text = text.slice(0, -1);
    const prev = el.dataset.prev ?? "";
    obj.text = text;
    const page = currentPage();
    if (obj.fresh && !text.trim()) {
      page.objects = page.objects.filter((o) => o.id !== id);
      if (state.selection?.kind === "object") {
        state.selection.ids = state.selection.ids.filter((x) => x !== id);
        if (!state.selection.ids.length) state.selection = null;
      }
      setTimeout(() => {
        renderObjects();
        renderProps();
        scheduleThumb();
      }, 0);
      return;
    }
    obj.fresh = false;
    if (el.dataset.hist === "1" && text === prev) {
      history.past.pop();
      updateHistoryUi();
    }
    setTimeout(() => {
      refreshSelection();
      renderProps();
      scheduleThumb();
    }, 0);
  }

  function deleteSelection() {
    const page = currentPage();
    if (!page || state.selection?.kind !== "object") return;
    pushHistory();
    const ids = new Set(state.selection.ids);
    page.objects = page.objects.filter((o) => !ids.has(o.id));
    state.selection = null;
    renderObjects();
    renderProps();
    scheduleThumb();
  }

  function duplicateSelection() {
    const page = currentPage();
    const objs = selectedObjects();
    if (!page || !objs.length) return;
    pushHistory();
    const clones = objs.map((o) => {
      const copy = JSON.parse(JSON.stringify(o));
      copy.id = uid();
      delete copy.coverIds;
      delete copy.native;
      delete copy.fresh;
      moveObjectBy(copy, 16, 16);
      return copy;
    });
    page.objects.push(...clones);
    selectObjects(clones.map((c) => c.id));
    renderObjects();
    scheduleThumb();
  }

  function clipboardCopy() {
    const objs = selectedObjects();
    if (!objs.length) return;
    state.clipboard = objs.map((o) => JSON.parse(JSON.stringify(o)));
    state.pasteCount = 0;
  }

  function clipboardPaste() {
    const page = currentPage();
    if (!page || !state.clipboard || !state.clipboard.length) return;
    pushHistory();
    state.pasteCount = (state.pasteCount || 0) + 1;
    const shift = 16 * state.pasteCount;
    const clones = state.clipboard.map((o) => {
      const copy = JSON.parse(JSON.stringify(o));
      copy.id = uid();
      delete copy.coverIds;
      delete copy.native;
      delete copy.fresh;
      moveObjectBy(copy, shift, shift);
      return copy;
    });
    page.objects.push(...clones);
    selectObjects(clones.map((c) => c.id));
    renderObjects();
    scheduleThumb();
  }

  function reorder(action) {
    const page = currentPage();
    if (!page || state.selection?.kind !== "object") return;
    const ids = new Set(state.selection.ids);
    pushHistory();
    if (action === "front") {
      const keep = page.objects.filter((o) => !ids.has(o.id));
      const picked = page.objects.filter((o) => ids.has(o.id));
      page.objects = keep.concat(picked);
    } else if (action === "back") {
      const keep = page.objects.filter((o) => !ids.has(o.id));
      const picked = page.objects.filter((o) => ids.has(o.id));
      page.objects = picked.concat(keep);
    } else if (action === "forward") {
      for (let i = page.objects.length - 2; i >= 0; i--) {
        if (ids.has(page.objects[i].id) && !ids.has(page.objects[i + 1].id)) {
          const [item] = page.objects.splice(i, 1);
          page.objects.splice(i + 1, 0, item);
        }
      }
    } else if (action === "backward") {
      for (let i = 1; i < page.objects.length; i++) {
        if (ids.has(page.objects[i].id) && !ids.has(page.objects[i - 1].id)) {
          const [item] = page.objects.splice(i, 1);
          page.objects.splice(i - 1, 0, item);
        }
      }
    }
    renderObjects();
    scheduleThumb();
  }

  function alignSelection(mode) {
    const page = currentPage();
    const objs = selectedObjects();
    if (!page || !objs.length) return;
    pushHistory();
    for (const obj of objs) {
      const b = boundsOf(obj);
      let dx = 0;
      let dy = 0;
      if (mode === "left") dx = -b.x;
      if (mode === "center") dx = page.width / 2 - (b.x + b.w / 2);
      if (mode === "right") dx = page.width - (b.x + b.w);
      if (mode === "top") dy = -b.y;
      if (mode === "middle") dy = page.height / 2 - (b.y + b.h / 2);
      if (mode === "bottom") dy = page.height - (b.y + b.h);
      moveObjectBy(obj, dx, dy);
      placeObject(obj);
    }
    renderProps();
    scheduleThumb();
  }

  function movePage(from, to) {
    if (from === to || from < 0 || to < 0 || from >= state.pages.length || to >= state.pages.length) return;
    pushHistory();
    const [page] = state.pages.splice(from, 1);
    state.pages.splice(to, 0, page);
    showPage(to);
  }

  function addPage() {
    const cur = currentPage();
    if (!cur) return;
    pushHistory();
    const page = blankPage(cur.width, cur.height);
    state.pages.splice(state.pageIndex + 1, 0, page);
    showPage(state.pageIndex + 1);
  }

  function duplicatePage() {
    const cur = currentPage();
    if (!cur) return;
    pushHistory();
    const copy = JSON.parse(JSON.stringify({
      width: cur.width,
      height: cur.height,
      bg: cur.bg,
      textRuns: cur.textRuns,
      covers: cur.covers,
      objects: cur.objects,
      colored: cur.colored,
    }));
    copy.id = uid();
    const map = new Map();
    for (const cover of copy.covers) {
      const id = uid();
      map.set(cover.id, id);
      cover.id = id;
    }
    for (const obj of copy.objects) {
      obj.id = uid();
      if (obj.coverIds) obj.coverIds = obj.coverIds.map((id) => map.get(id) || id);
    }
    for (const run of copy.textRuns) run.id = uid();
    state.pages.splice(state.pageIndex + 1, 0, copy);
    showPage(state.pageIndex + 1);
  }

  function deletePage() {
    if (state.pages.length <= 1) {
      toast("最後のページは消せません。");
      return;
    }
    pushHistory();
    state.pages.splice(state.pageIndex, 1);
    showPage(Math.min(state.pageIndex, state.pages.length - 1));
  }

  function liftAll() {
    const page = currentPage();
    if (!page) return;
    if (!page.textRuns.length) {
      toast("このページから拾える文字はありません。スキャン画像のPDFだと、文字情報が入っていません。");
      return;
    }
    if (!confirm("このページの文字を、すべて編集できるテキストに置き換えます。書体は Noto Sans JP になるため、字詰めは元のPDFと少し違うことがあります。")) return;
    pushHistory();
    const ids = page.textRuns.map((r) => r.id);
    for (const id of ids) liftRun(page, id);
    state.selection = null;
    renderCovers();
    renderNatives();
    renderObjects();
    renderProps();
    scheduleThumb();
  }

  function readImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxEdge = 2200;
        const sc = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * sc));
        const h = Math.max(1, Math.round(img.naturalHeight * sc));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        const mime = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
        canvas.toBlob((blob) => {
          if (!blob) return reject(new Error("image"));
          const reader = new FileReader();
          reader.onload = () => resolve({ dataUrl: reader.result, width: w, height: h });
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        }, mime, 0.92);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("image"));
      };
      img.src = url;
    });
  }

  async function addImageFile(file) {
    const page = currentPage();
    if (!page) {
      toast("先にPDFを開くか、新規スライドを作ってください。");
      return;
    }
    try {
      const img = await readImage(file);
      pushHistory();
      const maxW = page.width * 0.46;
      const scale = Math.min(1, maxW / img.width);
      const w = img.width * scale;
      const h = img.height * scale;
      const obj = {
        id: uid(),
        type: "image",
        x: (page.width - w) / 2,
        y: (page.height - h) / 2,
        w, h,
        src: img.dataUrl,
        opacity: 1,
      };
      cacheImage(obj.src);
      page.objects.push(obj);
      setTool("select");
      selectObjects([obj.id]);
      renderObjects();
      scheduleThumb();
    } catch (err) {
      console.error(err);
      toast("画像を読み込めませんでした。");
    }
  }

  function snapDelta(page, box, dx, dy, ignore) {
    const thresh = 6;
    const proposed = { x: box.x + dx, y: box.y + dy, w: box.w, h: box.h };
    const xs = [0, page.width / 2, page.width];
    const ys = [0, page.height / 2, page.height];
    for (const obj of page.objects) {
      if (ignore.has(obj.id)) continue;
      const b = boundsOf(obj);
      xs.push(b.x, b.x + b.w / 2, b.x + b.w);
      ys.push(b.y, b.y + b.h / 2, b.y + b.h);
    }
    let bestDx = null;
    let bestDy = null;
    let gx = null;
    let gy = null;
    const xEdges = [proposed.x, proposed.x + proposed.w / 2, proposed.x + proposed.w];
    const yEdges = [proposed.y, proposed.y + proposed.h / 2, proposed.y + proposed.h];
    for (const target of xs) {
      for (const edge of xEdges) {
        const d = target - edge;
        if (Math.abs(d) <= thresh && (bestDx === null || Math.abs(d) < Math.abs(bestDx))) {
          bestDx = d;
          gx = target;
        }
      }
    }
    for (const target of ys) {
      for (const edge of yEdges) {
        const d = target - edge;
        if (Math.abs(d) <= thresh && (bestDy === null || Math.abs(d) < Math.abs(bestDy))) {
          bestDy = d;
          gy = target;
        }
      }
    }
    return { dx: dx + (bestDx || 0), dy: dy + (bestDy || 0), gx, gy };
  }

  function showGuides(gx, gy) {
    const host = $("#guides");
    host.innerHTML = "";
    if (gx != null) {
      const v = document.createElement("div");
      v.className = "guide-v";
      v.style.left = gx + "px";
      host.appendChild(v);
    }
    if (gy != null) {
      const h = document.createElement("div");
      h.className = "guide-h";
      h.style.top = gy + "px";
      host.appendChild(h);
    }
  }

  function clearGuides() { $("#guides").innerHTML = ""; }

  function showDraft(x, y, w, h) {
    const draft = $("#draft");
    const left = w < 0 ? x + w : x;
    const top = h < 0 ? y + h : y;
    draft.hidden = false;
    draft.style.left = left + "px";
    draft.style.top = top + "px";
    draft.style.width = Math.abs(w) + "px";
    draft.style.height = Math.abs(h) + "px";
  }

  function hideDraft() { $("#draft").hidden = true; }

  function resizeBox(orig, handle, dx, dy) {
    let x = orig.x;
    let y = orig.y;
    let w = orig.w;
    let h = orig.h;
    if (handle.includes("e")) w = orig.w + dx;
    if (handle.includes("s")) h = orig.h + dy;
    if (handle.includes("w")) { x = orig.x + dx; w = orig.w - dx; }
    if (handle.includes("n")) { y = orig.y + dy; h = orig.h - dy; }
    const minW = orig.type === "text" ? 28 : 8;
    const minH = orig.type === "text" ? 18 : 8;
    if (w < minW) {
      if (handle.includes("w")) x -= minW - w;
      w = minW;
    }
    if (h < minH) {
      if (handle.includes("n")) y -= minH - h;
      h = minH;
    }
    if (orig.type === "image" && (handle.length === 2 || orig.native)) {
      const aspect = orig.w / orig.h || 1;
      let iw = w;
      let ih = h;
      if (handle === "e" || handle === "w") ih = iw / aspect;
      else if (handle === "n" || handle === "s") iw = ih * aspect;
      else if (iw / ih > aspect) iw = ih * aspect;
      else ih = iw / aspect;
      const right = orig.x + orig.w;
      const bottom = orig.y + orig.h;
      return {
        x: handle.includes("w") ? right - iw : orig.x,
        y: handle.includes("n") ? bottom - ih : orig.y,
        w: iw,
        h: ih,
      };
    }
    const next = { x, y, w, h };
    if (orig.type === "text" && handle.length === 2) {
      next.fontSize = clamp(Math.round(orig.fontSize * (h / orig.h) * 10) / 10, 6, 320);
    }
    return next;
  }

  function defaultText(page, x, y, w, h) {
    const fontSize = page.width >= 700 ? 28 : 16;
    return {
      id: uid(),
      type: "text",
      x, y,
      w: Math.max(80, w || Math.min(320, page.width - x - 12)),
      h: h || fontSize * LINE_HEIGHT + TEXT_PAD_Y * 2 + 8,
      text: "",
      fontSize,
      color: "#241f1b",
      bold: false,
      align: "left",
      opacity: 1,
      fresh: true,
    };
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    const page = currentPage();
    if (!page) return;
    if (page.bg.type === "pdf" && !page.colored) return;
    if (spaceDown) {
      session = {
        mode: "pan",
        x: e.clientX,
        y: e.clientY,
        sl: viewportEl().scrollLeft,
        st: viewportEl().scrollTop,
        pointerId: e.pointerId,
      };
      document.body.classList.add("panning");
      viewportEl().setPointerCapture(e.pointerId);
      return;
    }
    if (!e.target.closest("#page")) return;
    if (e.target.closest("[data-editing='1']")) return;
    const pt = eventToPage(e);

    if (state.tool !== "select") {
      e.preventDefault();
      session = { mode: "create", tool: state.tool, start: pt, curr: pt, pointerId: e.pointerId };
      viewportEl().setPointerCapture(e.pointerId);
      return;
    }

    const handle = e.target.closest("[data-handle]");
    if (handle && state.selection?.kind === "object" && state.selection.ids.length === 1) {
      e.preventDefault();
      const obj = getObject(state.selection.ids[0]);
      session = {
        mode: "resize",
        id: obj.id,
        handle: handle.dataset.handle,
        start: pt,
        orig: JSON.parse(JSON.stringify(obj)),
        pointerId: e.pointerId,
        hist: false,
      };
      viewportEl().setPointerCapture(e.pointerId);
      return;
    }

    const objEl = e.target.closest("[data-obj]");
    if (objEl) {
      e.preventDefault();
      const id = objEl.dataset.obj;
      const hit = getObject(id);
      if (hit?.type === "text" && !e.shiftKey && repeatedDown("obj:" + id)) {
        selectObjects([id]);
        openedEditAt = performance.now();
        beginEdit(id);
        return;
      }
      let ids;
      if (e.shiftKey && state.selection?.kind === "object") {
        ids = state.selection.ids.slice();
        const index = ids.indexOf(id);
        if (index >= 0) ids.splice(index, 1);
        else ids.push(id);
      } else if (state.selection?.kind === "object" && state.selection.ids.includes(id)) {
        ids = state.selection.ids.slice();
      } else {
        ids = [id];
      }
      selectObjects(ids);
      if (!ids.length) return;
      const objs = ids.map(getObject).filter(Boolean);
      session = {
        mode: "move",
        start: pt,
        ids: new Set(ids),
        origins: objs.map((o) => ({ id: o.id, x: o.x, y: o.y, x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2 })),
        box: unionBounds(objs),
        pointerId: e.pointerId,
        hist: false,
      };
      viewportEl().setPointerCapture(e.pointerId);
      return;
    }

    const runEl = e.target.closest("[data-run]");
    if (runEl) {
      e.preventDefault();
      const runId = runEl.dataset.run;
      if (repeatedDown("run:" + runId)) {
        pushHistory();
        const obj = liftRun(page, runId);
        if (!obj) return;
        selectObjects([obj.id]);
        renderCovers();
        renderNatives();
        renderObjects();
        openedEditAt = performance.now();
        beginEdit(obj.id);
        scheduleThumb();
        return;
      }
      selectNative(runId);
      session = {
        mode: "move-native",
        runId: runEl.dataset.run,
        start: pt,
        pointerId: e.pointerId,
        hist: false,
      };
      viewportEl().setPointerCapture(e.pointerId);
      return;
    }

    if (!e.shiftKey) clearSelection();
    else refreshSelection();
    session = { mode: "marquee", start: pt, curr: pt, additive: e.shiftKey, pointerId: e.pointerId };
    viewportEl().setPointerCapture(e.pointerId);
  }

  function onPointerMove(e) {
    if (!session || e.pointerId !== session.pointerId) return;
    const page = currentPage();
    if (!page) return;
    if (session.mode === "pan") {
      viewportEl().scrollLeft = session.sl - (e.clientX - session.x);
      viewportEl().scrollTop = session.st - (e.clientY - session.y);
      return;
    }
    const pt = eventToPage(e);
    if (session.mode === "move" || session.mode === "move-native") {
      const dx0 = pt.x - session.start.x;
      const dy0 = pt.y - session.start.y;
      if (session.mode === "move-native") {
        if (Math.hypot(dx0, dy0) < 3) return;
        pushHistory();
        const obj = detachRun(page, session.runId);
        if (!obj) return;
        session.mode = "move";
        session.hist = true;
        session.ids = new Set([obj.id]);
        session.origins = [{ id: obj.id, x: obj.x, y: obj.y }];
        session.box = boundsOf(obj);
        selectObjects([obj.id]);
        renderCovers();
        renderNatives();
        renderObjects();
      }
      if (!session.hist && Math.hypot(dx0, dy0) > 0.4) {
        pushHistory();
        session.hist = true;
      }
      const snapped = snapDelta(page, session.box, dx0, dy0, session.ids);
      for (const origin of session.origins) {
        const obj = getObject(origin.id);
        if (!obj) continue;
        if (obj.type === "line") {
          obj.x1 = origin.x1 + snapped.dx;
          obj.y1 = origin.y1 + snapped.dy;
          obj.x2 = origin.x2 + snapped.dx;
          obj.y2 = origin.y2 + snapped.dy;
        } else {
          obj.x = origin.x + snapped.dx;
          obj.y = origin.y + snapped.dy;
        }
        placeObject(obj);
      }
      showGuides(snapped.gx, snapped.gy);
      return;
    }
    if (session.mode === "resize") {
      const dx = pt.x - session.start.x;
      const dy = pt.y - session.start.y;
      if (!session.hist && (dx || dy)) {
        pushHistory();
        session.hist = true;
      }
      const obj = getObject(session.id);
      if (!obj) return;
      if (session.handle === "p1" || session.handle === "p2") {
        if (session.handle === "p1") {
          obj.x1 = session.orig.x1 + dx;
          obj.y1 = session.orig.y1 + dy;
        } else {
          obj.x2 = session.orig.x2 + dx;
          obj.y2 = session.orig.y2 + dy;
        }
      } else {
        Object.assign(obj, resizeBox(session.orig, session.handle, dx, dy));
      }
      placeObject(obj);
      return;
    }
    if (session.mode === "marquee" || session.mode === "create") {
      session.curr = pt;
      showDraft(session.start.x, session.start.y, pt.x - session.start.x, pt.y - session.start.y);
    }
  }

  function onPointerUp(e) {
    if (!session || (e.pointerId != null && e.pointerId !== session.pointerId)) return;
    const page = currentPage();
    const done = session;
    session = null;
    document.body.classList.remove("panning");
    clearGuides();
    hideDraft();
    if (!page) return;
    if (done.mode === "marquee") {
      const rect = normalizeRect(done.start, done.curr);
      if (rect.w > 3 || rect.h > 3) {
        const ids = page.objects.filter((o) => intersects(rect, boundsOf(o))).map((o) => o.id);
        if (done.additive && state.selection?.kind === "object") {
          selectObjects([...new Set(state.selection.ids.concat(ids))]);
        } else {
          selectObjects(ids);
        }
      }
      return;
    }
    if (done.mode === "create") {
      const rect = normalizeRect(done.start, done.curr);
      const tiny = rect.w < 4 && rect.h < 4;
      if (done.tool === "text") {
        pushHistory();
        const obj = tiny
          ? defaultText(page, done.start.x, done.start.y)
          : defaultText(page, rect.x, rect.y, Math.max(40, rect.w), Math.max(28, rect.h));
        if (obj.x + obj.w > page.width) obj.w = Math.max(40, page.width - obj.x - 8);
        page.objects.push(obj);
        setTool("select");
        selectObjects([obj.id]);
        renderObjects();
        beginEdit(obj.id);
        scheduleThumb();
        return;
      }
      if (tiny) return;
      pushHistory();
      let obj = null;
      if (done.tool === "rect" || done.tool === "ellipse") {
        obj = {
          id: uid(),
          type: done.tool,
          x: rect.x,
          y: rect.y,
          w: Math.max(8, rect.w),
          h: Math.max(8, rect.h),
          fill: done.tool === "rect" ? "#1f6f68" : "#d85a2a",
          stroke: done.tool === "rect" ? "#164e49" : "#8a3416",
          strokeWidth: 2,
          radius: done.tool === "rect" ? 8 : 0,
          opacity: 1,
        };
      } else if (done.tool === "line") {
        obj = {
          id: uid(),
          type: "line",
          x1: done.start.x,
          y1: done.start.y,
          x2: done.curr.x,
          y2: done.curr.y,
          stroke: "#241f1b",
          strokeWidth: 3,
          opacity: 1,
        };
      }
      if (!obj) return;
      page.objects.push(obj);
      setTool("select");
      selectObjects([obj.id]);
      renderObjects();
      scheduleThumb();
      return;
    }
    if (done.hist) {
      renderProps();
      scheduleThumb();
    }
  }

  function normalizeRect(a, b) {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return { x, y, w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  }

  function intersects(a, b) {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  }

  function onDoubleClick(e) {
    if (state.tool !== "select") return;
    if (performance.now() - openedEditAt < 500) return;
    const runEl = e.target.closest("[data-run]");
    if (runEl) {
      e.preventDefault();
      const page = currentPage();
      pushHistory();
      const obj = liftRun(page, runEl.dataset.run);
      if (!obj) return;
      selectObjects([obj.id]);
      renderCovers();
      renderNatives();
      renderObjects();
      beginEdit(obj.id);
      scheduleThumb();
      return;
    }
    const text = e.target.closest(".obj-text");
    if (text) {
      e.preventDefault();
      beginEdit(text.closest("[data-obj]").dataset.obj);
    }
  }

  function nudge(dx, dy, repeat) {
    const page = currentPage();
    if (!page) return;
    if (state.selection?.kind === "native") {
      if (!repeat) pushHistory();
      const obj = detachRun(page, state.selection.runId);
      if (!obj) return;
      moveObjectBy(obj, dx, dy);
      selectObjects([obj.id]);
      renderCovers();
      renderNatives();
      renderObjects();
      scheduleThumb();
      return;
    }
    const objs = selectedObjects();
    if (!objs.length) return;
    if (!repeat) pushHistory();
    for (const obj of objs) {
      moveObjectBy(obj, dx, dy);
      placeObject(obj);
    }
    renderProps();
    scheduleThumb();
  }

  function onKeyDown(e) {
    if ($("#modal") && !$("#modal").hidden && e.key === "Escape") {
      $("#modal").hidden = true;
      return;
    }
    if (e.code === "Space" && !isTyping(e.target)) {
      if (!e.repeat) {
        spaceDown = true;
        document.body.classList.add("space-pan");
      }
      e.preventDefault();
      return;
    }
    if (isTyping(e.target)) return;
    const meta = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (meta && key === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (meta && key === "y") { e.preventDefault(); redo(); return; }
    if (meta && key === "s") { e.preventDefault(); exportPdf(); return; }
    if (meta && key === "d") { e.preventDefault(); duplicateSelection(); return; }
    if (meta && key === "a") {
      e.preventDefault();
      const page = currentPage();
      if (page) selectObjects(page.objects.map((o) => o.id));
      return;
    }
    if (meta && key === "c") { clipboardCopy(); return; }
    if (meta && key === "v") { clipboardPaste(); return; }
    if (meta && (e.key === "]" || e.key === "[")) {
      e.preventDefault();
      reorder(e.key === "]" ? "forward" : "backward");
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      if (state.selection?.kind === "native") {
        const page = currentPage();
        const run = page?.textRuns.find((r) => r.id === state.selection.runId);
        if (!run) return;
        pushHistory();
        page.textRuns = page.textRuns.filter((r) => r.id !== run.id);
        addCoversForRun(page, run);
        state.selection = null;
        renderCovers();
        renderNatives();
        renderProps();
        scheduleThumb();
      } else {
        deleteSelection();
      }
      return;
    }
    if (e.key === "Escape") {
      clearSelection();
      renderProps();
      setTool("select");
      return;
    }
    const step = e.shiftKey ? 10 : 1;
    if (e.key === "ArrowLeft") { e.preventDefault(); nudge(-step, 0, e.repeat); return; }
    if (e.key === "ArrowRight") { e.preventDefault(); nudge(step, 0, e.repeat); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); nudge(0, -step, e.repeat); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); nudge(0, step, e.repeat); return; }
    if (e.key === "PageDown") { e.preventDefault(); showPage(state.pageIndex + 1); return; }
    if (e.key === "PageUp") { e.preventDefault(); showPage(state.pageIndex - 1); return; }
    if (!meta && !e.altKey) {
      const tools = { v: "select", t: "text", r: "rect", o: "ellipse", l: "line" };
      if (tools[key]) { setTool(tools[key]); return; }
      if (key === "i") { $("#imageFile").click(); }
    }
  }

  function onKeyUp(e) {
    if (e.code === "Space") {
      spaceDown = false;
      document.body.classList.remove("space-pan");
    }
  }

  function hexToColor(hex) {
    const c = hexRgb(hex || "#000000");
    return PDFLib.rgb(c.r / 255, c.g / 255, c.b / 255);
  }

  function visualPointToPdf(viewport, pageH, x, y) {
    if (viewport) {
      const [px, py] = viewport.convertToPdfPoint(x, y);
      return { x: px, y: py };
    }
    return { x, y: pageH - y };
  }

  function visualBoxToPdf(viewport, pageH, x, y, w, h) {
    const p1 = visualPointToPdf(viewport, pageH, x, y + h);
    const p2 = visualPointToPdf(viewport, pageH, x + w, y);
    const left = Math.min(p1.x, p2.x);
    const bottom = Math.min(p1.y, p2.y);
    return { x: left, y: bottom, width: Math.abs(p2.x - p1.x), height: Math.abs(p2.y - p1.y) };
  }

  function roundedRectPath(w, h, r) {
    const radius = Math.max(0, Math.min(r || 0, w / 2, h / 2));
    if (radius <= 0) return `M 0 0 H ${w} V ${h} H 0 Z`;
    return [
      `M ${radius} 0`,
      `H ${w - radius}`,
      `A ${radius} ${radius} 0 0 1 ${w} ${radius}`,
      `V ${h - radius}`,
      `A ${radius} ${radius} 0 0 1 ${w - radius} ${h}`,
      `H ${radius}`,
      `A ${radius} ${radius} 0 0 1 0 ${h - radius}`,
      `V ${radius}`,
      `A ${radius} ${radius} 0 0 1 ${radius} 0`,
      "Z",
    ].join(" ");
  }

  function wrapText(ctx, text, maxWidth) {
    const lines = [];
    for (const para of String(text).split("\n")) {
      if (para === "") { lines.push(""); continue; }
      const tokens = para.split(/(\s+)/).filter((token) => token.length);
      let line = "";
      const pushLong = (token) => {
        let chunk = "";
        for (const ch of token) {
          const trial = chunk + ch;
          if (ctx.measureText(trial).width > maxWidth && chunk) {
            lines.push(chunk);
            chunk = ch;
          } else chunk = trial;
        }
        return chunk;
      };
      for (const token of tokens) {
        if (/^\s+$/.test(token)) {
          if (!line) continue;
          if (ctx.measureText(line + " ").width <= maxWidth) line += " ";
          continue;
        }
        if (!line) {
          line = ctx.measureText(token).width <= maxWidth ? token : pushLong(token);
        } else if (ctx.measureText(line + token).width <= maxWidth) {
          line += token;
        } else {
          lines.push(line.replace(/\s+$/, ""));
          line = ctx.measureText(token).width <= maxWidth ? token : pushLong(token);
        }
      }
      lines.push(line.replace(/\s+$/, ""));
    }
    return lines;
  }

  function rasterizeText(obj) {
    const scale = 3;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(obj.w * scale));
    canvas.height = Math.max(1, Math.ceil(obj.h * scale));
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.fillStyle = obj.color || "#241f1b";
    ctx.font = fontCss(obj);
    ctx.textBaseline = "top";
    const maxW = Math.max(4, obj.w - TEXT_PAD_X * 2);
    const lines = wrapText(ctx, obj.text || "", maxW);
    const lh = obj.fontSize * LINE_HEIGHT;
    const extra = (lh - obj.fontSize) / 2;
    lines.forEach((line, i) => {
      const tw = ctx.measureText(line).width;
      let x = TEXT_PAD_X;
      if (obj.align === "center") x = (obj.w - tw) / 2;
      else if (obj.align === "right") x = obj.w - TEXT_PAD_X - tw;
      const y = TEXT_PAD_Y + i * lh + extra;
      if (y < obj.h) ctx.fillText(line, x, y);
    });
    return canvas;
  }

  function canvasToPngBytes(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(async (blob) => {
        if (!blob) return reject(new Error("png"));
        resolve(new Uint8Array(await blob.arrayBuffer()));
      }, "image/png");
    });
  }

  function dataUrlToBytes(dataUrl) {
    const b64 = dataUrl.split(",")[1] || "";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function addRasterBase(out, editorPage) {
    const page = out.addPage([editorPage.width, editorPage.height]);
    if (editorPage.bg.type === "blank") {
      page.drawRectangle({
        x: 0, y: 0, width: editorPage.width, height: editorPage.height,
        color: hexToColor(editorPage.bg.color || "#ffffff"),
        borderWidth: 0,
      });
      return page;
    }
    const rec = await ensureBitmap(editorPage);
    const bytes = await canvasToPngBytes(rec.canvas);
    const image = await out.embedPng(bytes);
    page.drawImage(image, {
      x: 0, y: 0, width: editorPage.width, height: editorPage.height,
    });
    return page;
  }

  async function drawAnnotations(out, page, editorPage, viewport) {
    const pageH = editorPage.height;
    for (const cover of editorPage.covers) {
      const box = visualBoxToPdf(viewport, pageH, cover.x, cover.y, cover.w, cover.h);
      page.drawRectangle({
        x: box.x, y: box.y, width: box.width, height: box.height,
        color: hexToColor(cover.color || "#ffffff"),
        borderWidth: 0,
      });
    }
    for (const obj of editorPage.objects) {
      const opacity = obj.opacity == null ? 1 : obj.opacity;
      if (obj.type === "text") {
        if (!obj.text) continue;
        const png = await canvasToPngBytes(rasterizeText(obj));
        const image = await out.embedPng(png);
        const box = visualBoxToPdf(viewport, pageH, obj.x, obj.y, obj.w, obj.h);
        page.drawImage(image, { ...box, opacity });
      } else if (obj.type === "image") {
        const bytes = dataUrlToBytes(obj.src);
        const image = obj.src.startsWith("data:image/png") ? await out.embedPng(bytes) : await out.embedJpg(bytes);
        const box = visualBoxToPdf(viewport, pageH, obj.x, obj.y, obj.w, obj.h);
        page.drawImage(image, { ...box, opacity });
      } else if (obj.type === "line") {
        const p1 = visualPointToPdf(viewport, pageH, obj.x1, obj.y1);
        const p2 = visualPointToPdf(viewport, pageH, obj.x2, obj.y2);
        page.drawLine({
          start: p1,
          end: p2,
          thickness: obj.strokeWidth || 1,
          color: hexToColor(obj.stroke || "#241f1b"),
          opacity,
          lineCap: PDFLib.LineCapStyle.Round,
        });
      } else if (obj.type === "ellipse") {
        if (!obj.fill && !(obj.stroke && obj.strokeWidth)) continue;
        const box = visualBoxToPdf(viewport, pageH, obj.x, obj.y, obj.w, obj.h);
        const opts = {
          x: box.x + box.width / 2,
          y: box.y + box.height / 2,
          xScale: box.width / 2,
          yScale: box.height / 2,
          borderWidth: obj.stroke && obj.strokeWidth ? obj.strokeWidth : 0,
          opacity,
          borderOpacity: opacity,
        };
        if (obj.fill) opts.color = hexToColor(obj.fill);
        if (obj.stroke && obj.strokeWidth) opts.borderColor = hexToColor(obj.stroke);
        page.drawEllipse(opts);
      } else if (obj.type === "rect") {
        if (!obj.fill && !(obj.stroke && obj.strokeWidth)) continue;
        const sw = obj.stroke && obj.strokeWidth ? obj.strokeWidth : 0;
        if ((obj.radius || 0) > 0) {
          const tl = visualPointToPdf(viewport, pageH, obj.x, obj.y);
          const opts = {
            x: tl.x,
            y: tl.y,
            borderWidth: sw,
            opacity,
            borderOpacity: opacity,
          };
          if (obj.fill) opts.color = hexToColor(obj.fill);
          if (sw) opts.borderColor = hexToColor(obj.stroke);
          page.drawSvgPath(roundedRectPath(obj.w, obj.h, obj.radius), opts);
        } else {
          const box = visualBoxToPdf(viewport, pageH, obj.x, obj.y, obj.w, obj.h);
          const opts = {
            x: box.x, y: box.y, width: box.width, height: box.height,
            borderWidth: sw, opacity, borderOpacity: opacity,
          };
          if (obj.fill) opts.color = hexToColor(obj.fill);
          if (sw) opts.borderColor = hexToColor(obj.stroke);
          page.drawRectangle(opts);
        }
      }
    }
  }

  function safeName(name) {
    const cleaned = String(name || "folio").replace(/[\\/:*?"<>|]+/g, "").trim() || "folio";
    return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : cleaned + ".pdf";
  }

  function downloadBlob(blob, filename) {
    const a = document.createElement("a");
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  async function exportPdf() {
    if (!state.pages.length) return;
    commitActiveEdit();
    $("#btnExport").disabled = true;
    renderStatus("書き出しています…");
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      const out = await PDFLib.PDFDocument.create();
      out.setTitle(state.docName || "Folio");
      out.setCreator("Folio");
      out.setProducer("Folio");
      let src = null;
      if (state.pdfBytes) src = await PDFLib.PDFDocument.load(state.pdfBytes.slice(0));
      for (const editorPage of state.pages) {
        const clean = editorPage.covers.length === 0 && editorPage.objects.length === 0;
        const rotation = ((editorPage.bg.rotation || 0) % 360 + 360) % 360;
        if (clean && editorPage.bg.type === "pdf" && src) {
          const [copied] = await out.copyPages(src, [editorPage.bg.pageNumber - 1]);
          out.addPage(copied);
          continue;
        }
        let page;
        let viewport = null;
        if (editorPage.bg.type === "blank") {
          page = out.addPage([editorPage.width, editorPage.height]);
          page.drawRectangle({
            x: 0, y: 0, width: editorPage.width, height: editorPage.height,
            color: hexToColor(editorPage.bg.color || "#ffffff"),
            borderWidth: 0,
          });
        } else if (rotation !== 0 || !src) {
          page = await addRasterBase(out, editorPage);
        } else {
          const [copied] = await out.copyPages(src, [editorPage.bg.pageNumber - 1]);
          page = out.addPage(copied);
          if (state.pdfJs) {
            const srcPage = await state.pdfJs.getPage(editorPage.bg.pageNumber);
            viewport = srcPage.getViewport({ scale: 1 });
          }
        }
        await drawAnnotations(out, page, editorPage, viewport);
      }
      const bytes = await out.save();
      downloadBlob(new Blob([bytes], { type: "application/pdf" }), safeName(state.docName));
      toast("PDFを書き出しました。");
    } catch (err) {
      console.error(err);
      toast("書き出しに失敗しました。");
    } finally {
      $("#btnExport").disabled = state.pages.length === 0;
      renderStatus();
    }
  }

  function dropNoopHistory() {
    if (!propsPushed) return;
    const last = history.past[history.past.length - 1];
    if (last && last === snapshot()) history.past.pop();
    propsPushed = false;
    updateHistoryUi();
  }

  function bindProps() {
    const props = $("#props");
    props.addEventListener("pointerdown", (e) => {
      if (e.target.closest("[data-field]") && !propsPushed) {
        pushHistory();
        propsPushed = true;
      }
    });
    props.addEventListener("focusin", (e) => {
      if (e.target.matches("textarea, input[type='number'], input[type='text']") && !propsPushed) {
        pushHistory();
        propsPushed = true;
      }
    });
    props.addEventListener("focusout", () => dropNoopHistory());
    props.addEventListener("input", (e) => {
      const field = e.target.dataset.field;
      if (!field) return;
      applyField(field, e.target.value);
    });
    props.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === "delete-selection") deleteSelection();
      else if (action === "duplicate") duplicateSelection();
      else if (action === "forward" || action === "backward") reorder(action);
      else if (action === "align") alignSelection(btn.dataset.align);
      else if (action === "lift-all") liftAll();
      else if (action === "duplicate-page") duplicatePage();
      else if (action === "delete-page") deletePage();
      else if (action === "delete-native") {
        const page = currentPage();
        const run = page?.textRuns.find((r) => r.id === state.selection?.runId);
        if (!run) return;
        pushHistory();
        page.textRuns = page.textRuns.filter((r) => r.id !== run.id);
        addCoversForRun(page, run);
        state.selection = null;
        renderCovers();
        renderNatives();
        renderProps();
        scheduleThumb();
      } else if (action === "edit-native") {
        const page = currentPage();
        if (state.selection?.kind !== "native") return;
        pushHistory();
        const obj = liftRun(page, state.selection.runId);
        if (!obj) return;
        selectObjects([obj.id]);
        renderCovers();
        renderNatives();
        renderObjects();
        beginEdit(obj.id);
        scheduleThumb();
      } else if (action === "rewrite-native") {
        const obj = selectedObjects()[0];
        const page = currentPage();
        if (!obj?.native || obj.type !== "image" || !page) return;
        pushHistory();
        const text = textFromNative(obj.native, obj.coverIds, obj.coverColor);
        const idx = page.objects.findIndex((o) => o.id === obj.id);
        if (idx >= 0) page.objects.splice(idx, 1, text);
        else page.objects.push(text);
        selectObjects([text.id]);
        renderObjects();
        beginEdit(text.id);
        scheduleThumb();
      } else if (action === "restore-native") {
        const obj = selectedObjects()[0];
        const page = currentPage();
        if (!obj?.native || !page) return;
        pushHistory();
        page.objects = page.objects.filter((o) => o.id !== obj.id);
        const ids = new Set(obj.coverIds || []);
        page.covers = page.covers.filter((c) => !ids.has(c.id));
        page.textRuns.push({
          id: uid(),
          text: obj.native.text,
          x: obj.native.x, y: obj.native.y, w: obj.native.w, h: obj.native.h,
          fontSize: obj.native.fontSize,
          color: obj.native.color,
          bg: obj.native.bg,
          items: obj.native.items,
        });
        state.selection = null;
        renderCovers();
        renderNatives();
        renderObjects();
        renderProps();
        scheduleThumb();
      } else if (action === "bold") {
        const obj = selectedObjects()[0];
        if (!obj || obj.type !== "text") return;
        pushHistory();
        obj.bold = !obj.bold;
        placeObject(obj);
        renderProps();
        scheduleThumb();
      } else if (action === "text-align") {
        const obj = selectedObjects()[0];
        if (!obj || obj.type !== "text") return;
        pushHistory();
        obj.align = btn.dataset.align;
        placeObject(obj);
        renderProps();
        scheduleThumb();
      } else if (action === "clear-paint") {
        const obj = selectedObjects()[0];
        if (!obj) return;
        pushHistory();
        obj[btn.dataset.paint] = null;
        placeObject(obj);
        renderProps();
        scheduleThumb();
      }
    });
  }

  function bindUi() {
    $("#undo").addEventListener("click", undo);
    $("#redo").addEventListener("click", redo);
    $("#zoomOut").addEventListener("click", () => setZoom(state.zoom / 1.1));
    $("#zoomIn").addEventListener("click", () => setZoom(state.zoom * 1.1));
    $("#zoomFit").addEventListener("click", fitZoom);
    $("#zoomRange").addEventListener("input", (e) => setZoom(Number(e.target.value) / 100));
    $("#btnOpen").addEventListener("click", () => $("#file").click());
    $("#emptyOpen").addEventListener("click", () => $("#file").click());
    $("#file").addEventListener("change", () => {
      const file = $("#file").files && $("#file").files[0];
      if (file) openFile(file);
    });
    $("#btnExport").addEventListener("click", exportPdf);
    $("#addPage").addEventListener("click", addPage);
    $("#emptyNew").addEventListener("click", () => newDocument("slide"));
    $("#emptySample").addEventListener("click", openSample);
    $("#btnNew").addEventListener("click", (e) => {
      e.stopPropagation();
      $("#newMenu").hidden = !$("#newMenu").hidden;
    });
    $("#newMenu").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-new]");
      if (!btn) return;
      $("#newMenu").hidden = true;
      if (btn.dataset.new === "sample") openSample();
      else newDocument(btn.dataset.new === "a4" ? "a4" : "slide");
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".menu")) $("#newMenu").hidden = true;
    });
    $("#btnHelp").addEventListener("click", () => { $("#modal").hidden = false; });
    $("#closeHelp").addEventListener("click", () => { $("#modal").hidden = true; });
    $("#modal").addEventListener("click", (e) => {
      if (e.target === $("#modal")) $("#modal").hidden = true;
    });
    $("#docName").addEventListener("input", (e) => { state.docName = e.target.value; });
    document.querySelectorAll(".tool").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!currentPage()) {
          toast("先にPDFを開くか、新規スライドを作ってください。");
          return;
        }
        if (btn.dataset.tool === "image") $("#imageFile").click();
        else setTool(btn.dataset.tool);
      });
    });
    $("#imageFile").addEventListener("change", () => {
      const file = $("#imageFile").files && $("#imageFile").files[0];
      $("#imageFile").value = "";
      if (file) addImageFile(file);
    });
    const vp = viewportEl();
    vp.addEventListener("pointerdown", onPointerDown);
    vp.addEventListener("pointermove", onPointerMove);
    vp.addEventListener("pointerup", onPointerUp);
    vp.addEventListener("pointercancel", onPointerUp);
    vp.addEventListener("dblclick", onDoubleClick);
    vp.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(state.zoom * (e.deltaY < 0 ? 1.08 : 0.92), e.clientX, e.clientY);
    }, { passive: false });
    $("#objects").addEventListener("focusout", (e) => {
      const el = e.target.closest && e.target.closest(".obj-text");
      if (!el || el.dataset.editing !== "1") return;
      if (e.relatedTarget && el.contains(e.relatedTarget)) return;
      commitEdit(el);
    });
    $("#objects").addEventListener("paste", (e) => {
      const el = e.target.closest && e.target.closest(".obj-text");
      if (!el || el.dataset.editing !== "1") return;
      e.preventDefault();
      const text = e.clipboardData.getData("text/plain");
      if (!document.execCommand("insertText", false, text)) {
        el.textContent = (el.textContent || "") + text;
      }
    });
    document.addEventListener("pointerup", dropNoopHistory);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("paste", (e) => {
      if (isTyping(e.target)) return;
      const files = [...(e.clipboardData?.files || [])];
      const image = files.find((file) => file.type.startsWith("image/"));
      if (!image) return;
      e.preventDefault();
      addImageFile(image);
    });
    window.addEventListener("beforeunload", (e) => {
      if (!history.past.length) return;
      e.preventDefault();
      e.returnValue = "";
    });
    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
      if (!e.dataTransfer || ![...e.dataTransfer.types].includes("Files")) return;
      dragDepth += 1;
      $("#dropveil").hidden = false;
    });
    window.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) $("#dropveil").hidden = true;
    });
    window.addEventListener("dragover", (e) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault();
    });
    window.addEventListener("drop", (e) => {
      if (!e.dataTransfer) return;
      dragDepth = 0;
      $("#dropveil").hidden = true;
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      e.preventDefault();
      if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) openFile(file);
      else if (file.type.startsWith("image/")) addImageFile(file);
    });
    bindProps();
  }

  function boot() {
    if (!window.pdfjsLib || !window.PDFLib) {
      toast("ライブラリを読み込めませんでした。");
      return;
    }
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("vendor/pdf.worker.min.js", document.baseURI).href;
    bindUi();
    renderProps();
    renderStatus();
    updateHistoryUi();
  }

  window.__folio = {
    get state() { return state; },
    openSample,
    newDocument,
    exportPdf,
    showPage,
  };

  boot();
})();
