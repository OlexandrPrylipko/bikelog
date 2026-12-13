/* BikeLOG · Google sign-in and cloud sync via Supabase (GitHub Pages build only).
   Without sign-in the app works locally, as before. After sign-in claude.use('db') returns a
   cloud-backed store with the same API the app uses inside claude.ai:
   db.doc('data/users/<uid>/garage').collection('items' | 'gear') and db.doc('data/users/<uid>/prefs').
   Everything is cached locally (works offline); changes wait in a queue and upload when online. */
(function () {
  if (window.claude || !window.supabase) return;          // inside claude.ai the built-in sync is used
  var SB_URL = "https://sexavqoshntqwspwkaen.supabase.co";
  var SB_KEY = "sb_publishable__IqVd3yBhEPmeHCcaMQrQw_2GxOZUxX";
  var TABLE = "bike_records", AUTH_KEY = "bikelog-auth";
  var CK = "bikelog.cloud.cache", QK = "bikelog.cloud.queue", SK = "bikelog.cloud.since", OK = "bikelog.cloud.owner";
  var APP_KEYS = ["bikelog-bikes-v2", "bikelog-gear-v2", "bikelog-sel-v2"];

  var sb = window.supabase.createClient(SB_URL, SB_KEY, {
    auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: AUTH_KEY }
  });
  var ls = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  function clone(v) { return JSON.parse(JSON.stringify(v == null ? {} : v)); }
  function timeout(p, ms, fb) { return Promise.race([p, new Promise(function (ok) { setTimeout(function () { ok(fb); }, ms); })]); }

  /* ---------- session ---------- */
  var user = null, readyDone = false;
  var ready = (async function () {
    try {
      var r = await timeout(sb.auth.getSession(), 6000, null);
      user = r && r.data && r.data.session ? r.data.session.user : null;
      if (!r) { var raw = ls.get(AUTH_KEY, null); user = raw && raw.user ? raw.user : null; }   // slow or no network: use the saved session
    } catch (e) { user = null; }
    if (/[?&](code|error)=/.test(location.search)) history.replaceState(null, "", location.pathname + location.hash);
    readyDone = true; return user;
  })();
  // restoring the session on start also fires SIGNED_IN: ignore events until getSession() is done,
  // otherwise the page reloads in a loop
  sb.auth.onAuthStateChange(function (ev, s) {
    if (!readyDone) return;
    var was = user && user.id; user = s && s.user ? s.user : null;
    if (ev === "SIGNED_IN" && !was && user) location.reload();
    notify();
  });

  /* ---------- state ---------- */
  var cache = ls.get(CK, { recs: {} }), queue = ls.get(QK, []);
  var status = { online: navigator.onLine, error: null, pending: queue.length, synced: false };
  var listeners = [], subs = {}, docSubs = [], primed = false;
  function saveCache() { ls.set(CK, cache); }
  function saveQueue() { ls.set(QK, queue); }
  function notify() { status.pending = queue.length; listeners.forEach(function (f) { try { f(status, user); } catch (e) {} }); }
  function key(col, id) { return col + "/" + id; }
  function pendingKeys() { var s = {}; queue.forEach(function (q) { s[key(q.col, q.id)] = 1; }); return s; }
  function all(col) { return Object.keys(cache.recs).map(function (k) { return cache.recs[k]; }).filter(function (r) { return r.col === col; }); }
  function snap(col) {
    var a = all(col);
    return {
      docs: a.filter(function (r) { return !r.deleted; }).map(function (r) { return { id: r.id, data: function () { return clone(r.data); } }; }),
      deleted: a.filter(function (r) { return r.deleted; }).map(function (r) { return r.id; }),
      metadata: { fromCache: !status.synced }
    };
  }
  function docSnap(col, id) {
    var r = cache.recs[key(col, id)];
    return { exists: !!(r && !r.deleted), data: function () { return clone(r && r.data); }, metadata: { fromCache: !status.synced } };
  }
  function emit(col) {
    if (!primed) return;
    if (col === "settings") { docSubs.forEach(function (d) { try { d.cb(docSnap(d.col, d.id)); } catch (e) {} }); return; }
    (subs[col] || []).forEach(function (cb) { try { cb(snap(col)); } catch (e) {} });
  }
  function emitAll() { Object.keys(subs).forEach(emit); emit("settings"); }
  function apply(r) {
    cache.recs[key(r.col, r.id)] = { col: r.col, id: r.id, data: r.data || {}, deleted: !!r.deleted, updated_at: r.updated_at || null };
  }

  /* ---------- write ---------- */
  function write(col, id, data, deleted) {
    var op = { col: col, id: String(id), data: data || {}, deleted: !!deleted };
    queue = queue.filter(function (q) { return !(q.col === op.col && q.id === op.id); });
    queue.push(op); saveQueue();
    apply({ col: op.col, id: op.id, data: op.data, deleted: op.deleted, updated_at: new Date().toISOString() }); saveCache();
    notify(); flush();
  }
  var flushing = false, retry = 0;
  async function flush() {
    if (flushing || !user || !navigator.onLine || !queue.length) return;
    flushing = true;
    try {
      var sent = queue.slice(0, 200);
      var rows = sent.map(function (q) { return { owner: user.id, col: q.col, id: q.id, data: q.data, deleted: q.deleted }; });
      var res = await sb.from(TABLE).upsert(rows, { onConflict: "owner,col,id" });
      if (res.error) throw res.error;
      // drop only the operations that were not replaced by newer ones while uploading
      queue = queue.filter(function (q) { return sent.indexOf(q) < 0; }); saveQueue();
      status.error = null;
    } catch (e) { status.error = (e && e.message) || String(e); }
    flushing = false; notify();
    // changes made while uploading: send them too
    if (queue.length) { clearTimeout(retry); retry = setTimeout(flush, status.error ? 10000 : 0); }
  }

  /* ---------- read ---------- */
  async function pull() {
    if (!user || !navigator.onLine) return null;
    var since = ls.get(SK, null), max = since, from = 0, pend = pendingKeys(), touched = {};
    try {
      for (;;) {
        var q = sb.from(TABLE).select("col,id,data,deleted,updated_at").eq("owner", user.id)
          .order("updated_at", { ascending: true }).range(from, from + 999);
        // small overlap so rows committed at the same moment are not missed (re-applying is harmless)
        if (since) q = q.gte("updated_at", new Date(Date.parse(since) - 5000).toISOString());
        var res = await q;
        if (res.error) throw res.error;
        res.data.forEach(function (r) {
          if (!pend[key(r.col, r.id)]) { apply(r); touched[r.col] = 1; }
          if (!max || r.updated_at > max) max = r.updated_at;
        });
        if (res.data.length < 1000) break;
        from += 1000;
      }
      if (max) ls.set(SK, max);
      saveCache(); status.error = null; status.synced = true;
      return touched;
    } catch (e) { status.error = (e && e.message) || String(e); return null; }
  }
  function live() {
    sb.channel("bikelog-" + user.id).on("postgres_changes",
      { event: "*", schema: "public", table: TABLE, filter: "owner=eq." + user.id },
      function (p) {
        var r = p.new && p.new.col ? p.new : null;
        if (!r || pendingKeys()[key(r.col, r.id)]) return;
        apply(r); saveCache(); emit(r.col);
      }).subscribe();
  }
  async function catchUp() { flush(); var t = await pull(); if (t) Object.keys(t).forEach(emit); notify(); }

  /* ---------- API like claude.use('db') ---------- */
  function colName(name) { return name === "items" ? "bikes" : name; }
  function collection(name) {
    var col = colName(name);
    return {
      onSnapshot: function (cb) {
        (subs[col] = subs[col] || []).push(cb);
        if (primed) setTimeout(function () { cb(snap(col)); });
        return function () { subs[col] = (subs[col] || []).filter(function (f) { return f !== cb; }); };
      },
      get: function () { return Promise.resolve(snap(col)); },
      doc: function (id) {
        return {
          set: async function (body) { write(col, id, clone(body), false); },
          delete: async function () { write(col, id, {}, true); }   // tombstone keeps no content
        };
      }
    };
  }
  var api = {
    doc: function (path) {
      if (/\/garage$/.test(path)) return { collection: collection };
      if (/\/prefs$/.test(path)) {
        var d = { col: "settings", id: "prefs" };
        return {
          onSnapshot: function (cb) {
            var s = { col: d.col, id: d.id, cb: cb }; docSubs.push(s);
            if (primed) setTimeout(function () { cb(docSnap(d.col, d.id)); });
            return function () { docSubs = docSubs.filter(function (x) { return x !== s; }); };
          },
          get: function () { return Promise.resolve(docSnap(d.col, d.id)); },
          set: async function (body) { write(d.col, d.id, clone(body), false); },
          delete: async function () { write(d.col, d.id, {}, true); }
        };
      }
      throw new Error("unknown doc " + path);
    }
  };

  var started = false;
  async function start() {
    if (started) return api;
    started = true;
    // another account was used on this device before: start from a clean cloud cache
    if (ls.get(OK, null) !== user.id) { cache = { recs: {} }; queue = []; saveCache(); saveQueue(); ls.del(SK); ls.set(OK, user.id); }
    // show the cloud copy first (so deletions from other devices are respected), then hand over to the app;
    // offline or slow network: start from the local cache
    await timeout(pull(), 8000, null);
    primed = true; emitAll();
    try { live(); } catch (e) {}
    flush(); notify();
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") catchUp(); });
    addEventListener("online", function () { status.online = true; catchUp(); });
    addEventListener("offline", function () { status.online = false; notify(); });
    setInterval(flush, 30000);
    return api;
  }

  /* ---------- photos: kept on this device (IndexedDB), and in Supabase Storage after sign-in ---------- */
  var BUCKET = "bikelog", UPQ = "bikelog.files.upq", UPD = "bikelog.files.uploaded";
  var idbP = null;
  function idb() {
    return idbP || (idbP = new Promise(function (ok, bad) {
      var r = indexedDB.open("bikelog-files", 1);
      r.onupgradeneeded = function () { r.result.createObjectStore("f"); };
      r.onsuccess = function () { ok(r.result); }; r.onerror = function () { bad(r.error); };
    }));
  }
  function idbDo(mode, fn) {
    return idb().then(function (d) { return new Promise(function (ok, bad) {
      var tx = d.transaction("f", mode), st = tx.objectStore("f"), req = fn(st);
      tx.oncomplete = function () { ok(req && req.result); }; tx.onerror = function () { bad(tx.error); };
    }); });
  }
  var fget = function (id) { return idbDo("readonly", function (st) { return st.get(id); }); };
  var fput = function (id, blob) { return idbDo("readwrite", function (st) { return st.put(blob, id); }); };
  var fdel = function (id) { return idbDo("readwrite", function (st) { return st.delete(id); }); };
  var fkeys = function () { return idbDo("readonly", function (st) { return st.getAllKeys(); }); };
  var urls = {}, upQ = ls.get(UPQ, []), uploadedF = ls.get(UPD, []), upBusy = false;
  async function pumpFiles() {
    if (upBusy || !user || !navigator.onLine) return;
    upBusy = true;
    try {
      // anything on this device that never reached the cloud (e.g. added before signing in)
      try { (await fkeys()).forEach(function (k) { if (uploadedF.indexOf(k) < 0 && upQ.indexOf(k) < 0) upQ.push(k); }); } catch (e) {}
      while (upQ.length && user && navigator.onLine) {
        var id = upQ[0], blob = await fget(id).catch(function () { return null; });
        if (blob) {
          var r = await sb.storage.from(BUCKET).upload(user.id + "/" + id, blob, { upsert: true, contentType: blob.type || "image/jpeg" });
          if (r.error && !/exists|Duplicate/i.test(r.error.message || "")) { status.error = "files: " + (r.error.message || r.error); break; }
        }
        upQ.shift(); ls.set(UPQ, upQ);
        if (uploadedF.indexOf(id) < 0) { uploadedF.push(id); ls.set(UPD, uploadedF); }
      }
    } catch (e) {}
    upBusy = false;
    if (upQ.length) setTimeout(pumpFiles, 15000);
  }
  var assetsApi = {
    upload: async function (blob) {
      var id = "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      await fput(id, blob);
      urls[id] = URL.createObjectURL(blob);
      upQ.push(id); ls.set(UPQ, upQ); pumpFiles();
      return { id: id, url: urls[id], sizeBytes: blob.size, contentType: blob.type };
    },
    delete: async function (id) {
      try { await fdel(id); } catch (e) {}
      if (urls[id]) { URL.revokeObjectURL(urls[id]); delete urls[id]; }
      upQ = upQ.filter(function (x) { return x !== id; }); ls.set(UPQ, upQ);
      if (user) { try { await sb.storage.from(BUCKET).remove([user.id + "/" + id]); } catch (e) {} }
    },
    list: async function () { var k = []; try { k = await fkeys(); } catch (e) {} return { assets: k.map(function (id) { return { id: id }; }), usage: {} }; }
  };
  // a picture's address: from this device, otherwise fetched once from the cloud and kept here
  window.BikelogFiles = {
    url: async function (id) {
      if (urls[id]) return urls[id];
      var blob = await fget(id).catch(function () { return null; });
      if (!blob) {
        await ready;
        if (!user) return null;
        var r = await sb.storage.from(BUCKET).download(user.id + "/" + id);
        if (r.error || !r.data) return null;
        blob = r.data; try { await fput(id, blob); } catch (e) {}
        if (uploadedF.indexOf(id) < 0) { uploadedF.push(id); ls.set(UPD, uploadedF); }
      }
      return (urls[id] = URL.createObjectURL(blob));
    }
  };

  window.claude = {
    use: async function (name) {
      if (name === "db") { await ready; return user ? start() : null; }
      if (name === "user") { await ready; return user ? { id: async function () { return user.id; } } : null; }
      if (name === "assets") { if (!window.indexedDB) return null; await ready; pumpFiles(); return assetsApi; }
      return null;
    }
  };
  addEventListener("online", function () { pumpFiles(); });

  window.BikelogCloud = {
    ready: ready,
    user: function () { return user; },
    status: function () { return status; },
    onStatus: function (f) { listeners.push(f); return function () { listeners = listeners.filter(function (x) { return x !== f; }); }; },
    signIn: async function () {
      var r = await sb.auth.signInWithOAuth({ provider: "google",
        options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: "select_account" } } });
      if (r.error) throw r.error;
    },
    // the data stays in the cloud; this device forgets the local copy so the next account starts clean
    signOut: async function () {
      try { await sb.auth.signOut({ scope: "local" }); } catch (e) {}
      [CK, QK, SK, OK, UPQ, UPD].concat(APP_KEYS).forEach(ls.del);
      try { await new Promise(function (ok) { var r = indexedDB.deleteDatabase("bikelog-files"); r.onsuccess = r.onerror = r.onblocked = function () { ok(); }; }); } catch (e) {}
      location.reload();
    },
    flush: flush
  };
})();
