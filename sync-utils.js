// ==========================================================================
//  Posting Manager — sync snapshot / fingerprint / diff utilities (Steps 1b-3)
//  Pure logic, no DOM/localStorage: loadable in browser (window.PostgldSync)
//  and in Node tests (module.exports).
// ==========================================================================
(function (global) {
  'use strict';

  function hashText(text) {
    var hash = 2166136261;
    var s = String(text == null ? '' : text);
    for (var i = 0; i < s.length; i++) {
      hash ^= s.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  // Photo bodies never enter fingerprints/snapshots: length + content hash only.
  function imageMarker(value) {
    var s = value == null ? '' : String(value);
    if (!s) return '';
    // Already a marker (e.g. restored base snapshot), or a server-hash
    // marker for a Drive-migrated photo whose body we may not hold (2c).
    if (/^img:\d+:[0-9a-z]+$/.test(s)) return s;
    if (/^imghash:.+$/.test(s)) return s;
    return 'img:' + s.length + ':' + hashText(s);
  }

  function stableStringify(value) {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) {
      return '[' + value.map(stableStringify).join(',') + ']';
    }
    if (typeof value === 'object') {
      var keys = Object.keys(value).sort();
      var parts = [];
      for (var i = 0; i < keys.length; i++) {
        if (value[keys[i]] === undefined) continue;
        parts.push(JSON.stringify(keys[i]) + ':' + stableStringify(value[keys[i]]));
      }
      return '{' + parts.join(',') + '}';
    }
    return JSON.stringify(value);
  }

  function str(v) { return v == null ? '' : String(v); }
  function bool(v) {
    return v === true || String(v).toUpperCase() === 'TRUE' || String(v) === '1';
  }

  var ACTING_TYPES = { 'acting': 1, 'continue-acting': 1 };

  // ---- colleague identity (title-insensitive) -----------------------------
  // Posting notices prefix the same colleague inconsistently (Miss / Ms /
  // Mrs / Mr / Dr, with or without a period). Identity is the bare name:
  // titles never distinguish people. The persisted Colleagues Person ID is
  // NOT re-derived from the name here — existing rows keep their ID (see
  // buildOps: base/server ID wins); identity resolution only decides which
  // existing colleague a name variant belongs to.
  var TITLE_RE = /^(?:miss|ms|mrs|mr|dr|madam)\.?\s+/i;
  var TITLE_PAREN_RE = /^\(\s*(?:miss|ms|mrs|mr|dr|madam)\.?\s*\)\s*/i;
  var TITLE_SUFFIX_RE = /^(.+?)[,\s]+\(?\s*(?:miss|ms|mrs|mr|dr|madam)\.?\s*\)?\s*$/i;

  // Bare display name: strip a leading/trailing title token only when a
  // real name follows/precedes it. 'Miss' alone, 'Mistry', 'Drake' etc.
  // are untouched (title must be a separate token).
  function stripTitlePrefix(name) {
    var n = str(name).trim().replace(/\s+/g, ' ');
    if (!n) return '';
    var m = n.match(TITLE_SUFFIX_RE);
    // Suffix form 'CHAN Wai-man, Miss' / 'CHAN Wai-man (Ms)': only when the
    // part before the title still looks like a name (has a letter and is
    // not itself just a title).
    if (m && /[A-Za-z\u00C0-\u024F\u4E00-\u9FFF]/.test(m[1]) &&
        !/^(?:miss|ms|mrs|mr|dr|madam)\.?$/i.test(m[1].trim())) {
      n = m[1].trim().replace(/,$/, '').trim();
    }
    n = n.replace(TITLE_PAREN_RE, '').trim();
    var stripped = n.replace(TITLE_RE, '').trim();
    // Never strip down to nothing / a lone initial-less fragment.
    if (stripped && /[A-Za-z\u00C0-\u024F\u4E00-\u9FFF]/.test(stripped)) n = stripped;
    return n;
  }

  function barePersonName(name) { return stripTitlePrefix(name); }

  // Canonical colleague title (稱謂): stored/displayed separately from the
  // bare name; never part of identity. Known titles canonicalise
  // (ms. -> Ms, MRS -> Mrs); free text is kept trimmed as entered.
  var TITLE_CANON = { miss:'Miss', ms:'Ms', mrs:'Mrs', mr:'Mr', dr:'Dr', madam:'Madam' };
  function normaliseTitle(title) {
    var t = str(title).trim().replace(/\s+/g, ' ').replace(/^\(|\)$/g, '').trim();
    if (!t) return '';
    var key = t.toLowerCase().replace(/\.$/, '');
    return TITLE_CANON[key] || t;
  }
  // Title carried by a combined name in any recognised form, else ''.
  function extractTitle(name) {
    var n = str(name).trim().replace(/\s+/g, ' ');
    if (!n) return '';
    var m = n.match(/^\(\s*(miss|ms|mrs|mr|dr|madam)\.?\s*\)\s+\S/i) ||
            n.match(/^(miss|ms|mrs|mr|dr|madam)\.?\s+\S/i) ||
            n.match(/\S[,\s]+\(?\s*(miss|ms|mrs|mr|dr|madam)\.?\s*\)?\s*$/i);
    if (!m) return '';
    // 'Miss' alone / suffix-only fragments are not a title+name pair.
    if (!stripTitlePrefix(n) || stripTitlePrefix(n) === n) return '';
    return normaliseTitle(m[1]);
  }
  function splitTitleName(name) {
    return { title: extractTitle(name), name: stripTitlePrefix(name) };
  }
  // Display form: 'Miss CHAN Wai-man'. Explicit title wins; otherwise a
  // title embedded in the name is used. Bare only when unknown.
  function composeDisplayName(title, name) {
    var bare = stripTitlePrefix(name);
    var t = normaliseTitle(title) || extractTitle(name);
    return t && bare ? t + ' ' + bare : bare;
  }

  // Case/space/punctuation-insensitive identity key of the bare name:
  // 'Miss CHAN Wai-man' = 'Ms. Chan Wai man' = 'CHAN Wai-man'.
  function personIdentityKey(name) {
    return stripTitlePrefix(name).toLowerCase()
      .replace(/[^a-z0-9\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
  }

  function samePersonName(a, b) {
    var ka = personIdentityKey(a), kb = personIdentityKey(b);
    return !!ka && ka === kb;
  }

  function normaliseDate(v) {
    var s = str(v).trim();
    var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    if (m) return m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
    m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    return s;
  }

  function normaliseIssues(v) {
    var arr = v;
    if (typeof v === 'string') {
      var t = v.trim();
      if (!t) return '';
      if (t.charAt(0) === '[') {
        try { arr = JSON.parse(t); } catch (e) { return t; }
      } else return t;
    }
    if (!Array.isArray(arr)) return str(arr || '');
    return arr.map(function(i) {
      return typeof i === 'object' ? stableStringify(i) : String(i);
    }).sort().join(';');
  }

  function normaliseRecord(r) {
    r = r || {};
    var remarkType = str(r.remarkType || r.parsedRemarkType || r.remark_type || '');
    var validationIssues = normaliseIssues(r.validationIssues);
    return {
      id: str(r._movementId || r.movementId || r.id || ''),
      // Canonical snapshot name is the bare name: a notice saying 'Ms X'
      // vs 'Miss X' is the same colleague and must not diff/conflict.
      name: stripTitlePrefix(r.name),
      from_post: str(r.from_post),
      from_dept: str(r.from_dept),
      to_post: str(r.to_post),
      to_dept: str(r.to_dept),
      date: normaliseDate(r.dateISO || r.date),
      remark: str(r.remark),
      posting_notice: str(r.posting_notice),
      supersededFlag: bool(r.supersededFlag),
      cancelledFlag: bool(r.cancelledFlag),
      actingFlag: bool(r.actingFlag) || !!ACTING_TYPES[remarkType],
      remarkType: remarkType,
      reviewStatus: str(r.reviewStatus || 'unreviewed'),
      validationStatus: str(r.validationStatus || 'ok'),
      validationIssues: str(validationIssues || ''),
      sourceType: str(r.sourceType || ''),
      noticeStatus: str(r.noticeStatus || ''),
      noticeSupersededBy: str(r.noticeSupersededBy || ''),
      personId: str(r.personId || ''),
      fromPostId: str(r.fromPostId || ''),
      fromDeptId: str(r.fromDeptId || ''),
      toPostId: str(r.toPostId || ''),
      toDeptId: str(r.toDeptId || ''),
      noticeId: str(r.noticeId || ''),
      version: parseInt(r.version, 10) || 0
    };
  }

  function recordKey(r) {
    var n = normaliseRecord(r);
    if (n.id) return 'id:' + n.id;
    return 'core:' + [n.name, n.date, n.posting_notice, n.to_post, n.to_dept, n.from_post, n.from_dept].join('\0');
  }

  // User-authored core of a movement. Everything else on a normalised
  // record is derived or a default (validation status/issues, notice
  // status, remark type / acting flag parsed from the remark, review /
  // source defaults, person/post/notice IDs resolved locally, version):
  // the base snapshot (from the Sheet, often blank) and the local
  // snapshot (enriched from the canonical stores) routinely disagree on
  // those for the SAME movement. Comparing full records therefore made
  // untouched id-less movements look "changed" and blocked every save
  // (screenshot 2026-12-15). Title is likewise display-only: name is
  // already bare here.
  var MOVEMENT_CORE_FIELDS = ['name', 'from_post', 'from_dept', 'to_post',
    'to_dept', 'date', 'posting_notice', 'remark',
    'supersededFlag', 'cancelledFlag'];
  function movementCore(record) {
    var n = normaliseRecord(record);
    var core = {};
    MOVEMENT_CORE_FIELDS.forEach(function(f) { core[f] = n[f]; });
    return core;
  }
  function movementCoreKey(record) {
    return stableStringify(movementCore(record));
  }

  function cleanMap(map, transform) {
    var out = {};
    Object.keys(map || {}).sort().forEach(function (key) {
      var v = map[key];
      if (transform) v = transform(v, key);
      if (v === '' || v === null || v === undefined || v === false) return;
      if (typeof v === 'object' && Object.keys(v).length === 0) return;
      out[key] = v;
    });
    return out;
  }

  function cleanMetaMap(map) {
    return cleanMap(map, function (v) {
      if (!v || typeof v !== 'object') return str(v);
      var out = {};
      Object.keys(v).sort().forEach(function (k) {
        var val = v[k];
        if (val === '' || val === null || val === undefined || val === false) return;
        out[k] = typeof val === 'object' ? JSON.parse(stableStringify(val)) : val;
      });
      return out;
    });
  }

  // Merge person-keyed maps (nicknames/notes/images/colleaguesMeta) whose
  // keys are title variants of one colleague ('Miss CHAN…' + 'Ms CHAN…'
  // rows already in the Sheet) into one entry keyed by the bare name.
  // Nothing is deleted server-side: this is the client's canonical view.
  // Canonical-row precedence (whose Person ID / version ops target):
  // a row carrying Drive photo identity (ImageHash/ImageFileId) wins,
  // then higher ImageVersion, then higher Version, then the bare-name
  // row, then key order. Nickname/notes/photo come from that row first,
  // falling back to any non-empty variant value, so a photo or nickname
  // stored under either title survives the merge.
  function canonicalPersonMaps(s, imageTransform) {
    var cats = ['nicknames', 'notes', 'images', 'colleaguesMeta'];
    var groups = {};  // identityKey -> {keys:[], display:''}
    cats.forEach(function(cat) {
      Object.keys(s[cat] || {}).forEach(function(key) {
        var idk = personIdentityKey(key);
        if (!idk) return;
        if (!groups[idk]) groups[idk] = { keys: [] };
        if (groups[idk].keys.indexOf(key) === -1) groups[idk].keys.push(key);
      });
    });
    var out = { nicknames: {}, notes: {}, images: {}, colleaguesMeta: {} };
    Object.keys(groups).forEach(function(idk) {
      var keys = groups[idk].keys.slice().sort();
      var bareKeys = keys.filter(function(k) { return stripTitlePrefix(k) === k.trim(); });
      var display = bareKeys.length ? bareKeys[0].trim() : stripTitlePrefix(keys[0]);
      var metaOf = function(k) { return (s.colleaguesMeta || {})[k] || {}; };
      var ranked = keys.slice().sort(function(a, b) {
        var ma = metaOf(a), mb = metaOf(b);
        var score = function(m) {
          return ((m.imageHash || m.imageFileId) ? 4 : 0) +
            ((parseInt(m.imageVersion, 10) || 0) > 0 ? 2 : 0) +
            ((parseInt(m.version, 10) || 0) > 0 ? 1 : 0);
        };
        if (score(mb) !== score(ma)) return score(mb) - score(ma);
        var iv = (parseInt(mb.imageVersion, 10) || 0) - (parseInt(ma.imageVersion, 10) || 0);
        if (iv) return iv;
        var vv = (parseInt(mb.version, 10) || 0) - (parseInt(ma.version, 10) || 0);
        if (vv) return vv;
        var ba = bareKeys.indexOf(a) >= 0 ? 0 : 1;
        var bb = bareKeys.indexOf(b) >= 0 ? 0 : 1;
        if (ba !== bb) return ba - bb;
        return a < b ? -1 : 1;
      });
      // colleaguesMeta: winner's identity/version, fill blanks from others.
      var meta = {};
      ranked.forEach(function(k) {
        var m = metaOf(k);
        Object.keys(m).forEach(function(f) {
          if (meta[f] === undefined || meta[f] === '' || meta[f] === null) meta[f] = m[f];
        });
      });
      // Version tokens belong to the canonical (winner) row only.
      var winnerMeta = metaOf(ranked[0]);
      if (winnerMeta.version !== undefined) meta.version = winnerMeta.version;
      if (winnerMeta.imageVersion !== undefined) meta.imageVersion = winnerMeta.imageVersion;
      // Title: explicit meta value (canonical row first via ranked fill)
      // wins; otherwise derive from a variant key ('Miss CHAN…' row).
      meta.title = normaliseTitle(meta.title);
      if (!meta.title) delete meta.title;
      // Derived-from-variant-key title is display/backfill hint only,
      // kept apart from the explicit stored title so old-GAS snapshots
      // (no Title column) are not mistaken for Title support.
      delete meta.titleDerived;
      if (!meta.title) {
        for (var ti = 0; ti < ranked.length; ti++) {
          var derived = extractTitle(ranked[ti]);
          if (derived) { meta.titleDerived = derived; break; }
        }
      }
      if (Object.keys(meta).length) out.colleaguesMeta[display] = meta;
      ['nicknames', 'notes'].forEach(function(cat) {
        for (var i = 0; i < ranked.length; i++) {
          var v = (s[cat] || {})[ranked[i]];
          if (v !== undefined && v !== '' && v !== null) { out[cat][display] = v; break; }
        }
      });
      var image = '';
      for (var j = 0; j < ranked.length; j++) {
        var iv2 = (s.images || {})[ranked[j]];
        if (iv2) { image = iv2; break; }
      }
      if (!image) {
        // No winner image: prefer a Drive marker over a legacy body.
        var vals = keys.map(function(k) { return (s.images || {})[k]; }).filter(Boolean);
        image = vals.filter(function(v) { return /^imghash:/.test(str(v)); })[0] || vals[0] || '';
      }
      if (image) out.images[display] = imageTransform ? imageTransform(image) : image;
    });
    return out;
  }

  // Canonical snapshot shape used for fingerprint, base storage and diff.
  // options.imagePresenceOnly: collapse photos to presence without hashing
  // bodies (content fingerprint/diff only need presence; hashing every
  // base64 body per check was a measurable freeze with many photos).
  function normaliseSnapshot(snapshot, options) {
    var s = snapshot || {};
    var presenceOnly = !!(options && options.imagePresenceOnly);
    var records = (s.records || []).map(normaliseRecord);
    // Precompute sort keys once (comparator previously re-stringified both
    // records on every comparison: O(n log n) stableStringify calls).
    var decorated = records.map(function (r) {
      return { r: r, k: recordKey(r) + '\0' + stableStringify(r) };
    });
    decorated.sort(function (a, b) { return a.k < b.k ? -1 : (a.k > b.k ? 1 : 0); });
    records = decorated.map(function (d) { return d.r; });
    var personMaps = canonicalPersonMaps(s, function (v) {
      return presenceOnly ? (v ? 'photo' : '') : imageMarker(v);
    });
    return {
      records: records,
      nicknames: cleanMap(personMaps.nicknames),
      notes: cleanMap(personMaps.notes),
      images: cleanMap(personMaps.images),
      roleNotes: cleanMap(s.roleNotes),
      overrides: cleanMap(s.overrides),
      supersessionLinks: cleanMetaMap(s.supersessionLinks),
      movementSupersessionLinks: cleanMetaMap(s.movementSupersessionLinks),
      adminOverrides: cleanMap(s.adminOverrides),
      actingTagOverrides: cleanMap(s.actingTagOverrides),
      colleaguesMeta: cleanMetaMap(personMaps.colleaguesMeta),
      postsMeta: cleanMetaMap(s.postsMeta),
      noticesMeta: cleanMetaMap(s.noticesMeta)
    };
  }

  // Content-only view for fingerprint/conflict detection (Step 3 fix for
  // the false-conflict banner: same revision + same count but every record
  // "changed"). Concurrency tokens (record/meta Version, ImageVersion),
  // Drive photo identity (ImageFileId/ImageThumbFileId/ImageHash — the
  // images map already carries photo presence) and purely derived fields
  // (validation status/issues, record-level notice status, post
  // holder/since) must never make identical content look different: local
  // meta is routinely stale/zero after reload, a snapshot save, migration
  // or a delta save, while cloud meta carries Version=1+ and Drive IDs.
  // normaliseSnapshot itself is unchanged: base snapshots keep versions
  // for buildOps baseVersion. Photo identity collapses to presence: a
  // local body marker and the server imghash marker for the same photo
  // cannot string-match, and a genuinely replaced photo is caught by the
  // per-op conflict path on delta save, not by this banner.
  var CONTENT_STRIP_RECORD = ['version', 'validationStatus',
    'validationIssues', 'noticeStatus', 'noticeSupersededBy'];
  var CONTENT_STRIP_META = {
    colleaguesMeta: ['version', 'imageVersion', 'imageFileId',
                     'imageThumbFileId', 'imageHash',
                     // Derived from the title prefix (Miss vs Ms): identity
                     // noise, never a content difference.
                     'inferredRank', 'titleDerived'],
    postsMeta: ['version', 'holder', 'since'],
    noticesMeta: ['version']
  };
  function contentSnapshot(snapshot) {
    var snap = normaliseSnapshot(snapshot, { imagePresenceOnly: true });
    snap.records = snap.records.map(function(r) {
      var out = {};
      Object.keys(r).forEach(function(k) {
        if (CONTENT_STRIP_RECORD.indexOf(k) === -1) out[k] = r[k];
      });
      return out;
    });
    Object.keys(CONTENT_STRIP_META).forEach(function(cat) {
      var strip = CONTENT_STRIP_META[cat];
      Object.keys(snap[cat] || {}).forEach(function(key) {
        var meta = snap[cat][key];
        if (!meta || typeof meta !== 'object') return;
        var out = {};
        Object.keys(meta).forEach(function(k) {
          if (strip.indexOf(k) === -1) out[k] = meta[k];
        });
        snap[cat][key] = out;
      });
      snap[cat] = cleanMetaMap(snap[cat]);
    });
    // Link objects may carry version tokens too.
    ['supersessionLinks', 'movementSupersessionLinks'].forEach(function(cat) {
      Object.keys(snap[cat] || {}).forEach(function(key) {
        var meta = snap[cat][key];
        if (meta && typeof meta === 'object') delete meta.version;
      });
      snap[cat] = cleanMetaMap(snap[cat]);
    });
    Object.keys(snap.images || {}).forEach(function(name) {
      snap.images[name] = snap.images[name] ? 'photo' : '';
    });
    snap.images = cleanMap(snap.images);
    return snap;
  }

  function fingerprintSnapshot(snapshot) {
    return 'v3:' + hashText(stableStringify(contentSnapshot(snapshot)));
  }

  var METADATA_CATEGORIES = [
    'nicknames', 'notes', 'images', 'roleNotes', 'overrides',
    'supersessionLinks', 'movementSupersessionLinks',
    'adminOverrides', 'actingTagOverrides',
    'colleaguesMeta', 'postsMeta', 'noticesMeta'
  ];

  function diffMetadata(local, cloud) {
    var byCategory = {};
    var total = 0;
    METADATA_CATEGORIES.forEach(function (cat) {
      var a = local[cat] || {};
      var b = cloud[cat] || {};
      var keys = {};
      Object.keys(a).forEach(function (k) { keys[k] = 1; });
      Object.keys(b).forEach(function (k) { keys[k] = 1; });
      var n = 0;
      Object.keys(keys).forEach(function (k) {
        if (stableStringify(a[k] === undefined ? null : a[k]) !==
            stableStringify(b[k] === undefined ? null : b[k])) n++;
      });
      byCategory[cat] = n;
      total += n;
    });
    return { byCategory: byCategory, total: total };
  }

  // Multiset-aware record diff: exact matches cancel first, remaining records
  // sharing a key pair up as "changed", leftovers are only-local / only-cloud.
  function diffRecords(localRecords, cloudRecords) {
    // Exact user-authored-core matches cancel first, whatever the ID /
    // derived-field state on each side: an id-less Sheet row and its
    // locally enriched twin are the same movement, not a change.
    var cloudByCore = {};
    cloudRecords.forEach(function(r) {
      var key = movementCoreKey(r);
      if (!cloudByCore[key]) cloudByCore[key] = [];
      cloudByCore[key].push(r);
    });
    var localRest = [];
    localRecords.forEach(function(r) {
      var bucket = cloudByCore[movementCoreKey(r)];
      if (bucket && bucket.length) bucket.pop(); else localRest.push(r);
    });
    var cloudRest = [];
    Object.keys(cloudByCore).forEach(function(k) {
      cloudByCore[k].forEach(function(r) { cloudRest.push(r); });
    });
    localRecords = localRest; cloudRecords = cloudRest;
    function bucket(records) {
      var map = {};
      records.forEach(function (r) {
        var k = recordKey(r);
        if (!map[k]) map[k] = [];
        map[k].push(stableStringify(r));
      });
      return map;
    }
    var localByKey = bucket(localRecords);
    var cloudByKey = bucket(cloudRecords);
    var keys = {};
    Object.keys(localByKey).forEach(function (k) { keys[k] = 1; });
    Object.keys(cloudByKey).forEach(function (k) { keys[k] = 1; });

    var onlyLocal = 0, onlyCloud = 0, changed = 0;
    Object.keys(keys).forEach(function (k) {
      var local = (localByKey[k] || []).slice();
      var cloud = (cloudByKey[k] || []).slice();
      // Cancel exact matches.
      for (var i = local.length - 1; i >= 0; i--) {
        var j = cloud.indexOf(local[i]);
        if (j >= 0) { local.splice(i, 1); cloud.splice(j, 1); }
      }
      var paired = Math.min(local.length, cloud.length);
      changed += paired;
      onlyLocal += local.length - paired;
      onlyCloud += cloud.length - paired;
    });
    return { onlyLocal: onlyLocal, onlyCloud: onlyCloud, changed: changed };
  }

  function diffSnapshots(localSnapshot, cloudSnapshot, baseSnapshot) {
    // Content-only: version tokens / derived fields / Drive identity are
    // not differences (see contentSnapshot). Genuine edits still diff.
    var local = contentSnapshot(localSnapshot);
    var cloud = contentSnapshot(cloudSnapshot);
    var rec = diffRecords(local.records, cloud.records);
    var meta = diffMetadata(local, cloud);
    var result = {
      localCount: local.records.length,
      cloudCount: cloud.records.length,
      onlyLocal: rec.onlyLocal,
      onlyCloud: rec.onlyCloud,
      changed: rec.changed,
      metadata: meta.byCategory,
      metadataTotal: meta.total
    };
    if (baseSnapshot) {
      var base = contentSnapshot(baseSnapshot);
      var dl = diffRecords(local.records, base.records);
      var dc = diffRecords(cloud.records, base.records);
      result.localChangedSinceBase = dl.onlyLocal + dl.onlyCloud + dl.changed +
        diffMetadata(local, base).total;
      result.cloudChangedSinceBase = dc.onlyLocal + dc.onlyCloud + dc.changed +
        diffMetadata(cloud, base).total;
    }
    return result;
  }


  // ---- Step 2b: diff(base, local) -> delta ops ------------------------------
  // Field-level patches keyed by sheet header names (server allowlist).
  // Derived fields (noticeStatus, holder/since, movement count) are excluded:
  // they are recomputed, never patched. Photo bodies are supplied by the
  // caller via options.imageBodies[name]; snapshots only carry markers.
  var MOVEMENT_FIELDS = [
    ['name', 'Name'], ['from_post', 'From Post'], ['from_dept', 'From Dept'],
    ['to_post', 'To Post'], ['to_dept', 'To Dept'], ['date', 'Effective Date'],
    ['posting_notice', 'PN No.'], ['remarkType', 'Remark Type'],
    ['remark', 'Raw Remark'], ['personId', 'Person ID'],
    ['fromPostId', 'From Post ID'], ['fromDeptId', 'From Dept ID'],
    ['toPostId', 'To Post ID'], ['toDeptId', 'To Dept ID'],
    ['noticeId', 'Notice ID'], ['sourceType', 'Source Type'],
    ['reviewStatus', 'Review Status'], ['validationStatus', 'Validation Status'],
    ['validationIssues', 'Validation Issues']
  ];
  function movementPatch(baseRec, localRec) {
    var patch = {}, baseValues = {}, localValues = {};
    MOVEMENT_FIELDS.forEach(function(pair) {
      var b = baseRec ? baseRec[pair[0]] : '';
      var l = localRec ? localRec[pair[0]] : '';
      if (!baseRec || String(b) !== String(l)) {
        patch[pair[1]] = pair[0] === 'date' ? normaliseDate(l) : l;
        baseValues[pair[1]] = b; localValues[pair[1]] = l;
      }
    });
    [['supersededFlag', 'Superseded'], ['cancelledFlag', 'Cancelled'], ['actingFlag', 'Acting Flag']]
      .forEach(function(pair) {
        var b = baseRec ? !!baseRec[pair[0]] : false;
        var l = localRec ? !!localRec[pair[0]] : false;
        if (!baseRec || b !== l) {
          patch[pair[1]] = l ? 'TRUE' : 'FALSE';
          baseValues[pair[1]] = b; localValues[pair[1]] = l;
        }
      });
    return { patch: patch, baseValues: baseValues, localValues: localValues };
  }
  function metaPatch(pairs, baseObj, localObj) {
    var patch = {}, baseValues = {}, localValues = {};
    pairs.forEach(function(pair) {
      var b = baseObj ? str(baseObj[pair[0]]) : '';
      var l = localObj ? str(localObj[pair[0]]) : '';
      if (!baseObj || b !== l) {
        patch[pair[1]] = l; baseValues[pair[1]] = b; localValues[pair[1]] = l;
      }
    });
    return { patch: patch, baseValues: baseValues, localValues: localValues };
  }
  function personView(snap, name) {
    var meta = (snap.colleaguesMeta || {})[name];
    var has = meta || (snap.nicknames || {})[name] !== undefined ||
      (snap.notes || {})[name] !== undefined || (snap.images || {})[name] !== undefined;
    if (!has) return null;
    return {
      personId: meta ? str(meta.personId) : '',
      nickname: str((snap.nicknames || {})[name]),
      notes: str((snap.notes || {})[name]),
      contactUrl: meta ? str(meta.contactUrl) : '',
      title: meta ? (normaliseTitle(meta.title) || normaliseTitle(meta.titleDerived)) : '',
      // Presence of the property means the server snapshot carried the
      // Title column (new GAS); absent = old GAS, do not patch Title.
      titleSupported: !!(meta && Object.prototype.hasOwnProperty.call(meta, 'title')),
      inferredRank: meta ? str(meta.inferredRank) : '',
      imageFilename: meta ? str(meta.imageFilename) : '',
      imageMarker: str((snap.images || {})[name]),
      imageFileId: meta ? str(meta.imageFileId) : '',
      imageHash: meta ? str(meta.imageHash) : '',
      version: meta ? (parseInt(meta.version, 10) || 0) : 0,
      imageVersion: meta ? (parseInt(meta.imageVersion, 10) || 0) : 0
    };
  }
  function postView(snap, key) {
    var meta = (snap.postsMeta || {})[key];
    var has = meta || (snap.roleNotes || {})[key] !== undefined ||
      (snap.overrides || {})[key] !== undefined;
    if (!has) return null;
    var parts = key.split('||');
    return {
      postId: meta ? str(meta.postId) : '',
      title: parts[0] || '', department: parts[1] || '',
      rankGroup: meta ? str(meta.rankGroup) : '',
      status: (snap.overrides || {})[key] === 'deleted' ? 'deleted'
        : (meta ? str(meta.status) || 'active' : 'active'),
      roleNote: str((snap.roleNotes || {})[key]),
      version: meta ? (parseInt(meta.version, 10) || 0) : 0
    };
  }
  function noticeView(snap, pn) {
    var meta = (snap.noticesMeta || {})[pn];
    if (!meta) return null;
    return {
      noticeId: str(meta.noticeId), status: str(meta.status),
      supersededBy: str(meta.supersededBy), reviewStatus: str(meta.reviewStatus),
      sourceFile: str(meta.sourceFile),
      version: parseInt(meta.version, 10) || 0
    };
  }
  function linkEdges(snap) {
    var edges = {};
    Object.keys(snap.supersessionLinks || {}).forEach(function(nid) {
      var link = snap.supersessionLinks[nid] || {};
      if (link.supersededByNoticeId) {
        edges['notice|' + nid + '|' + link.supersededByNoticeId] =
          { kind: 'notice', fromId: nid, toId: String(link.supersededByNoticeId) };
      }
      (link.supersedesNoticeIds || []).forEach(function(oldId) {
        edges['notice|' + oldId + '|' + nid] =
          { kind: 'notice', fromId: String(oldId), toId: nid };
      });
    });
    Object.keys(snap.movementSupersessionLinks || {}).forEach(function(mid) {
      var link = snap.movementSupersessionLinks[mid] || {};
      if (link.supersededByMovementId) {
        edges['movement|' + mid + '|' + link.supersededByMovementId] =
          { kind: 'movement', fromId: mid, toId: String(link.supersededByMovementId) };
      }
    });
    return edges;
  }
  function buildOps(baseSnapshot, localSnapshot, options) {
    options = options || {};
    var base = normaliseSnapshot(baseSnapshot);
    var local = normaliseSnapshot(localSnapshot);
    var ops = [], unsupported = [], unsupportedDetails = [], idAssignments = [];
    var seq = 0;
    function nextOpId(entityType, entityId) {
      seq++;
      if (options.idGen) return options.idGen(entityType, entityId, seq);
      return 'op-' + hashText(entityType + '|' + entityId + '|' + seq + '|' +
        stableStringify(local).length);
    }
    function push(op) { op.opId = nextOpId(op.entityType, op.entityId); ops.push(op); }

    // Movements. ID-keyed records delta-sync directly. Records without
    // a usable ID need care (screenshot 2026-12-15: whole save blocked
    // with 'movements without ID changed'):
    //  - Legacy Sheet rows can have a blank Movement ID. The local
    //    snapshot enriches them from the canonical stores (resolved
    //    person/post/notice IDs, validation, defaults) while the base
    //    snapshot carries Sheet blanks, and title-variant names
    //    ('Miss CHAN…' vs bare canonical 'CHAN…') broke canonical
    //    resolution so no ID was borrowed either. Comparing full
    //    records made untouched rows look changed.
    //  - So id-less comparison uses the user-authored core only
    //    (movementCore): derived/display-only differences never count.
    //  - Exact core matches cancel (same movement, ID missing on one
    //    side). A local record paired with a base id-less record is a
    //    genuine edit delta cannot target: reported precisely in
    //    unsupportedDetails (never silently dropped, never turned into
    //    a duplicate create) so the caller can partial-save the rest.
    //    Paired with a base record that HAS an ID, the edit patches
    //    that ID. An unpaired local record is a local creation: it gets
    //    a deterministic ID and a create op (retry-safe: GAS no-ops an
    //    identical patch). An unpaired base id-less record is a
    //    deletion delta cannot target, likewise reported.
    function byId(records) {
      var map = {};
      records.forEach(function(r) { if (r.id) map[r.id] = r; });
      return map;
    }
    var baseMov = byId(base.records), localMov = byId(local.records);
    function movLabel(r) {
      return r.name + (r.date ? ' ' + r.date : '') +
        (r.posting_notice ? ' PN ' + r.posting_notice : '');
    }
    var pairKeys = [
      function(r) { return [r.name, r.date, r.posting_notice].join('\0'); },
      function(r) { return [r.name, r.posting_notice, r.to_post].join('\0'); },
      function(r) { return [r.name, r.date, r.to_post].join('\0'); }
    ];
    function pairMatch(a, b) {
      return pairKeys.some(function(k) { return k(a) === k(b); });
    }
    var baseNoId = base.records.filter(function(r) { return !r.id; });
    // Local records needing classification: no ID, or an ID the base
    // does not know (locally derived hash) that may really be a base
    // record whose ID is blank/lost locally.
    var classify = local.records.filter(function(r) {
      return !r.id || !baseMov[r.id];
    });
    var consumedLocalIds = {};   // local IDs handled below, skip in ID loop
    var matchedBaseIds = {};     // base IDs matched below, not deletions
    var baseNoIdPool = baseNoId.slice();
    var baseIdPool = base.records.filter(function(r) { return r.id; });
    var localPool = [];
    var coreIndex = [baseNoIdPool, baseIdPool].map(function(pool) {
      var map = {};
      pool.forEach(function(r) {
        var k = movementCoreKey(r);
        if (!map[k]) map[k] = [];
        map[k].push(r);
      });
      return map;
    });
    classify.forEach(function(l) {
      var coreKey = movementCoreKey(l);
      for (var p = 0; p < coreIndex.length; p++) {
        var bucket = coreIndex[p][coreKey];
        if (bucket && bucket.length) {
          var matched = bucket.pop();
          var pool = p === 0 ? baseNoIdPool : baseIdPool;
          pool.splice(pool.indexOf(matched), 1);
          if (l.id) consumedLocalIds[l.id] = 1;
          if (matched.id) matchedBaseIds[matched.id] = 1;
          return;
        }
      }
      localPool.push(l);
    });
    // Genuine edits: pair leftovers by identity keys.
    var editedNoId = [], editedWithId = [];
    pairKeys.forEach(function(keyFn, keyIndex) {
      for (var li = localPool.length - 1; li >= 0; li--) {
        var l = localPool[li], lk = keyFn(l), hit = null, hitPool = null;
        // Redirecting an edit onto a known server ID requires the
        // strongest identity (name+date+PN, the manual/AI dedup key);
        // broader keys only pair id-less rows, where pairing is the
        // safe direction (precise block, never a duplicate create).
        var pools = keyIndex === 0 ? [baseNoIdPool, baseIdPool] : [baseNoIdPool];
        pools.forEach(function(pool) {
          if (hit) return;
          for (var bi = 0; bi < pool.length; bi++) {
            if (keyFn(pool[bi]) === lk) {
              hit = pool.splice(bi, 1)[0]; hitPool = pool; break;
            }
          }
        });
        if (!hit) continue;
        localPool.splice(li, 1);
        if (l.id) consumedLocalIds[l.id] = 1;
        if (hit.id) { matchedBaseIds[hit.id] = 1; editedWithId.push({ base: hit, local: l }); }
        else editedNoId.push({ base: hit, local: l });
      }
    });
    editedWithId.forEach(function(e) {
      var diff = movementPatch(e.base, e.local);
      if (samePersonName(e.base.name, e.local.name)) {
        delete diff.patch['Person ID'];
        delete diff.baseValues['Person ID'];
        delete diff.localValues['Person ID'];
      }
      if (Object.keys(diff.patch).length) {
        push({ entityType: 'movement', entityId: e.base.id, kind: 'upsert',
               baseVersion: e.base.version || 0, patch: diff.patch,
               label: movLabel(e.local),
               baseValues: diff.baseValues, localValues: diff.localValues });
      }
    });
    if (editedNoId.length) {
      var eLabels = editedNoId.map(function(e) { return movLabel(e.local); });
      unsupported.push(editedNoId.length + ' 筆雲端紀錄未有 Movement ID、已被修改，delta 無法定位' +
        '（' + eLabels.slice(0, 3).join('；') + (eLabels.length > 3 ? ' 等' : '') + '）');
      unsupportedDetails.push({ kind: 'idless-movement-edit',
        count: editedNoId.length, labels: eLabels,
        baseRecords: editedNoId.map(function(e) { return e.base; }),
        localRecords: editedNoId.map(function(e) { return e.local; }) });
    }
    if (baseNoIdPool.length) {
      var dLabels = baseNoIdPool.map(movLabel);
      unsupported.push(baseNoIdPool.length + ' 筆雲端紀錄未有 Movement ID、已被刪除，delta 無法定位' +
        '（' + dLabels.slice(0, 3).join('；') + (dLabels.length > 3 ? ' 等' : '') + '）');
      unsupportedDetails.push({ kind: 'idless-movement-delete',
        count: baseNoIdPool.length, labels: dLabels,
        baseRecords: baseNoIdPool.slice(), localRecords: [] });
    }
    // Unpaired local records with a base-unknown ID are ordinary
    // creates handled by the ID loop; unpaired id-less ones are local
    // creations that never got an ID: assign deterministically.
    var seenCore = {};
    localPool.forEach(function(l) {
      if (l.id) return;
      var coreKey = movementCoreKey(l);
      var occ = seenCore[coreKey] || 0;
      seenCore[coreKey] = occ + 1;
      var entityId = 'mov-' + hashText(coreKey + '|' + occ);
      var created = movementPatch(null, l);
      push({ entityType: 'movement', entityId: entityId, kind: 'upsert',
             baseVersion: 0, patch: created.patch, label: movLabel(l),
             baseValues: {}, localValues: created.localValues });
      idAssignments.push({ entityId: entityId, coreKey: coreKey,
                           record: l, label: movLabel(l) });
    });

    var movIds = {};
    Object.keys(baseMov).forEach(function(k) { movIds[k] = 1; });
    Object.keys(localMov).forEach(function(k) { movIds[k] = 1; });
    Object.keys(movIds).sort().forEach(function(id) {
      var b = baseMov[id], l = localMov[id];
      if (l && consumedLocalIds[id]) return;
      if (b && !l && matchedBaseIds[id]) return;
      var label = (l || b).name + ' ' + (l || b).date;
      if (b && !l) {
        push({ entityType: 'movement', entityId: id, kind: 'delete',
               baseVersion: b.version || 0, patch: {}, label: label,
               baseValues: { Name: b.name }, localValues: {} });
      } else if (!b && l) {
        var created = movementPatch(null, l);
        push({ entityType: 'movement', entityId: id, kind: 'upsert',
               baseVersion: 0, patch: created.patch, label: label,
               baseValues: {}, localValues: created.localValues });
      } else {
        var diff = movementPatch(b, l);
        // Person ID re-derived from a title variant (Miss-row ID vs bare
        // hash) is identity resolution, not a reassignment: never patch
        // it when the bare name is the same person.
        if (samePersonName(b.name, l.name)) {
          delete diff.patch['Person ID'];
          delete diff.baseValues['Person ID'];
          delete diff.localValues['Person ID'];
        }
        if (Object.keys(diff.patch).length) {
          push({ entityType: 'movement', entityId: id, kind: 'upsert',
                 baseVersion: b.version || 0, patch: diff.patch, label: label,
                 baseValues: diff.baseValues, localValues: diff.localValues });
        }
      }
    });

    // Persons (nickname/notes/contact/rank/photo).
    var names = {};
    [base, local].forEach(function(snap) {
      ['nicknames', 'notes', 'images', 'colleaguesMeta'].forEach(function(cat) {
        Object.keys(snap[cat] || {}).forEach(function(k) { names[k] = 1; });
      });
    });
    Object.keys(names).sort().forEach(function(name) {
      var b = personView(base, name), l = personView(local, name);
      if (!b && !l) return;
      // Existing server row identity wins: a locally re-derived ID (bare
      // name hash) must never create a duplicate Colleagues row for a
      // colleague who already exists under a title variant.
      var entityId = (b && b.personId) || (l && l.personId) || '';
      if (!entityId) {
        if (stableStringify(b) !== stableStringify(l)) unsupported.push('person without ID: ' + name);
        return;
      }
      if (b && !l) {
        push({ entityType: 'person', entityId: entityId, kind: 'delete',
               baseVersion: b.version || 0, patch: {}, label: name,
               baseValues: { Name: name }, localValues: {} });
        return;
      }
      // Inferred Rank is derived from the title prefix: never patch it
      // (Miss -> Unknown/Ms churn would be a spurious op every save).
      var diff = metaPatch(
        [['nickname', 'Nickname'], ['notes', 'Notes'], ['contactUrl', 'Contact URL'],
         ['title', 'Title'], ['imageFilename', 'Image Filename']],
        b, l);
      // Old GAS has no Title column and would reject the whole batch on
      // the unknown field: only patch Title when the base snapshot proves
      // server support, or the caller explicitly says so. The title stays
      // local (personTitles) and syncs after the GAS deploy + re-sync.
      var titleOk = options.titleFieldSupported === true ||
        (b && b.titleSupported);
      if (!titleOk) {
        delete diff.patch.Title;
        delete diff.baseValues.Title;
        delete diff.localValues.Title;
      }
      if (!b) { diff.patch.Name = name; diff.localValues.Name = name; }
      var photoChanged = (b ? b.imageMarker : '') !== l.imageMarker;
      if (photoChanged && /^imghash:/.test(l.imageMarker)) {
        // Local marker is the server hash itself (Drive photo adopted from
        // canonical/changes feed): nothing to upload, base just folds over.
        photoChanged = false;
      }
      if (photoChanged) {
        var body = options.imageBodies ? options.imageBodies[name] : undefined;
        if (body === undefined && options.imageBodies) {
          // Caller may key bodies by a title variant of the bare name.
          var bodyKeys = Object.keys(options.imageBodies);
          for (var bk = 0; bk < bodyKeys.length; bk++) {
            if (samePersonName(bodyKeys[bk], name)) {
              body = options.imageBodies[bodyKeys[bk]];
              break;
            }
          }
        }
        if (body === undefined && l.imageMarker) {
          unsupported.push('photo body unavailable: ' + name);
        } else {
          diff.patch.imageData = body || '';
          diff.baseValues.imageData = b && b.imageMarker ? '(photo)' : '';
          diff.localValues.imageData = l.imageMarker ? '(photo)' : '';
        }
      }
      if (Object.keys(diff.patch).length) {
        push({ entityType: 'person', entityId: entityId, kind: 'upsert',
               baseVersion: b ? (b.version || 0) : 0,
               baseImageVersion: b ? (b.imageVersion || 0) : 0,
               patch: diff.patch, label: name,
               baseValues: diff.baseValues, localValues: diff.localValues });
      }
    });

    // Posts (role note / status / rank).
    var postKeys = {};
    [base, local].forEach(function(snap) {
      ['roleNotes', 'overrides', 'postsMeta'].forEach(function(cat) {
        Object.keys(snap[cat] || {}).forEach(function(k) { postKeys[k] = 1; });
      });
    });
    Object.keys(postKeys).sort().forEach(function(key) {
      var b = postView(base, key), l = postView(local, key);
      if (!b && !l) return;
      var entityId = (l && l.postId) || (b && b.postId) || '';
      if (!entityId) {
        if (stableStringify(b) !== stableStringify(l)) unsupported.push('post without ID: ' + key);
        return;
      }
      if (b && !l) {
        push({ entityType: 'post', entityId: entityId, kind: 'delete',
               baseVersion: b.version || 0, patch: {}, label: key,
               baseValues: { 'Post Title': b.title }, localValues: {} });
        return;
      }
      var diff = metaPatch(
        [['title', 'Post Title'], ['department', 'Department'],
         ['rankGroup', 'Rank Group'], ['status', 'Status'], ['roleNote', 'Role Note']],
        b, l);
      if (Object.keys(diff.patch).length) {
        push({ entityType: 'post', entityId: entityId, kind: 'upsert',
               baseVersion: b ? (b.version || 0) : 0, patch: diff.patch,
               label: key, baseValues: diff.baseValues, localValues: diff.localValues });
      }
    });

    // Notices.
    var pns = {};
    [base, local].forEach(function(snap) {
      Object.keys(snap.noticesMeta || {}).forEach(function(k) { pns[k] = 1; });
    });
    Object.keys(pns).sort().forEach(function(pn) {
      // An empty-PN notice is derived from records with no PN; it is not a
      // real entity and must never generate an op (false conflict panel:
      // local defaults valid/unreviewed vs identical cloud values).
      if (!String(pn).trim()) return;
      var b = noticeView(base, pn), l = noticeView(local, pn);
      if (!b && !l) return;
      var entityId = (l && l.noticeId) || (b && b.noticeId) || '';
      if (!entityId) {
        if (stableStringify(b) !== stableStringify(l)) unsupported.push('notice without ID: ' + pn);
        return;
      }
      if (b && !l) {
        push({ entityType: 'notice', entityId: entityId, kind: 'delete',
               baseVersion: b.version || 0, patch: {}, label: 'PN ' + pn,
               baseValues: { 'PN No.': pn }, localValues: {} });
        return;
      }
      var diff = metaPatch(
        [['status', 'Status'], ['reviewStatus', 'Review Status'],
         ['sourceFile', 'Source File'], ['supersededBy', 'Superseded By']],
        b, l);
      // Derived defaults are not user changes: local notice meta routinely
      // carries status=valid / reviewStatus=unreviewed where base is blank
      // or missing. Drop default-only differences; genuine changes
      // (supersededBy, review/status away from default, source file) remain.
      var NOTICE_DEFAULTS = { 'Status': 'valid', 'Review Status': 'unreviewed' };
      Object.keys(diff.patch).forEach(function(field) {
        var def = NOTICE_DEFAULTS[field];
        if (def === undefined) return;
        var bv = String(diff.baseValues[field] || '');
        var lv = String(diff.localValues[field] || '');
        if ((bv === '' && lv === def) || (bv === def && lv === '')) {
          delete diff.patch[field];
          delete diff.baseValues[field];
          delete diff.localValues[field];
        }
      });
      if (!b) {
        // Base has no notice row: only create one for genuine non-default
        // content. A defaults-only notice needs no op (the movement op
        // already carries the PN text).
        var genuine = Object.keys(diff.patch).some(function(field) {
          return String(diff.patch[field] || '') !== '';
        });
        if (!genuine) return;
        diff.patch['PN No.'] = pn; diff.localValues['PN No.'] = pn;
      }
      if (Object.keys(diff.patch).length) {
        push({ entityType: 'notice', entityId: entityId, kind: 'upsert',
               baseVersion: b ? (b.version || 0) : 0, patch: diff.patch,
               label: 'PN ' + pn, baseValues: diff.baseValues,
               localValues: diff.localValues });
      }
    });

    // Supersession links as edge ops.
    var baseEdges = linkEdges(base), localEdges = linkEdges(local);
    var edgeKeys = {};
    Object.keys(baseEdges).forEach(function(k) { edgeKeys[k] = 1; });
    Object.keys(localEdges).forEach(function(k) { edgeKeys[k] = 1; });
    Object.keys(edgeKeys).sort().forEach(function(key) {
      var b = baseEdges[key], l = localEdges[key];
      if (b && l) return;
      var edge = l || b;
      push({ entityType: 'link', entityId: key, kind: l ? 'upsert' : 'delete',
             baseVersion: 0,
             patch: l ? { Kind: edge.kind, FromId: edge.fromId, ToId: edge.toId } : {},
             label: key, baseValues: b ? { ToId: b.toId } : {},
             localValues: l ? { ToId: l.toId } : {} });
    });

    return { ops: ops, unsupported: unsupported,
             unsupportedDetails: unsupportedDetails,
             idAssignments: idAssignments };
  }

  // Copy one entity from source snapshot into target (conflict resolution /
  // folding applied ops into base). Returns a new normalised snapshot.
  function snapshotWithEntityFrom(targetSnapshot, sourceSnapshot, op) {
    var target = normaliseSnapshot(targetSnapshot);
    var source = normaliseSnapshot(sourceSnapshot);
    if (op.entityType === 'movement') {
      target.records = target.records.filter(function(r) { return r.id !== op.entityId; });
      source.records.forEach(function(r) { if (r.id === op.entityId) target.records.push(r); });
    } else if (op.entityType === 'person') {
      var names = {};
      [target, source].forEach(function(snap) {
        Object.keys(snap.colleaguesMeta || {}).forEach(function(name) {
          if (str(snap.colleaguesMeta[name].personId) === op.entityId) names[name] = 1;
        });
      });
      Object.keys(names).forEach(function(name) {
        ['nicknames', 'notes', 'images', 'colleaguesMeta'].forEach(function(cat) {
          delete target[cat][name];
          if (source[cat][name] !== undefined) target[cat][name] = source[cat][name];
        });
      });
    } else if (op.entityType === 'post') {
      var keys = {};
      [target, source].forEach(function(snap) {
        Object.keys(snap.postsMeta || {}).forEach(function(key) {
          if (str(snap.postsMeta[key].postId) === op.entityId) keys[key] = 1;
        });
      });
      Object.keys(keys).forEach(function(key) {
        ['roleNotes', 'overrides', 'postsMeta'].forEach(function(cat) {
          delete target[cat][key];
          if (source[cat][key] !== undefined) target[cat][key] = source[cat][key];
        });
      });
    } else if (op.entityType === 'notice') {
      var pns = {};
      [target, source].forEach(function(snap) {
        Object.keys(snap.noticesMeta || {}).forEach(function(pn) {
          if (str(snap.noticesMeta[pn].noticeId) === op.entityId) pns[pn] = 1;
        });
      });
      Object.keys(pns).forEach(function(pn) {
        delete target.noticesMeta[pn];
        if (source.noticesMeta[pn] !== undefined) target.noticesMeta[pn] = source.noticesMeta[pn];
      });
    } else if (op.entityType === 'link') {
      // Links are derived from the two maps; copy both maps wholesale is
      // wrong for other edges, so rebuild: drop edge, re-add from source.
      var parts = String(op.entityId).split('|');
      var kind = parts[0], fromId = parts[1], toId = parts[2];
      function setEdge(snap, present) {
        if (kind === 'notice') {
          var entry = snap.supersessionLinks[fromId] || {};
          if (present) entry.supersededByNoticeId = toId;
          else if (entry.supersededByNoticeId === toId) delete entry.supersededByNoticeId;
          if (Object.keys(entry).length) snap.supersessionLinks[fromId] = entry;
          else delete snap.supersessionLinks[fromId];
        } else {
          var mEntry = snap.movementSupersessionLinks[fromId] || {};
          if (present) mEntry.supersededByMovementId = toId;
          else if (mEntry.supersededByMovementId === toId) delete mEntry.supersededByMovementId;
          if (Object.keys(mEntry).length) snap.movementSupersessionLinks[fromId] = mEntry;
          else delete snap.movementSupersessionLinks[fromId];
        }
      }
      setEdge(target, !!linkEdges(source)[op.entityId]);
    }
    return normaliseSnapshot(target);
  }

  // Apply server change-feed ops onto a snapshot (load path). Returns
  // {snapshot, needsFullSync, photoInvalidations}. A photo change carrying
  // hash/version/fileId (Step 2c feed) is applied to meta + marker in place
  // and reported for cache invalidation; a bare imageChanged (pre-2c feed
  // redacts bodies) still needs a full sync to learn the new photo identity.
  function applyChangeOps(snapshot, changeOps) {
    var snap = normaliseSnapshot(snapshot);
    var needsFullSync = false;
    var photoInvalidations = photoInvalidationsFromOps(changeOps);
    (changeOps || []).forEach(function(op) {
      if (op.kind === 'snapshot' || op.entityType === 'workbook') { needsFullSync = true; return; }
      var patch = op.patch || {};
      if (patch.imageData !== undefined) needsFullSync = true;
      if (patch.imageChanged && !patch.imageHash && !patch.ImageHash &&
          patch.imageVersion === undefined && patch.ImageVersion === undefined) {
        needsFullSync = true;
      }
      if (op.entityType === 'movement') {
        var idx = -1;
        snap.records.forEach(function(r, i) { if (r.id === op.entityId) idx = i; });
        if (op.kind === 'delete') {
          if (idx >= 0) snap.records.splice(idx, 1);
          return;
        }
        var rec = idx >= 0 ? snap.records[idx] : normaliseRecord({ _movementId: op.entityId });
        MOVEMENT_FIELDS.forEach(function(pair) {
          if (patch[pair[1]] !== undefined) rec[pair[0]] = patch[pair[1]];
        });
        [['Superseded', 'supersededFlag'], ['Cancelled', 'cancelledFlag'], ['Acting Flag', 'actingFlag']]
          .forEach(function(pair) {
            if (patch[pair[0]] !== undefined) rec[pair[1]] = bool(patch[pair[0]]);
          });
        rec.version = parseInt(op.newVersion, 10) || rec.version;
        if (idx < 0) snap.records.push(rec);
      } else if (op.entityType === 'person') {
        var name = patch.Name ? stripTitlePrefix(patch.Name) : patch.Name;
        Object.keys(snap.colleaguesMeta).forEach(function(n) {
          if (str(snap.colleaguesMeta[n].personId) === op.entityId) name = n;
        });
        if (!name) { needsFullSync = true; return; }
        if (op.kind === 'delete') {
          ['nicknames', 'notes', 'images', 'colleaguesMeta'].forEach(function(cat) { delete snap[cat][name]; });
          return;
        }
        if (patch.Nickname !== undefined) snap.nicknames[name] = patch.Nickname;
        if (patch.Notes !== undefined) snap.notes[name] = patch.Notes;
        var meta = snap.colleaguesMeta[name] || { personId: op.entityId };
        if (patch['Contact URL'] !== undefined) meta.contactUrl = patch['Contact URL'];
        if (patch.Title !== undefined) meta.title = normaliseTitle(patch.Title);
        if (patch['Inferred Rank'] !== undefined) meta.inferredRank = patch['Inferred Rank'];
        if (patch['Image Filename'] !== undefined) meta.imageFilename = patch['Image Filename'];
        if (patch.imageChanged || patch.imageHash !== undefined || patch.ImageHash !== undefined) {
          var newHash = str(patch.imageHash || patch.ImageHash || '');
          var newFileId = str(patch.imageFileId || patch.ImageFileId || '');
          var newImageVersion = parseInt(
            patch.imageVersion !== undefined ? patch.imageVersion : patch.ImageVersion, 10);
          if (!isNaN(newImageVersion)) meta.imageVersion = newImageVersion;
          if (patch.imageDeleted || (patch.imageChanged && !newHash && !newFileId &&
              patch.imageHash !== undefined)) {
            meta.imageHash = ''; meta.imageFileId = '';
            delete snap.images[name];
          } else {
            if (newHash) { meta.imageHash = newHash; snap.images[name] = serverPhotoMarker(newHash); }
            if (newFileId) meta.imageFileId = newFileId;
          }
        }
        // kind:'image' ops carry newVersion = ImageVersion, not the entity
        // Version; folding it into meta.version would corrupt delta bases.
        if (op.kind !== 'image') {
          meta.version = parseInt(op.newVersion, 10) || meta.version || 0;
        }
        snap.colleaguesMeta[name] = meta;
      } else if (op.entityType === 'post') {
        var key = null;
        Object.keys(snap.postsMeta).forEach(function(k) {
          if (str(snap.postsMeta[k].postId) === op.entityId) key = k;
        });
        if (!key && patch['Post Title'] !== undefined) {
          key = patch['Post Title'] + '||' + (patch.Department || '');
        }
        if (!key) { needsFullSync = true; return; }
        if (op.kind === 'delete') {
          ['roleNotes', 'overrides', 'postsMeta'].forEach(function(cat) { delete snap[cat][key]; });
          return;
        }
        if (patch['Role Note'] !== undefined) snap.roleNotes[key] = patch['Role Note'];
        if (patch.Status !== undefined) {
          if (patch.Status === 'deleted') snap.overrides[key] = 'deleted';
          else delete snap.overrides[key];
        }
        var pmeta = snap.postsMeta[key] || { postId: op.entityId };
        if (patch['Rank Group'] !== undefined) pmeta.rankGroup = patch['Rank Group'];
        if (patch.Status !== undefined) pmeta.status = patch.Status;
        pmeta.version = parseInt(op.newVersion, 10) || pmeta.version || 0;
        snap.postsMeta[key] = pmeta;
      } else if (op.entityType === 'notice') {
        var pn = patch['PN No.'];
        Object.keys(snap.noticesMeta).forEach(function(k) {
          if (str(snap.noticesMeta[k].noticeId) === op.entityId) pn = k;
        });
        if (!pn) { needsFullSync = true; return; }
        if (op.kind === 'delete') { delete snap.noticesMeta[pn]; return; }
        var nmeta = snap.noticesMeta[pn] || { noticeId: op.entityId };
        if (patch.Status !== undefined) nmeta.status = patch.Status;
        if (patch['Review Status'] !== undefined) nmeta.reviewStatus = patch['Review Status'];
        if (patch['Source File'] !== undefined) nmeta.sourceFile = patch['Source File'];
        if (patch['Superseded By'] !== undefined) nmeta.supersededBy = patch['Superseded By'];
        nmeta.version = parseInt(op.newVersion, 10) || nmeta.version || 0;
        snap.noticesMeta[pn] = nmeta;
      } else if (op.entityType === 'link') {
        var edgeKey = op.entityId;
        var src = normaliseSnapshot({});
        if (op.kind !== 'delete') {
          var parts = String(edgeKey).split('|');
          if (parts[0] === 'notice') src.supersessionLinks[parts[1]] = { supersededByNoticeId: parts[2] };
          else src.movementSupersessionLinks[parts[1]] = { supersededByMovementId: parts[2] };
        }
        snap = snapshotWithEntityFrom(snap, src, op);
      }
    });
    return { snapshot: normaliseSnapshot(snap), needsFullSync: needsFullSync,
             photoInvalidations: photoInvalidations };
  }

  // ---- Step 2c: Drive photo cache decisions (pure) -------------------------
  // Server ImageHash is opaque to the client (GAS stores a SHA-256 digest;
  // a client-uploaded marker may be stored instead). All comparisons here
  // are string equality against whatever the server last told us.
  function serverPhotoMarker(imageHash) {
    var h = str(imageHash);
    return h ? 'imghash:' + h : '';
  }
  function isServerPhotoMarker(value) {
    return /^imghash:.+$/.test(str(value));
  }
  // True only when the hash IS the sync-utils marker of this body. A SHA-256
  // server hash never matches this way; the app records body<->hash pairs
  // whenever it sees both together and consults that mapping as well.
  function bodyMatchesImageHash(body, imageHash) {
    if (!body || !imageHash) return false;
    return imageMarker(body) === str(imageHash);
  }
  function photoCacheKey(personId, imageVersion) {
    return str(personId) + '@' + (parseInt(imageVersion, 10) || 0);
  }
  function metaHasDrivePhoto(meta) {
    return !!(meta && (str(meta.imageFileId) || str(meta.imageHash)));
  }
  // cached: {hash, imageVersion, thumb, full} | null. kind: 'thumb'|'full'.
  function needsPhotoFetch(meta, cached, kind) {
    if (!metaHasDrivePhoto(meta)) return false;
    if (!cached) return true;
    var metaHash = str(meta.imageHash), cachedHash = str(cached.hash);
    if (metaHash && cachedHash && metaHash !== cachedHash) return true;
    var metaVersion = parseInt(meta.imageVersion, 10) || 0;
    var cachedVersion = parseInt(cached.imageVersion, 10) || 0;
    if (metaVersion && cachedVersion && metaVersion !== cachedVersion) return true;
    if (kind === 'full') return !cached.full;
    return !(cached.thumb || cached.full);
  }
  // Photo changes in a change-feed batch, for cache invalidation. Covers
  // imageChanged patches, redacted imageData patches and person deletes.
  function photoInvalidationsFromOps(ops) {
    var out = [], seen = {};
    (ops || []).forEach(function(op) {
      if (!op || op.entityType !== 'person' || !op.entityId) return;
      var patch = op.patch || {};
      if (op.kind !== 'delete' && !patch.imageChanged && patch.imageData === undefined) return;
      var entry = {
        personId: str(op.entityId),
        imageVersion: parseInt(
          patch.imageVersion !== undefined ? patch.imageVersion : patch.ImageVersion, 10) || 0,
        imageHash: str(patch.imageHash || patch.ImageHash || ''),
        imageFileId: str(patch.imageFileId || patch.ImageFileId || ''),
        deleted: op.kind === 'delete' || !!patch.imageDeleted
      };
      if (seen[entry.personId]) {
        // Later op for the same person wins.
        out[seen[entry.personId] - 1] = entry;
      } else {
        seen[entry.personId] = out.push(entry);
      }
    });
    return out;
  }
  // Thumbnail geometry: fit within maxDim, never upscale.
  function planThumb(width, height, maxDim) {
    var w = Math.max(1, Math.round(Number(width) || 0));
    var h = Math.max(1, Math.round(Number(height) || 0));
    var max = Math.max(1, Math.round(Number(maxDim) || 160));
    var scale = Math.min(1, max / Math.max(w, h));
    return {
      generate: scale < 1,
      scale: scale,
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale))
    };
  }


  // ---- Step 3: v2 save retired; restore-only snapshot ----------------------
  // Normal save is delta applyOps only. The whole-workbook snapshot survives
  // as an admin restore (action=restoreSnapshot, confirm:"RESTORE"). These
  // pure helpers drive the restore confirmation UI and error wording.
  var RESTORE_CONFIRM_PHRASE = 'RESTORE';

  function restoreConfirmationOk(typed) {
    return str(typed).trim() === RESTORE_CONFIRM_PHRASE;
  }

  // Per-sheet row counts a restore would write (local) vs cloud. Counts are
  // snapshot-derived approximations of the sheet rows the canonical builder
  // emits (Movements=records, Colleagues=people, Posts=post meta,
  // Notices=notice meta); the server mass-delete guard is authoritative.
  function snapshotSheetCounts(snapshot) {
    var snap = normaliseSnapshot(snapshot);
    return {
      Movements: snap.records.length,
      Notices: Object.keys(snap.noticesMeta || {}).length,
      Colleagues: Object.keys(snap.colleaguesMeta || {}).length,
      Posts: Object.keys(snap.postsMeta || {}).length
    };
  }

  // Mirror of the GAS mass-delete guard: blocked when a non-empty sheet
  // would drop to zero, or below 80% with a drop of more than 10 rows.
  function massDeleteBlocked(existing, incoming) {
    existing = Number(existing) || 0;
    incoming = Number(incoming) || 0;
    if (existing === 0) return false;
    return incoming === 0 || (incoming < existing * 0.8 && existing - incoming > 10);
  }

  // Plan an admin restore of localSnapshot over cloudSnapshot: diff counts
  // for the confirmation dialog + which sheets would trip the mass-delete
  // guard (those need a second explicit allowMassDelete confirmation).
  function planRestore(localSnapshot, cloudSnapshot, baseSnapshot) {
    var localCounts = snapshotSheetCounts(localSnapshot);
    var cloudCounts = snapshotSheetCounts(cloudSnapshot);
    var drops = Object.keys(cloudCounts).map(function(sheet) {
      return {
        sheet: sheet, cloud: cloudCounts[sheet], local: localCounts[sheet],
        blocked: massDeleteBlocked(cloudCounts[sheet], localCounts[sheet])
      };
    });
    return {
      diff: diffSnapshots(localSnapshot, cloudSnapshot, baseSnapshot),
      localCounts: localCounts,
      cloudCounts: cloudCounts,
      drops: drops,
      requiresMassDelete: drops.some(function(d) { return d.blocked; })
    };
  }

  // Clear user-facing wording for save failures that used to trigger the
  // silent v2 snapshot fallback. Returns '' when not one of those cases.
  function saveFailureMessage(result) {
    if (!result) return '';
    var code = str(result.code);
    var text = code + ' ' + str(result.message || result.error);
    if (code === 'V2_SAVE_RETIRED' || /V2_SAVE_RETIRED/.test(text)) {
      return '雲端已停用舊式整表儲存（V2_SAVE_RETIRED），資料未被儲存。' +
        '請更新前端後以 delta 儲存；管理員還原請用設定內的還原功能。';
    }
    if (code === 'RESTORE_CONFIRM_REQUIRED' || /RESTORE_CONFIRM_REQUIRED/.test(text)) {
      return '還原被拒：缺少 RESTORE 確認，雲端資料未被更改。';
    }
    if (/UNKNOWN_ACTION|不支援的操作|unknown action/i.test(text)) {
      return 'Apps Script 版本太舊，不支援 delta 儲存（applyOps），資料未被儲存。' +
        '請先部署新版 Apps Script（Step 3）再儲存；系統不會改以整表覆蓋。';
    }
    return '';
  }

  var api = {
    stripTitlePrefix: stripTitlePrefix,
    barePersonName: barePersonName,
    normaliseTitle: normaliseTitle,
    extractTitle: extractTitle,
    splitTitleName: splitTitleName,
    composeDisplayName: composeDisplayName,
    personIdentityKey: personIdentityKey,
    samePersonName: samePersonName,
    canonicalPersonMaps: canonicalPersonMaps,
    hashText: hashText,
    imageMarker: imageMarker,
    stableStringify: stableStringify,
    normaliseRecord: normaliseRecord,
    normaliseSnapshot: normaliseSnapshot,
    fingerprintSnapshot: fingerprintSnapshot,
    contentSnapshot: contentSnapshot,
    diffSnapshots: diffSnapshots,
    recordKey: recordKey,
    movementCore: movementCore,
    movementCoreKey: movementCoreKey,
    buildOps: buildOps,
    snapshotWithEntityFrom: snapshotWithEntityFrom,
    applyChangeOps: applyChangeOps,
    serverPhotoMarker: serverPhotoMarker,
    isServerPhotoMarker: isServerPhotoMarker,
    bodyMatchesImageHash: bodyMatchesImageHash,
    photoCacheKey: photoCacheKey,
    metaHasDrivePhoto: metaHasDrivePhoto,
    needsPhotoFetch: needsPhotoFetch,
    photoInvalidationsFromOps: photoInvalidationsFromOps,
    planThumb: planThumb,
    RESTORE_CONFIRM_PHRASE: RESTORE_CONFIRM_PHRASE,
    restoreConfirmationOk: restoreConfirmationOk,
    snapshotSheetCounts: snapshotSheetCounts,
    massDeleteBlocked: massDeleteBlocked,
    planRestore: planRestore,
    saveFailureMessage: saveFailureMessage,
    METADATA_CATEGORIES: METADATA_CATEGORIES
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.PostgldSync = api;
  }
})(typeof window !== 'undefined' ? window : this);
