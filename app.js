(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const SETTINGS_KEY = 'memo-settings';

  function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
  const settings = Object.assign({ mode: 'preview', thumb: true }, safeJSON(localStorage.getItem(SETTINGS_KEY)));
  const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {} };

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  // 本文は文字列。写真は「[[photo:ID]]」だけの行として、文中の好きな位置に入る。
  const TOKEN = /^\[\[photo:([a-z0-9]+)\]\]$/;
  const tokenOf = (id) => '[[photo:' + id + ']]';
  const plainText = (text) => text.split('\n').filter((l) => !TOKEN.test(l.trim())).join('\n');
  function tokensIn(text) {
    const ids = [];
    for (const l of text.split('\n')) {
      const m = TOKEN.exec(l.trim());
      if (m && !ids.includes(m[1])) ids.push(m[1]);
    }
    return ids;
  }

  let current = null;          // 編集中のメモ
  let pendingSave = false;
  let saveTimer = null;
  let syncTimer = null;
  let listUrls = [];           // 一覧サムネイルの objectURL
  let editorUrls = [];         // 編集画面の写真の objectURL
  let viewerPhotoId = null;
  let viewerFig = null;
  let savedRange = null;       // エディタ内の最後のカーソル位置
  let pushedEditor = false;
  let toastTimer = null;

  // ---------- 小物 ----------
  function toast(msg, ms = 2600) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  function fmtDate(ts) {
    const d = new Date(ts), now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日';
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
  }

  function revokeAll(arr) { arr.forEach((u) => URL.revokeObjectURL(u)); arr.length = 0; }

  // ---------- 保存 ----------
  function touch() {
    current.updatedAt = Date.now();
    current.dirty = true;
    pendingSave = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 300);
    updateBadge();
  }

  async function flush() {
    clearTimeout(saveTimer);
    if (!pendingSave || !current) return;
    pendingSave = false;
    await DB.put('notes', current);
    updateBadge();
  }

  async function removeNoteLocally(n) {
    // 写真は端末から消す。Drive側にあれば墓標（deleted）を残して他端末にも伝える。
    for (const pid of n.photoIds) await DB.del('photos', pid);
    if (n.driveId) {
      n.deleted = true; n.text = ''; n.photoIds = [];
      n.updatedAt = Date.now(); n.dirty = true;
      await DB.put('notes', n);
    } else {
      await DB.del('notes', n.id);
    }
  }

  async function dropIfEmpty(n) {
    if (!plainText(n.text).trim() && tokensIn(n.text).length === 0 && n.photoIds.length === 0) await removeNoteLocally(n);
  }

  // ---------- 一覧 ----------
  async function renderList() {
    const all = await DB.getAll('notes');
    const q = $('#search').value.trim().toLowerCase();
    const notes = all
      .filter((n) => !n.deleted && (!q || plainText(n.text).toLowerCase().includes(q)))
      .sort((a, b) => b.updatedAt - a.updatedAt);

    revokeAll(listUrls);
    const ul = $('#list');
    ul.innerHTML = '';
    $('#empty').hidden = notes.length > 0 || !!q;

    for (const n of notes) {
      const lines = plainText(n.text).split('\n').map((l) => l.trim()).filter(Boolean);
      const first = lines[0] || '';
      const rest = lines.slice(1);
      const photoIds = tokensIn(n.text);
      const thumbId = photoIds[0] || n.photoIds[0];
      const li = document.createElement('li');
      li.className = 'item' + (settings.mode === 'first' ? ' compact' : '');

      const body = document.createElement('div'); body.className = 'body';
      const head = document.createElement('div'); head.className = 'head';
      const t = document.createElement('div'); t.className = 't';
      if (first) t.textContent = first; else { t.textContent = thumbId ? '（写真のメモ）' : '新規メモ'; t.classList.add('untitled'); }
      const d = document.createElement('div'); d.className = 'd'; d.textContent = fmtDate(n.updatedAt);
      head.append(t, d);
      body.append(head);

      if (settings.mode !== 'first' && rest.length) {
        const p = document.createElement('div');
        p.className = 'p' + (settings.mode === 'full' ? ' multi' : '');
        p.textContent = settings.mode === 'full' ? rest.slice(0, 4).join('\n') : rest[0];
        body.append(p);
      }
      li.append(body);

      if (settings.thumb && thumbId) {
        const img = document.createElement('img'); img.className = 'th'; img.alt = '';
        li.append(img);
        DB.get('photos', thumbId).then((p) => {
          if (!p) return;
          const u = URL.createObjectURL(p.blob); listUrls.push(u); img.src = u;
        });
      }

      li.onclick = () => openEditor(n.id);
      ul.append(li);
    }
  }

  async function showList() {
    await flush();
    if (current) { await dropIfEmpty(current); current = null; }
    revokeAll(editorUrls);
    savedRange = null;
    pushedEditor = false;
    $('#editorView').hidden = true;
    $('#listView').hidden = false;
    await renderList();
    updateBadge();
    scheduleSync();
  }

  // ---------- エディタ（文章の中に写真を置ける） ----------
  const editor = () => $('#text');

  function makeLine(t) {
    const d = document.createElement('div');
    if (t === '') d.appendChild(document.createElement('br')); else d.textContent = t;
    return d;
  }

  async function makeFigure(id) {
    const fig = document.createElement('figure');
    fig.className = 'pic'; fig.contentEditable = 'false'; fig.dataset.photo = id;
    const p = await DB.get('photos', id);
    if (p) {
      const u = URL.createObjectURL(p.blob); editorUrls.push(u);
      const img = new Image(); img.src = u; img.alt = '写真'; img.draggable = false;
      fig.append(img);
      fig.onclick = () => openViewer(id, u, fig);
    } else {
      const d = document.createElement('div'); d.className = 'miss';
      d.textContent = '写真（未取得：同期すると表示されます）';
      fig.append(d);
    }
    return fig;
  }

  const isFig = (el) => !!(el && el.nodeType === 1 && el.dataset && el.dataset.photo);
  const isEmptyLine = (el) => !!el && !isFig(el) && el.textContent.trim() === '' && !el.querySelector('figure');

  function ensureTrailingLine() {
    const root = editor();
    if (!root.lastChild || isFig(root.lastChild)) root.appendChild(makeLine(''));
  }

  function updateEmpty() {
    const root = editor();
    root.classList.toggle('empty', !root.textContent.trim() && !root.querySelector('figure'));
  }

  async function renderEditor() {
    const root = editor();
    revokeAll(editorUrls);
    root.innerHTML = '';
    const text = current.text;
    const inText = tokensIn(text);
    for (const line of text.split('\n')) {
      const m = TOKEN.exec(line.trim());
      root.appendChild(m ? await makeFigure(m[1]) : makeLine(line));
    }
    // 旧形式のメモ（本文に位置のない写真）は末尾に並べる
    for (const id of current.photoIds.filter((x) => !inText.includes(x))) root.appendChild(await makeFigure(id));
    ensureTrailingLine();
    updateEmpty();
  }

  // DOM → 本文の文字列
  function serialize(root) {
    let out = '';
    const nl = () => { if (out && !out.endsWith('\n')) out += '\n'; };
    const walk = (node) => {
      for (const c of node.childNodes) {
        if (c.nodeType === 3) {
          out += c.nodeValue.replace(/ /g, ' ');
        } else if (c.nodeType === 1) {
          if (isFig(c)) { nl(); out += tokenOf(c.dataset.photo) + '\n'; }
          else if (c.tagName === 'BR') out += '\n';
          else if (/^(DIV|P|LI|H[1-6])$/.test(c.tagName)) { nl(); walk(c); if (!out.endsWith('\n')) out += '\n'; }
          else walk(c);
        }
      }
    };
    walk(root);
    if (out.endsWith('\n')) out = out.slice(0, -1);
    return out;
  }

  function onEdit() {
    if (!current) return;
    const t = serialize(editor());
    current.text = t;
    current.photoIds = tokensIn(t);
    updateEmpty();
    touch();
  }

  // 直下に裸の文字や <br> があれば div で包む
  function normalizeRoot(root) {
    let run = null;
    for (const k of Array.from(root.childNodes)) {
      const block = k.nodeType === 1 && (isFig(k) || /^(DIV|P)$/.test(k.tagName));
      if (block) { run = null; continue; }
      if (!run) { run = document.createElement('div'); root.insertBefore(run, k); }
      run.appendChild(k);
    }
    if (!root.firstChild) root.appendChild(makeLine(''));
  }

  function fixEmpty(el) {
    if (!el.textContent && !el.querySelector('br')) el.appendChild(document.createElement('br'));
  }

  function findBlock(root, range) {
    let n = range.startContainer;
    if (n === root) return root.childNodes[Math.min(range.startOffset, root.childNodes.length - 1)];
    while (n && n.parentNode !== root) n = n.parentNode;
    return n;
  }

  // カーソル位置に items（{text} か {photo:id} の並び）を挿入する
  async function insertItems(items) {
    const root = editor();
    normalizeRoot(root);
    let range = savedRange && root.contains(savedRange.startContainer) ? savedRange : null;
    let block = range ? findBlock(root, range) : root.lastChild;
    let after = null, ref;

    if (block && !isFig(block) && !range && isEmptyLine(block)) {
      // 末尾の空行に入れる → その空行を置き換える
      ref = block.nextSibling; block.remove(); block = null;
    } else if (block && !isFig(block)) {
      after = document.createElement('div');
      if (range) {
        const r2 = document.createRange();
        r2.setStart(range.startContainer, range.startOffset);
        r2.setEnd(block, block.childNodes.length);
        after.appendChild(r2.extractContents());
      }
      fixEmpty(block); fixEmpty(after);
      if (isEmptyLine(block)) { ref = block.nextSibling; block.remove(); block = null; }
      else ref = block.nextSibling;
    } else {
      ref = block ? block.nextSibling : null;
    }

    let last = null;
    for (const it of items) {
      if (it.photo) { last = await makeFigure(it.photo); root.insertBefore(last, ref); }
      else for (const line of it.text.split('\n')) { last = makeLine(line); root.insertBefore(last, ref); }
    }
    const lastIsFig = last && isFig(last);
    let target = last;
    if (after) {
      // 後ろに本文が続くなら、空の行は作らない。写真が最後・または次が写真のときだけ入力用の空行を置く
      const needLine = isEmptyLine(after) ? (lastIsFig && (!ref || isFig(ref))) : true;
      if (needLine) { root.insertBefore(after, ref); target = after; }
      else if (lastIsFig && ref) target = ref;
    }
    ensureTrailingLine();
    if (!target || isFig(target)) target = root.lastChild;

    const r = document.createRange();
    r.selectNodeContents(target); r.collapse(true);
    savedRange = r;
    if (document.activeElement === root) { const s = getSelection(); s.removeAllRanges(); s.addRange(r.cloneRange()); }
    onEdit();
  }

  function insertPlain(txt) {
    const root = editor();
    root.focus();
    const sel = getSelection();
    if (savedRange && root.contains(savedRange.startContainer) && !(sel.rangeCount && root.contains(sel.anchorNode))) {
      sel.removeAllRanges(); sel.addRange(savedRange.cloneRange());
    }
    if (!document.execCommand('insertText', false, txt)) insertItems([{ text: txt }]);
    else onEdit();
  }

  function focusEditorStart() {
    const root = editor();
    root.focus();
    const r = document.createRange();
    r.selectNodeContents(root.firstChild); r.collapse(true);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  }

  function openEditor(id) {
    pushedEditor = true;
    location.hash = '#/n/' + id;
  }

  async function showEditor(id) {
    await flush();
    const n = await DB.get('notes', id);
    if (!n || n.deleted) { location.replace('#/'); return; }
    current = n;
    savedRange = null;
    $('#listView').hidden = true;
    $('#editorView').hidden = false;
    await renderEditor();
    if (!plainText(n.text).trim() && tokensIn(n.text).length === 0 && !n.photoIds.length) focusEditorStart();
  }

  async function newNote() {
    const now = Date.now();
    const n = { id: uid(), text: '', photoIds: [], createdAt: now, updatedAt: now, deleted: false, dirty: true, driveId: null };
    await DB.put('notes', n);
    openEditor(n.id);
  }

  function goBack() {
    if (pushedEditor) history.back(); else location.replace('#/');
  }

  async function deleteCurrent() {
    if (!current) return;
    if (!confirm('このメモを削除しますか？')) return;
    const n = current;
    pendingSave = false;
    await removeNoteLocally(n);
    current = null;
    goBack();
  }

  // ---------- 写真 ----------
  async function processImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = () => rej(new Error('画像を読み込めませんでした'));
        i.src = url;
      });
      const max = 1600;
      let w = img.naturalWidth, h = img.naturalHeight;
      const s = Math.min(1, max / Math.max(w, h));
      w = Math.round(w * s); h = Math.round(h * s);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      return await new Promise((res, rej) =>
        c.toBlob((b) => (b ? res(b) : rej(new Error('画像の変換に失敗しました'))), 'image/jpeg', 0.85));
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function savePhotoFile(f) {
    const blob = await processImage(f);
    const id = uid();
    await DB.put('photos', { id, noteId: current.id, blob, mime: 'image/jpeg', dirty: true, driveId: null });
    return id;
  }

  async function addPhotos(files) {
    if (!current) return;
    const items = [];
    for (const f of files) {
      try { items.push({ photo: await savePhotoFile(f) }); }
      catch (e) { toast(e.message || '写真を追加できませんでした'); }
    }
    if (items.length) { await insertItems(items); await flush(); }
  }

  function openViewer(pid, url, fig) {
    viewerPhotoId = pid; viewerFig = fig;
    $('#vImg').src = url;
    $('#viewer').hidden = false;
  }
  function closeViewer() {
    $('#viewer').hidden = true;
    $('#vImg').removeAttribute('src');
    viewerPhotoId = null; viewerFig = null;
  }
  async function deleteViewerPhoto() {
    if (!viewerPhotoId || !current) return;
    if (!confirm('この写真を削除しますか？')) return;
    const pid = viewerPhotoId, fig = viewerFig;
    closeViewer();
    if (fig && fig.parentNode) fig.remove();
    normalizeRoot(editor()); ensureTrailingLine();
    await DB.del('photos', pid);
    onEdit(); await flush();
  }

  // ---------- 貼り付け（文章の中の写真の位置も再現） ----------
  // HTML を [{text}|{src}] の並びにする
  function htmlSequence(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const out = [];
    const pushText = (t) => {
      const last = out[out.length - 1];
      if (last && last.text !== undefined) last.text += t; else out.push({ text: t });
    };
    const ensureNl = () => {
      const last = out[out.length - 1];
      if (last && last.text !== undefined && last.text && !last.text.endsWith('\n')) last.text += '\n';
    };
    const walk = (node) => {
      for (const c of node.childNodes) {
        if (c.nodeType === 3) pushText(c.nodeValue.replace(/[\r\n\t ]+/g, ' '));
        else if (c.nodeType === 1) {
          const tag = c.tagName;
          if (tag === 'IMG') out.push({ src: c.getAttribute('src') || '' });
          else if (tag === 'BR') pushText('\n');
          else if (/^(SCRIPT|STYLE|HEAD|TITLE|META)$/.test(tag)) continue;
          else {
            const block = /^(DIV|P|LI|H[1-6]|UL|OL|TABLE|TR|BLOCKQUOTE|FIGURE|SECTION)$/.test(tag);
            if (block) ensureNl();
            walk(c);
            if (block) ensureNl();
          }
        }
      }
    };
    walk(doc.body || doc);
    for (const it of out) {
      if (it.text !== undefined) it.text = it.text.split('\n').map((l) => l.trim()).join('\n').replace(/^\n+|\n+$/g, '');
    }
    return out.filter((it) => it.text === undefined || it.text !== '');
  }

  async function handlePaste(html, txt, files, types) {
    if (!current) return;
    const seq = html ? htmlSequence(html) : [];
    const imgCount = seq.filter((x) => x.src !== undefined).length;
    if (!imgCount && !files.length) { if (txt) insertPlain(txt); return; }

    const items = [], failed = [];
    let ok = 0;
    if (imgCount) {
      let idx = 0;
      for (const it of seq) {
        if (it.text !== undefined) { items.push({ text: it.text }); continue; }
        let file = null;
        try {
          if (!/^(data:image\/|blob:)/.test(it.src)) throw new Error('x');
          const b = await (await fetch(it.src)).blob();
          file = new File([b], 'p.jpg', { type: b.type || 'image/jpeg' });
        } catch { failed.push(it.src.slice(0, 30) || '(src空)'); }
        // 画像データが別枠で渡された場合は、HTML内の出現順で対応づける
        if (!file && files.length === imgCount) file = files[idx];
        idx++;
        if (file) { try { items.push({ photo: await savePhotoFile(file) }); ok++; } catch {} }
      }
    } else {
      if (txt) items.push({ text: txt });
      for (const f of files) { try { items.push({ photo: await savePhotoFile(f) }); ok++; } catch {} }
    }

    if (ok) {
      await insertItems(items); await flush();
      toast(ok + '枚の写真を追加しました');
    } else {
      if (txt) insertPlain(txt);
      toast('写真は取得できませんでした' + (types ? '\n種類: ' + (types.join(', ') || 'なし') : '') +
        (failed.length ? '\n画像src: ' + failed.join(' | ') : ''), 9000);
    }
  }

  async function pasteFromClipboardButton() {
    if (!current) return;
    if (!navigator.clipboard || !navigator.clipboard.read) {
      toast('この端末では貼り付けボタンを使えません。入力欄に直接貼り付けてください', 4500);
      return;
    }
    let items;
    try { items = await navigator.clipboard.read(); }
    catch { toast('クリップボードを読めませんでした（許可が必要です）', 4500); return; }
    const types = []; const files = [];
    let html = '', plain = '';
    for (const it of items) {
      types.push(...it.types);
      for (const t of it.types) {
        try {
          if (t.startsWith('image/')) {
            const b = await it.getType(t);
            files.push(new File([b], 'paste.' + (t.split('/')[1] || 'jpg'), { type: t }));
          } else if (t === 'text/html') html = await (await it.getType(t)).text();
          else if (t === 'text/plain') plain = await (await it.getType(t)).text();
        } catch {}
      }
    }
    await handlePaste(html, plain, files, types);
  }

  // ---------- 同期 ----------
  function updateBadge() {
    DB.getAll('notes').then((all) => {
      const dirty = all.some((n) => n.dirty);
      const btn = $('#syncBtn');
      btn.classList.toggle('attention', dirty || !Sync.hasToken());
    });
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      if (current || !Sync.hasToken() || !navigator.onLine) return;
      runSync(false);
    }, 3000);
  }

  async function runSync(interactive) {
    const btn = $('#syncBtn');
    btn.classList.add('busy');
    try {
      const done = await Sync.run({ interactive });
      if (done === false) return; // すでに同期中
      if (interactive) toast('同期しました');
      if (!$('#listView').hidden) await renderList();
      else if (current && !pendingSave) {
        const fresh = await DB.get('notes', current.id);
        if (fresh && !fresh.deleted) { current = fresh; await renderEditor(); }
      }
    } catch (e) {
      if (interactive) toast(e.message || '同期に失敗しました', 4500);
    } finally {
      btn.classList.remove('busy');
      updateBadge();
      refreshSyncInfo();
    }
  }

  function refreshSyncInfo() {
    const last = Sync.lastSync();
    $('#syncInfo').textContent =
      (Sync.hasToken() ? 'ログイン中' : '未ログイン（「今すぐ同期」でGoogleにログイン）') +
      '\n最終同期: ' + (last ? new Date(last).toLocaleString('ja-JP') : 'まだありません');
  }

  async function refreshStorageInfo() {
    let text = '';
    try {
      if (navigator.storage && navigator.storage.persisted) {
        const p = await navigator.storage.persisted();
        text += p ? '永続ストレージ: 有効（自動削除されにくい）' : '永続ストレージ: 未許可';
      }
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        text += '\n使用量: ' + ((e.usage || 0) / 1048576).toFixed(1) + ' MB';
      }
    } catch {}
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    if (!standalone) text += '\n※ iPhoneは「ホーム画面に追加」して使うとデータが消えにくくなります';
    $('#storageInfo').textContent = text.trim() || '情報を取得できません';
  }

  // ---------- 設定 ----------
  function openSheet() {
    document.querySelectorAll('input[name=mode]').forEach((r) => { r.checked = r.value === settings.mode; });
    $('#thumbOpt').checked = settings.thumb;
    refreshSyncInfo();
    refreshStorageInfo();
    $('#sheet').hidden = false;
  }
  function closeSheet() {
    $('#sheet').hidden = true;
    if (!$('#listView').hidden) renderList();
  }

  // ---------- ルーティング ----------
  async function route() {
    const m = location.hash.match(/^#\/n\/(.+)$/);
    if (m) await showEditor(m[1]); else await showList();
  }

  // ---------- 起動 ----------
  function bind() {
    $('#newBtn').onclick = newNote;
    $('#backBtn').onclick = goBack;
    $('#delBtn').onclick = deleteCurrent;
    $('#photoBtn').onclick = () => $('#file').click();
    $('#pasteBtn').onclick = pasteFromClipboardButton;
    $('#file').onchange = async (e) => { const fs = Array.from(e.target.files); e.target.value = ''; await addPhotos(fs); };

    const ed = editor();
    ed.addEventListener('input', onEdit);
    ed.addEventListener('paste', (e) => {
      e.preventDefault(); // 書式つきの貼り付けは使わず、文字と写真だけを取り込む
      const cd = e.clipboardData;
      if (!cd || !current) return;
      const html = cd.getData('text/html');
      const txt = cd.getData('text/plain');
      let files = Array.from(cd.files || []).filter((f) => f.type.startsWith('image/'));
      if (!files.length) {
        files = Array.from(cd.items || [])
          .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
          .map((it) => it.getAsFile()).filter(Boolean);
      }
      handlePaste(html, txt, files, null);
    });
    document.addEventListener('selectionchange', () => {
      const s = getSelection();
      if (s && s.rangeCount && ed.contains(s.anchorNode)) savedRange = s.getRangeAt(0).cloneRange();
    });

    $('#search').addEventListener('input', renderList);
    $('#vClose').onclick = closeViewer;
    $('#vDel').onclick = deleteViewerPhoto;

    $('#settingsBtn').onclick = openSheet;
    $('#sheetClose').onclick = closeSheet;
    $('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });
    document.querySelectorAll('input[name=mode]').forEach((r) =>
      r.addEventListener('change', () => { settings.mode = r.value; saveSettings(); }));
    $('#thumbOpt').addEventListener('change', (e) => { settings.thumb = e.target.checked; saveSettings(); });

    // ※ 同期ボタンのクリックから直接 Sync.run を呼ぶ（ログインのポップアップ表示に必要）
    $('#syncBtn').onclick = () => runSync(true);
    $('#syncNow').onclick = () => runSync(true);
    $('#signOut').onclick = async () => {
      await Sync.signOut();
      refreshSyncInfo(); updateBadge();
      toast('サインアウトしました（端末内のメモは残ります）');
    };

    window.addEventListener('hashchange', route);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush();
      else scheduleSync();
    });
    window.addEventListener('online', () => { Sync.preload(); scheduleSync(); });
  }

  async function init() {
    bind();
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch {}
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
    if (navigator.onLine) Sync.preload();
    await route();
    updateBadge();
    scheduleSync();
  }

  init();
})();
