// ==========================================================================
//  Posting Manager — sync snapshot / fingerprint / diff utilities (Step 1b)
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
    // Already a marker (e.g. restored base snapshot).
    if (/^img:\d+:[0-9a-z]+$/.test(s)) return s;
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
      name: str(r.name),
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
      noticeId: str(r.noticeId || '')
    };
  }

  function recordKey(r) {
    var n = normaliseRecord(r);
    if (n.id) return 'id:' + n.id;
    return 'core:' + [n.name, n.date, n.posting_notice, n.to_post, n.to_dept, n.from_post, n.from_dept].join('\0');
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

  // Canonical snapshot shape used for fingerprint, base storage and diff.
  function normaliseSnapshot(snapshot) {
    var s = snapshot || {};
    var records = (s.records || []).map(normaliseRecord);
    records.sort(function (a, b) {
      var ka = recordKey(a) + '\0' + stableStringify(a);
      var kb = recordKey(b) + '\0' + stableStringify(b);
      return ka < kb ? -1 : (ka > kb ? 1 : 0);
    });
    return {
      records: records,
      nicknames: cleanMap(s.nicknames),
      notes: cleanMap(s.notes),
      images: cleanMap(s.images, function (v) { return imageMarker(v); }),
      roleNotes: cleanMap(s.roleNotes),
      overrides: cleanMap(s.overrides),
      supersessionLinks: cleanMetaMap(s.supersessionLinks),
      movementSupersessionLinks: cleanMetaMap(s.movementSupersessionLinks),
      adminOverrides: cleanMap(s.adminOverrides),
      actingTagOverrides: cleanMap(s.actingTagOverrides),
      colleaguesMeta: cleanMetaMap(s.colleaguesMeta),
      postsMeta: cleanMetaMap(s.postsMeta),
      noticesMeta: cleanMetaMap(s.noticesMeta)
    };
  }

  function fingerprintSnapshot(snapshot) {
    return 'v2:' + hashText(stableStringify(normaliseSnapshot(snapshot)));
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
    var local = normaliseSnapshot(localSnapshot);
    var cloud = normaliseSnapshot(cloudSnapshot);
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
      var base = normaliseSnapshot(baseSnapshot);
      var dl = diffRecords(local.records, base.records);
      var dc = diffRecords(cloud.records, base.records);
      result.localChangedSinceBase = dl.onlyLocal + dl.onlyCloud + dl.changed +
        diffMetadata(local, base).total;
      result.cloudChangedSinceBase = dc.onlyLocal + dc.onlyCloud + dc.changed +
        diffMetadata(cloud, base).total;
    }
    return result;
  }

  var api = {
    hashText: hashText,
    imageMarker: imageMarker,
    stableStringify: stableStringify,
    normaliseRecord: normaliseRecord,
    normaliseSnapshot: normaliseSnapshot,
    fingerprintSnapshot: fingerprintSnapshot,
    diffSnapshots: diffSnapshots,
    recordKey: recordKey,
    METADATA_CATEGORIES: METADATA_CATEGORIES
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.PostgldSync = api;
  }
})(typeof window !== 'undefined' ? window : this);
