// Google Drive 同期。
// - スコープは drive.file（このアプリが作ったファイルだけ見える）
// - Drive の「メモアプリ」フォルダに note-<id>.json と photo-<id>.jpg を保存
// - 競合は「updatedAt が新しい方を採用」
const Sync = (() => {
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const FOLDER_NAME = 'メモアプリ';
  const TOKEN_KEY = 'memo-gtoken';
  const GRANT_KEY = 'memo-ggranted';
  const LAST_KEY = 'memo-lastsync';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

  let token = null;
  let tokenClient = null;
  let pending = null;     // { resolve, reject } ログイン待ち
  let gisPromise = null;
  let running = false;

  // ---------- トークン ----------
  function loadToken() {
    try {
      const t = JSON.parse(localStorage.getItem(TOKEN_KEY));
      if (t && t.exp > Date.now() + 60000) return t.t;
    } catch {}
    return null;
  }
  function saveToken(t, expiresIn) {
    token = t;
    try { localStorage.setItem(TOKEN_KEY, JSON.stringify({ t, exp: Date.now() + (expiresIn || 3600) * 1000 })); } catch {}
  }
  function clearToken() {
    token = null;
    try { localStorage.removeItem(TOKEN_KEY); } catch {}
  }

  function loadGIS() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gisPromise) return gisPromise;
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { gisPromise = null; reject(new Error('Googleのスクリプトを読み込めません')); };
      document.head.append(s);
    });
    return gisPromise;
  }
  function preload() { loadGIS().catch(() => {}); }

  function requestToken() {
    return new Promise((resolve, reject) => {
      if (!(window.google && google.accounts && google.accounts.oauth2)) {
        preload();
        return reject(new Error('Googleの準備中です。少し待ってからもう一度タップしてください'));
      }
      const cfg = window.APP_CONFIG || {};
      if (!cfg.GOOGLE_CLIENT_ID || cfg.GOOGLE_CLIENT_ID.startsWith('YOUR_CLIENT_ID')) {
        return reject(new Error('config.js にクライアントIDを設定してください'));
      }
      if (!tokenClient) {
        tokenClient = google.accounts.oauth2.initTokenClient({
          client_id: cfg.GOOGLE_CLIENT_ID,
          scope: SCOPE,
          callback: (r) => {
            const p = pending; pending = null;
            if (!p) return;
            if (r.error) return p.reject(new Error('ログインに失敗しました: ' + r.error));
            saveToken(r.access_token, Number(r.expires_in));
            try { localStorage.setItem(GRANT_KEY, '1'); } catch {}
            p.resolve(r.access_token);
          },
          error_callback: (e) => {
            const p = pending; pending = null;
            if (p) p.reject(new Error(e && e.type === 'popup_closed' ? 'ログインがキャンセルされました' : 'ログインできませんでした（ポップアップを許可してください）'));
          },
        });
      }
      pending = { resolve, reject };
      tokenClient.requestAccessToken({ prompt: localStorage.getItem(GRANT_KEY) ? '' : 'consent' });
    });
  }

  async function signOut() {
    const t = token || loadToken();
    clearToken();
    try { localStorage.removeItem(GRANT_KEY); } catch {}
    if (t && window.google && google.accounts && google.accounts.oauth2) {
      try { google.accounts.oauth2.revoke(t, () => {}); } catch {}
    }
  }

  // ---------- Drive API ----------
  async function gfetch(url, opts = {}) {
    const r = await fetch(url, {
      ...opts,
      headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token },
    });
    if (r.status === 401) { clearToken(); throw new Error('ログインの有効期限が切れました。もう一度同期をタップしてください'); }
    if (!r.ok) {
      const body = (await r.text()).slice(0, 200);
      throw new Error('Google Drive エラー (' + r.status + ') ' + body);
    }
    return r;
  }

  async function ensureFolder() {
    const q = "name='" + FOLDER_NAME + "' and mimeType='application/vnd.google-apps.folder' and trashed=false";
    const r = await gfetch(API + '/files?q=' + encodeURIComponent(q) + '&orderBy=createdTime&fields=files(id)&pageSize=10');
    const j = await r.json();
    if (j.files && j.files.length) return j.files[0].id;
    const c = await gfetch(API + '/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    return (await c.json()).id;
  }

  async function listAll(folderId) {
    const out = [];
    let pageToken = '';
    do {
      const q = "'" + folderId + "' in parents and trashed=false";
      const url = API + '/files?q=' + encodeURIComponent(q) +
        '&fields=' + encodeURIComponent('nextPageToken,files(id,name,modifiedTime,appProperties)') +
        '&pageSize=1000' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      const j = await (await gfetch(url)).json();
      out.push(...(j.files || []));
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  async function upload({ id, name, mime, data, folderId, appProperties }) {
    const meta = { name };
    if (appProperties) meta.appProperties = appProperties;
    if (!id) meta.parents = [folderId];
    const boundary = '----memo' + Math.random().toString(36).slice(2);
    const body = new Blob([
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n',
      '--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n',
      data,
      '\r\n--' + boundary + '--',
    ]);
    const url = id
      ? UPLOAD + '/files/' + id + '?uploadType=multipart&fields=id,modifiedTime'
      : UPLOAD + '/files?uploadType=multipart&fields=id,modifiedTime';
    const r = await gfetch(url, {
      method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
      body,
    });
    return r.json();
  }

  async function download(id, asBlob) {
    const r = await gfetch(API + '/files/' + id + '?alt=media');
    return asBlob ? r.blob() : r.text();
  }

  async function trash(id) {
    await gfetch(API + '/files/' + id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
  }

  // ---------- 同期本体 ----------
  async function pullNote(file) {
    const data = JSON.parse(await download(file.id, false));
    const note = {
      id: data.id,
      text: data.deleted ? '' : (data.text || ''),
      photoIds: data.deleted ? [] : (data.photoIds || []),
      createdAt: data.createdAt || Date.now(),
      updatedAt: Number(file.appProperties && file.appProperties.updatedAt) || data.updatedAt || 0,
      deleted: !!data.deleted,
      dirty: false,
      driveId: file.id,
    };
    if (note.deleted) {
      const old = await DB.get('notes', note.id);
      if (old) for (const pid of old.photoIds) await DB.del('photos', pid);
    }
    await DB.put('notes', note);
  }

  async function doSync() {
    const folderId = await ensureFolder();
    const remote = await listAll(folderId);
    const byName = new Map(remote.map((f) => [f.name, f]));

    // 1) 写真のアップロード
    for (const p of await DB.getAll('photos')) {
      if (!p.dirty) continue;
      const name = 'photo-' + p.id + '.jpg';
      let f = byName.get(name);
      if (!f) {
        f = await upload({ name, mime: p.mime || 'image/jpeg', data: p.blob, folderId, appProperties: { noteId: p.noteId } });
        byName.set(name, { ...f, name });
      }
      const cur = await DB.get('photos', p.id);
      if (cur) { cur.dirty = false; cur.driveId = f.id; await DB.put('photos', cur); }
    }

    // 2) メモの突き合わせ（新しい方を採用）
    const notes = await DB.getAll('notes');
    const localIds = new Set(notes.map((n) => n.id));
    for (const n of notes) {
      const name = 'note-' + n.id + '.json';
      const r = byName.get(name);
      const ru = r ? Number((r.appProperties && r.appProperties.updatedAt) || 0) : 0;
      if (n.updatedAt > ru) {
        const payload = JSON.stringify({
          id: n.id, text: n.text, photoIds: n.photoIds,
          createdAt: n.createdAt, updatedAt: n.updatedAt, deleted: !!n.deleted,
        });
        const f = await upload({
          id: r && r.id, name, mime: 'application/json', data: payload, folderId,
          appProperties: { updatedAt: String(n.updatedAt) },
        });
        const cur = await DB.get('notes', n.id);
        if (cur) {
          cur.driveId = f.id;
          if (cur.updatedAt === n.updatedAt) cur.dirty = false; // 同期中に編集されていたら dirty のまま
          await DB.put('notes', cur);
        }
      } else if (ru > n.updatedAt) {
        await pullNote(r);
      } else if (n.dirty) {
        const cur = await DB.get('notes', n.id);
        if (cur && cur.updatedAt === n.updatedAt) { cur.dirty = false; await DB.put('notes', cur); }
      }
    }
    for (const f of remote) {
      const m = /^note-([a-z0-9]+)\.json$/.exec(f.name);
      if (m && !localIds.has(m[1])) await pullNote(f);
    }

    // 3) 足りない写真をダウンロード
    const all = await DB.getAll('notes');
    const referenced = new Set();
    for (const n of all) {
      if (n.deleted) continue;
      for (const pid of n.photoIds) {
        referenced.add(pid);
        if (await DB.get('photos', pid)) continue;
        const f = byName.get('photo-' + pid + '.jpg');
        if (!f) continue;
        const blob = await download(f.id, true);
        await DB.put('photos', { id: pid, noteId: n.id, blob, mime: 'image/jpeg', dirty: false, driveId: f.id });
      }
    }

    // 4) どのメモからも使われていない写真を片付ける（Drive側は作成から1日以上経ったものだけ）
    for (const p of await DB.getAll('photos')) {
      if (!p.dirty && !referenced.has(p.id)) await DB.del('photos', p.id);
    }
    for (const f of remote) {
      const m = /^photo-([a-z0-9]+)\.jpg$/.exec(f.name);
      if (m && !referenced.has(m[1]) && Date.now() - Date.parse(f.modifiedTime) > 86400000) {
        try { await trash(f.id); } catch {}
      }
    }

    try { localStorage.setItem(LAST_KEY, String(Date.now())); } catch {}
  }

  // interactive: true のときだけログイン画面を出す（ボタンのタップから直接呼ぶこと）
  async function run({ interactive = false } = {}) {
    if (running) return false;
    if (!navigator.onLine) throw new Error('オフラインです。オンラインになってから同期してください');
    running = true;
    try {
      token = loadToken();
      if (!token) {
        if (!interactive) throw new Error('ログインが必要です');
        token = await requestToken();
      }
      await doSync();
      return true;
    } finally {
      running = false;
    }
  }

  function lastSync() { return Number(localStorage.getItem(LAST_KEY)) || 0; }

  return { run, signOut, preload, hasToken: () => !!loadToken(), lastSync };
})();
