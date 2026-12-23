var PDFJS_SCRIPT_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.4.120/pdf.min.js';
var PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.4.120/pdf.worker.min.js';
var SHEETJS_SCRIPT_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
var _clientLibraryLoads = {};

function _onDocumentReady(callback) {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', callback, { once: true });
    } else {
        setTimeout(callback, 0);
    }
}

function _loadClientLibrary(url) {
    if (_clientLibraryLoads[url]) return _clientLibraryLoads[url];
    _clientLibraryLoads[url] = new Promise(function(resolve, reject) {
        var script = document.createElement('script');
        script.src = url;
        script.async = true;
        script.onload = resolve;
        script.onerror = function() {
            delete _clientLibraryLoads[url];
            reject(new Error('無法載入功能套件：' + url));
        };
        document.head.appendChild(script);
    });
    return _clientLibraryLoads[url];
}

let records = JSON.parse(localStorage.getItem('sys_posting_records_pro')) || [];

// ---- true-date patch ------------------------------------------------------
function normaliseLocalRecordDates(list) {
  return (list || []).map(function(r) {
    try {
      r.dateISO = normaliseEffectiveDate(r.dateISO || r.date);
      r.date = formatEffectiveDate(r.dateISO); // screen display only
    } catch (e) { r.dateISO = ''; }
    return r;
  });
}
records = normaliseLocalRecordDates(records);

let sortState = { key: 'date', direction: 'desc' };
let historyTarget = { type: null, value: null };
let personNicknames = JSON.parse(localStorage.getItem('sys_person_nicknames_pro')) || {};
// Explicit colleague titles (稱謂), bare-name keyed. Synced via the
// Colleagues Title column once GAS supports it; before that they persist
// locally and display still derives from movement name prefixes.
let personTitles = {};
try { personTitles = JSON.parse(localStorage.getItem('sys_person_titles_pro')) || {}; } catch (e) { personTitles = {}; }
let personNotes = JSON.parse(localStorage.getItem('sys_person_notes_pro')) || {};
let postOverrides = JSON.parse(localStorage.getItem('sys_post_overrides') || '{}');
let roleNotes = JSON.parse(localStorage.getItem('sys_role_notes_pro')) || {};
let personImages = JSON.parse(localStorage.getItem('sys_person_images_pro')) || {};
// Step 2c: server ImageHash is opaque (SHA-256 from GAS), so remember which
// local body marker each server hash was seen with: name -> {hash, marker}.
// Lets us tell "local body is the migrated Drive photo" from "stale body".
let _photoHashByName = {};
try { _photoHashByName = JSON.parse(localStorage.getItem('sys_photo_hashes') || '{}') || {}; } catch (e) { _photoHashByName = {}; }

let actingTagOverrides = JSON.parse(localStorage.getItem('sys_acting_tag_overrides') || '{}');

// ---- colleague identity (title-insensitive) -------------------------------
// 'Miss CHAN Wai-man' and 'Ms CHAN Wai-man' are one colleague, identified
// and displayed by the bare name. Person-keyed maps (nicknames/notes/
// images/meta) are canonicalised to bare-name keys; lookups accept any
// title variant. The persisted Colleagues Person ID is resolved from
// server meta (existing row wins) — never re-derived over an existing row.
function _bareName(name) {
    return (typeof stripTitlePrefix === 'function')
        ? stripTitlePrefix(name || '') : String(name || '').trim();
}
function _samePerson(a, b) {
    return (typeof samePersonName === 'function')
        ? samePersonName(a || '', b || '')
        : _bareName(a).toLowerCase() === _bareName(b).toLowerCase();
}
function _personMapGet(map, name) {
    if (!map) return undefined;
    if (map[name] !== undefined && map[name] !== '') return map[name];
    var bare = _bareName(name);
    if (map[bare] !== undefined && map[bare] !== '') return map[bare];
    var keys = Object.keys(map);
    for (var i = 0; i < keys.length; i++) {
        if (_samePerson(keys[i], name) && map[keys[i]] !== '' &&
            map[keys[i]] !== undefined && map[keys[i]] !== null) return map[keys[i]];
    }
    return map[name];
}
function _personMapSet(map, name, value) {
    var bare = _bareName(name);
    Object.keys(map).forEach(function(k) {
        if (k !== bare && _samePerson(k, bare)) delete map[k];
    });
    if (value === undefined || value === null || value === '') delete map[bare];
    else map[bare] = value;
    return bare;
}
function _canonicalisePersonMap(map) {
    var out = {};
    Object.keys(map || {}).sort().forEach(function(k) {
        var bare = _bareName(k);
        if (!bare) return;
        var v = map[k];
        if (out[bare] === undefined || out[bare] === '') out[bare] = v;
        // Bare-key value wins over a title variant's.
        if (k.trim() === bare && v !== '' && v !== undefined && v !== null) out[bare] = v;
    });
    return out;
}
function _canonicaliseLocalPersonMaps() {
    personNicknames = _canonicalisePersonMap(personNicknames);
    personTitles = _canonicalisePersonMap(personTitles);
    personNotes = _canonicalisePersonMap(personNotes);
    personImages = _canonicalisePersonMap(personImages);
    _photoHashByName = _canonicalisePersonMap(_photoHashByName);
}
_canonicaliseLocalPersonMaps();
// Merged colleaguesMeta entry for a person from a possibly variant-keyed
// map (canonical-row precedence lives in PostgldSync.canonicalPersonMaps).
function _mergedMetaFrom(map, name) {
    if (!map) return null;
    var variants = {};
    Object.keys(map).forEach(function(k) {
        if (_samePerson(k, name)) variants[k] = map[k];
    });
    if (!Object.keys(variants).length &&
        typeof extractNicknameSuffix === 'function' &&
        !extractNicknameSuffix(_bareName(name))) {
        // Plain-head lookup ('MAK Ka-fai') for a suffix colleague
        // ('MAK Ka-fai, Angus'): resolve to the sole suffix variant
        // (or the one the plain nickname names) so imageUpload
        // targets the real server row instead of falling to legacy
        // and vanishing on save (2026-12-23). Ambiguous plain head
        // (Athena/Karen) with no nickname hint stays unresolved.
        var plainIdk = (typeof personIdentityKey === 'function')
            ? personIdentityKey(name) : '';
        var suffixKeys = Object.keys(map).filter(function(k) {
            return extractNicknameSuffix(_bareName(k)) &&
                personIdentityKey(stripNicknameSuffix(_bareName(k))) === plainIdk;
        });
        var nick = (typeof personNicknames !== 'undefined')
            ? String(_personMapGet(personNicknames, name) || '') : '';
        var target = suffixKeys.filter(function(k) {
            return nick && extractNicknameSuffix(_bareName(k)).toLowerCase() ===
                nick.toLowerCase();
        })[0] || (suffixKeys.length === 1 ? suffixKeys[0] : '');
        if (target) variants[target] = map[target];
    }
    var keys = Object.keys(variants);
    if (!keys.length) return null;
    if (typeof PostgldSync !== 'undefined' && PostgldSync.canonicalPersonMaps) {
        var merged = PostgldSync.canonicalPersonMaps({ colleaguesMeta: variants });
        var bare = _bareName(name);
        return merged.colleaguesMeta[bare] ||
            merged.colleaguesMeta[Object.keys(merged.colleaguesMeta)[0]] || null;
    }
    return variants[keys[0]];
}

// ---- colleague title (稱謂) ------------------------------------------------
// Stored/displayed separately from the bare name; identity unchanged.
// Precedence: explicit local edit > server Title column > latest
// movement's name prefix (so lists show the title immediately, even
// before the GAS Title column is deployed/backfilled).
function _normaliseTitle(title) {
    if (typeof normaliseTitle === 'function') return normaliseTitle(title || '');
    if (typeof PostgldSync !== 'undefined' && PostgldSync.normaliseTitle) {
        return PostgldSync.normaliseTitle(title || '');
    }
    return String(title || '').trim();
}
function _extractTitle(name) {
    if (typeof extractTitle === 'function') return extractTitle(name || '');
    if (typeof PostgldSync !== 'undefined' && PostgldSync.extractTitle) {
        return PostgldSync.extractTitle(name || '');
    }
    return '';
}
var _derivedTitlesCache = { stamp: '', map: {} };
function _derivedTitle(name) {
    var stamp = String(typeof _dataVersion !== 'undefined' ? _dataVersion : 0) +
        '|' + (records ? records.length : 0);
    if (_derivedTitlesCache.stamp !== stamp) {
        var map = {};
        (records || []).forEach(function(r) {
            var t = _extractTitle(r && r.name) || _normaliseTitle(r && r.title);
            if (!t) return;
            var bare = _bareName(r.name);
            var date = String(r.dateISO || r.date || '');
            if (!map[bare] || date >= map[bare].date) map[bare] = { title: t, date: date };
        });
        _derivedTitlesCache = { stamp: stamp, map: map };
    }
    var entry = _derivedTitlesCache.map[_bareName(name)];
    return entry ? entry.title : '';
}
function _personTitle(name) {
    if (Object.prototype.hasOwnProperty.call(personTitles, _bareName(name))) {
        return _normaliseTitle(personTitles[_bareName(name)]);
    }
    var explicit = _personMapGet(personTitles, name);
    if (explicit) return _normaliseTitle(explicit);
    var meta = _mergedMetaFrom(_lastRemoteMeta && _lastRemoteMeta.colleaguesMeta, name) ||
        _mergedMetaFrom(_baseSnapshot && _baseSnapshot.colleaguesMeta, name);
    if (meta && meta.title) return _normaliseTitle(meta.title);
    if (typeof PersonStore !== 'undefined') {
        var ids = Object.keys(PersonStore);
        for (var i = 0; i < ids.length; i++) {
            var person = PersonStore[ids[i]];
            if (person && person.title && _samePerson(person.name, name)) {
                return _normaliseTitle(person.title);
            }
        }
    }
    return _derivedTitle(name) || _extractTitle(name);
}
function _displayName(name) {
    var bare = _bareName(name);
    var title = _personTitle(name);
    return title && bare ? title + ' ' + bare : bare;
}
// Departure movements (退休/辭職/調出): a type, not a destination post.
// Legacy rows carry the reason as to_post/to_dept; recognise them so
// lists/validation/occupancy treat them as departures immediately.
function _departureInfo(r) {
    if (typeof departureInfo === 'function') return departureInfo(r || {});
    if (typeof PostgldSync !== 'undefined' && PostgldSync.departureInfo) {
        return PostgldSync.departureInfo(r || {});
    }
    return { movementType: 'Posting', departureReason: '' };
}
function _isDeparture(r) { return _departureInfo(r).movementType === 'Departure'; }
// 現任 rule (refined 2026-12-23): holder = latest LANDING into the
// post at or before the as-of date, unless that holder then has a
// later (still <= as-of) active movement leaving that post — then
// vacant, no fallback to an earlier lander. Future movements never
// affect the as-of view. Landing kinds mirror validation
// appointment kind; leaving mirrors validation tenure-end,
// kind-aware (see _isLeavingRecord).
function _isLandingRecord(r) {
    if (!r || _isDeparture(r)) return false;
    if (!String(r.to_post || '').trim()) return false;
    if (typeof _validationAppointmentKind === 'function') {
        return _validationAppointmentKind(r) !== 'none';
    }
    return true;
}
function _landingKindRecord(r) {
    if (!_isLandingRecord(r)) return '';
    return typeof _validationAppointmentKind === 'function'
        ? _validationAppointmentKind(r) : 'substantive';
}
// Does flat record r leave canonical post fromCanonical, ending its
// latest lander's tenure? holderKind is that lander's landing kind.
// Departure/transfer-out leave; no-pay leave only to a different
// post; cease-acting to a different post leaves, same post only
// ends an acting holding; movement to the same canonical post is a
// landing; anything else from the post (general/acting/attachment
// elsewhere, unlinked retitle, blank destination) leaves.
function _isLeavingRecord(r, fromCanonical, toCanonical, holderKind) {
    if (!r || !fromCanonical || fromCanonical === '||') return false;
    if (_isDeparture(r)) return true;
    var remarkType = typeof _validationRemarkType === 'function'
        ? _validationRemarkType(r)
        : String(r.remarkType || 'general').toLowerCase();
    if (remarkType === 'transfer-out') return true;
    if (remarkType === 'no-pay-leave') {
        return !!toCanonical && toCanonical !== '||' &&
            toCanonical !== fromCanonical;
    }
    if (remarkType === 'cease-acting') {
        return toCanonical !== fromCanonical || holderKind === 'acting';
    }
    if (toCanonical && toCanonical !== '||' &&
        toCanonical === fromCanonical) return false;
    return true;
}
function _recordOrderKey(r) {
    var pn = String(r.posting_notice || '').match(/(\d+)\s*\/\s*(\d{4})/);
    return (_cachedDateKey(r.date) || '') + '|' +
        String(pn ? parseInt(pn[2]) * 10000 + parseInt(pn[1]) : 0)
            .padStart(9, '0');
}
function _departureLabel(r) {
    var reason = _departureInfo(r).departureReason;
    var labels = { 'Retirement': '退休 Retirement', 'Resignation': '辭職 Resignation',
                   'Transfer-out': '調出 Transfer-out' };
    return labels[reason] || '離職 Departure';
}
function _departureBadge(r) {
    if (!_isDeparture(r)) return '';
    return ' <span class="inline-flex items-center px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 text-[10px] font-bold border border-amber-200 align-middle">' +
        escapeHtml(_departureLabel(r)) + '</span>';
}
// Departed iff latest active movement is a departure; a later posting
// reactivates. Returns {reason,date} or null.
function _personDepartureStatus(name) {
    var latest = null;
    (records || []).forEach(function(r) {
        if (!_samePerson(r.name, name)) return;
        if (r.supersededFlag || r.cancelledFlag) return;
        var dk = _cachedDateKey(r.date) || String(r.dateISO || r.date || '');
        if (!latest || dk >= latest.dk) latest = { r: r, dk: dk };
    });
    if (!latest || !_isDeparture(latest.r)) return null;
    return { reason: _departureInfo(latest.r).departureReason, date: latest.r.date || '' };
}
function _departureFieldSupported() {
    var recs = (_baseSnapshot && _baseSnapshot.records) || [];
    for (var i = 0; i < recs.length; i++) {
        if (recs[i] && recs[i].departureSupported) return true;
    }
    var meta = (_lastRemoteMeta && _lastRemoteMeta.recordsById) || {};
    var ids = Object.keys(meta);
    for (var j = 0; j < ids.length; j++) {
        if (meta[ids[j]] && meta[ids[j]].movementType !== undefined) return true;
    }
    return false;
}
// Canonicalise a flat record's departure fields in place (legacy
// fake-post rows become Departure + reason, destination cleared).
function _normaliseDepartureRecord(r) {
    if (!r) return r;
    var dep = _departureInfo(r);
    r.movementType = dep.movementType;
    r.departureReason = dep.departureReason;
    if (dep.movementType === 'Departure') { r.to_post = ''; r.to_dept = ''; }
    return r;
}
// Latest non-empty title wins on movement save / AI / import; an explicit
// edit (allowClear) may also clear it.
function _setPersonTitle(name, title, allowClear) {
    var bare = _bareName(name);
    if (!bare) return '';
    var t = _normaliseTitle(title);
    if (!t && !allowClear) return _personTitle(name);
    // Keep an explicit '' so clearing a server title diffs/syncs instead
    // of falling back to the remote value in the local snapshot.
    Object.keys(personTitles).forEach(function(k) {
        if (k !== bare && _samePerson(k, bare)) delete personTitles[k];
    });
    personTitles[bare] = t;
    try { localStorage.setItem('sys_person_titles_pro', JSON.stringify(personTitles)); } catch (e) {}
    return t;
}
function _titleFieldSupported() {
    var maps = [(_lastRemoteMeta && _lastRemoteMeta.colleaguesMeta) || {},
                (_baseSnapshot && _baseSnapshot.colleaguesMeta) || {}];
    for (var i = 0; i < maps.length; i++) {
        var names = Object.keys(maps[i]);
        for (var j = 0; j < names.length; j++) {
            var meta = maps[i][names[j]];
            if (meta && Object.prototype.hasOwnProperty.call(meta, 'title')) return true;
        }
    }
    return false;
}

let syncState = {
    status: 'draft',
    lastSync: null,
    remoteCount: 0,
    localCount: records.length,
    error: null,
    // Display hint only. The authoritative base for saves is _tabBaseRevision,
    // bound to the snapshot this tab loaded; shared localStorage is never
    // re-read at save time (another tab may have advanced it).
    revision: Number(localStorage.getItem('sys_sync_revision') || 0)
};
var _pendingSyncConflict = null;
var _tabId = 'tab-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
var _tabBaseRevision = syncState.revision;
var _tabRevisionKnown = localStorage.getItem('sys_sync_revision') !== null;
var _baseStale = false;
var _baseSnapshot = null;
var _baseSnapshotRevision = null;
var _lastRemoteMeta = null;
var _syncChannel = null;

function _setTabBaseRevision(revision) {
    if (revision === undefined || revision === null || isNaN(Number(revision))) return;
    _tabBaseRevision = Number(revision);
    _tabRevisionKnown = true;
    _baseStale = false;
    syncState.revision = _tabBaseRevision;
    try { localStorage.setItem('sys_sync_revision', String(_tabBaseRevision)); } catch (e) {}
}

// ---- sync snapshots (Step 1b) ---------------------------------------------
function _baseRecordVersion(id) {
    if (!id || !_baseSnapshot || !_baseSnapshot.records) return 0;
    for (var i = 0; i < _baseSnapshot.records.length; i++) {
        if (_baseSnapshot.records[i].id === id) {
            return _baseSnapshot.records[i].version || 0;
        }
    }
    return 0;
}
function _localSyncSnapshot() {
    var meta = _lastRemoteMeta || {};
    var metaRecords = meta.recordsById || {};
    var enriched = (records || []).map(function(r) {
        var m = (typeof _resolveCanonicalMovement === 'function') ? _resolveCanonicalMovement(r) : null;
        // Never borrow the canonical store's derived hash ID: for a
        // Sheet row with a blank Movement ID that hash is unknown to
        // the server, so the record looked like a brand-new create
        // (duplicate row) or, when title-variant names broke canonical
        // resolution, an id-less "changed" record blocking every save.
        // Locally created records carry a real _movementId from
        // creation (ensureRecordMeta); id-less here means legacy/server
        // blank-ID, which buildOps classifies by core content.
        var id = r._movementId || '';
        var rm = (id && metaRecords[id]) || {};
        var notice = (m && typeof NoticeStore !== 'undefined' && NoticeStore[m.noticeId]) || null;
        return {
            _movementId: id, name: r.name,
            title: _normaliseTitle(r.title) || _personTitle(r.name) || '',
            from_post: r.from_post, from_dept: r.from_dept,
            to_post: r.to_post, to_dept: r.to_dept, date: r.date, dateISO: r.dateISO,
            movementType: _departureInfo(r).movementType,
            departureReason: _departureInfo(r).departureReason,
            remark: r.remark, posting_notice: r.posting_notice,
            supersededFlag: r.supersededFlag !== undefined ? r.supersededFlag : (m && m.supersededFlag),
            cancelledFlag: r.cancelledFlag !== undefined ? r.cancelledFlag : (m && m.cancelledFlag),
            actingFlag: (m && m.actingFlag) || rm.actingFlag,
            remarkType: (m && m.parsedRemarkType) || rm.remarkType || '',
            reviewStatus: rm.reviewStatus || (m && m.reviewStatus) || 'unreviewed',
            validationStatus: rm.validationStatus || (m && m.validationStatus) || 'ok',
            validationIssues: rm.validationIssues || (m && m.validationIssues) || '',
            sourceType: rm.sourceType || (m && m.sourceType) || '',
            noticeStatus: rm.noticeStatus || (notice && notice.status) || '',
            noticeSupersededBy: rm.noticeSupersededBy || (notice && notice.supersededByNoticeId) || '',
            personId: rm.personId || (m && m.personId) || '',
            fromPostId: (m && m.fromPostId) || rm.fromPostId || '',
            fromDeptId: (m && m.fromDeptId) || rm.fromDeptId || '',
            toPostId: (m && m.toPostId) || rm.toPostId || '',
            toDeptId: (m && m.toDeptId) || rm.toDeptId || '',
            noticeId: (m && m.noticeId) || rm.noticeId || '',
            version: rm.version || _baseRecordVersion(id) || 0
        };
    });
    var colleaguesMeta = {};
    // Server meta merged by identity first (existing Person ID/version of
    // the canonical row), then local-only people from PersonStore.
    if (typeof PostgldSync !== 'undefined' && PostgldSync.canonicalPersonMaps) {
        colleaguesMeta = PostgldSync.canonicalPersonMaps(
            { colleaguesMeta: meta.colleaguesMeta || {} }).colleaguesMeta;
    } else {
        Object.keys(meta.colleaguesMeta || {}).forEach(function(name) {
            colleaguesMeta[_bareName(name)] = meta.colleaguesMeta[name];
        });
    }
    if (typeof PersonStore !== 'undefined') {
        Object.keys(PersonStore).forEach(function(id) {
            var person = PersonStore[id];
            var bare = _bareName(person.name);
            var rm2 = colleaguesMeta[bare] || {};
            colleaguesMeta[bare] = {
                personId: rm2.personId || id,
                contactUrl: rm2.contactUrl || person.contactUrl || '',
                // Explicit/remote title only: derived-from-movement titles
                // stay display-only so they cannot false-diff vs old GAS.
                title: Object.prototype.hasOwnProperty.call(personTitles, bare)
                    ? personTitles[bare]
                    : (Object.prototype.hasOwnProperty.call(rm2, 'title') ? (rm2.title || '') : undefined),
                inferredRank: rm2.inferredRank || person.inferredRank || '',
                imageFilename: rm2.imageFilename || '',
                imageFileId: rm2.imageFileId || '', imageThumbFileId: rm2.imageThumbFileId || '',
                imageHash: rm2.imageHash || '',
                version: rm2.version || 0, imageVersion: rm2.imageVersion || 0
            };
        });
    }
    var postsMeta = {};
    var occupancy = {};
    try { if (typeof getCurrentOccupancy === 'function') occupancy = getCurrentOccupancy() || {}; } catch (e) {}
    var postTitleRank = {};
    if (typeof PostStore !== 'undefined') {
        Object.keys(PostStore).forEach(function(id) {
            var post = PostStore[id];
            if (post && post.title && !postTitleRank[post.title]) postTitleRank[post.title] = post.rankGroup || '';
        });
    }
    // One postsMeta entry per post identity: occupancy keys are
    // identity keys, stored maps may key any spelling variant, remote
    // meta may carry several variant Posts rows. The snapshot key is
    // the display spelling; Post ID/version come from the winning
    // variant row and every variant row is listed for buildOps.
    var postGroups = {}; // identity -> {displayKey, entry, metaKeys:[]}
    var ensurePostGroup = function(identity, displayKey) {
        if (!identity) return null;
        if (!postGroups[identity]) {
            postGroups[identity] = { displayKey: displayKey || '',
                entry: null, metaKeys: [] };
        }
        if (displayKey && !postGroups[identity].displayKey) {
            postGroups[identity].displayKey = displayKey;
        }
        return postGroups[identity];
    };
    Object.keys(occupancy).forEach(function(k) {
        var entry = occupancy[k] || {};
        var displayKey = entry.postDisplayKey ||
            ((entry.postTitle || '') + '||' + (entry.deptName || ''));
        var group = ensurePostGroup(_postIdentityKey(displayKey) || k,
            displayKey);
        if (group) group.entry = entry;
    });
    // Display spelling only within the same identity: a retitle
    // old-title entry keeps its old spelling key (separate Posts row).
    var displayWithinIdentity = function(k) {
        var display = _postDisplayKey(k);
        return _postIdentityKey(display) === _postIdentityKey(k)
            ? display : k;
    };
    [roleNotes, postOverrides].forEach(function(map) {
        Object.keys(map || {}).forEach(function(k) {
            ensurePostGroup(_postIdentityKey(k), displayWithinIdentity(k));
        });
    });
    Object.keys(meta.postsMeta || {}).forEach(function(k) {
        var group = ensurePostGroup(_postIdentityKey(k),
            displayWithinIdentity(k));
        if (group) group.metaKeys.push(k);
    });
    Object.keys(postGroups).forEach(function(identity) {
        var group = postGroups[identity];
        var key = group.displayKey;
        if (!key || key === '||') return;
        var entry = group.entry || {};
        var holder = entry.substantiveHolder || entry.actingHolder || null;
        // Winning variant meta: Post ID first, then higher Version,
        // then display-spelling key, then key order (mirrors
        // sync-utils canonicalPostMaps).
        var rankedMetaKeys = group.metaKeys.slice().sort(function(a, b) {
            var ma = (meta.postsMeta || {})[a] || {};
            var mb = (meta.postsMeta || {})[b] || {};
            var pa = ma.postId ? 0 : 1, pb = mb.postId ? 0 : 1;
            if (pa !== pb) return pa - pb;
            var vv = (parseInt(mb.version, 10) || 0) -
                (parseInt(ma.version, 10) || 0);
            if (vv) return vv;
            var da = a === key ? 0 : 1, db = b === key ? 0 : 1;
            if (da !== db) return da - db;
            return a < b ? -1 : 1;
        });
        var rm3 = rankedMetaKeys.length
            ? ((meta.postsMeta || {})[rankedMetaKeys[0]] || {}) : {};
        var variantPostIds = [];
        var seenVariantId = {};
        rankedMetaKeys.forEach(function(k) {
            var m = (meta.postsMeta || {})[k] || {};
            (Array.isArray(m.variantPostIds) ? m.variantPostIds : [])
                .forEach(function(v) {
                    if (v && v.postId && !seenVariantId[String(v.postId)]) {
                        seenVariantId[String(v.postId)] = 1;
                        variantPostIds.push({ postId: String(v.postId),
                            version: parseInt(v.version, 10) || 0, key: v.key || k });
                    }
                });
            if (m.postId && !seenVariantId[String(m.postId)]) {
                seenVariantId[String(m.postId)] = 1;
                variantPostIds.push({ postId: String(m.postId),
                    version: parseInt(m.version, 10) || 0, key: k });
            }
        });
        var title = key.split('||')[0] || '';
        var overrideStatus = _postOverrideStatus(key);
        var metaDeleted = rankedMetaKeys.some(function(k) {
            return ((meta.postsMeta || {})[k] || {}).status === 'deleted';
        });
        postsMeta[key] = {
            postId: rm3.postId || ((typeof hashId === 'function') ? hashId(key) : ''),
            rankGroup: rm3.rankGroup || postTitleRank[title] || '',
            status: overrideStatus === 'deleted' ? 'deleted'
                : overrideStatus === 'active' ? 'active'
                : metaDeleted ? 'deleted' : (rm3.status || 'active'),
            // Holder/since derive from alive-movement occupancy ONLY.
            // The Posts sheet's Current Holder is a stale legacy
            // column (never maintained by delta saves; 34/299 rows
            // disagreed with replay on 2026-12-17) — falling back to
            // it resurrects deleted holders as ghosts.
            holder: holder ? (holder.name || '') : '',
            since: holder ? (entry.heldSince || '') : '',
            version: rm3.version || 0
        };
        if (variantPostIds.length > 1) {
            postsMeta[key].variantPostIds = variantPostIds;
        }
    });
    var noticesMeta = {};
    if (typeof NoticeStore !== 'undefined') {
        Object.keys(NoticeStore).forEach(function(id) {
            var n = NoticeStore[id];
            var rm4 = (meta.noticesMeta || {})[n.noticeNumber] || {};
            noticesMeta[n.noticeNumber] = {
                noticeId: rm4.noticeId || id,
                status: rm4.status || n.status || '',
                supersededBy: rm4.supersededBy || n.supersededByNoticeId || '',
                reviewStatus: rm4.reviewStatus || n.reviewStatus || '',
                sourceFile: rm4.sourceFile || n.sourceFile || '',
                version: rm4.version || 0
            };
        });
    }
    Object.keys(meta.noticesMeta || {}).forEach(function(pn) {
        if (!noticesMeta[pn]) noticesMeta[pn] = meta.noticesMeta[pn];
    });
    // A local body known to be the server's Drive photo is represented by
    // its server-hash marker (same as the remote snapshot); a changed or
    // unknown body stays a body, so the diff still sees the edit.
    var snapshotImages = {};
    Object.keys(_canonicalisePersonMap(personImages || {})).forEach(function(name) {
        var body = _personMapGet(personImages, name);
        var meta = colleaguesMeta[name];
        snapshotImages[name] = (body && meta && meta.imageHash &&
            _bodyMatchesMeta(name, body, meta) && typeof PostgldSync !== 'undefined')
            ? PostgldSync.serverPhotoMarker(meta.imageHash) : body;
    });
    // Drive photos we hold no body for still belong in the snapshot marker.
    Object.keys(colleaguesMeta).forEach(function(name) {
        var meta = colleaguesMeta[name];
        if (snapshotImages[name] === undefined && meta.imageHash &&
            !_photoDeletedLocally(name) &&
            typeof PostgldSync !== 'undefined') {
            snapshotImages[name] = PostgldSync.serverPhotoMarker(meta.imageHash);
        }
    });
    return {
        records: enriched, nicknames: personNicknames, notes: personNotes,
        images: snapshotImages, roleNotes: roleNotes, overrides: postOverrides,
        supersessionLinks: (typeof _supersessionLinks === 'object' ? _supersessionLinks : {}),
        movementSupersessionLinks: (typeof _movementSupersessionLinks === 'object' ? _movementSupersessionLinks : {}),
        adminOverrides: (typeof _adminOverrides === 'object' ? _adminOverrides : {}),
        validationDismissals: _validationDismissals,
        validationDismissalsSupported: _dismissalsSupported,
        postRetitleLinks: _postRetitleLinks,
        postRetitleSupported: _postRetitleSupported,
        actingTagOverrides: actingTagOverrides,
        colleaguesMeta: colleaguesMeta, postsMeta: postsMeta, noticesMeta: noticesMeta
    };
}

function _remoteSyncSnapshot(data) {
    data = data || {};
    // Migrated people arrive with empty Image Data chunks; the photo is
    // identified by ImageHash alone. Represent it with the server-hash
    // marker so it compares equal to a known-matching local body.
    var remoteImages = {};
    Object.keys(data.images || {}).forEach(function(name) { remoteImages[name] = data.images[name]; });
    if (typeof PostgldSync !== 'undefined') {
        Object.keys(data.colleaguesMeta || {}).forEach(function(name) {
            var hash = (data.colleaguesMeta[name] || {}).imageHash;
            if (hash) remoteImages[name] = PostgldSync.serverPhotoMarker(hash);
        });
    }
    return {
        records: data.records || [], nicknames: data.nicknames || {}, notes: data.notes || {},
        images: remoteImages, roleNotes: data.roleNotes || {}, overrides: data.overrides || {},
        supersessionLinks: data.supersessionLinks || {},
        movementSupersessionLinks: data.movementSupersessionLinks || {},
        // Local-only overrides are not stored in the cloud; mirror current
        // values so they never appear as a cloud/local difference.
        adminOverrides: (typeof _adminOverrides === 'object' ? _adminOverrides : {}),
        validationDismissals: data.validationDismissals || {},
        validationDismissalsSupported: data.validationDismissalsSupported === true,
        postRetitleLinks: data.postRetitleLinks || {},
        // Presence of the field is the support signal (old GAS omits it).
        postRetitleSupported: data.postRetitleLinks !== undefined,
        actingTagOverrides: actingTagOverrides,
        colleaguesMeta: data.colleaguesMeta || {}, postsMeta: data.postsMeta || {},
        noticesMeta: data.noticesMeta || {}
    };
}

// ---- base snapshot + photo cache persistence (IndexedDB) ------------------
// DB 'postgld-sync': v1 = kv (base snapshot). v2 adds 'photos' (Step 2c
// Drive photo cache). Upgrade only creates missing stores; kv data and the
// base snapshot survive. Any IDB failure falls back to in-memory Maps.
var _syncDbPromise = null;
function _openSyncDb() {
    if (_syncDbPromise) return _syncDbPromise;
    _syncDbPromise = new Promise(function(resolve) {
        try {
            if (typeof indexedDB === 'undefined') { resolve(null); return; }
            var req = indexedDB.open('postgld-sync', 2);
            var settled = false;
            var done = function(db) { if (!settled) { settled = true; resolve(db); } };
            // Another (old) tab holding v1 open can block the upgrade; do not
            // hang the app on it — memory cache covers this session.
            setTimeout(function() { done(null); }, 3000);
            req.onupgradeneeded = function() {
                var db = req.result;
                if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
                if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos');
            };
            req.onblocked = function() { done(null); };
            req.onerror = function() { done(null); };
            req.onsuccess = function() {
                var db = req.result;
                db.onversionchange = function() {
                    try { db.close(); } catch (e) {}
                    _syncDbPromise = null;
                };
                done(db);
            };
        } catch (e) { resolve(null); }
    });
    return _syncDbPromise;
}

function _idbStoreOp(storeName, mode, run) {
    return _openSyncDb().then(function(db) {
        if (!db) return null;
        return new Promise(function(resolve) {
            try {
                var tx = db.transaction(storeName, mode);
                var op = run(tx.objectStore(storeName));
                if (!op) { resolve(null); return; }
                op.onsuccess = function() { resolve(op.result === undefined ? null : op.result); };
                op.onerror = function() { resolve(null); };
            } catch (e) { resolve(null); }
        });
    }).catch(function() { return null; });
}

function _idbBaseSnapshot(mode, value) {
    if (mode === 'put') {
        return _idbStoreOp('kv', 'readwrite', function(store) { return store.put(value, 'baseSnapshot'); });
    }
    return _idbStoreOp('kv', 'readonly', function(store) { return store.get('baseSnapshot'); });
}

function _storeBaseSnapshot(snapshot, revision) {
    if (!snapshot || typeof PostgldSync === 'undefined') return;
    _baseSnapshot = PostgldSync.normaliseSnapshot(snapshot);
    _baseSnapshotRevision = (revision === undefined || revision === null) ? _tabBaseRevision : Number(revision);
    _idbBaseSnapshot('put', { revision: _baseSnapshotRevision, snapshot: _baseSnapshot, savedAt: new Date().toISOString() });
}

function _loadBaseSnapshot() {
    _idbBaseSnapshot('get').then(function(stored) {
        if (stored && stored.snapshot && !_baseSnapshot) {
            _baseSnapshot = stored.snapshot;
            _baseSnapshotRevision = stored.revision;
        }
    });
}

// ---- cross-tab notification -------------------------------------------------
function _onOtherTabSaved(revision) {
    revision = Number(revision);
    if (isNaN(revision) || revision === _tabBaseRevision) return;
    _baseStale = true;
    setSyncStatus('stale');
    setGdriveStatus('另一分頁已儲存至雲端版本 #' + revision + '；本分頁仍基於版本 #' + _tabBaseRevision + '。本機編輯未被覆蓋；儲存時會先顯示衝突供你選擇。', 'text-amber-600');
    showToast('另一分頁已儲存（雲端版本 #' + revision + '）。本分頁資料未被覆蓋。', 'warning', 8000);
}

function _broadcastSaved(revision) {
    try {
        if (_syncChannel) _syncChannel.postMessage({ type: 'saved', revision: Number(revision), tabId: _tabId });
    } catch (e) {}
}

function _initSyncChannel() {
    try {
        if (typeof BroadcastChannel !== 'undefined') {
            _syncChannel = new BroadcastChannel('postgld-sync');
            _syncChannel.onmessage = function(ev) {
                var msg = ev && ev.data;
                if (msg && msg.type === 'saved' && msg.tabId !== _tabId) _onOtherTabSaved(msg.revision);
            };
        }
    } catch (e) { _syncChannel = null; }
    try {
        window.addEventListener('storage', function(ev) {
            if (ev && ev.key === 'sys_sync_revision' && ev.newValue !== null) {
                _onOtherTabSaved(Number(ev.newValue));
            }
        });
    } catch (e) {}
}

// ---- operationId idempotency -------------------------------------------------
function _newOperationId() {
    try {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    } catch (e) {}
    return 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

function _pendingOperationId(payloadFingerprint) {
    try {
        var stored = JSON.parse(localStorage.getItem('sys_pending_operation') || 'null');
        if (stored && stored.id && stored.fp === payloadFingerprint) return stored.id;
    } catch (e) {}
    var id = _newOperationId();
    try { localStorage.setItem('sys_pending_operation', JSON.stringify({ id: id, fp: payloadFingerprint })); } catch (e) {}
    return id;
}

function _clearPendingOperation() {
    try { localStorage.removeItem('sys_pending_operation'); } catch (e) {}
}


// ---- Drive photos (Step 2c) ------------------------------------------------
// Migrated people have empty Image Data chunks; identity is
// colleaguesMeta[name].{imageFileId,imageHash,imageVersion} and bodies are
// fetched lazily (GET mode=image) into an IndexedDB cache keyed
// personId@imageVersion. personImages keeps legacy/unsaved bodies only.
// Rendering never blocks on a fetch: placeholder first, swap src on arrival.
var _photoMemCache = new Map();      // cacheKey -> {hash,imageVersion,thumb,full,ts}
var _photoInflight = new Map();      // personId|kind -> Promise
var _photoFetchFailedAt = {};        // personId|kind -> timestamp (retry throttle)
// Viewport-lazy thumb fetching: pending placeholders are observed and
// only fetched as they approach the viewport; the queue caps
// concurrent GAS mode=image fetches (detail 'full' jumps the queue).
var _photoObserver = null;
var _photoObservedEls = new Set();
var _photoScanScheduled = false;
var _photoFetchQueue = (typeof PostgldSync !== 'undefined' &&
    PostgldSync.createPhotoFetchQueue)
    ? PostgldSync.createPhotoFetchQueue(6) : null;
var _photoDirtyNames = {};           // name -> true: local body is an unsaved edit
var _pendingPhotoOps = new Set();    // in-flight imageUpload/imageDelete promises
var _photoMigrationRunning = false;
var _PHOTO_PLACEHOLDER_SRC = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function _markPhotoDirty(name) { if (name) _photoDirtyNames[_bareName(name)] = true; }
// Unsaved local deletion: dirty with no body. Must stay visible to the diff
// and must not render/fetch the still-on-server photo.
function _photoDeletedLocally(name) {
    var bare = _bareName(name);
    return !!(_photoDirtyNames[bare] && !_personMapGet(personImages, bare));
}
function _clearPhotoDirty(name) { if (name) delete _photoDirtyNames[_bareName(name)]; }

function _personMeta(name) {
    var meta = _mergedMetaFrom(_lastRemoteMeta && _lastRemoteMeta.colleaguesMeta, name);
    if (!meta && _baseSnapshot) meta = _mergedMetaFrom(_baseSnapshot.colleaguesMeta, name);
    return meta || null;
}

function _personNameById(personId) {
    var maps = [(_lastRemoteMeta && _lastRemoteMeta.colleaguesMeta) || {},
                (_baseSnapshot && _baseSnapshot.colleaguesMeta) || {}];
    for (var i = 0; i < maps.length; i++) {
        var names = Object.keys(maps[i]);
        for (var j = 0; j < names.length; j++) {
            if (String((maps[i][names[j]] || {}).personId) === String(personId)) return _bareName(names[j]);
        }
    }
    return '';
}

function _resolvePersonId(name) {
    var meta = _personMeta(name);
    if (meta && meta.personId) return String(meta.personId);
    if (typeof PersonStore !== 'undefined') {
        var ids = Object.keys(PersonStore);
        for (var i = 0; i < ids.length; i++) {
            if (PersonStore[ids[i]] && _samePerson(PersonStore[ids[i]].name, name)) return ids[i];
        }
    }
    return '';
}

function _recordPhotoHash(name, hash, body) {
    if (!name || !hash || !body || typeof PostgldSync === 'undefined') return;
    if (/^imghash:/.test(body)) return;
    _photoHashByName[_bareName(name)] = { hash: String(hash), marker: PostgldSync.imageMarker(body) };
    try { localStorage.setItem('sys_photo_hashes', JSON.stringify(_photoHashByName)); } catch (e) {}
}

// Is this local body the photo the server meta describes?
function _bodyMatchesMeta(name, body, meta) {
    if (!body || !meta || !meta.imageHash) return false;
    if (typeof PostgldSync !== 'undefined' &&
        PostgldSync.bodyMatchesImageHash(body, meta.imageHash)) return true;
    var known = _personMapGet(_photoHashByName, name);
    return !!(known && known.hash === String(meta.imageHash) &&
        typeof PostgldSync !== 'undefined' &&
        known.marker === PostgldSync.imageMarker(body));
}

function _updatePersonMeta(name, updates) {
    name = _bareName(name);
    if (!_lastRemoteMeta) _lastRemoteMeta = { recordsById: {}, colleaguesMeta: {}, postsMeta: {}, noticesMeta: {} };
    if (!_lastRemoteMeta.colleaguesMeta) _lastRemoteMeta.colleaguesMeta = {};
    var meta = Object.assign({}, _personMeta(name) || {},
        { personId: (_personMeta(name) || {}).personId || _resolvePersonId(name) });
    Object.keys(updates || {}).forEach(function(k) {
        if (updates[k] !== undefined) meta[k] = updates[k];
    });
    Object.keys(_lastRemoteMeta.colleaguesMeta).forEach(function(k) {
        if (_samePerson(k, name)) delete _lastRemoteMeta.colleaguesMeta[k];
    });
    _lastRemoteMeta.colleaguesMeta[name] = meta;
    return meta;
}

// Fold a confirmed photo change into base + meta so the delta diff does not
// re-send it. marker: imghash marker, '' for deleted, null to leave as-is.
function _foldPhotoIntoBase(name, metaUpdates, marker, revision) {
    name = _bareName(name);
    var meta = _updatePersonMeta(name, metaUpdates);
    if (_baseSnapshot) {
        if (!_baseSnapshot.colleaguesMeta) _baseSnapshot.colleaguesMeta = {};
        var baseMeta = Object.assign({}, _mergedMetaFrom(_baseSnapshot.colleaguesMeta, name) || meta, metaUpdates || {});
        Object.keys(_baseSnapshot.colleaguesMeta).forEach(function(k) {
            if (_samePerson(k, name)) delete _baseSnapshot.colleaguesMeta[k];
        });
        _baseSnapshot.colleaguesMeta[name] = baseMeta;
        if (!_baseSnapshot.images) _baseSnapshot.images = {};
        Object.keys(_baseSnapshot.images).forEach(function(k) {
            if (k !== name && _samePerson(k, name)) delete _baseSnapshot.images[k];
        });
        if (marker === '') delete _baseSnapshot.images[name];
        else if (marker) _baseSnapshot.images[name] = marker;
        _rememberSyncBaseline(
            (revision === undefined || revision === null) ? _tabBaseRevision : revision,
            _baseSnapshot, _baseSnapshot);
    }
    return meta;
}

function _photoCacheGet(key) {
    if (_photoMemCache.has(key)) return Promise.resolve(_photoMemCache.get(key));
    return _idbStoreOp('photos', 'readonly', function(store) { return store.get(key); })
        .then(function(value) {
            if (value) _photoMemCache.set(key, value);
            return value || null;
        });
}

function _photoCachePut(key, value) {
    _photoMemCache.set(key, value);
    return _idbStoreOp('photos', 'readwrite', function(store) { return store.put(value, key); });
}

function _invalidatePersonPhoto(personId) {
    if (!personId) return;
    var prefix = String(personId) + '@';
    Array.from(_photoMemCache.keys()).forEach(function(key) {
        if (key.indexOf(prefix) === 0) _photoMemCache.delete(key);
    });
    Array.from(_photoInflight.keys()).forEach(function(key) {
        if (key.indexOf(String(personId) + '|') === 0) _photoInflight.delete(key);
    });
    _idbStoreOp('photos', 'readonly', function(store) {
        return store.getAllKeys ? store.getAllKeys() : null;
    }).then(function(keys) {
        (keys || []).forEach(function(key) {
            if (String(key).indexOf(prefix) === 0) {
                _idbStoreOp('photos', 'readwrite', function(store) { return store.delete(key); });
            }
        });
    });
}

function _memPhotoForPerson(personId) {
    var prefix = String(personId) + '@';
    var found = null;
    _photoMemCache.forEach(function(value, key) {
        if (key.indexOf(prefix) === 0) found = value;
    });
    return found;
}

// Synchronous best-available body for rendering (never fetches).
function _personPhotoSrc(name, kind) {
    name = _bareName(name);
    if (_photoDeletedLocally(name)) return '';
    var meta = _personMeta(name);
    var body = _personMapGet(personImages, name) || '';
    if (!body && typeof extractNicknameSuffix === 'function' &&
        extractNicknameSuffix(name)) {
        // Body uploaded under the plain head still displays for the
        // suffix identity.
        body = _personMapGet(personImages, stripNicknameSuffix(name)) || '';
    }
    if (body && (!_photoDirtyNames[name] ? (!meta || !meta.imageHash || _bodyMatchesMeta(name, body, meta)) : true)) {
        return body;
    }
    var personId = meta && meta.personId ? String(meta.personId) : _resolvePersonId(name);
    if (personId) {
        var cached = _memPhotoForPerson(personId);
        if (cached && typeof PostgldSync !== 'undefined' &&
            !PostgldSync.needsPhotoFetch(meta, cached, kind)) {
            return kind === 'full' ? (cached.full || cached.thumb || '') : (cached.thumb || cached.full || '');
        }
        if (cached && kind === 'full' && cached.thumb &&
            (!meta || !meta.imageHash || String(cached.hash || '') === String(meta.imageHash))) {
            return cached.thumb; // show thumb while full loads
        }
    }
    return '';
}

function _swapPhotoElements(personId, dataUrl) {
    if (!personId || !dataUrl || typeof document === 'undefined') return;
    document.querySelectorAll('[data-person-id]').forEach(function(el) {
        if (el.getAttribute('data-person-id') !== String(personId)) return;
        if (_photoObserver) _photoObserver.unobserve(el);
        _photoObservedEls.delete(el);
        if (el.tagName === 'IMG') {
            el.src = dataUrl;
            el.removeAttribute('data-photo-pending');
        } else {
            var img = document.createElement('img');
            img.loading = 'lazy';
            img.decoding = 'async';
            img.alt = '';
            img.className = el.getAttribute('data-photo-class') || '';
            img.setAttribute('data-person-id', String(personId));
            img.src = dataUrl;
            el.replaceWith(img);
        }
    });
}

function _gasScriptUrl() {
    var input = document.getElementById('gdriveLink');
    var url = input ? input.value.trim() : '';
    if (!url) { try { url = localStorage.getItem('sys_gdrive_link') || ''; } catch (e) {} }
    var parsed = convertGdriveLink(url);
    return parsed && parsed.type === 'appsscript' ? parsed.url : '';
}

// Lazy fetch one person's photo (thumb for lists, full for detail).
// Deduped while in flight; failures leave the placeholder and a later
// render retries (throttled so render bursts do not hammer GAS).
// Memory/IndexedDB hits resolve immediately; only the GAS network
// fetch goes through the concurrency queue (opts.priority: lower
// first; 'full' defaults ahead of viewport thumbs).
function _ensurePersonPhoto(name, kind, opts) {
    name = _bareName(name);
    kind = kind === 'full' ? 'full' : 'thumb';
    var meta = _personMeta(name);
    if (!meta || typeof PostgldSync === 'undefined' || !PostgldSync.metaHasDrivePhoto(meta)) {
        return Promise.resolve('');
    }
    var personId = String(meta.personId || _resolvePersonId(name) || '');
    if (!personId) return Promise.resolve('');
    var mem = _memPhotoForPerson(personId);
    if (mem && !PostgldSync.needsPhotoFetch(meta, mem, kind)) {
        var hit = kind === 'full' ? (mem.full || '') : (mem.thumb || mem.full || '');
        if (hit) { _swapPhotoElements(personId, hit); return Promise.resolve(hit); }
    }
    var flightKey = personId + '|' + kind;
    if (_photoInflight.has(flightKey)) return _photoInflight.get(flightKey);
    if (_photoFetchFailedAt[flightKey] && Date.now() - _photoFetchFailedAt[flightKey] < 5000) {
        return Promise.resolve('');
    }
    var cacheKey = PostgldSync.photoCacheKey(personId, meta.imageVersion);
    var promise = _photoCacheGet(cacheKey).then(function(cached) {
        if (cached && !PostgldSync.needsPhotoFetch(meta, cached, kind)) {
            var hit2 = kind === 'full' ? (cached.full || '') : (cached.thumb || cached.full || '');
            if (hit2) { _swapPhotoElements(personId, hit2); return hit2; }
        }
        var url = _gasScriptUrl();
        if (!url) throw new Error('Apps Script 連結未設定');
        var imgUrl = new URL(url);
        imgUrl.searchParams.set('mode', 'image');
        imgUrl.searchParams.set('id', personId);
        imgUrl.searchParams.set('kind', kind);
        var fetchPhoto = function() {
            return fetchAppsScript(imgUrl.toString(), { allowErrorJson: true });
        };
        var priority = (opts && typeof opts.priority === 'number')
            ? opts.priority : (kind === 'full' ? 0 : 1);
        var fetched = _photoFetchQueue
            ? _photoFetchQueue.run(fetchPhoto, priority) : fetchPhoto();
        return fetched.then(function(result) {
            if (!result || result.success === false) {
                throw new Error((result && (result.message || result.error)) || '相片載入失敗');
            }
            var dataUrl = result.dataUrl || result.imageData || result.base64 || '';
            if (dataUrl && dataUrl.indexOf('data:') !== 0) {
                dataUrl = 'data:image/jpeg;base64,' + dataUrl;
            }
            if (!dataUrl) throw new Error('相片回應缺少 dataUrl');
            var hash = String(result.hash || result.imageHash || meta.imageHash || '');
            var imageVersion = parseInt(result.imageVersion, 10) || meta.imageVersion || 0;
            var entry = Object.assign({}, cached || {}, {
                hash: hash, imageVersion: imageVersion, ts: Date.now()
            });
            entry[kind] = dataUrl;
            if (kind === 'full' && !entry.thumb) entry.thumb = dataUrl;
            var putKey = PostgldSync.photoCacheKey(personId, imageVersion);
            return _photoCachePut(putKey, entry).then(function() {
                _recordPhotoHash(name, hash, kind === 'full' ? dataUrl : (entry.full || ''));
                if ((hash && hash !== String(meta.imageHash || '')) ||
                    (imageVersion && imageVersion !== (meta.imageVersion || 0))) {
                    // Cloud photo moved since our meta: adopt its identity.
                    _foldPhotoIntoBase(name, {
                        imageHash: hash || meta.imageHash,
                        imageVersion: imageVersion || meta.imageVersion
                    }, hash ? PostgldSync.serverPhotoMarker(hash) : null);
                }
                delete _photoFetchFailedAt[flightKey];
                _swapPhotoElements(personId, dataUrl);
                return dataUrl;
            });
        });
    }).catch(function(err) {
        _photoFetchFailedAt[flightKey] = Date.now();
        addLog('人物相片載入失敗（' + name + '）：' + err.message, 'info');
        return '';
    }).then(function(value) {
        _photoInflight.delete(flightKey);
        return value;
    });
    _photoInflight.set(flightKey, promise);
    return promise;
}

// Observe pending Drive-photo placeholders and fetch each thumb only
// as it approaches the viewport (200px ahead), so rendering the
// ~460-tile grid / full list no longer fires every holder's GAS
// fetch upfront. Re-renders replace placeholders wholesale: detached
// elements are pruned from observation on every scan, and a scan is
// triggered after each chunked insert (grid/list/cards) plus a
// coalesced post-render scan for any other insertion path. Without
// IntersectionObserver, fall back to fetching all pending (still
// concurrency-capped by the queue).
function _scanPendingPhotos() {
    if (typeof document === 'undefined') return;
    var pending = document.querySelectorAll('[data-photo-pending][data-photo-name]');
    if (typeof IntersectionObserver === 'undefined') {
        pending.forEach(function(el) {
            var nm = el.getAttribute('data-photo-name');
            if (nm) _ensurePersonPhoto(nm,
                el.getAttribute('data-photo-kind') || 'thumb', { priority: 1 });
        });
        return;
    }
    if (!_photoObserver) {
        _photoObserver = new IntersectionObserver(function(entries) {
            entries.forEach(function(entry) {
                if (!entry.isIntersecting) return;
                var el = entry.target;
                _photoObserver.unobserve(el);
                _photoObservedEls.delete(el);
                if (!el.isConnected ||
                    !el.hasAttribute('data-photo-pending')) return;
                var nm = el.getAttribute('data-photo-name');
                if (nm) _ensurePersonPhoto(nm,
                    el.getAttribute('data-photo-kind') || 'thumb',
                    { priority: 1 });
            });
        }, { rootMargin: '200px' });
    }
    // Prune placeholders a re-render already removed.
    _photoObservedEls.forEach(function(el) {
        if (!el.isConnected) {
            _photoObserver.unobserve(el);
            _photoObservedEls.delete(el);
        }
    });
    pending.forEach(function(el) {
        if (_photoObservedEls.has(el)) return;
        _photoObservedEls.add(el);
        _photoObserver.observe(el);
    });
}
function _schedulePhotoScan() {
    if (_photoScanScheduled) return;
    _photoScanScheduled = true;
    setTimeout(function() {
        _photoScanScheduled = false;
        _scanPendingPhotos();
    }, 0);
}
// After a sync invalidates cached photos, on-screen placeholders must
// refetch but off-screen ones must stay lazy: drop observation state
// and rescan — the observer fires immediately only for elements
// already intersecting.
function _rescanPendingPhotos() {
    if (_photoObserver) {
        _photoObservedEls.forEach(function(el) {
            _photoObserver.unobserve(el);
        });
        _photoObservedEls.clear();
    }
    _scanPendingPhotos();
}

// Avatar HTML for list/card rendering: body if held, Drive placeholder
// (initials, data-person-id) + viewport-lazy thumb fetch if migrated,
// else initials.
function _avatarHtml(name, imgClass, placeholderClass, placeholderTag) {
    var tag = placeholderTag || 'span';
    name = _bareName(name);
    var initial = escapeHtml((name || '?')[0] || '?');
    var src = _personPhotoSrc(name, 'thumb');
    var meta = _personMeta(name);
    var personId = meta && meta.personId ? String(meta.personId) : '';
    if (src) {
        return '<img loading="lazy" decoding="async" src="' + src + '"' +
            (personId ? ' data-person-id="' + escapeHtml(personId) + '"' : '') +
            ' class="' + imgClass + '" alt="">';
    }
    if (meta && personId && !_photoDeletedLocally(name) &&
        typeof PostgldSync !== 'undefined' &&
        PostgldSync.metaHasDrivePhoto(meta)) {
        _schedulePhotoScan();
        return '<' + tag + ' data-person-id="' + escapeHtml(personId) +
            '" data-photo-name="' + escapeHtml(name) + '" data-photo-kind="thumb"' +
            ' data-photo-class="' + escapeHtml(imgClass) + '" data-photo-pending="1"' +
            ' class="' + placeholderClass + '">' + initial + '</' + tag + '>';
    }
    return '<' + tag + ' class="' + placeholderClass + '">' + initial + '</' + tag + '>';
}

// Merge remote image bodies into personImages without ever wiping a body
// just because canonical chunks are empty after Drive migration.
function _mergeRemoteImages(remoteImages, metaMap) {
    // Canonical bare-name keys throughout: a photo under 'Miss CHAN…'
    // and meta under 'Ms CHAN…' merge into the one colleague.
    var merged = _canonicalisePersonMap(personImages || {});
    var names = {};
    Object.keys(remoteImages || {}).forEach(function(name) { names[_bareName(name)] = 1; });
    Object.keys(metaMap || {}).forEach(function(name) { names[_bareName(name)] = 1; });
    Object.keys(names).forEach(function(name) {
        var meta = _mergedMetaFrom(metaMap, name) || {};
        var remoteBody = _personMapGet(remoteImages, name) || '';
        if (/^img:\d+:[0-9a-z]+$/.test(remoteBody)) {
            return; // marker only (snapshot/feed): keep whatever body we hold
        }
        if (remoteBody && !/^imghash:/.test(remoteBody)) {
            merged[name] = remoteBody;
            _recordPhotoHash(name, meta.imageHash, remoteBody);
            _clearPhotoDirty(name);
            return;
        }
        if (meta.imageHash || meta.imageFileId) {
            // Drive photo, no chunk body: keep a matching or unsaved local
            // body; drop a stale one so it is never re-uploaded over cloud.
            if (merged[name] && !_photoDirtyNames[name] &&
                !_bodyMatchesMeta(name, merged[name], meta)) {
                delete merged[name];
            }
            return;
        }
        // No Drive identity and no chunk body: photo deleted / never had one.
        if (!_photoDirtyNames[name]) delete merged[name];
    });
    return merged;
}

// True when local-vs-remote difference is only photo identity format
// (hash fields added / marker form changed by migration), not a real edit.
function _isPhotoMetaOnlyDiff(data) {
    if (typeof PostgldSync === 'undefined' || !data) return false;
    try {
        var localSnap = _localSyncSnapshot();
        var remoteSnap = _remoteSyncSnapshot(data);
        var diff = PostgldSync.diffSnapshots(localSnap, remoteSnap);
        if (diff.onlyLocal || diff.onlyCloud || diff.changed) return false;
        var cats = Object.keys(diff.metadata || {});
        for (var i = 0; i < cats.length; i++) {
            if (cats[i] !== 'images' && cats[i] !== 'colleaguesMeta' &&
                diff.metadata[cats[i]] > 0) return false;
        }
        // Every differing image must be explained by the remote Drive hash:
        // local body matches it, or we hold no body. A genuinely edited
        // local photo does not match and stays a real conflict.
        var names = {};
        Object.keys(localSnap.images || {}).forEach(function(n) { names[n] = 1; });
        Object.keys(remoteSnap.images || {}).forEach(function(n) { names[n] = 1; });
        var ok = true;
        Object.keys(names).forEach(function(name) {
            var localMarker = PostgldSync.imageMarker((localSnap.images || {})[name] || '');
            var remoteMarker = PostgldSync.imageMarker((remoteSnap.images || {})[name] || '');
            if (localMarker === remoteMarker) return;
            var meta = _mergedMetaFrom(data.colleaguesMeta, name) || {};
            var body = _personMapGet(personImages, name) || '';
            if (!meta.imageHash) { ok = false; return; }
            if (body && !_bodyMatchesMeta(name, body, meta)) ok = false;
            if (_photoDirtyNames[name]) ok = false;
        });
        return ok;
    } catch (e) { return false; }
}

function _makeThumbDataUrl(img, maxDim) {
    try {
        var plan = (typeof PostgldSync !== 'undefined')
            ? PostgldSync.planThumb(img.width, img.height, maxDim || 160)
            : { width: img.width, height: img.height };
        var canvas = document.createElement('canvas');
        canvas.width = plan.width;
        canvas.height = plan.height;
        canvas.getContext('2d').drawImage(img, 0, 0, plan.width, plan.height);
        return canvas.toDataURL('image/jpeg', 0.75);
    } catch (e) { return ''; }
}

function _pendingPhotoBatch(fingerprint) {
    try {
        var stored = JSON.parse(localStorage.getItem('sys_pending_photo_op') || 'null');
        if (stored && stored.id && stored.fp === fingerprint) return stored.id;
    } catch (e) {}
    var id = _newOperationId();
    try {
        localStorage.setItem('sys_pending_photo_op', JSON.stringify({ id: id, fp: fingerprint }));
    } catch (e) {}
    return id;
}

function _clearPendingPhotoBatch() {
    try { localStorage.removeItem('sys_pending_photo_op'); } catch (e) {}
}

function _isUnknownActionResult(result) {
    if (!result) return false;
    var text = String(result.code || '') + ' ' + String(result.message || result.error || '');
    return /UNKNOWN_ACTION|不支援的操作|unknown action/i.test(text);
}

// POST to GAS with automatic retry when the workbook lock is busy
// (LOCK_TIMEOUT). The identical payload object is resent, so batchId /
// operationId stay the same and GAS dedupes a batch that already
// landed — a retry can never double-apply. Throws a clear message
// only after the retries are exhausted.
function _postAppsScriptJson(url, payloadObj, actionLabel) {
    var body = JSON.stringify(payloadObj);
    function attempt() {
        return fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' },
            body: body, redirect: 'follow',
            signal: AbortSignal.timeout(120000) })
            .then(function(resp) { return resp.json().catch(function() { return {}; }); });
    }
    if (typeof PostgldSync === 'undefined' || !PostgldSync.retryOnBusy) {
        return attempt();
    }
    return PostgldSync.retryOnBusy(attempt, {
        onRetry: function(retryNumber, delayMs) {
            setGdriveStatus('⏳ 工作表忙碌，等候中…（第 ' + retryNumber +
                ' 次自動重試，約 ' + Math.round(delayMs / 1000) +
                ' 秒後）改動保留在本機，請勿關閉分頁。', 'text-amber-600');
            addLog('Workbook busy; auto-retry ' + retryNumber + ' in ' +
                delayMs + 'ms (' + (actionLabel || 'POST') + ')', 'info');
        }
    }).then(function(result) {
        if (PostgldSync.isWorkbookBusyResult(result)) {
            throw new Error(PostgldSync.busyExhaustedMessage(actionLabel || '儲存'));
        }
        return result;
    });
}

function _postPhotoAction(url, payload) {
    return _postAppsScriptJson(url, payload, '上載相片');
}

// Upload one photo straight to Drive via GAS. Returns
// 'uploaded' | 'legacy' (old GAS / no identity: caller keeps local body for
// the delta/snapshot path) | 'conflict' | 'error'.
async function _uploadPersonPhoto(name, body, thumb) {
    var meta = _personMeta(name) || {};
    // Only a server Person ID can imageUpload; a derived PersonStore
    // hash is unknown to GAS (PERSON_NOT_FOUND) and the save path
    // creates/merges the Colleagues row with Name + photo instead.
    var personId = meta.personId ? String(meta.personId) : '';
    var url = _gasScriptUrl();
    if (!personId || !url || typeof PostgldSync === 'undefined') return 'legacy';
    var actor = _actorIdentity();
    var imageHash = PostgldSync.imageMarker(body);
    var batchId = _pendingPhotoBatch('imageUpload|' + personId + '|' + imageHash);
    var result;
    try {
        result = await _postPhotoAction(url, {
            pwd: localStorage.getItem('sys_api_pwd') || '', schemaVersion: 3,
            action: 'imageUpload', personId: personId,
            imageData: body, thumbData: thumb || undefined,
            imageHash: imageHash,
            baseImageVersion: meta.imageVersion || 0,
            actorId: actor.actorId, actorName: actor.actorName, batchId: batchId
        });
    } catch (e) {
        setGdriveStatus('⚠ 相片上載失敗（' + e.message + '）；相片保留在本機，可重新上載重試（同一 batchId 去重）。', 'text-amber-600');
        return 'error';
    }
    if (result && result.success) {
        _clearPendingPhotoBatch();
        var newHash = String(result.imageHash || result.hash || imageHash);
        var newVersion = parseInt(result.imageVersion, 10) ||
            ((meta.imageVersion || 0) + 1);
        _recordPhotoHash(name, newHash, body);
        _foldPhotoIntoBase(name, {
            imageHash: newHash, imageVersion: newVersion,
            imageFileId: String(result.imageFileId || meta.imageFileId || 'drive'),
            imageThumbFileId: String(result.imageThumbFileId || meta.imageThumbFileId || '')
        }, PostgldSync.serverPhotoMarker(newHash), result.revision);
        _photoCachePut(PostgldSync.photoCacheKey(personId, newVersion), {
            hash: newHash, imageVersion: newVersion,
            thumb: thumb || body, full: body, ts: Date.now()
        });
        _clearPhotoDirty(name);
        _swapPhotoElements(personId, thumb || body);
        setGdriveStatus('✓ 相片已上載至 Drive（' + name + '，ImageVersion ' + newVersion + '）', 'text-emerald-600');
        return 'uploaded';
    }
    if (result && result.code === 'PERSON_NOT_FOUND') {
        _clearPendingPhotoBatch();
        return 'legacy';
    }
    if (_isUnknownActionResult(result)) {
        _clearPendingPhotoBatch();
        setGdriveStatus('⟳ GAS 未支援 imageUpload（舊版本）；相片保留在本機，儲存時以 delta op 附 chunks 上載（舊 GAS 會明確拒絕，不會整表覆蓋）。', 'text-amber-600');
        addLog('imageUpload unsupported by GAS; legacy photo path for ' + name, 'info');
        return 'legacy';
    }
    if (result && (result.code === 'IMAGE_VERSION_CONFLICT' ||
        /IMAGE_VERSION_CONFLICT/.test(String(result.message || '')))) {
        _clearPendingPhotoBatch();
        return 'conflict';
    }
    setGdriveStatus('⚠ 相片上載被拒：' + ((result && (result.message || result.error)) || '未知錯誤') +
        '；相片保留在本機。', 'text-amber-600');
    return 'error';
}

async function _deletePersonPhoto(name) {
    var meta = _personMeta(name) || {};
    var personId = meta.personId ? String(meta.personId) : '';
    var url = _gasScriptUrl();
    var hasDrivePhoto = typeof PostgldSync !== 'undefined' &&
        PostgldSync.metaHasDrivePhoto(meta);
    if (!hasDrivePhoto || !personId || !url) return 'legacy';
    var actor = _actorIdentity();
    var batchId = _pendingPhotoBatch('imageDelete|' + personId + '|' + (meta.imageVersion || 0));
    var result;
    try {
        result = await _postPhotoAction(url, {
            pwd: localStorage.getItem('sys_api_pwd') || '', schemaVersion: 3,
            action: 'imageDelete', personId: personId,
            baseImageVersion: meta.imageVersion || 0,
            actorId: actor.actorId, actorName: actor.actorName, batchId: batchId
        });
    } catch (e) {
        setGdriveStatus('⚠ 相片刪除失敗（' + e.message + '）；本機相片已移除，可重新同步確認雲端狀態。', 'text-amber-600');
        return 'error';
    }
    if (result && result.success) {
        _clearPendingPhotoBatch();
        var newVersion = parseInt(result.imageVersion, 10) ||
            ((meta.imageVersion || 0) + 1);
        _invalidatePersonPhoto(personId);
        _foldPhotoIntoBase(name, {
            imageHash: '', imageFileId: '', imageVersion: newVersion
        }, '', result.revision);
        _clearPhotoDirty(name);
        setGdriveStatus('✓ Drive 相片已刪除（' + name + '）', 'text-emerald-600');
        return 'deleted';
    }
    if (result && result.code === 'PERSON_NOT_FOUND') {
        _clearPendingPhotoBatch();
        return 'legacy';
    }
    if (_isUnknownActionResult(result)) {
        _clearPendingPhotoBatch();
        setGdriveStatus('⟳ GAS 未支援 imageDelete（舊版本）；本機相片已移除，儲存時以舊格式同步刪除。', 'text-amber-600');
        return 'legacy';
    }
    if (result && (result.code === 'IMAGE_VERSION_CONFLICT' ||
        /IMAGE_VERSION_CONFLICT/.test(String(result.message || '')))) {
        _clearPendingPhotoBatch();
        return 'conflict';
    }
    setGdriveStatus('⚠ 相片刪除被拒：' + ((result && (result.message || result.error)) || '未知錯誤'), 'text-amber-600');
    return 'error';
}

// Admin: migrate legacy Image Data chunks to Drive, 20 per GAS call,
// looping until none remain (bounded). Chunks are cleared server-side only
// after the Drive copy is verified (GAS-side guarantee).
async function migratePhotosToDrive() {
    if (!isAdmin() || _photoMigrationRunning) return;
    var url = _gasScriptUrl();
    if (!url) { showToast('請先設定 Apps Script 連結。', 'warning'); return; }
    if (!window.confirm('將人物相片由工作表 Image Data chunks 遷移至 Google Drive？\n\n' +
        '每批遷移 20 張；chunks 只會在 Drive 副本驗證成功後才清除。' +
        '遷移後相片改為按需載入（lazy fetch + 本機快取）。')) return;
    var btn = document.getElementById('migratePhotosBtn');
    var status = document.getElementById('migratePhotosStatus');
    _photoMigrationRunning = true;
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 遷移相片中…'; }
    var totalMigrated = 0, totalFailed = 0, remaining = null, batches = 0;
    try {
        while (batches < 50) {
            batches++;
            var actor = _actorIdentity();
            var result = await _postPhotoAction(url, {
                pwd: localStorage.getItem('sys_api_pwd') || '', schemaVersion: 3,
                action: 'migratePhotos', limit: 20,
                actorId: actor.actorId, actorName: actor.actorName,
                batchId: _newOperationId()
            });
            if (_isUnknownActionResult(result)) {
                throw new Error('GAS 未支援 migratePhotos（舊版本），請先部署新版 Apps Script。');
            }
            if (!result || result.success === false) {
                throw new Error((result && (result.message || result.error)) || '遷移失敗');
            }
            var migrated = Number(result.migrated || 0);
            var failed = Number(result.failed || 0);
            remaining = (result.remaining === undefined || result.remaining === null)
                ? null : Number(result.remaining);
            totalMigrated += migrated;
            totalFailed += failed;
            var progress = '遷移中：第 ' + batches + ' 批，已遷移 ' + totalMigrated +
                ' 張，失敗 ' + totalFailed + ' 張' +
                (remaining === null ? '' : '，尚餘 ' + remaining + ' 張');
            if (status) { status.textContent = progress; status.classList.remove('hidden'); }
            setGdriveStatus('⟳ ' + progress, 'text-blue-500');
            if (remaining !== null && remaining <= 0) break;
            if (migrated === 0) break; // no progress: do not retry failures in a loop
        }
        var doneText = '✓ 相片遷移完成：共遷移 ' + totalMigrated + ' 張，失敗 ' +
            totalFailed + ' 張' + (remaining === null ? '' : '，尚餘 ' + remaining + ' 張') + '。';
        if (status) { status.textContent = doneText; status.classList.remove('hidden'); }
        setGdriveStatus(doneText, totalFailed ? 'text-amber-600' : 'text-emerald-600');
        addLog(doneText, 'info');
        if (!_hasLocalSyncChanges()) {
            await autoSyncFromGdrive(url);
        } else {
            setGdriveStatus(doneText + '本機有未上載改動，未自動重新同步；請儲存或手動「立即同步」取得相片清單。', 'text-amber-600');
        }
    } catch (e) {
        var errText = '⚠ 相片遷移中止：' + e.message + '（已遷移 ' + totalMigrated +
            ' 張，失敗 ' + totalFailed + ' 張）';
        if (status) { status.textContent = errText; status.classList.remove('hidden'); }
        setGdriveStatus(errText, 'text-red-500');
        showToast(errText, 'error', 7000);
    } finally {
        _photoMigrationRunning = false;
        if (btn) { btn.disabled = false; btn.textContent = '遷移相片到 Drive'; }
    }
}

let _remoteSyncInProgress = false;
let _startupSyncComplete = false;
var _pendingStartupSyncUrl = '';

let _validationCache = null;
let _adminOverrides = (function() { try { return JSON.parse(localStorage.getItem('sys_admin_overrides_pro') || '{}'); } catch(e) { return {}; } })();
// Persistent per-issue dismissals keyed by movementId|ruleId|fingerprint
// (NOT array index — index keying in localStorage only was why ignored
// errors kept re-emerging after sync/reorder). Synced server-side as
// Links edges (kind validation-dismissal) once GAS 3.11 is deployed;
// until then they persist locally and push on the first save after.
let _validationDismissals = {};
try { _validationDismissals = JSON.parse(localStorage.getItem('sys_validation_dismissals_pro') || '{}') || {}; } catch(e) { _validationDismissals = {}; }
let _dismissalsSupported = false;
function _persistDismissals() {
    try { localStorage.setItem('sys_validation_dismissals_pro', JSON.stringify(_validationDismissals)); } catch(e) {}
}
function _mergeRemoteDismissals(remote) {
    // Remote authoritative, plus local pending changes vs base:
    // keys added locally since base survive; keys deleted locally since
    // base stay deleted. Without a base, union (first sync after upgrade
    // must not wipe locally ignored issues).
    var out = {};
    Object.keys(remote || {}).forEach(function(k) { out[k] = remote[k]; });
    var base = (_baseSnapshot && _baseSnapshot.validationDismissals) || null;
    Object.keys(_validationDismissals || {}).forEach(function(k) {
        if (!base || !base[k]) out[k] = _validationDismissals[k];
    });
    if (base) {
        Object.keys(base).forEach(function(k) {
            if (!_validationDismissals[k]) delete out[k];
        });
    }
    return out;
}

// Post retitle links { "OldTitle||Dept": {retitledToKey:"NewTitle||Dept",
// effectiveDate, version} }: a renamed post keeps its original title
// strings on movements; this map alone records old -> current title.
// Synced as Links edges (kind post-retitle) once GAS supports it; until
// then links persist locally and push on the first save after support.
// Bare global for validation/as-of engines, mirrored on window.
let _postRetitleLinks = {};
try { _postRetitleLinks = JSON.parse(localStorage.getItem('sys_post_retitle_links_pro') || '{}') || {}; } catch(e) { _postRetitleLinks = {}; }
if (typeof PostgldSync !== 'undefined' && PostgldSync.normalisePostRetitleLinks) {
    _postRetitleLinks = PostgldSync.normalisePostRetitleLinks(_postRetitleLinks);
}
let _postRetitleSupported = false;
window._postRetitleLinks = _postRetitleLinks;
window._postRetitleSupported = _postRetitleSupported;
function _setPostRetitleLinks(map) {
    _postRetitleLinks = (typeof PostgldSync !== 'undefined' &&
        PostgldSync.normalisePostRetitleLinks)
        ? PostgldSync.normalisePostRetitleLinks(map || {}) : (map || {});
    window._postRetitleLinks = _postRetitleLinks;
    return _postRetitleLinks;
}
function _setPostRetitleSupported(v) {
    _postRetitleSupported = v === true;
    window._postRetitleSupported = _postRetitleSupported;
}
function _persistPostRetitleLinks() {
    window._postRetitleLinks = _postRetitleLinks;
    try { localStorage.setItem('sys_post_retitle_links_pro', JSON.stringify(_postRetitleLinks)); } catch(e) {}
}
function _mergeRemotePostRetitleLinks(remote) {
    // Mirror _mergeRemoteDismissals: remote authoritative, plus local
    // pending changes vs base — additions and effective-date/retarget
    // edits survive, deletions stay deleted. No base = union (local
    // wins) so first sync after upgrade cannot wipe pending links. A
    // base stored before server support (postRetitleSupported false)
    // never reached the server, so it counts as no base. Keys match
    // by post identity: the same link stored under a spelling variant
    // on either side is one link, not a deletion + addition pair.
    var norm = function(m) {
        return (typeof PostgldSync !== 'undefined' &&
            PostgldSync.normalisePostRetitleLinks)
            ? PostgldSync.normalisePostRetitleLinks(m || {}) : (m || {});
    };
    var byIdentity = function(map) {
        var out = {};
        Object.keys(map || {}).forEach(function(k) {
            out[_postIdentityKey(k)] = { key: k, entry: map[k] };
        });
        return out;
    };
    var out = norm(remote);
    var base = (_baseSnapshot && _baseSnapshot.postRetitleSupported === true)
        ? norm(_baseSnapshot.postRetitleLinks) : null;
    var local = norm(_postRetitleLinks);
    var baseById = base ? byIdentity(base) : null;
    var localById = byIdentity(local);
    var sameLink = function(a, b) {
        return !!a && !!b &&
            _postIdentityKey(a.retitledToKey) ===
                _postIdentityKey(b.retitledToKey) &&
            (a.effectiveDate || '') === (b.effectiveDate || '');
    };
    Object.keys(local).forEach(function(k) {
        var idk = _postIdentityKey(k);
        if (!base || !sameLink(baseById[idk] && baseById[idk].entry,
                local[k])) {
            Object.keys(out).forEach(function(ok) {
                if (_postIdentityKey(ok) === idk) delete out[ok];
            });
            out[k] = local[k];
        }
    });
    if (base) {
        Object.keys(base).forEach(function(k) {
            var idk = _postIdentityKey(k);
            if (!localById[idk]) {
                Object.keys(out).forEach(function(ok) {
                    if (_postIdentityKey(ok) === idk) delete out[ok];
                });
            }
        });
    }
    return out;
}
// Apply a supported remote/snapshot link map to global state. Callers
// (_applySnapshotToLocal / applyRemoteDataToLocal) mark dirty and
// invalidate occupancy/validation/search caches right after.
function _applyRemotePostRetitleLinks(remote) {
    _setPostRetitleSupported(true);
    _setPostRetitleLinks(_mergeRemotePostRetitleLinks(remote || {}));
    _persistPostRetitleLinks();
}
function _canonicalPostKey(key) {
    if (typeof PostgldSync !== 'undefined' && PostgldSync.canonicalPostKey) {
        return PostgldSync.canonicalPostKey(key, _postRetitleLinks);
    }
    return key || '';
}
function _postRetitleChain(key) {
    if (typeof PostgldSync !== 'undefined' && PostgldSync.postRetitleChain) {
        return PostgldSync.postRetitleChain(key, _postRetitleLinks);
    }
    return [key || ''];
}
function _postRetitleAliases(key) {
    if (typeof PostgldSync !== 'undefined' && PostgldSync.postRetitleAliases) {
        return PostgldSync.postRetitleAliases(key, _postRetitleLinks);
    }
    return [key || ''];
}
function _postKeyLabel(key) {
    var parts = String(key || '').split('||');
    var title = parts[0] || '';
    var dept = parts.slice(1).join('||');
    return dept ? title + ' (' + dept + ')' : title;
}
// Longest old->canonical chain ending at key's canonical title, for the
// focus header (target may itself be the canonical end of the chain).
function _postRetitleDisplayChain(key) {
    var chain = _postRetitleChain(key);
    if (chain.length === 1) {
        var canonical = _canonicalPostIdentity(key);
        var best = chain;
        Object.keys(_postRetitleLinks || {}).forEach(function(oldKey) {
            var c = _postRetitleChain(oldKey);
            if (_canonicalPostIdentity(c[c.length - 1]) === canonical &&
                c.length > best.length) best = c;
        });
        chain = best;
    }
    if (chain.length > 1) {
        // Old titles keep their stored spelling; the current title
        // shows its display spelling.
        chain = chain.slice();
        chain[chain.length - 1] = _postDisplayKey(chain[chain.length - 1]);
    }
    return chain;
}
// Search text for every alias title/dept of a post key.
function _postRetitleSearchText(key) {
    if (!key || key === '||') return '';
    return _postRetitleAliases(key).map(function(k) {
        return k.split('||').join(' ');
    }).join('\0');
}

// ---- post identity (punctuation/space-insensitive) -----------------------
// ASO(A1) and ASO(A)1, SO(SD) and SO(S&D), dept 'Plan D' and 'PlanD'
// are one post. Identity/grouping uses the alphanumeric identity key
// (sync-utils); display uses the most-recent spelling (majority
// tie-break) resolved from movement mentions; stored maps
// (roleNotes/postOverrides/postsMeta) may key any spelling variant and
// are matched by identity, never rewritten in place by a lookup.
function _postIdentityKey(key) {
    if (typeof PostgldSync !== 'undefined' && PostgldSync.postIdentityKey) {
        return PostgldSync.postIdentityKey(key);
    }
    return key || '';
}
function _canonicalPostIdentity(key) {
    if (typeof PostgldSync !== 'undefined' &&
        PostgldSync.canonicalPostIdentity) {
        return PostgldSync.canonicalPostIdentity(key, _postRetitleLinks);
    }
    return _postIdentityKey(key);
}
function _samePostKey(a, b) {
    var ka = _canonicalPostIdentity(a);
    return !!ka && ka === _canonicalPostIdentity(b);
}
var _postDisplayCache = { recordsRef: null, recordsLen: -1, linksJson: '', map: {} };
function _postDisplayMap() {
    var linksJson = JSON.stringify(_postRetitleLinks || {});
    if (_postDisplayCache.recordsRef === records &&
        _postDisplayCache.recordsLen === (records || []).length &&
        _postDisplayCache.linksJson === linksJson) {
        return _postDisplayCache.map;
    }
    var map = (typeof PostgldSync !== 'undefined' &&
        PostgldSync.postDisplaySpellings)
        ? PostgldSync.postDisplaySpellings(records || [], _postRetitleLinks)
        : {};
    _postDisplayCache = { recordsRef: records,
        recordsLen: (records || []).length, linksJson: linksJson, map: map };
    return map;
}
// Display-spelling key for any spelling/alias of a post.
function _postDisplayKey(key) {
    if (!key || key === '||') return key || '';
    var map = _postDisplayMap();
    return map[_canonicalPostIdentity(key)] || _canonicalPostKey(key);
}
function _postDisplayLabel(key) {
    return _postKeyLabel(_postDisplayKey(key));
}
// Value from a post-keyed map (roleNotes etc.) by identity: exact key,
// then display key, then any stored spelling variant / retitle alias
// of the same post (sorted for determinism).
function _postMapGet(map, key) {
    if (!map || !key) return undefined;
    if (map[key] !== undefined && map[key] !== '') return map[key];
    var display = _postDisplayKey(key);
    if (map[display] !== undefined && map[display] !== '') {
        return map[display];
    }
    var canonical = _canonicalPostIdentity(key);
    var keys = Object.keys(map).sort();
    for (var i = 0; i < keys.length; i++) {
        if (_canonicalPostIdentity(keys[i]) === canonical &&
            map[keys[i]] !== '' && map[keys[i]] !== undefined &&
            map[keys[i]] !== null) {
            return map[keys[i]];
        }
    }
    return map[key];
}
function _postRoleNote(key) {
    return _postMapGet(roleNotes, key) || '';
}
// Write a post-keyed map value under the display spelling, dropping
// spelling-variant / alias keys so the maps converge on one entry.
function _postMapSet(map, key, value) {
    if (!map || !key) return;
    var canonical = _canonicalPostIdentity(key);
    Object.keys(map).forEach(function(k) {
        if (_canonicalPostIdentity(k) === canonical) delete map[k];
    });
    if (value !== undefined && value !== null && value !== '') {
        map[_postDisplayKey(key)] = value;
    }
}
// Obsolete status for a post: a mark stored under any spelling
// variant applies; an explicit 'active' restore wins over a stale
// variant 'deleted'; a mark under a retitled post's OLD title does
// not hide the canonical entry (mirrors the occupancy engine).
function _postOverrideStatus(key) {
    var canonical = _canonicalPostIdentity(key);
    var status = '';
    Object.keys(postOverrides || {}).forEach(function(k) {
        if (_postIdentityKey(k) !== canonical) return;
        if (postOverrides[k] === 'active') status = 'active';
        else if (postOverrides[k] === 'deleted' && status !== 'active') {
            status = 'deleted';
        }
    });
    return status;
}
function _isPostObsolete(key) {
    return _postOverrideStatus(key) === 'deleted';
}
// Small 已撤銷 pill for post listings (dept cards, database/history
// post cells). Same source as the focus-panel badge: _isPostObsolete
// is spelling-variant and retitle-alias aware, and a mark under a
// retitled post's OLD title does not tag the canonical entry.
function _obsoleteTagHtml(key) {
    if (!key || key === '||' || !_isPostObsolete(key)) return '';
    return ' <span class="ml-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-500 text-[10px] font-bold border border-slate-200 align-middle whitespace-nowrap"><svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"></path></svg>已撤銷 (Obsolete)</span>';
}
// Punctuation-insensitive search: query 'ASO(A)1', 'ASOA1' and
// 'aso a1' all match a row spelled ASO(A1), and vice versa.
function _searchIdentityText(text) {
    return String(text || '').toUpperCase()
        .replace(/[^A-Z0-9\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
}
function _searchMatches(text, search) {
    if (!search) return true;
    if (text.indexOf(search) >= 0) return true;
    var identityQuery = _searchIdentityText(search);
    return !!identityQuery &&
        _searchIdentityText(text).indexOf(identityQuery) >= 0;
}

// Notice-status badge helpers — used across all table renderers
function _renderNoticeStatusBadge(pnRaw, record) {
    var status = 'valid';
    if (typeof getMovementStatus === 'function') {
        var noticeId = hashId((pnRaw || '').trim());
        var mov = sliceMovementForStatusCheck(record, noticeId);
        if (mov) status = getMovementStatus(mov);
        else if (noticeId && NoticeStore[noticeId]) status = NoticeStore[noticeId].status || 'valid';
    } else {
        // Fallback: check remark-based parsing
        if (record && record.supersededFlag) status = 'superseded';
        if (record && record.cancelledFlag) status = 'cancelled';
    }

    var meta = { label: '', cssClass: '', icon: '', title: '' };
    switch (status) {
        case 'valid':   meta = { label: 'VALID',     cssClass: 'notice-badge-active',      icon: '●', title: 'Movement is valid' }; break;
        case 'future':   meta = { label: 'FUTURE',     cssClass: 'notice-badge-future',      icon: '○', title: 'Takes effect on ' + (record.date || 'TBD') }; break;
        case 'superseded': meta = { label: 'SUPERSEDED', cssClass: 'notice-badge-superseded', icon: '↻', title: showSupersessionTitle(pnRaw) }; break;
        case 'cancelled': meta = { label: 'CANCELLED',  cssClass: 'notice-badge-cancelled',  icon: '✕', title: 'Movement has been cancelled' }; break;
        case 'warning':   meta = { label: 'WARNING',    cssClass: 'notice-badge-warning',    icon: '⚠', title: 'Validation issue detected' }; break;
        default:          meta = { label: status.toUpperCase(), cssClass: 'notice-badge-active', icon: '', title: '' }; break;
    }
    return '<span class="notice-badge ' + meta.cssClass + '" title="' + meta.title + '">' + meta.icon + ' ' + meta.label + '</span>';
}

function showSupersessionTitle(pnRaw) {
    if (typeof isNoticeSupersededByAdmin === 'function') {
        var by = isNoticeSupersededByAdmin(pnRaw);
        if (by) return 'Superseded by PN ' + by;
    }
    return 'This notice has been superseded';
}

var _canonicalMovementIndex = null;
var _canonicalMovementIndexRef = null;
var _canonicalMovementIndexLen = -1;

function _getCanonicalMovementIndex() {
    if (typeof MovementStore === 'undefined') return null;
    if (_canonicalMovementIndex && _canonicalMovementIndexRef === MovementStore && _canonicalMovementIndexLen === MovementStore.length) {
        return _canonicalMovementIndex;
    }
    var idx = new Map();
    for (var i = 0; i < MovementStore.length; i++) {
        var m = MovementStore[i];
        var pn = NoticeStore[m.noticeId] ? String(NoticeStore[m.noticeId].noticeNumber || '').trim() : '';
        var name = PersonStore[m.personId] ? _bareName(PersonStore[m.personId].name || '') : '';
        var key = pn + '\0' + name;
        var bucket = idx.get(key);
        if (!bucket) { bucket = []; idx.set(key, bucket); }
        bucket.push(m);
    }
    _canonicalMovementIndex = idx;
    _canonicalMovementIndexRef = MovementStore;
    _canonicalMovementIndexLen = MovementStore.length;
    return idx;
}

function _resolveCanonicalMovement(record) {
    if (!record || typeof MovementStore === 'undefined') return null;
    // Bare name: records may still carry a title variant ('Miss CHAN…')
    // while the canonical person is bare ('CHAN…'); identity ignores
    // the title, so resolution must too.
    var recName = _bareName(record.name || '');
    var recDate = record.date || '';
    var recPn   = (record.posting_notice || '').trim();
    var recFromPost = (record.from_post || '').trim();
    var recToPost   = (record.to_post || '').trim();
    var recToDept   = (record.to_dept || '').trim();

    var idx = _getCanonicalMovementIndex();
    var candidates = idx ? idx.get(recPn + '\0' + recName) : null;
    if (!candidates || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    var best = null, bestScore = -1;
    for (var i = 0; i < candidates.length; i++) {
        var m = candidates[i];
        var toDept = DeptStore[m.toDeptId] ? DeptStore[m.toDeptId].name : '';
        var score = 0;
        if (m.effectiveDate === recDate) score += 10;
        if (toDept === recToDept) score += 5;
        else if (toDept && recToDept &&
            _postIdentityKey('X||' + toDept) ===
            _postIdentityKey('X||' + recToDept)) score += 4;
        var toPostTitle = PostStore[m.toPostId] ? PostStore[m.toPostId].title : '';
        if (toPostTitle === recToPost) score += 3;
        else if (toPostTitle && recToPost &&
            _postIdentityKey(toPostTitle + '||X') ===
            _postIdentityKey(recToPost + '||X')) score += 2;
        var fromPostTitle = PostStore[m.fromPostId] ? PostStore[m.fromPostId].title : '';
        if (fromPostTitle === recFromPost) score += 1;
        else if (fromPostTitle && recFromPost &&
            _postIdentityKey(fromPostTitle + '||X') ===
            _postIdentityKey(recFromPost + '||X')) score += 1;

        if (score > bestScore) { bestScore = score; best = m; }
    }
    return best;
}

function sliceMovementForStatusCheck(record, noticeId) {
    if (!record || !noticeId) return null;
    var canonical = _resolveCanonicalMovement(record);
    if (canonical) return canonical;
    // Fallback: build fake object with whatever we have
    var dateKey = typeof _cachedDateKey === 'function' ? _cachedDateKey(record.date) : '';
    return {
        noticeId: noticeId,
        movementId: (record._movementId || ''),
        effectiveDateKey: dateKey || '',
        supersededFlag: record.supersededFlag || false,
        cancelledFlag: record.cancelledFlag || false,
        needsReview: record._needsReview || false,
        validationStatus: 'ok'
    };
}

// ═══════════════════════════════════════════════════════════════════════════
//  PERFORMANCE INFRASTRUCTURE  — memo, debounce, idle, cache invalidation
// ═══════════════════════════════════════════════════════════════════════════

var _currentTab = null;
var _renderDirty = { database: true, current: true, history: true };
var _dateKeyCache = {};
var _dataVersion = 0;
var _validatedDataVersion = -1;
var _validatedOverridesKey = null;
var _searchTextCache = new Map();
var _searchTextCacheVersion = -1;

function _bumpDataVersion() {
    _dataVersion++;
    _searchTextCache = new Map();
    _searchTextCacheVersion = _dataVersion;
}

function _invalidateAllCaches() {
    _canonicalMovementIndex = null;
    _renderDirty.database = true;
    _renderDirty.current = true;
    _renderDirty.history = true;
    // _dateKeyCache is a pure function of the raw date string; keep it.
    _bumpDataVersion();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();
}

function _recordSearchText(r) {
    var cached = _searchTextCache.get(r);
    if (cached !== undefined) return cached;
    var bare = _bareName(r.name);
    var text = [r.name, bare, 'miss ' + bare, 'ms ' + bare, 'mrs ' + bare,
        'mr ' + bare, 'dr ' + bare, r.from_post, r.from_dept, r.to_post, r.to_dept,
        _isDeparture(r) ? ('departure ' + _departureLabel(r) + ' ' + _departureInfo(r).departureReason) : '',
        _personMapGet(personNicknames, r.name), _personMapGet(personNotes, r.name),
        _postRetitleSearchText(getRoleKey(r.from_post, r.from_dept)),
        _postRetitleSearchText(getRoleKey(r.to_post, r.to_dept)),
        _postDisplayKey(getRoleKey(r.from_post, r.from_dept)).split('||').join(' '),
        _postDisplayKey(getRoleKey(r.to_post, r.to_dept)).split('||').join(' ')]
        .map(function(v) { return (v || '').toLowerCase(); }).join('\0');
    _searchTextCache.set(r, text);
    return text;
}

function _currentRowSearchText(r) {
    var key = [r.name, r.to_post, r.to_dept, r.posting_notice, r.isVacant, r.isDeleted, r.isActing, r.isFutureIncoming, r.onAttachment].join('\0');
    var cached = _searchTextCache.get(key);
    if (cached !== undefined) return cached;
    var bare2 = _bareName(r.name);
    var text = [r.name, bare2, 'miss ' + bare2, 'ms ' + bare2, 'mrs ' + bare2,
        'mr ' + bare2, 'dr ' + bare2, r.to_post, r.to_dept, r.posting_notice,
        _personMapGet(personNicknames, r.name), _personMapGet(personNotes, r.name),
        _postRoleNote(getRoleKey(r.to_post, r.to_dept)),
        _postRetitleSearchText(getRoleKey(r.to_post, r.to_dept)),
        _postDisplayKey(getRoleKey(r.to_post, r.to_dept)).split('||').join(' '),
        r.isVacant ? 'vacant' : '', r.isDeleted ? 'obsolete' : '',
        r.isActing ? 'acting' : '', r.isFutureIncoming ? 'future' : '',
        r.onAttachment ? 'attachment' : '']
        .map(function(v) { return (v || '').toLowerCase(); }).join('\0');
    _searchTextCache.set(key, text);
    return text;
}

function _cachedDateKey(raw) {
    var key = raw || '';
    if (_dateKeyCache[key] !== undefined) return _dateKeyCache[key];
    var result = parseDateKey(raw);
    _dateKeyCache[key] = result;
    return result;
}

// Memoized filtered+sorted records for database table
var _memoDb = { search: '', key: '', dir: '', result: null, recordsLen: -1 };
function _getMemoDbRows() {
    var search = (document.getElementById('dbSearch')?.value || '').toLowerCase();
    var dirty = _memoDb.search !== search || _memoDb.key !== sortState.key ||
                 _memoDb.dir !== sortState.direction || _memoDb.recordsLen !== records.length ||
                 _renderDirty.database;
    if (dirty) {
        var filtered = !search ? records.slice() : records.filter(function(r) {
            return _searchMatches(_recordSearchText(r), search);
        });
        filtered.sort(function(a, b) {
            var va = a[sortState.key] || '';
            var vb = b[sortState.key] || '';
            if (sortState.key === 'date') { va = _cachedDateKey(va); vb = _cachedDateKey(vb); }
            if (sortState.key === 'posting_notice') {
                var mA = String(va).match(/(\d+)\s*\/\s*(\d{4})/);
                var mB = String(vb).match(/(\d+)\s*\/\s*(\d{4})/);
                va = mA ? mA[2] + String(mA[1]).padStart(4, '0') : String(va);
                vb = mB ? mB[2] + String(mB[1]).padStart(4, '0') : String(vb);
            }
            return sortState.direction === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va);
        });
        _memoDb = { search: search, key: sortState.key, dir: sortState.direction, result: filtered, recordsLen: records.length };
        _renderDirty.database = false;
    }
    return _memoDb.result;
}

function _splitPostKey(key) {
    var parts = String(key || '').split('||');
    return { title: parts[0] || '', dept: parts.slice(1).join('||') };
}
// Old-title rows collapse into the canonical (current) title once, even
// if the occupancy engine still emits both alias rows: latest-dated row
// wins the group (a later leave from the new title vacates, a later join
// occupies), ties prefer occupied, then the canonical-title row itself.
function _collapseCurrentRows(rows) {
    if (!rows) return rows;
    // One row per post identity: spelling variants and retitle aliases
    // collapse even when no retitle link exists. Latest-dated row wins
    // the group (a later leave vacates, a later join occupies), ties
    // prefer occupied, then the display-spelling row itself. Display
    // title/dept are the display spelling, not the winner row's.
    var groups = {};
    var order = [];
    rows.forEach(function(r) {
        var key = getRoleKey(r.to_post, r.to_dept);
        var canonical = key === '||' ? key : _canonicalPostIdentity(key);
        if (!groups[canonical]) { groups[canonical] = []; order.push(canonical); }
        groups[canonical].push(r);
    });
    var score = function(r) {
        var display = _postDisplayKey(getRoleKey(r.to_post, r.to_dept));
        return [
            _cachedDateKey(r.date) || '',
            (!r.isVacant && !r.isDeleted) ? '1' : '0',
            getRoleKey(r.to_post, r.to_dept) === display ? '1' : '0'
        ].join('\0');
    };
    var out = order.map(function(canonical) {
        var group = groups[canonical];
        var winner = group.slice().sort(function(a, b) {
            return score(b).localeCompare(score(a));
        })[0];
        var displayKey = _postDisplayKey(
            getRoleKey(winner.to_post, winner.to_dept));
        if (group.length === 1 &&
            getRoleKey(group[0].to_post, group[0].to_dept) === displayKey &&
            !_isPostObsolete(displayKey) === !group[0].isDeleted) {
            return group[0];
        }
        var parts = _splitPostKey(displayKey);
        var clone = Object.assign({}, winner);
        clone.to_post = parts.title;
        clone.to_dept = parts.dept;
        clone.postDisplayKey = displayKey;
        if (_isPostObsolete(displayKey)) clone.isDeleted = true;
        return clone;
    });
    if (currentSortState.key === 'role') {
        out.sort(function(a, b) {
            var c = (a.to_post || '').localeCompare(b.to_post || '', 'en') ||
                (a.to_dept || '').localeCompare(b.to_dept || '', 'en');
            return currentSortState.direction === 'asc' ? c : -c;
        });
    }
    return out;
}

// Memoized current-table rows
var _memoCurrent = { search: '', key: '', dir: '', dateKey: '', result: null, allResult: null, recordsLen: -1 };
function _getMemoCurrentRows() {
    var search = (document.getElementById('currentSearch')?.value || '').toLowerCase();
    var asOfDate = getAsOfDateKey();
    var dirty = _memoCurrent.search !== search || _memoCurrent.key !== currentSortState.key ||
                 _memoCurrent.dir !== currentSortState.direction || _memoCurrent.dateKey !== asOfDate ||
                 _memoCurrent.recordsLen !== records.length || _renderDirty.current;
    if (dirty) {
        var snapshot, rows;
        if (typeof getOccupancySnapshot === 'function') {
            snapshot = getOccupancySnapshot(asOfDate);
        }
        if (snapshot && typeof occupancyToRows === 'function') {
            rows = occupancyToRows(snapshot, currentSortState.key, currentSortState.direction);
        } else {
            // Fallback: latest landing per post as of the selected
            // date; that holder's later leaving record (<= as-of)
            // vacates, no fallback (現任 rule).
            var sortedRecs = records.slice().sort(function(a, b) {
                var da = _cachedDateKey(a.date) || '';
                var db = _cachedDateKey(b.date) || '';
                if (da !== db) return da.localeCompare(db);
                var pnA = String(a.posting_notice || '').match(/(\d+)\s*\/\s*(\d{4})/);
                var pnB = String(b.posting_notice || '').match(/(\d+)\s*\/\s*(\d{4})/);
                var sa = pnA ? parseInt(pnA[2]) * 10000 + parseInt(pnA[1]) : 0;
                var sb = pnB ? parseInt(pnB[2]) * 10000 + parseInt(pnB[1]) : 0;
                return sa - sb;
            });
            var postState = new Map();
            for (var si = 0; si < sortedRecs.length; si++) {
                var r = sortedRecs[si];
                var dv = _cachedDateKey(r.date) || '';
                if (dv > asOfDate) continue;
                var fk = getRoleKey(r.from_post, r.from_dept);
                var tk = getRoleKey(r.to_post, r.to_dept);
                var tkCanon = tk !== '||' ? _canonicalPostIdentity(tk) : '||';
                if (fk !== '||') {
                    var fDisplay = _postDisplayKey(fk);
                    fk = _canonicalPostIdentity(fk);
                    var fParts = _splitPostKey(fDisplay);
                    var ex = postState.get(fk);
                    if (ex && ex.status === 'occupied' &&
                        _samePerson(r.name, ex.record.name) &&
                        _isLeavingRecord(r, fk, tkCanon, ex.kind)) {
                        // Latest lander left: vacant, no fallback.
                        postState.set(fk, { status: 'vacant', action: 'LEFT', dateVal: dv, record: r, to_post: ex.to_post, to_dept: ex.to_dept, lastDate: r.date });
                    } else if (!ex) {
                        // From-only mention: known post, vacant
                        // unless a landing exists.
                        postState.set(fk, { status: 'vacant', action: 'KNOWN', dateVal: dv, record: r, to_post: fParts.title, to_dept: fParts.dept, lastDate: r.date });
                    } else if (ex.status === 'vacant' && dv >= ex.dateVal) {
                        postState.set(fk, { status: 'vacant', action: 'KNOWN', dateVal: dv, record: r, to_post: fParts.title, to_dept: fParts.dept, lastDate: r.date });
                    }
                }
                if (tk !== '||' && _isLandingRecord(r)) {
                    var tDisplay = _postDisplayKey(tk);
                    tk = tkCanon;
                    var tParts = _splitPostKey(tDisplay);
                    var ex2 = postState.get(tk);
                    if (!ex2 || dv >= ex2.dateVal) postState.set(tk, { status: 'occupied', action: 'JOIN', dateVal: dv, record: r, kind: _landingKindRecord(r), to_post: tParts.title, to_dept: tParts.dept, lastDate: r.date });
                }
            }
            rows = Array.from(postState.entries()).map(function(e) {
                var k = e[0], st = e[1];
                var isDel = _isPostObsolete(st.to_post + '||' + st.to_dept);
                return { isVacant: st.status === 'vacant' && !isDel, isDeleted: isDel, isActing: false, isFutureIncoming: false, onAttachment: false,
                    name: st.status === 'vacant' ? '' : st.record.name, to_post: st.to_post, to_dept: st.to_dept,
                    date: st.lastDate, posting_notice: st.record.posting_notice, rawRecord: st.record };
            });
            rows.sort(function(a, b) {
                var va, vb;
                if (currentSortState.key === 'name') { va = a.name || ''; vb = b.name || ''; return currentSortState.direction === 'asc' ? va.localeCompare(vb, 'en') : vb.localeCompare(va, 'en'); }
                else if (currentSortState.key === 'date') { va = _cachedDateKey(a.date); vb = _cachedDateKey(b.date); return currentSortState.direction === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va); }
                else if (currentSortState.key === 'role') { va = a.to_post || ''; vb = b.to_post || ''; return currentSortState.direction === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va); }
                return 0;
            });
        }
        rows = _collapseCurrentRows(rows);
        var allRows = rows;
        if (search) {
            rows = rows.filter(function(r) {
                return _searchMatches(_currentRowSearchText(r), search);
            });
        }
        _memoCurrent = { search: search, key: currentSortState.key, dir: currentSortState.direction, dateKey: asOfDate, result: rows, allResult: allRows, recordsLen: records.length };
        _renderDirty.current = false;
    }
    return _memoCurrent.result;
}

// Memoized history-view filtered records
var _memoHistory = { type: '', value: '', dept: '', result: null, recordsLen: -1 };
function _getMemoHistoryRows() {
    if (!historyTarget.value) return [];
    var dirty = _memoHistory.type !== historyTarget.type || _memoHistory.value !== historyTarget.value ||
                 _memoHistory.dept !== (historyTarget.dept || '') || _memoHistory.recordsLen !== records.length ||
                 _renderDirty.history;
    if (dirty) {
        var filtered;
        if (historyTarget.type === 'dept') {
            filtered = [];
        } else {
            filtered = records.filter(function(r) {
                if (historyTarget.type === 'name') return _samePerson(r.name, historyTarget.value);
                if (historyTarget.type === 'role') {
                    // Landing only (pre-retitle behaviour): colleagues
                    // posted INTO this post, under any alias title in the
                    // retitle chain. Leaving entries (from-post = this
                    // post, incl. Departure records) are not shown, to
                    // avoid duplicating names already listed on landing.
                    var targetCanonical = _canonicalPostIdentity(
                        getRoleKey(historyTarget.value, historyTarget.dept || ''));
                    var toKey = getRoleKey(r.to_post, r.to_dept);
                    return toKey !== '||' &&
                        _canonicalPostIdentity(toKey) === targetCanonical;
                }
                if (historyTarget.type === 'pn') return r.posting_notice === historyTarget.value;
                return false;
            }).sort(function(a, b) { return _cachedDateKey(b.date).localeCompare(_cachedDateKey(a.date)); });
        }
        _memoHistory = { type: historyTarget.type, value: historyTarget.value, dept: (historyTarget.dept || ''), result: filtered, recordsLen: records.length };
        _renderDirty.history = false;
    }
    return _memoHistory.result;
}

// Identity-keyed validation lookup. Results are aligned to the records
// array they were computed from; after a sync-apply replaces `records`
// (same length, new order/objects) an index lookup would show another
// record's issues until idle revalidation runs. Key by movementId /
// stable record key / object identity, and revalidate when stale.
var _validationLookup = null;
var _validatedRecords = null;
function _buildValidationIndex() {
    _validationLookup = (_validationCache && typeof buildValidationLookup === 'function')
        ? buildValidationLookup(_validatedRecords || records, _validationCache.results)
        : null;
}
function _ensureFreshValidation() {
    if (!_validationCache || _validatedDataVersion !== _dataVersion) {
        revalidateAll();
        _buildValidationIndex();
    }
}

// Debounce utility
var _debounceTimers = {};
function _debounce(key, fn, delay) {
    delay = delay || 150;
    if (_debounceTimers[key]) clearTimeout(_debounceTimers[key]);
    _debounceTimers[key] = setTimeout(function() { _debounceTimers[key] = null; fn(); }, delay);
}

// Non-blocking idle callback (falls back to setTimeout 0)
var _pendingIdleTasks = [];
var _idleScheduled = false;
function _scheduleIdle(fn) {
    _pendingIdleTasks.push(fn);
    if (!_idleScheduled) {
        _idleScheduled = true;
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(_flushIdleTasks, { timeout: 2000 });
        } else {
            setTimeout(_flushIdleTasks, 0);
        }
    }
}
function _flushIdleTasks(deadline) {
    _idleScheduled = false;
    while (_pendingIdleTasks.length > 0) {
        var fn = _pendingIdleTasks.shift();
        try { fn(); } catch(e) { /* swallow */ }
        if (deadline && deadline.timeRemaining && deadline.timeRemaining() < 1) {
            if (_pendingIdleTasks.length > 0) {
                _idleScheduled = true;
                requestIdleCallback(_flushIdleTasks, { timeout: 2000 });
            }
            return;
        }
    }
}

// Batch DOM write using rAF
var _rafPending = {};
function _scheduleRender(key, fn) {
    if (_rafPending[key]) return;
    _rafPending[key] = true;
    requestAnimationFrame(function() {
        _rafPending[key] = false;
        fn();
    });
}

// View-dirty: search/sort/date-picker changes. Must not clear the date or
// validation caches, and must not invalidate validation results.
function _markViewDirty(section) {
    _renderDirty[section] = true;
}

function _markDirty(section) {
    _markViewDirty(section);
}

// Data-dirty: records/metadata changed.
function _markAllDirty() {
    _renderDirty.database = true;
    _renderDirty.current = true;
    _renderDirty.history = true;
    _bumpDataVersion();
}

function revalidateAll(force) {
    if (typeof validateAllRecords !== 'function') return;
    // Always re-read overrides from localStorage to ensure freshness
    try {
        var stored = JSON.parse(localStorage.getItem('sys_admin_overrides_pro') || '{}');
        _adminOverrides = stored;
    } catch(e) { _adminOverrides = {}; }
    var overridesKey = JSON.stringify(_adminOverrides) + '|' +
        JSON.stringify(_validationDismissals) + '|' +
        JSON.stringify(_postRetitleLinks);
    if (!force && _validationCache &&
        _validatedDataVersion === _dataVersion &&
        _validatedOverridesKey === overridesKey) {
        updateValidationBadge();
        return _validationCache;
    }
    _validationCache = validateAllRecords(records, {
        adminOverride: _adminOverrides, dismissals: _validationDismissals });
    // One-time migration: legacy index-keyed overrides -> keyed dismissals
    // using the CURRENT record order (best available mapping), then clear
    // the index map so it can never re-point at another record again.
    if (Object.keys(_adminOverrides).length && _validationCache) {
        var migrated = 0;
        _validationCache.results.forEach(function(r) {
            if (!_adminOverrides[String(r.index)]) return;
            (r.issues || []).forEach(function(iss) {
                if (!iss.dismissalKey || iss.dismissed) return;
                var parts = iss.dismissalKey.split('|');
                _validationDismissals[iss.dismissalKey] = {
                    movementId: parts[0], ruleId: parts[1],
                    fingerprint: parts.slice(2).join('|'), version: 0 };
                migrated++;
            });
        });
        _adminOverrides = {};
        try { localStorage.setItem('sys_admin_overrides_pro', '{}'); } catch(e) {}
        if (migrated) {
            _persistDismissals();
            _validationCache = validateAllRecords(records, {
                adminOverride: {}, dismissals: _validationDismissals });
            overridesKey = '{}|' + JSON.stringify(_validationDismissals);
        }
    }
    _validatedRecords = records.slice();
    _validatedDataVersion = _dataVersion;
    _validatedOverridesKey = overridesKey;
    _buildValidationIndex();
    updateValidationBadge();
    return _validationCache;
}

var _bgValidationScheduled = false;
function runBackgroundValidation() {
    if (_bgValidationScheduled) return;
    _bgValidationScheduled = true;
    _scheduleIdle(function() {
        _bgValidationScheduled = false;
        revalidateAll();
        _markViewDirty('database');
        _markViewDirty('current');
        _markViewDirty('history');
        if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
        else if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
        else if (_currentTab === 'history' && historyTarget && historyTarget.value) renderHistoryView();
    });
}

// Coalesced post-edit heavy work: canonical rebuild + revalidation run once
// at idle, latest-wins, however many edits happened meanwhile. The edit
// handler itself only updates state, persists records (small) and renders
// the visible tab; validation badges refresh when this completes.
var _canonicalSyncScheduled = false;
var _canonicalSyncSkipMeta = true;
function _scheduleCanonicalSync(skipMetadataPersist) {
    // If any queued caller needs metadata persisted, persist it.
    _canonicalSyncSkipMeta = _canonicalSyncScheduled
        ? (_canonicalSyncSkipMeta && !!skipMetadataPersist)
        : !!skipMetadataPersist;
    if (_canonicalSyncScheduled) return;
    _canonicalSyncScheduled = true;
    _scheduleIdle(function() {
        _canonicalSyncScheduled = false;
        var skip = _canonicalSyncSkipMeta;
        _canonicalSyncSkipMeta = true;
        if (typeof syncCanonicalStores === 'function') {
            syncCanonicalStores(records, skip ? { skipMetadataPersist: true } : undefined);
        }
        if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
        _markViewDirty('database');
        _markViewDirty('current');
        _markViewDirty('history');
        if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
        // Validation in its own idle slice so rebuild + validate + render
        // never form one long main-thread block.
        runBackgroundValidation();
    });
}

// Render only the visible tab; hidden tabs re-render on switch (dirty flags
// already set by _markAllDirty). Rendering database+current+history after
// every small edit was a major freeze contributor.
function _renderVisibleTab() {
    if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
    else if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
    else if (_currentTab === 'history' && historyTarget && historyTarget.value) {
        _scheduleRender('hist', renderHistoryView);
    }
}

function getValidationForRecord(rec) {
    _ensureFreshValidation();
    if (!_validationCache || !rec) return { severity: 'ok', issues: [], overridden: false };
    if (typeof lookupValidation === 'function' && _validationLookup) {
        return lookupValidation(_validationLookup, rec);
    }
    return { severity: 'ok', issues: [], overridden: false };
}

function getValidationForRecordByIndex(idx) {
    // Render path (database/history rows): never revalidate synchronously
    // here — the first row used to trigger a full 1083-record validation
    // inside render, freezing the page after every edit. Serve the keyed
    // lookup (movementId/stable-key guarded, so a stale result can never
    // attach to the wrong record; an edited record simply shows no issues
    // until background validation lands and re-renders the visible tab).
    if (!_validationCache || _validatedDataVersion !== _dataVersion) {
        runBackgroundValidation();
    }
    if (!_validationCache || idx < 0 || idx >= records.length) {
        return { severity: 'ok', issues: [], overridden: false };
    }
    var rec = records[idx];
    if (typeof lookupValidation === 'function' && _validationLookup) {
        return lookupValidation(_validationLookup, rec);
    }
    return { severity: 'ok', issues: [], overridden: false };
}

function renderValidationBadge(severity, overridden) {
    var badge = (typeof getValidationBadge === 'function') ? getValidationBadge(severity) : {
        label: severity === 'error' ? 'ERROR' : (severity === 'warning' ? 'WARNING' : 'VALID'),
        bgClass: severity === 'error' ? 'bg-red-100' : (severity === 'warning' ? 'bg-amber-100' : 'bg-emerald-100'),
        textClass: severity === 'error' ? 'text-red-700' : (severity === 'warning' ? 'text-amber-700' : 'text-emerald-700'),
        borderClass: severity === 'error' ? 'border-red-200' : (severity === 'warning' ? 'border-amber-200' : 'border-emerald-200'),
        icon: severity === 'error' ? '\u2715' : (severity === 'warning' ? '\u26A0' : '\u2713')
    };
    var title = severity.toUpperCase();
    if (overridden && severity === 'ok') title = 'OK (admin resolved)';
    if (overridden && severity !== 'ok') title += ' (admin overridden)';
    if (severity === 'ok' && !overridden) title = '';
    var suffix = overridden ? ' <span class="text-purple-600 font-bold">~</span>' : '';
    return '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold ' + badge.bgClass + ' ' + badge.textClass + ' border ' + badge.borderClass + '" title="' + title + '">' +
        badge.icon + suffix + ' ' + badge.label + '</span>';
}

function isAdmin() {
    return document.body.classList.contains('admin-mode');
}

function _pageLockIsVisible() {
    var overlay = document.getElementById('passwordOverlay');
    return !!overlay && overlay.style.display !== 'none' && !overlay.classList.contains('hidden');
}

function _scheduleAdminValidation() {
    if (!isAdmin() || _validationCache) return;
    _scheduleIdle(function() {
        if (isAdmin() && !_validationCache) revalidateAll();
    });
}

function updateValidationBadge() {
    if (!_validationCache || !_validationCache.summary) {
        revalidateAll();
        return;
    }
    var badge = document.getElementById('validationSummaryBadge');
    if (!badge) return;
    var s = _validationCache.summary;
    badge.classList.remove('hidden', 'error-pulse');
    if (!isAdmin()) {
        badge.classList.add('hidden');
        return;
    }
    if (s.error > 0) {
        badge.className = 'admin-only sync-badge failed error-pulse';
        badge.style.cursor = 'pointer';
        badge.onclick = openIssuePanel;
        badge.textContent = s.error + ' ERROR' + (s.warning > 0 ? ' / ' + s.warning + ' WARNING' : '');
        badge.title = 'Records with errors: ' + s.error + '\nClick to open issue resolution panel.\nAdmin override available for individual records.';
    } else if (s.warning > 0) {
        badge.className = 'admin-only sync-badge draft';
        badge.style.cursor = 'pointer';
        badge.onclick = openIssuePanel;
        badge.textContent = s.warning + ' WARNING';
        badge.title = 'Records with warnings: ' + s.warning + '\nClick to open issue resolution panel.';
    } else {
        badge.className = 'admin-only sync-badge synced';
        badge.style.cursor = 'pointer';
        badge.onclick = openIssuePanel;
        badge.textContent = s.ok + ' RECORDS';
        badge.title = 'All records validated.\nClick to open full validation report.';
    }
}

function toggleValidationOverride(recordIndex) {
    if (!isAdmin()) return;
    revalidateAll();
    var result = _validationCache && _validationCache.results[recordIndex];
    if (!result) return;
    var live = (result.issues || []).filter(function(iss) {
        return iss.severity !== 'ok' && iss.dismissalKey;
    });
    if (!live.length) return;
    var allDismissed = live.every(function(iss) { return iss.dismissed; });
    live.forEach(function(iss) {
        if (allDismissed) delete _validationDismissals[iss.dismissalKey];
        else {
            var entry = _dismissalEntryFromKey(iss.dismissalKey);
            if (entry) _validationDismissals[iss.dismissalKey] = entry;
        }
    });
    _persistDismissals();
    revalidateAll();
    showToast(allDismissed ? '已取消忽略此紀錄的問題' : '已忽略此紀錄的問題（儲存後同步至雲端）', 'info', 3000);
    _saveAndAutoSyncSheets();
}

function updateUndoButton() {
    var btn = document.getElementById('undoBtn');
    if (!btn) return;
    var stackSize = typeof getUndoStackSize === 'function' ? getUndoStackSize() : 0;
    if (stackSize > 0 && isAdmin()) {
        btn.classList.remove('hidden');
        btn.title = 'Undo last action (' + stackSize + ' available) [Ctrl+Z]';
    } else {
        btn.classList.add('hidden');
    }
}

function openAuditTrail() {
    var panel = document.getElementById('menuDropdownPanel');
    if (panel) panel.classList.add('hidden');
    renderAuditTrail('auditTrailBody');
    showAuditSection();
}

function showAuditSection() {
    ['upload', 'database', 'current', 'history', 'manual'].forEach(function(id) {
        var s = document.getElementById('section-' + id);
        if (s) s.classList.add('hidden');
    });
    ['upload', 'database', 'current', 'history'].forEach(function(id) {
        var t = document.getElementById('tab-' + id);
        if (t) { t.classList.remove('tab-active', 'text-blue-600', 'font-bold'); t.classList.add('text-slate-500'); }
    });
    var auditSec = document.getElementById('section-audit');
    if (auditSec) auditSec.classList.remove('hidden');
}

function showToast(msg, type, duration) {
    type = type || 'info';
    duration = duration || 4000;
    var container = document.getElementById('toastContainer');
    if (!container) return;
    var el = document.createElement('div');
    el.className = 'toast toast-' + type;
    el.textContent = msg;
    el.onclick = function() { el.remove(); };
    container.appendChild(el);
    setTimeout(function() {
        el.style.animation = 'toastOut 0.2s ease-in forwards';
        setTimeout(function() { if (el.parentNode) el.remove(); }, 200);
    }, duration);
}

function updateSyncBadge() {
    var badge = document.getElementById('syncBadge');
    if (!badge) return;
    if (!isAdmin()) {
        badge.classList.add('hidden');
        return;
    }
    badge.classList.remove('hidden', 'synced', 'draft', 'failed', 'loading', 'fetching', 'stale');
    badge.classList.add(syncState.status);
    var labels = { synced: '已同步', draft: '變更未儲存', failed: '同步失敗', loading: '儲存中…', fetching: '擷取雲端…', stale: '有衝突待覆核' };
    badge.textContent = labels[syncState.status] || '';
    badge.title = syncState.lastSync ? '上次同步: ' + syncState.lastSync : '';
    if (syncState.localCount) badge.title += ' | 本地: ' + syncState.localCount + ' 筆';
    if (syncState.remoteCount) badge.title += ' | 遠端: ' + syncState.remoteCount + ' 筆';
}

function setSyncStatus(status, remoteCount, error) {
    if (status === 'draft' && _remoteSyncInProgress) {
        return;
    }
    syncState.status = status;
    if (remoteCount !== undefined) syncState.remoteCount = remoteCount;
    syncState.localCount = (records || []).length;
    syncState.error = error || null;
    if (status === 'synced') syncState.lastSync = new Date().toLocaleString('zh-HK');
    updateSyncBadge();
}

function applyAdminMode() {
    document.body.classList.add('admin-mode');
    sessionStorage.setItem('posting_admin_mode', '1');
    const btn = document.getElementById('adminToggleBtn');
    if (btn) btn.classList.add('admin-active');
    document.getElementById('adminModal').classList.add('hidden');
    document.getElementById('adminPasswordInput').value = '';
    document.getElementById('adminPasswordError').classList.add('hidden');
    addLog('已進入管理員模式。', 'info');
    // Reveal diagnostic badges for admin
    updateSyncBadge();
    if (_validationCache) updateValidationBadge();
    else if (!_pageLockIsVisible()) _scheduleAdminValidation();
    if (_pageLockIsVisible()) {
        _currentTab = 'current';
    } else {
        switchTab('current');
        _scheduleRender('cur', renderCurrentTable);
        if (typeof _renderSupersessionChain === 'function') _scheduleIdle(_renderSupersessionChain);
    }
}

function exitAdminMode() {
    document.body.classList.remove('admin-mode');
    sessionStorage.removeItem('posting_admin_mode');
    const btn = document.getElementById('adminToggleBtn');
    if (btn) btn.classList.remove('admin-active');
    const panel = document.getElementById('menuDropdownPanel');
    if (panel) panel.classList.add('hidden');
    // Hide diagnostic badges for normal users
    var syncB = document.getElementById('syncBadge');
    if (syncB) syncB.classList.add('hidden');
    var valB = document.getElementById('validationSummaryBadge');
    if (valB) valB.classList.add('hidden');
    switchTab('current');
    renderCurrentTable();
    renderDatabaseTable();
    addLog('已退出管理員模式。', 'info');
}

function toggleAdminMode() {
    if (isAdmin()) {
        exitAdminMode();
    } else {
        document.getElementById('adminModal').classList.remove('hidden');
        document.getElementById('adminPasswordInput').focus();
    }
}

function closeAdminModal() {
    document.getElementById('adminModal').classList.add('hidden');
    document.getElementById('adminPasswordInput').value = '';
    document.getElementById('adminPasswordError').classList.add('hidden');
}

function enterAdminMode() {
    const input = document.getElementById('adminPasswordInput').value.trim();
    const saved = localStorage.getItem('sys_admin_pwd') || 'Simon123';
    if (input === saved) {
        applyAdminMode();
    } else {
        const err = document.getElementById('adminPasswordError');
        err.classList.remove('hidden');
        err.style.animation = 'none';
        err.offsetHeight;
        err.style.animation = 'shake 0.3s ease-in-out';
    }
}

_onDocumentReady(function() {
    _initSyncChannel();
    _initBreakpointListener();
    _loadBaseSnapshot();
    var savedKey = localStorage.getItem('deepseek_api_key_pro') || '';
    document.getElementById('apiKey').value = savedKey;

    var savedGdrive = localStorage.getItem('sys_gdrive_link') || '';
    var hasRemoteUrl = false;
    if (savedGdrive) {
        document.getElementById('gdriveLink').value = savedGdrive;
        hasRemoteUrl = !!convertGdriveLink(savedGdrive);
    }

    if (sessionStorage.getItem('posting_admin_mode') === '1') {
        applyAdminMode();
    }

    if (typeof syncCanonicalStores === 'function') syncCanonicalStores(records);
    if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();

    toggleDbSearchClearBtn();
    try { var _sd = JSON.parse(localStorage.getItem('sys_sync_diag') || 'null'); if (_sd) _syncDiag = _sd; } catch (e) {}
    _renderSyncDiag();
    if (_pageLockIsVisible()) _currentTab = 'current';
    else switchTab('current');

    if (hasRemoteUrl && _pageLockIsVisible()) {
        _pendingStartupSyncUrl = savedGdrive;
    } else if (hasRemoteUrl) {
        setSyncStatus('fetching');
        updateSyncBadge();
        autoSyncFromGdrive(savedGdrive);
    } else if (records.length > 0) {
        setSyncStatus('draft');
        updateSyncBadge();
    } else {
        setSyncStatus('draft');
        updateSyncBadge();
    }

    if (!_pageLockIsVisible()) _scheduleAdminValidation();

    if (typeof initializeAuditSystem === 'function') {
        initializeAuditSystem();
        updateUndoButton();
    }

    document.getElementById('pdfFile').addEventListener('change', function(e) {
        if (e.target.files[0]) document.getElementById('fileName').innerText = e.target.files[0].name;
    });

    document.addEventListener('click', function(event) {
        var wrap = document.getElementById('menuDropdownWrap');
        var panel = document.getElementById('menuDropdownPanel');
        if (!wrap || !panel) return;
        if (!wrap.contains(event.target)) {
            panel.classList.add('hidden');
        }
    });

    if (typeof window.__postgldAppInitComplete === 'function') {
        window.__postgldAppInitComplete();
    }
});

function toggleMenuDropdown(event) {
    if (!isAdmin()) return;
    event.stopPropagation();
    const panel = document.getElementById('menuDropdownPanel');
    if (!panel) return;
    panel.classList.toggle('hidden');
}

function switchTab(tabId) {
    if ((tabId === 'upload' || tabId === 'manual') && !isAdmin()) {
        return;
    }

    var alreadyActive = (_currentTab === tabId && tabId !== 'history');
    _currentTab = tabId;

    ['upload', 'database', 'current', 'history', 'manual'].forEach(function(id) {
        var s = document.getElementById('section-' + id);
        if (s) s.classList.add('hidden');
    });

    ['upload', 'database', 'current', 'history'].forEach(function(id) {
        var t = document.getElementById('tab-' + id);
        if (t) { t.classList.remove('tab-active', 'text-blue-600', 'font-bold'); t.classList.add('text-slate-500'); }
        var m = document.getElementById('mob-tab-' + id);
        if (m) { m.classList.remove('text-blue-600'); m.classList.add('text-slate-400'); }
        var mL = m ? m.querySelector('span') : null;
        if (mL) mL.classList.remove('font-semibold');
    });

    var activeSection = document.getElementById('section-' + tabId);
    if (activeSection) activeSection.classList.remove('hidden');

    if (tabId !== 'manual') {
        var activeTab = document.getElementById('tab-' + tabId);
        if (activeTab) { activeTab.classList.add('tab-active', 'text-blue-600', 'font-bold'); activeTab.classList.remove('text-slate-500'); }
        var activeMob = document.getElementById('mob-tab-' + tabId);
        if (activeMob) { activeMob.classList.add('text-blue-600'); activeMob.classList.remove('text-slate-400'); }
        var mL = activeMob ? activeMob.querySelector('span') : null;
        if (mL) mL.classList.add('font-semibold');
    }

    if (alreadyActive) return;

    if (tabId === 'database') _scheduleRender('db', renderDatabaseTable);
    if (tabId === 'current') _scheduleRender('cur', renderCurrentTable);
    if (tabId === 'history') renderHistoryView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function testGdriveLink() {
    const link = document.getElementById('gdriveLink').value.trim();
    if (!link) { showToast('請先貼上連結。', 'warning'); return; }
    const parsed = convertGdriveLink(link);
    if (!parsed) { setGdriveStatus('⚠ 無法識別連結格式。', 'text-amber-600'); return; }
    setGdriveStatus('🔍 診斷中，請稍候…', 'text-blue-500');
    try {
        const json = await fetchAppsScript(parsed.url);
        const sheets = Object.keys(json);
        const totalRows = Object.values(json).reduce((s,r)=>s+r.length,0);
        setGdriveStatus(`✓ 成功！找到 ${sheets.length} 個工作表（${sheets.join('、')}），共 ${totalRows} 行。可按「立即同步」。`, 'text-emerald-600');
    } catch(e) {
        setGdriveStatus(`⚠ 診斷失敗：${e.message} — 請確認 Apps Script 部署時「誰可以存取」設為「所有人」。`, 'text-red-500');
    }
}

function saveGdriveLink() {
    const link = document.getElementById('gdriveLink').value.trim();
    if (!link) { showToast('請先輸入 Google Drive 分享連結。', 'warning'); return; }
    localStorage.setItem('sys_gdrive_link', link);
    setGdriveStatus('✓ 連結已儲存', 'text-emerald-600');
    addLog('Google Drive 連結已儲存。', 'info');
}

function convertGdriveLink(rawLink) {
    const link = (rawLink || '').trim();
    if (link.includes('script.google.com/macros/s/')) return { type: 'appsscript', url: link };
    const sheetsMatch = link.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (sheetsMatch) return { type: 'sheets', fileId: sheetsMatch[1] };
    return null;
}

async function fetchAppsScript(url, opts) {
    var fetchUrl;
    try {
        fetchUrl = new URL(url);
    } catch (e) {
        throw new Error('無效的 Apps Script URL');
    }
    fetchUrl.searchParams.append('pwd', localStorage.getItem('sys_api_pwd') || '');
    async function attemptFetch() {
        var r;
        try {
            r = await fetch(fetchUrl.toString(), { redirect: 'follow', signal: AbortSignal.timeout(120000) });
        } catch (e) {
            if (e.name === 'TimeoutError' || e.name === 'AbortError') {
                throw new Error('連線逾時。請檢查 Apps Script 是否已部署。');
            }
            throw new Error('連線失敗: ' + (e.message || '網路錯誤'));
        }
        if (!r.ok) {
            if (r.status === 401 || r.status === 403) throw new Error('密碼錯誤或無權限 (HTTP ' + r.status + ')');
            if (r.status === 404) throw new Error('Apps Script URL 不存在 (HTTP 404)');
            throw new Error('伺服器錯誤 (HTTP ' + r.status + ')');
        }
        var rawText;
        try {
            rawText = await r.text();
        } catch (e) {
            throw new Error('無法讀取回應內容');
        }
        if (!rawText || rawText.trim() === '') {
            throw new Error('Apps Script 回傳空內容');
        }
        try {
            return JSON.parse(rawText);
        } catch (e) {
            throw new Error('回應格式錯誤 (非 JSON): ' + rawText.substring(0, 60));
        }
    }
    // Sync reads retry automatically while the workbook lock is busy
    // (e.g. first-request migration or the readable-sheet trigger).
    var json = (typeof PostgldSync !== 'undefined' && PostgldSync.retryOnBusy)
        ? await PostgldSync.retryOnBusy(attemptFetch, {
            onRetry: function(retryNumber, delayMs) {
                setGdriveStatus('⏳ 工作表忙碌，等候中…（第 ' + retryNumber +
                    ' 次自動重試同步，約 ' + Math.round(delayMs / 1000) +
                    ' 秒後）請勿關閉分頁。', 'text-amber-600');
                addLog('Workbook busy on sync GET; auto-retry ' + retryNumber +
                    ' in ' + delayMs + 'ms', 'info');
            }
        })
        : await attemptFetch();
    if (typeof PostgldSync !== 'undefined' && PostgldSync.isWorkbookBusyResult(json)) {
        throw new Error(PostgldSync.busyExhaustedMessage('同步'));
    }

    if (json && json.success === false && !(opts && opts.allowErrorJson)) {
        throw new Error(json.message || json.error || '密碼錯誤');
    }

    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('回應格式不正確 (缺少工作表資料)');
    }

    if (json.Records && json.Records.length > 1) {
        json.Records = json.Records.map(function(row, ri) {
            if (ri === 0) return row;
            return row.map(function(cell, ci) {
                if (ci === 9 && typeof cell === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(cell)) {
                    var d = new Date(cell);
                    return (d.getUTCMonth() + 1) + '/' + d.getUTCFullYear();
                }
                if (ci === 9 && cell instanceof Date) {
                    return (cell.getUTCMonth() + 1) + '/' + cell.getUTCFullYear();
                }
                return cell;
            });
        });
    }
    return json;
}

function _syncFingerprint(data) {
    if (typeof PostgldSync === 'undefined') return '';
    var snapshot = data ? _remoteSyncSnapshot(data) : _localSyncSnapshot();
    return PostgldSync.fingerprintSnapshot(snapshot);
}

function _hasLocalSyncChanges(precomputedLocalFp) {
    var baseline = localStorage.getItem('sys_sync_fingerprint');
    if (!baseline || baseline.indexOf('v3:') !== 0) {
        // No baseline, or a pre-Step-3 (v2:) fingerprint that included
        // version tokens/derived fields and cannot be compared: assume
        // local data may contain unsaved edits (safe direction). The
        // content-equal check in autoSync still prevents a false banner
        // when local content matches the cloud.
        return (records || []).length > 0 || Object.keys(personNotes || {}).length > 0 ||
            Object.keys(personImages || {}).length > 0 || Object.keys(personNicknames || {}).length > 0 ||
            Object.keys(roleNotes || {}).length > 0 || Object.keys(postOverrides || {}).length > 0 ||
            Object.keys(_supersessionLinks || {}).length > 0 || Object.keys(_movementSupersessionLinks || {}).length > 0 ||
            Object.keys(_postRetitleLinks || {}).length > 0;
    }
    return baseline !== (precomputedLocalFp || _syncFingerprint());
}

function _rememberSyncBaseline(revision, snapshot, fingerprintSnapshot, snapshotHash) {
    if (revision !== undefined && revision !== null && !isNaN(Number(revision))) {
        _setTabBaseRevision(revision);
    }
    // Workbook content hash at this baseline: a later revision check with
    // the same revision but a different hash means the Sheet was edited
    // by hand (manual edits never bump the revision) — force a full sync
    // instead of trusting the revision shortcut. Unknown hash clears it.
    try {
        if (snapshotHash) localStorage.setItem('sys_base_snapshot_hash', String(snapshotHash));
        else localStorage.removeItem('sys_base_snapshot_hash');
    } catch (e) {}
    try {
        localStorage.setItem('sys_sync_fingerprint', fingerprintSnapshot && typeof PostgldSync !== 'undefined'
            ? PostgldSync.fingerprintSnapshot(fingerprintSnapshot) : _syncFingerprint());
    } catch (e) {}
    _storeBaseSnapshot(snapshot || _localSyncSnapshot(), _tabBaseRevision);
}

function _diffSummaryText(diff) {
    if (!diff) return '';
    var parts = [
        '只在本機 ' + diff.onlyLocal + ' 筆',
        '只在雲端 ' + diff.onlyCloud + ' 筆',
        '兩邊不同 ' + diff.changed + ' 筆',
        'metadata 差異 ' + diff.metadataTotal + ' 項'
    ];
    if (diff.localChangedSinceBase !== undefined) {
        parts.push('自上次同步：本機改動 ' + diff.localChangedSinceBase + '、雲端改動 ' + diff.cloudChangedSinceBase);
    }
    return '差異：' + parts.join('；') + '。';
}

function _renderSyncConflict(message, diff) {
    var panel = document.getElementById('syncConflictPanel');
    var detail = document.getElementById('syncConflictMessage');
    var text = message || '本機與雲端資料不同。請選擇採用雲端版本，或以本機版本還原雲端（管理員還原，需輸入 RESTORE 確認；不會逐筆合併，雲端獨有紀錄可能被移除）。';
    if (diff) text += ' ' + _diffSummaryText(diff);
    if (detail) detail.textContent = text;
    if (panel) panel.classList.remove('hidden');
    setSyncStatus('stale');
}

function _showSyncConflict(data, revision, message) {
    var diff = null;
    try {
        if (typeof PostgldSync !== 'undefined' && data) {
            diff = PostgldSync.diffSnapshots(_localSyncSnapshot(), _remoteSyncSnapshot(data), _baseSnapshot);
        }
    } catch (e) { diff = null; }
    _pendingSyncConflict = { data: data || null, revision: Number(revision || 0), diff: diff };
    _renderSyncConflict(message, diff);
    return _pendingSyncConflict;
}

function _clearSyncConflict() {
    _pendingSyncConflict = null;
    var panel = document.getElementById('syncConflictPanel');
    if (panel) panel.classList.add('hidden');
}

function resolveSyncConflict(choice) {
    var pending = _pendingSyncConflict;
    if (!pending) return;
    if (choice === 'keep') {
        // Explicit user choice: retain local edits untouched, close panel.
        // Nothing is uploaded or overwritten; delta save remains available.
        _clearSyncConflict();
        setSyncStatus('draft');
        setGdriveStatus('已保留本機改動，未上載、未覆蓋雲端。確認無誤後按「儲存」以 delta 上載。', 'text-amber-600');
        return;
    }
    if (choice === 'cloud') {
        if (!pending.data) {
            showToast('尚未取得雲端資料，請先按「立即同步」再選擇。', 'warning', 6000);
            return;
        }
        if (!window.confirm('確定採用雲端版本 #' + pending.revision + '？\n\n本機未上載的差異將被雲端版本取代，無法還原。' +
                (pending.diff ? '\n\n' + _diffSummaryText(pending.diff) : ''))) {
            return;
        }
        applyRemoteDataToLocal(pending.data);
        _rememberSyncBaseline(pending.revision, _remoteSyncSnapshot(pending.data), null, pending.data.snapshotHash);
        _clearSyncConflict();
        _clearPendingOperation();
        _finalizeReadSync(records.length);
        showToast('已採用雲端版本；原有本機版本已由雲端取代。', 'success', 6000);
        return;
    }
    if (choice === 'local') {
        // Admin restore (Step 3): only reachable from the conflict panel
        // button, never from a plain Save press. Double confirmation:
        // diff-count confirm, then type RESTORE.
        if (!isAdmin()) {
            showToast('還原雲端只限管理員模式。', 'warning', 6000);
            return;
        }
        if (!window.confirm('確定以本機完整快照還原（覆蓋）雲端版本 #' + pending.revision + '？\n\n不會逐筆合併；雲端獨有紀錄及 metadata 可能被移除，無法還原。Drive 相片會按人物保留（空白相片欄不會刪除 Drive 相片）。' +
                (pending.diff ? '\n\n' + _diffSummaryText(pending.diff) : ''))) {
            return;
        }
        var typed = window.prompt('最後確認：請輸入 RESTORE 以執行管理員還原。');
        if (typeof PostgldSync === 'undefined' || !PostgldSync.restoreConfirmationOk(typed)) {
            showToast('已取消還原（未輸入 RESTORE）；雲端及本機資料均未被更改。', 'warning', 6000);
            return;
        }
        _setTabBaseRevision(pending.revision);
        _clearSyncConflict();
        _clearPendingOperation();
        setGdriveStatus('按你的確認，正以本機完整快照還原雲端。', 'text-amber-600');
        _restoreLocalSnapshotToCloud({});
    }
}

function _buildCanonicalSyncSheets() {
    if (typeof syncCanonicalStores === 'function' && (!MovementStore || !MovementStore.length) && records.length) {
        syncCanonicalStores(records);
    }
    var current = typeof getCurrentOccupancy === 'function' ? getCurrentOccupancy() : {};
    var movHeaders = ['Movement ID','Name','From Post','From Dept','To Post','To Dept','Effective Date','PN No.','Remark Type','Remark Flags','Raw Remark','Person ID','From Post ID','From Dept ID','To Post ID','To Dept ID','Notice ID','Source Type','Review Status','Validation Status','Validation Issues','Superseded','Cancelled','Acting Flag','Created At','Updated At'];
    var movementRows = (MovementStore || []).map(function(m) {
        var person = PersonStore[m.personId] || {};
        var fromPost = PostStore[m.fromPostId] || {};
        var fromDept = DeptStore[m.fromDeptId] || {};
        var toPost = PostStore[m.toPostId] || {};
        var toDept = DeptStore[m.toDeptId] || {};
        var notice = NoticeStore[m.noticeId] || {};
        return [m.movementId || '', person.name || '', fromPost.title || '', fromDept.name || '', toPost.title || '', toDept.name || '', m.effectiveDate || '', notice.noticeNumber || '', m.parsedRemarkType || 'general', JSON.stringify(m.parsedFlags || []), m.remark || '', _resolvePersonId(person.name) || m.personId || '', m.fromPostId || '', m.fromDeptId || '', m.toPostId || '', m.toDeptId || '', m.noticeId || '', m.sourceType || '', m.reviewStatus || 'unreviewed', m.validationStatus || 'ok', JSON.stringify(m.validationIssues || []), m.supersededFlag ? 'TRUE' : 'FALSE', m.cancelledFlag ? 'TRUE' : 'FALSE', m.actingFlag ? 'TRUE' : 'FALSE', m.createdAt || '', m.updatedAt || ''];
    });
    var noticeHeaders = ['Notice ID','PN No.','Serial','Issued Month','Issued Year','Status','Review Status','Source File','Movement Count','Superseded By','Created At','Updated At'];
    var noticeMoveCounts = {};
    (MovementStore || []).forEach(function(m) {
        if (m.noticeId) noticeMoveCounts[m.noticeId] = (noticeMoveCounts[m.noticeId] || 0) + 1;
    });
    var noticeRows = Object.keys(NoticeStore || {}).map(function(id) {
        var n = NoticeStore[id];
        return [n.noticeId || id, n.noticeNumber || '', n.serial || '', n.issuedMonth || 0, n.issuedYear || 0, n.status || 'valid', n.reviewStatus || 'unreviewed', n.sourceFile || '', noticeMoveCounts[id] || 0, n.supersededByNoticeId || '', n.createdAt || '', n.updatedAt || ''];
    });
    var chunkSize = 45000, chunkCount = 8;
    var colleagueHeaders = ['Person ID','Name','Nickname','Inferred Rank','Notes','Contact URL','Image Filename','Image Data 1','Image Data 2','Image Data 3','Image Data 4','Image Data 5','Image Data 6','Image Data 7','Image Data 8','Created At','Updated At'];
    var colleagueRows = Object.keys(PersonStore || {}).map(function(id) {
        var person = PersonStore[id];
        var image = person.image || _personMapGet(personImages, person.name) || '';
        // Drive-migrated photo with no unsaved local edit: chunks stay empty
        // (identity travels in the preserved tail columns), so an admin
        // restore does not resurrect the chunk payload.
        var photoMeta = _personMeta(person.name);
        if (photoMeta && photoMeta.imageFileId && !_photoDirtyNames[person.name] &&
            (!image || _bodyMatchesMeta(person.name, image, photoMeta))) {
            image = '';
        }
        var chunks = Array.from({length: chunkCount}, function(_, i) { return image.slice(i * chunkSize, (i + 1) * chunkSize); });
        return [_resolvePersonId(person.name) || id,
            // Restore payload is v2-width: carry explicit title as a name
            // variant; GAS mergeV3Tail_ splits it into Title + bare Name.
            (Object.prototype.hasOwnProperty.call(personTitles, _bareName(person.name)) && personTitles[_bareName(person.name)])
                ? _displayName(person.name) : (person.name || ''),
            _personMapGet(personNicknames, person.name) || person.nickname || '', person.inferredRank || 'Unknown', _personMapGet(personNotes, person.name) || person.notes || '', person.contactUrl || '', '', ...chunks, person.createdAt || '', person.updatedAt || ''];
    });
    var postHeaders = ['Post ID','Post Title','Department','Rank Group','Status','Role Note','Current Holder','Current Since','Created At','Updated At'];
    // One Posts row per post identity (display spelling): spelling
    // variants must not restore as duplicate rows. Retitle old/new
    // titles are different identities and keep separate rows.
    var postPairs = {}; // identity -> {post, dept, entry, key}
    var addPostPair = function(post, dept, entry) {
        if (!post) return;
        var identity = _postIdentityKey(post + '||' + (dept || ''));
        if (!identity) return;
        var display = _postDisplayKey(post + '||' + (dept || ''));
        if (_postIdentityKey(display) !== identity) {
            display = post + '||' + (dept || '');
        }
        var parts = _splitPostKey(display);
        if (!postPairs[identity]) {
            postPairs[identity] = { post: parts.title, dept: parts.dept,
                entry: entry || null, key: display };
        } else if (entry && !postPairs[identity].entry) {
            postPairs[identity].entry = entry;
        }
    };
    Object.keys(current || {}).forEach(function(k) {
        var e = current[k];
        addPostPair(e.postTitle, e.deptName, e);
    });
    (MovementStore || []).forEach(function(m) {
        [[m.fromPostId,m.fromDeptId],[m.toPostId,m.toDeptId]].forEach(function(pair) {
            var po = PostStore[pair[0]], de = DeptStore[pair[1]];
            if (po && de) addPostPair(po.title, de.name, null);
        });
    });
    Object.keys(roleNotes || {}).concat(Object.keys(postOverrides || {})).forEach(function(key) {
        var parts = _splitPostKey(key);
        if (parts.title) addPostPair(parts.title, parts.dept, null);
    });
    var postByTitle = {};
    Object.keys(PostStore || {}).forEach(function(id) {
        var p = PostStore[id];
        if (p && p.title && !postByTitle[p.title]) postByTitle[p.title] = p;
    });
    var remotePostsMeta = (_lastRemoteMeta && _lastRemoteMeta.postsMeta) || {};
    var postRows = Object.keys(postPairs).map(function(identity) {
        var pair = postPairs[identity], entry = pair.entry || {};
        var holder = entry.substantiveHolder || entry.actingHolder || null;
        // Preserve the known server Post ID (winning variant row);
        // only a genuinely new post derives one from the display key.
        var knownMeta = null;
        Object.keys(remotePostsMeta).forEach(function(k) {
            if (_postIdentityKey(k) !== identity) return;
            var m = remotePostsMeta[k] || {};
            if (m.postId && (!knownMeta ||
                (parseInt(m.version, 10) || 0) >
                (parseInt(knownMeta.version, 10) || 0))) knownMeta = m;
        });
        var postId = (knownMeta && knownMeta.postId) ||
            ((typeof hashId === 'function') ? hashId(pair.key) : '');
        var sourcePost = postByTitle[pair.post] || {};
        return [postId, pair.post || '', pair.dept || '',
            (knownMeta && knownMeta.rankGroup) || sourcePost.rankGroup || 'OTHER',
            _isPostObsolete(pair.key) ? 'deleted' : 'active',
            _postRoleNote(pair.key) || sourcePost.roleNote || '',
            holder ? _bareName(holder.name) || '' : '',
            entry.heldSince || '', sourcePost.createdAt || '',
            sourcePost.updatedAt || ''];
    });
    return {
        Movements: [movHeaders].concat(movementRows),
        Notices: [noticeHeaders].concat(noticeRows),
        Colleagues: [colleagueHeaders].concat(colleagueRows),
        Posts: [postHeaders].concat(postRows)
    };
}

async function saveAllToSheets(manualSave) {
    if (!isAdmin()) return;
    if (_pendingSyncConflict) {
        // A plain Save press must never resolve a conflict by overwriting.
        _renderSyncConflict(null, _pendingSyncConflict.diff);
        showToast('有未解決的同步衝突。請先在衝突提示中選擇「採用雲端版本」或「以本機版本還原雲端」。', 'warning', 8000);
        return;
    }
    revalidateAll();
    if (_validationCache && _validationCache.errorsBlocking > 0) {
        var blockingCount = _validationCache.errorsBlocking;
        if (!manualSave || !window.confirm('有 ' + blockingCount + ' 項阻斷級驗證問題。若繼續，這些資料仍會同步至雲端。要確認儲存嗎？')) {
            openIssuePanel();
            if (!manualSave) showToast('自動儲存已暫停；請檢視問題，或手動按「儲存」並確認後繼續。', 'warning', 7000);
            return;
        }
        showToast('已確認略過阻斷級驗證；正在儲存本機資料。', 'warning', 7000);
    }
    if (!_tabRevisionKnown) {
        showToast('請先「立即同步」取得雲端版本號；初次上載前需先讀取，避免覆蓋新資料。', 'warning', 8000);
        return;
    }
    await doSaveToSheets(!!manualSave, {});
}

// ---- delta sync (Step 2b; Step 3: delta is the ONLY normal save) -----------
// Save = diff(base, local) -> ops -> POST action=applyOps (partial apply,
// per-item conflicts). There is no v2 snapshot fallback anymore: no usable
// base, an unsupported diff, or an old GAS that does not know applyOps all
// stop with a clear error and write nothing. The whole-workbook snapshot
// survives only as the explicit admin restore (_restoreLocalSnapshotToCloud,
// action=restoreSnapshot + confirm RESTORE).
var _pendingOpConflicts = [];
var _lastSavePath = '';

function _actorIdentity() {
    var actorId = '';
    try {
        actorId = localStorage.getItem('sys_actor_id') || '';
        if (!actorId) {
            actorId = _newOperationId();
            localStorage.setItem('sys_actor_id', actorId);
        }
    } catch (e) { actorId = _tabId; }
    var actorName = '';
    try { actorName = localStorage.getItem('sys_actor_name') || ''; } catch (e) {}
    return { actorId: actorId, actorName: actorName };
}

function _unsyncedAuditEvents() {
    var out = [];
    if (typeof _auditLog !== 'undefined') {
        for (var i = 0; i < _auditLog.length && out.length < 200; i++) {
            var ae = _auditLog[i];
            if (ae && !ae._synced) out.push({ id: ae.id, eventId: ae.id, timestamp: ae.timestamp, action: ae.action, entityType: ae.entityType, entityId: ae.entityId, entityName: ae.entityName, summary: ae.summary, details: { changeReason: ae.changeReason, fieldsChanged: ae.fieldsChanged, before: ae.before, after: ae.after }, performedBy: ae.performedBy, changeReason: ae.changeReason, recordId: ae.entityId });
        }
    }
    return out;
}

function _markAuditAccepted(accepted) {
    if (typeof _auditLog === 'undefined' || !accepted || !accepted.length) return;
    var set = new Set(accepted.map(String));
    _auditLog.forEach(function(ae) { if (ae && set.has(String(ae.id))) ae._synced = true; });
    if (typeof _persistAuditLog === 'function') _persistAuditLog();
}

function _setEntityVersionInSnapshot(snapshot, op, newVersion, applied) {
    if (!snapshot) return;
    if (op.entityType === 'movement') {
        snapshot.records.forEach(function(r) { if (r.id === op.entityId) r.version = newVersion; });
    } else if (op.entityType === 'person') {
        Object.keys(snapshot.colleaguesMeta || {}).forEach(function(name) {
            if (String(snapshot.colleaguesMeta[name].personId) === op.entityId ||
                (applied && applied.entityId &&
                 String(snapshot.colleaguesMeta[name].personId) === String(applied.entityId)) ||
                _samePerson(name, op.label || '')) {
                var meta = snapshot.colleaguesMeta[name];
                meta.version = newVersion;
                if (applied && applied.entityId) meta.personId = String(applied.entityId);
                if (applied && applied.imageVersion !== undefined) {
                    meta.imageVersion = applied.imageVersion;
                    if (applied.imageHash !== undefined) meta.imageHash = applied.imageHash;
                    if (applied.imageFileId !== undefined) meta.imageFileId = applied.imageFileId;
                    if (applied.imageThumbFileId !== undefined) {
                        meta.imageThumbFileId = applied.imageThumbFileId;
                    }
                } else if (op.patch && op.patch.imageData !== undefined &&
                           !(applied && applied.noop)) {
                    meta.imageVersion = (meta.imageVersion || 0) + 1;
                }
            }
        });
    } else if (op.entityType === 'post') {
        Object.keys(snapshot.postsMeta || {}).forEach(function(key) {
            var meta = snapshot.postsMeta[key] || {};
            if (String(meta.postId) === String(op.entityId)) {
                meta.version = newVersion;
            }
            (Array.isArray(meta.variantPostIds) ? meta.variantPostIds : [])
                .forEach(function(v) {
                    if (v && String(v.postId) === String(op.entityId)) {
                        v.version = newVersion;
                    }
                });
        });
    } else if (op.entityType === 'notice') {
        Object.keys(snapshot.noticesMeta || {}).forEach(function(pn) {
            if (String(snapshot.noticesMeta[pn].noticeId) === op.entityId) {
                snapshot.noticesMeta[pn].version = newVersion;
            }
        });
    } else if (op.entityType === 'link') {
        var parts = String(op.entityId || '').split('|');
        if (parts[0] === 'post-retitle') {
            var oldKey = parts[1] || '';
            try { oldKey = decodeURIComponent(oldKey); } catch (e) {}
            Object.keys(snapshot.postRetitleLinks || {}).forEach(
                function(k) {
                    if (_postIdentityKey(k) === _postIdentityKey(oldKey)) {
                        snapshot.postRetitleLinks[k].version = newVersion;
                    }
                });
        } else if (parts[0] === 'validation-dismissal') {
            var dKey = parts[1] + '|' + String(parts[2] || '').replace(':', '|');
            if (snapshot.validationDismissals &&
                snapshot.validationDismissals[dKey]) {
                snapshot.validationDismissals[dKey].version = newVersion;
            }
        }
    }
}

// Apply a normalised snapshot back to local UI state. Photo bodies are
// preserved from current personImages unless the snapshot carries a body
// (markers never overwrite bodies — snapshot mode has no photo bodies).
function _applySnapshotToLocal(snapshot) {
    var snap = PostgldSync.normaliseSnapshot(snapshot);
    var metaById = {};
    snap.records.forEach(function(r) { if (r.id) metaById[r.id] = r; });
    _lastRemoteMeta = {
        recordsById: metaById,
        colleaguesMeta: snap.colleaguesMeta || {},
        postsMeta: snap.postsMeta || {},
        noticesMeta: snap.noticesMeta || {}
    };
    records = normaliseLocalRecordDates(snap.records.map(function(r) {
        return {
            name: r.name, title: r.title || '',
            movementType: r.movementType, departureReason: r.departureReason,
            from_post: r.from_post, from_dept: r.from_dept,
            to_post: r.to_post, to_dept: r.to_dept,
            date: r.date, dateISO: r.date,
            remark: r.remark, posting_notice: r.posting_notice,
            _movementId: r.id, supersededFlag: r.supersededFlag,
            cancelledFlag: r.cancelledFlag, actingFlag: r.actingFlag,
            remarkType: r.remarkType, reviewStatus: r.reviewStatus,
            validationStatus: r.validationStatus,
            validationIssues: r.validationIssues, sourceType: r.sourceType,
            noticeStatus: r.noticeStatus, noticeSupersededBy: r.noticeSupersededBy,
            personId: r.personId, fromPostId: r.fromPostId, fromDeptId: r.fromDeptId,
            toPostId: r.toPostId, toDeptId: r.toDeptId, noticeId: r.noticeId,
            version: r.version
        };
    }));
    personNicknames = _canonicalisePersonMap(snap.nicknames || {});
    personNotes = _canonicalisePersonMap(snap.notes || {});
    var mergedImages = _mergeRemoteImages(snap.images || {}, snap.colleaguesMeta || {});
    // Drop images for persons no longer present in meta/nicknames/notes.
    var knownNames = {};
    [snap.colleaguesMeta, snap.nicknames, snap.notes].forEach(function(map) {
        Object.keys(map || {}).forEach(function(name) { knownNames[name] = 1; });
    });
    Object.keys(mergedImages).forEach(function(name) {
        if (!knownNames[name] && !(snap.images || {})[name]) delete mergedImages[name];
    });
    personImages = mergedImages;
    roleNotes = snap.roleNotes || {};
    postOverrides = snap.overrides || {};
    if (typeof _supersessionLinks !== 'undefined') _supersessionLinks = snap.supersessionLinks || {};
    if (typeof _movementSupersessionLinks !== 'undefined') _movementSupersessionLinks = snap.movementSupersessionLinks || {};
    if (snap.validationDismissalsSupported) {
        _dismissalsSupported = true;
        _validationDismissals = _mergeRemoteDismissals(snap.validationDismissals || {});
        _persistDismissals();
    }
    if (snap.postRetitleSupported) {
        _applyRemotePostRetitleLinks(snap.postRetitleLinks || {});
    }
    if (typeof syncCanonicalStores === 'function') syncCanonicalStores(records);
    if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
    try {
        localStorage.setItem('sys_posting_records_pro', JSON.stringify(records));
        localStorage.setItem('sys_person_nicknames_pro', JSON.stringify(personNicknames));
        localStorage.setItem('sys_person_notes_pro', JSON.stringify(personNotes));
        localStorage.setItem('sys_person_images_pro', JSON.stringify(personImages));
        localStorage.setItem('sys_role_notes_pro', JSON.stringify(roleNotes));
        localStorage.setItem('sys_post_overrides', JSON.stringify(postOverrides));
        localStorage.setItem('sys_supersession_links_pro', JSON.stringify(_supersessionLinks || {}));
        localStorage.setItem('sys_movement_supersession_links_pro', JSON.stringify(_movementSupersessionLinks || {}));
    } catch (e) {}
    _markAllDirty();
    _invalidateAllCaches();
    return records.length;
}

function _escapeHtmlText(v) {
    return String(v === undefined || v === null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// Belt-and-braces: a conflict where local == cloud on every field is not a
// conflict (derived defaults vs identical server values). Never show it;
// ingestion also folds the server version into base so it cannot recur.
function _isIdenticalOpConflict(entry) {
    var op = entry && entry.op, conflict = entry && entry.conflict;
    var server = conflict && conflict.serverEntity;
    if (!op || !server || server.deletedAt || op.kind !== 'upsert') return false;
    var fields = {};
    Object.keys(op.localValues || {}).forEach(function(f) { fields[f] = 1; });
    Object.keys(op.patch || {}).forEach(function(f) {
        if (f !== 'imageThumbData') fields[f] = 1;
    });
    var names = Object.keys(fields);
    if (!names.length) return false;
    return names.every(function(f) {
        var localVal = (op.localValues || {})[f];
        if (localVal === undefined) localVal = (op.patch || {})[f];
        var cloudVal = f === 'imageData'
            ? (server.ImageHash ? '(photo)' : '')
            : server[f];
        return String(localVal === null || localVal === undefined ? '' : localVal) ===
               String(cloudVal === null || cloudVal === undefined ? '' : cloudVal);
    });
}

function _renderOpConflicts() {
    var panel = document.getElementById('opConflictPanel');
    var list = document.getElementById('opConflictList');
    if (!panel || !list) return;
    _pendingOpConflicts = _pendingOpConflicts.filter(function(entry) {
        return !_isIdenticalOpConflict(entry);
    });
    if (!_pendingOpConflicts.length) { panel.classList.add('hidden'); list.innerHTML = ''; return; }
    panel.classList.remove('hidden');
    list.innerHTML = _pendingOpConflicts.map(function(entry, i) {
        var op = entry.op, conflict = entry.conflict;
        var server = conflict.serverEntity || {};
        var fields = {};
        Object.keys(op.baseValues || {}).forEach(function(f) { fields[f] = 1; });
        Object.keys(op.localValues || {}).forEach(function(f) { fields[f] = 1; });
        var rows = Object.keys(fields).map(function(f) {
            var cloudVal = f === 'imageData'
                ? (server.ImageHash ? '(photo)' : '')
                : (server[f] !== undefined ? server[f] : '');
            return '<tr><td>' + _escapeHtmlText(f) + '</td><td>' +
                _escapeHtmlText((op.baseValues || {})[f]) + '</td><td>' +
                _escapeHtmlText((op.localValues || {})[f]) + '</td><td>' +
                _escapeHtmlText(cloudVal) + '</td></tr>';
        }).join('');
        var who = server.updatedBy ? '（雲端由 ' + _escapeHtmlText(server.updatedBy) +
            (server['Updated At'] ? ' 於 ' + _escapeHtmlText(server['Updated At']) : '') + ' 修改）' : '';
        var deletedNote = server.deletedAt ? ' 雲端已刪除此紀錄。' : '';
        return '<div class="op-conflict-item"><strong>' + _escapeHtmlText(op.entityType) +
            '：' + _escapeHtmlText(op.label || op.entityId) + '</strong>' + who + deletedNote +
            '<table class="op-conflict-table"><thead><tr><th>欄位</th><th>原本</th><th>本機</th><th>雲端</th></tr></thead><tbody>' +
            rows + '</tbody></table>' +
            '<div class="sync-conflict-actions">' +
            '<button type="button" class="conflict-cloud-btn" onclick="resolveOpConflict(' + i + ',\'cloud\',this)">採用雲端</button>' +
            '<button type="button" class="conflict-local-btn" onclick="resolveOpConflict(' + i + ',\'local\',this)">保留本機</button>' +
            '</div></div>';
    }).join('');
}

// Build a snapshot containing only the cloud version of a conflicted entity.
function _cloudSnapshotForConflict(entry) {
    var op = entry.op, server = entry.conflict.serverEntity;
    var snap = PostgldSync.normaliseSnapshot({});
    if (!server || server.deletedAt) return snap;
    if (op.entityType === 'movement') {
        snap.records.push(PostgldSync.normaliseRecord({
            _movementId: op.entityId, name: server.Name, from_post: server['From Post'],
            from_dept: server['From Dept'], to_post: server['To Post'],
            to_dept: server['To Dept'], date: server['Effective Date'],
            remark: server['Raw Remark'], posting_notice: server['PN No.'],
            remarkType: server['Remark Type'], reviewStatus: server['Review Status'],
            validationStatus: server['Validation Status'],
            validationIssues: server['Validation Issues'],
            sourceType: server['Source Type'], personId: server['Person ID'],
            fromPostId: server['From Post ID'], fromDeptId: server['From Dept ID'],
            toPostId: server['To Post ID'], toDeptId: server['To Dept ID'],
            noticeId: server['Notice ID'],
            movementType: server.MovementType, departureReason: server.DepartureReason,
            supersededFlag: server.Superseded, cancelledFlag: server.Cancelled,
            actingFlag: server['Acting Flag'], version: entry.conflict.serverVersion
        }));
    } else if (op.entityType === 'person') {
        var name = _bareName(server.Name || op.label);
        snap.nicknames[name] = server.Nickname || '';
        snap.notes[name] = server.Notes || '';
        snap.colleaguesMeta[name] = {
            personId: server['Person ID'] || op.entityId, contactUrl: server['Contact URL'] || '',
            title: server.Title !== undefined ? server.Title : undefined,
            inferredRank: server['Inferred Rank'] || '',
            imageFilename: server['Image Filename'] || '',
            imageFileId: server.ImageFileId || '',
            imageHash: server.ImageHash || '',
            version: entry.conflict.serverVersion,
            imageVersion: parseInt(server.ImageVersion, 10) || 0
        };
        if (server.ImageHash) {
            snap.images[name] = PostgldSync.serverPhotoMarker(server.ImageHash);
        } else if (_personMapGet(_baseSnapshot && _baseSnapshot.images, name)) {
            snap.images[name] = _personMapGet(_baseSnapshot.images, name);
        }
    } else if (op.entityType === 'post') {
        var rawKey = getRoleKey(server['Post Title'] || '',
            server.Department || '');
        var key = _postIdentityKey(_postDisplayKey(rawKey)) ===
            _postIdentityKey(rawKey) ? _postDisplayKey(rawKey) : rawKey;
        snap.roleNotes[key] = server['Role Note'] || '';
        if (server.Status === 'deleted') snap.overrides[key] = 'deleted';
        snap.postsMeta[key] = {
            postId: op.entityId, rankGroup: server['Rank Group'] || '',
            status: server.Status || 'active', holder: server['Current Holder'] || '',
            since: server['Current Since'] || '', version: entry.conflict.serverVersion
        };
    } else if (op.entityType === 'notice') {
        var pn = server['PN No.'] || String(op.label || '').replace(/^PN /, '');
        snap.noticesMeta[pn] = {
            noticeId: op.entityId, status: server.Status || '',
            supersededBy: server['Superseded By'] || '',
            reviewStatus: server['Review Status'] || '',
            sourceFile: server['Source File'] || '',
            version: entry.conflict.serverVersion
        };
    } else if (op.entityType === 'link') {
        var parts = String(op.entityId).split('|');
        if (parts[0] === 'post-retitle') {
            var dec = function(v) {
                try { return decodeURIComponent(v || ''); } catch (e) { return v || ''; }
            };
            var prOld = server.FromId || dec(parts[1]);
            var prNew = server.ToId || dec(parts[2]);
            if (prOld && prNew) {
                snap.postRetitleLinks[prOld] = {
                    retitledToKey: prNew,
                    effectiveDate: server.EffectiveDate || '',
                    version: entry.conflict.serverVersion || 0
                };
            }
            snap.postRetitleSupported = true;
        }
        else if (parts[0] === 'notice') snap.supersessionLinks[parts[1]] = { supersededByNoticeId: parts[2] };
        else snap.movementSupersessionLinks[parts[1]] = { supersededByMovementId: parts[2] };
    }
    return PostgldSync.normaliseSnapshot(snap);
}

async function resolveOpConflict(index, choice, btn) {
    var entry = _pendingOpConflicts[index];
    if (!entry) return;
    var op = entry.op;
    if (choice === 'cloud') {
        var cloudSnap = _cloudSnapshotForConflict(entry);
        var mergedLocal = PostgldSync.snapshotWithEntityFrom(_localSyncSnapshot(), cloudSnap, op);
        var mergedBase = PostgldSync.snapshotWithEntityFrom(_baseSnapshot || {}, cloudSnap, op);
        _applySnapshotToLocal(mergedLocal);
        if (op.entityType === 'link' &&
            String(op.entityId || '').indexOf('post-retitle|') === 0) {
            // Adopt-cloud must win for this link: the snapshot-apply merge
            // above would otherwise resurrect the local pending version.
            _setPostRetitleSupported(true);
            _setPostRetitleLinks(mergedLocal.postRetitleLinks || {});
            _persistPostRetitleLinks();
            _markAllDirty();
            _invalidateAllCaches();
        }
        _pendingOpConflicts.splice(index, 1);
        _rememberSyncBaseline(_tabBaseRevision, mergedBase, mergedBase);
        _renderOpConflicts();
        if (!_pendingOpConflicts.length) setSyncStatus('synced', records.length);
        showToast('已採用雲端版本：' + (op.label || op.entityId), 'success', 5000);
        return;
    }
    // Keep local: rebase the op onto the server version and resend alone.
    // A person op GAS does not know (derived PersonStore ID, no Name in
    // patch) conflicts 'person-name-required' with serverEntity null:
    // resending it unchanged can never succeed — repeated clicks looked
    // like no reaction (YIP Lai-shan, 2026-12-23). Add Name so GAS
    // identity-merges into the real row; if that surfaces the server
    // row (identity-exists, differing photo), rebase onto it and retry
    // once automatically. Every outcome is visible: buttons disable
    // while sending, failures toast with the conflict reason.
    var url = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
    if (!url) { showToast('請先設定 Apps Script 連結。', 'warning'); return; }
    var itemEl = btn && btn.closest ? btn.closest('.op-conflict-item') : null;
    var itemBtns = itemEl ? itemEl.querySelectorAll('button') : [];
    itemBtns.forEach(function(b) { b.disabled = true; });
    if (btn) btn.textContent = '處理中…';
    setGdriveStatus('⟳ 保留本機版本處理中：' + (op.label || op.entityId) + '…', 'text-amber-600');
    var actor = _actorIdentity();
    var conflict = entry.conflict;
    try {
        for (var attempt = 0; attempt < 2; attempt++) {
            var rebased = JSON.parse(JSON.stringify(op));
            rebased.baseVersion = conflict.serverVersion || 0;
            if (op.entityType === 'person') {
                if (conflict.serverEntity &&
                    conflict.serverEntity['Person ID']) {
                    rebased.entityId =
                        String(conflict.serverEntity['Person ID']);
                    if (conflict.serverEntity.ImageVersion !== undefined) {
                        rebased.baseImageVersion =
                            parseInt(conflict.serverEntity.ImageVersion, 10) || 0;
                    }
                } else if (!rebased.patch || !rebased.patch.Name) {
                    // Unknown entity: name it for identity merge.
                    rebased.patch = rebased.patch || {};
                    rebased.patch.Name = _bareName(op.label || '');
                    var title = _personTitle(op.label || '');
                    if (title && rebased.patch.Title === undefined) {
                        rebased.patch.Title = title;
                    }
                    rebased.baseVersion = 0;
                    rebased.baseImageVersion = 0;
                }
            }
            rebased.opId = _newOperationId();
            delete rebased.label; delete rebased.localValues;
            if (rebased.baseValues) delete rebased.baseValues.imageData;
            var result = await _postAppsScriptJson(url, {
                pwd: localStorage.getItem('sys_api_pwd') || '',
                schemaVersion: 3, action: 'applyOps', batchId: _newOperationId(),
                actorId: actor.actorId, actorName: actor.actorName,
                baseRevision: _tabBaseRevision, ops: [rebased], auditEvents: []
            }, '儲存');
            if (result.success && !(result.conflicts && result.conflicts.length)) {
                var newBase = PostgldSync.snapshotWithEntityFrom(
                    _baseSnapshot || {}, _localSyncSnapshot(), op);
                if (op.entityType === 'person' && op.patch &&
                    op.patch.imageData !== undefined) {
                    _clearPhotoDirty(op.label);
                    var keptHash = op.patch.imageData
                        ? PostgldSync.imageMarker(op.patch.imageData) : '';
                    var appliedEntry = (result.applied || [])[0] || {};
                    if (keptHash) _recordPhotoHash(op.label, keptHash, op.patch.imageData);
                    _updatePersonMeta(op.label, {
                        personId: appliedEntry.entityId || undefined,
                        imageHash: appliedEntry.imageHash !== undefined
                            ? appliedEntry.imageHash : keptHash,
                        imageVersion: appliedEntry.imageVersion,
                        imageFileId: appliedEntry.imageFileId !== undefined
                            ? appliedEntry.imageFileId
                            : (keptHash ? undefined : '')
                    });
                }
                var appliedOp = (result.applied || [])[0];
                if (appliedOp) _setEntityVersionInSnapshot(
                    newBase, op, appliedOp.newVersion, appliedOp);
                _pendingOpConflicts.splice(index, 1);
                _rememberSyncBaseline(result.revision, newBase, newBase,
                    result.snapshotHash);
                _broadcastSaved(_tabBaseRevision);
                _renderOpConflicts();
                if (!_pendingOpConflicts.length) setSyncStatus('synced', records.length);
                setGdriveStatus('✓ 已保留本機版本：' + (op.label || op.entityId),
                    'text-emerald-600');
                showToast('已保留本機版本：' + (op.label || op.entityId), 'success', 5000);
                return;
            }
            var nextConflict = result.conflicts && result.conflicts[0];
            if (attempt === 0 && nextConflict && nextConflict.serverEntity) {
                // Identity merge found the real row: rebase onto it.
                conflict = nextConflict;
                entry.conflict = nextConflict;
                continue;
            }
            var reason = nextConflict
                ? (nextConflict.reason || nextConflict.code || '')
                : (result.message || result.error || '');
            entry.conflict = nextConflict || entry.conflict;
            _renderOpConflicts();
            setGdriveStatus('⚠ 保留本機失敗（' + reason + '）：' +
                (op.label || op.entityId) + '，請重新同步後再選。', 'text-red-500');
            showToast('保留本機失敗（' + reason + '）：雲端版本又再改變，請重新同步後再選。',
                'error', 7000);
            return;
        }
    } catch (e) {
        _renderOpConflicts();
        setGdriveStatus('⚠ 保留本機失敗：' + e.message, 'text-red-500');
        showToast('保留本機失敗：' + e.message, 'error', 7000);
    }
}

// Delta save. Returns true when handled (success, no-change, or conflict
// panel shown); throws a clear error otherwise. Never falls back to a
// whole-workbook overwrite (Step 3).
async function _tryDeltaSave(url, manualSave, options) {
    if (typeof PostgldSync === 'undefined' || !_baseSnapshot) {
        throw new Error('尚未有同步基線，無法 delta 儲存，資料未被儲存。請先「立即同步」取得雲端版本；' +
            '如要以本機資料覆蓋雲端，請用設定內的「管理員還原」。');
    }
    if (_baseSnapshotRevision === null || Number(_baseSnapshotRevision) !== Number(_tabBaseRevision)) {
        throw new Error('本機基線版本與雲端版本不一致，無法 delta 儲存，資料未被儲存。請先「立即同步」；' +
            '如要以本機資料覆蓋雲端，請用設定內的「管理員還原」。');
    }
    if (typeof syncCanonicalStores === 'function') syncCanonicalStores(records);
    var localSnap = _localSyncSnapshot();
    var built = PostgldSync.buildOps(_baseSnapshot, localSnap, {
        imageBodies: personImages,
        photoDirtyNames: _photoDirtyNames,
        titleFieldSupported: _titleFieldSupported(),
        departureFieldSupported: _departureFieldSupported(),
        dismissalsSupported: _dismissalsSupported,
        postRetitleSupported: _postRetitleSupported,
        idGen: function() { return _newOperationId(); }
    });
    // Stamp deterministic IDs assigned to legacy id-less local creations
    // onto the records themselves, so a retry (or a later edit) targets
    // the same Movement ID instead of creating a second row.
    var stampedIds = false;
    (built.idAssignments || []).forEach(function(a) {
        for (var ri = 0; ri < records.length; ri++) {
            if (!records[ri]._movementId &&
                PostgldSync.movementCoreKey(records[ri]) === a.coreKey) {
                records[ri]._movementId = a.entityId;
                stampedIds = true;
                break;
            }
        }
    });
    if (stampedIds) {
        try { localStorage.setItem('sys_posting_records_pro', JSON.stringify(records)); } catch (e) {}
    }
    // Genuine edits/deletes of id-less server rows cannot delta-sync
    // until GAS backfills Movement IDs, but they must not block
    // unrelated ops: save what can be saved, keep those edits local
    // (and out of the new base, below), and say exactly what remains.
    var idlessDetails = built.unsupportedDetails || [];
    var onlyIdlessUnsupported = built.unsupported.length > 0 &&
        idlessDetails.length === built.unsupported.length &&
        idlessDetails.every(function(d) {
            return /^idless-/.test(d.kind || '');
        });
    var onlyPhotoUnsupported = built.unsupported.length > 0 &&
        idlessDetails.length === built.unsupported.length &&
        idlessDetails.every(function(d) { return d.kind === 'photo'; });
    var partialIdlessNote = '';
    if (built.unsupported.length) {
        var unsupportedSummary =
            PostgldSync.summariseUnsupported(built.unsupported);
        if (built.ops.length) {
            // Partial save: unrelated ops (incl. the movement just
            // edited) must save; unsupported entries stay local and
            // out of the new base (restored below).
            partialIdlessNote = unsupportedSummary;
            addLog('Delta partial save; unsupported held local: ' +
                built.unsupported.join('; '), 'info');
        } else {
            addLog('Delta save blocked (unsupported diff: ' + built.unsupported.join('; ') + ')', 'info');
            throw new Error('部分改動無法以 delta 儲存（' + unsupportedSummary +
                '），資料未被儲存，改動仍保留在本機。' +
                (onlyIdlessUnsupported
                    ? '請部署最新 GAS（會自動補回 Movement ID）後「立即同步」，再重新儲存該等改動。'
                    : onlyPhotoUnsupported
                    ? '相片本體不在本機，請重新上載該相片後再儲存；其他改動不受影響。'
                    : '請「立即同步」後重試；如屬災難復原，請用設定內的「管理員還原」。'));
        }
    }
    var auditEvents = _unsyncedAuditEvents();
    if (!built.ops.length && !auditEvents.length) {
        _lastSavePath = 'delta (no changes)';
        _rememberSyncBaseline(_tabBaseRevision,
            PostgldSync.preserveSnapshotVersions(localSnap, _baseSnapshot),
            localSnap);
        setSyncStatus('synced', records.length);
        setGdriveStatus('✓ 已同步至版本 #' + _tabBaseRevision + '（delta：無改動，未上載）', 'text-emerald-600');
        return true;
    }
    var wireOps = built.ops.map(function(op) {
        var copy = JSON.parse(JSON.stringify(op));
        // baseValues travel: GAS three-way check applies the op when
        // the server fields still equal base (version bumped by
        // derived churn, content untouched) instead of conflicting.
        delete copy.label; delete copy.localValues;
        if (copy.baseValues) delete copy.baseValues.imageData;
        copy.clientTs = new Date().toISOString();
        return copy;
    });
    var opsFingerprint = 'ops:' + PostgldSync.hashText(JSON.stringify(wireOps.map(function(o) {
        var c = Object.assign({}, o); delete c.opId; delete c.clientTs;
        if (c.patch && c.patch.imageData) c.patch = Object.assign({}, c.patch, { imageData: PostgldSync.imageMarker(c.patch.imageData) });
        return c;
    })));
    var batchId = _pendingOperationId(opsFingerprint);
    var actor = _actorIdentity();
    var payloadObj = {
        pwd: localStorage.getItem('sys_api_pwd') || '', schemaVersion: 3,
        action: 'applyOps', batchId: batchId,
        actorId: actor.actorId, actorName: actor.actorName,
        baseRevision: _tabBaseRevision, ops: wireOps, auditEvents: auditEvents
    };
    if (options && options.allowMassDelete) payloadObj.allowMassDelete = true;
    var result = await _postAppsScriptJson(url, payloadObj, '儲存');
    if (result.success === false) {
        var msg = String(result.message || result.error || '');
        var clearMsg = (typeof PostgldSync !== 'undefined')
            ? PostgldSync.saveFailureMessage(result) : '';
        if (clearMsg) {
            // Old GAS without applyOps, or v2 retired: stop clearly.
            // Never silently whole-workbook overwrite (Step 3).
            _clearPendingOperation();
            addLog('Delta save rejected: ' + (result.code || msg), 'info');
            throw new Error(clearMsg);
        }
        if (result.code === 'MASS_DELETE_BLOCKED') {
            _clearPendingOperation();
            setSyncStatus('draft', undefined, msg);
            if (window.confirm('儲存被攔截：' + (result.sheet || '工作表') + ' 將由 ' +
                    result.existingRows + ' 行跌至 ' + result.incomingRows +
                    ' 行。\n\n確定這次大量刪除是有意的，並繼續儲存嗎？')) {
                return _tryDeltaSave(url, manualSave, { allowMassDelete: true });
            }
            setGdriveStatus('已取消儲存；雲端及本機資料均未被更改。', 'text-amber-600');
            return true;
        }
        throw new Error(msg || '未知錯誤');
    }
    _clearPendingOperation();
    _markAuditAccepted(result.acceptedEventIds || []);
    _lastSavePath = 'delta';
    var appliedByOpId = {};
    (result.applied || []).forEach(function(a) { appliedByOpId[a.opId] = a; });
    var conflictByOpId = {};
    (result.conflicts || []).forEach(function(c) { conflictByOpId[c.opId] = c; });
    // Fold applied ops into base; conflicting entities stay at base values.
    // Untouched entities keep their old version tokens (localSnap may
    // carry 0 for them — erasing tokens made every next edit conflict).
    var newBase = PostgldSync.preserveSnapshotVersions(localSnap, _baseSnapshot);
    built.ops.forEach(function(op) {
        if (conflictByOpId[op.opId]) {
            newBase = PostgldSync.snapshotWithEntityFrom(newBase, _baseSnapshot, op);
        } else if (appliedByOpId[op.opId]) {
            _setEntityVersionInSnapshot(newBase, op, appliedByOpId[op.opId].newVersion, appliedByOpId[op.opId]);
        }
    });
    built.ops.forEach(function(op) {
        if (appliedByOpId[op.opId] && op.entityType === 'person' &&
            op.patch && op.patch.imageData !== undefined) {
            _clearPhotoDirty(op.label);
            var appliedHash = op.patch.imageData
                ? PostgldSync.imageMarker(op.patch.imageData) : '';
            if (appliedHash) _recordPhotoHash(op.label, appliedHash, op.patch.imageData);
            var appliedEntry = appliedByOpId[op.opId] || {};
            _updatePersonMeta(op.label, {
                personId: appliedEntry.entityId || undefined,
                imageHash: appliedEntry.imageHash !== undefined
                    ? appliedEntry.imageHash : appliedHash,
                imageVersion: appliedEntry.imageVersion,
                imageFileId: appliedEntry.imageFileId !== undefined
                    ? appliedEntry.imageFileId : (appliedHash ? undefined : ''),
                imageThumbFileId: appliedEntry.imageThumbFileId
            });
            Object.keys(newBase.colleaguesMeta || {}).forEach(function(nm) {
                if (String(newBase.colleaguesMeta[nm].personId) === op.entityId) {
                    newBase.colleaguesMeta[nm].imageHash = appliedHash;
                    if (!appliedHash) newBase.colleaguesMeta[nm].imageFileId = '';
                    if (appliedHash) {
                        newBase.images[nm] = PostgldSync.serverPhotoMarker(appliedHash);
                    }
                }
            });
        }
    });
    if (partialIdlessNote) {
        newBase = PostgldSync.restoreUnsupportedIntoBase(
            newBase, _baseSnapshot, idlessDetails);
        // Held-local id-less edits/deletes must not fold into the new
        // base (that would mark them saved and a later sync could
        // overwrite them): base keeps the server id-less rows as-is.
        newBase.records = newBase.records.filter(function(r) { return r.id; });
        PostgldSync.normaliseSnapshot(_baseSnapshot).records.forEach(function(r) {
            if (!r.id) newBase.records.push(r);
        });
        (built.idAssignments || []).forEach(function(a) {
            var createdRec = Object.assign({}, a.record, { id: a.entityId });
            var appliedCreate = built.ops.filter(function(op) {
                return op.entityId === a.entityId && appliedByOpId[op.opId];
            })[0];
            if (appliedCreate) {
                createdRec.version = appliedByOpId[appliedCreate.opId].newVersion || createdRec.version;
            }
            newBase.records.push(createdRec);
        });
    }
    _pendingOpConflicts = built.ops
        .filter(function(op) { return conflictByOpId[op.opId]; })
        .map(function(op) { return { op: op, conflict: conflictByOpId[op.opId] }; })
        .filter(function(entry) {
            var identical = _isIdenticalOpConflict(entry);
            if (identical) {
                // Local already equals cloud: adopt the server version
                // into base so the same op is not rebuilt (and
                // re-conflicted) on the next save against an older GAS
                // without the no-op rule.
                _setEntityVersionInSnapshot(newBase, entry.op,
                    entry.conflict.serverVersion);
            }
            return !identical;
        });
    _rememberSyncBaseline(result.revision, newBase, newBase, result.snapshotHash);
    _refreshRemoteMetaFromSnapshot(newBase);
    _broadcastSaved(_tabBaseRevision);
    _renderOpConflicts();
    var appliedCount = (result.applied || []).length;
    if (_pendingOpConflicts.length) {
        setSyncStatus('stale', undefined, _pendingOpConflicts.length + ' 項衝突待處理');
        setGdriveStatus('△ delta 儲存：' + appliedCount + ' 項已上載，' +
            _pendingOpConflicts.length + ' 項衝突請逐項選擇（雲端版本 #' + result.revision + '）。', 'text-amber-600');
        showToast('部分改動與雲端衝突，請在衝突清單逐項選擇。', 'warning', 8000);
    } else if (partialIdlessNote) {
        setSyncStatus('stale', undefined, '部分改動待 GAS 補 ID');
        setGdriveStatus('△ delta 部分儲存：' + appliedCount + ' 項已上載（雲端版本 #' +
            result.revision + '）；' + partialIdlessNote +
            '。該等改動仍保留在本機，請部署最新 GAS（自動補回 Movement ID）後「立即同步」，再重新儲存。',
            'text-amber-600');
        showToast('部分改動未能上載：' + partialIdlessNote +
            '。改動保留在本機，部署最新 GAS 後同步再儲存。', 'warning', 9000);
    } else {
        setSyncStatus('synced', records.length);
        setGdriveStatus('✓ 已同步至版本 #' + result.revision + '（delta：' + appliedCount +
            ' 項改動' + (result.duplicate ? '，重送已確認未重複寫入' : '') + '）', 'text-emerald-600');
    }
    addLog('Delta save: ' + appliedCount + ' ops applied, ' +
        _pendingOpConflicts.length + ' conflicts, revision #' + result.revision, 'info');
    return true;
}

// Normal save (Step 3): delta applyOps only. No v2 snapshot fallback —
// failures stop with a clear error and write nothing.
async function doSaveToSheets(manualSave, options) {
    options = options || {};
    records = normaliseLocalRecordDates(records);
    const url = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
    if (!url || !url.includes('script.google.com')) {
        showToast('請先在「設定」面板設定 Apps Script 連結。', 'warning');
        return;
    }
    setSyncStatus('loading');
    const btn = document.getElementById('saveToSheetsBtn');
    if (btn) { btn.textContent = '⏳ 儲存中…'; btn.disabled = true; }
    await new Promise(function(resolve) { setTimeout(resolve, 0); });
    try {
        // A photo upload/delete is already writing to Drive/GAS:
        // saving mid-flight would delta-send the same photo against
        // a moving ImageVersion and manufacture a conflict. Wait for
        // it to land (folded into base, dirty cleared) first; on
        // legacy/error the dirty body still rides this save.
        if (_pendingPhotoOps.size) {
            await Promise.allSettled(Array.from(_pendingPhotoOps));
        }
        // Network/unknown delta failure: keep pending batchId for a deduped
        // retry; never fall back to a full overwrite that could mask a
        // half-applied batch.
        await _tryDeltaSave(url, manualSave, options);
        if (btn) { btn.textContent = _pendingOpConflicts.length ? '△ 部分衝突' : '✓ 已儲存'; btn.disabled = false; }
        setTimeout(() => { if (btn) btn.textContent = '☁️ 儲存至 Sheets'; }, 3000);
    } catch(e) {
        // Keep the pending operationId: if the request reached the server but
        // the response was lost, a retry with the same ID is deduped by GAS.
        if (btn) { btn.textContent = '⚠ 失敗，重試'; btn.disabled = false; }
        setSyncStatus('failed', undefined, e.message);
        setGdriveStatus('⚠ 儲存失敗：' + e.message, 'text-red-500');
        showToast('儲存失敗：' + e.message, 'error', 8000);
    } finally {
        if (btn) btn.disabled = false;
    }
}

// Refresh _lastRemoteMeta from a snapshot we know matches the cloud (after
// delta save / restore), so local meta versions/Drive IDs are not stale.
function _refreshRemoteMetaFromSnapshot(snapshot) {
    if (!snapshot || typeof PostgldSync === 'undefined') return;
    var snap = PostgldSync.normaliseSnapshot(snapshot);
    var recordsById = {};
    snap.records.forEach(function(r) { if (r.id) recordsById[r.id] = r; });
    _lastRemoteMeta = {
        recordsById: recordsById,
        colleaguesMeta: snap.colleaguesMeta || {},
        postsMeta: snap.postsMeta || {},
        noticesMeta: snap.noticesMeta || {}
    };
}

// Admin restore sender (Step 3): whole-workbook snapshot overwrite via
// action=restoreSnapshot + confirm:"RESTORE". Callers must already have
// done the destructive confirmations (diff counts + type RESTORE).
// options: { allowMassDelete } — only after its own explicit confirm.
async function _restoreLocalSnapshotToCloud(options) {
    options = options || {};
    if (!isAdmin()) { showToast('還原雲端只限管理員模式。', 'warning', 6000); return false; }
    records = normaliseLocalRecordDates(records);
    const url = _gasScriptUrl();
    if (!url) { showToast('請先在「設定」面板設定 Apps Script 連結。', 'warning'); return false; }
    setSyncStatus('loading');
    const btn = document.getElementById('restoreSnapshotBtn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 還原中…'; }
    try {
        if (typeof syncCanonicalStores === 'function') syncCanonicalStores(records);
        const sheets = _buildCanonicalSyncSheets();
        const actor = _actorIdentity();
        const operationId = _pendingOperationId('restore:' + _syncFingerprint());
        const payloadObj = {
            pwd: localStorage.getItem('sys_api_pwd') || '', schemaVersion: 3,
            action: 'restoreSnapshot', confirm: 'RESTORE',
            // Tab-bound base: never re-read shared localStorage here. The
            // Settings entry point refreshes this from the cloud first.
            baseRevision: _tabBaseRevision,
            operationId: operationId,
            actorId: actor.actorId, actorName: actor.actorName,
            sheets: sheets, auditEvents: _unsyncedAuditEvents(),
            supersessionLinks: (typeof _supersessionLinks === 'object') ? _supersessionLinks : {},
            movementSupersessionLinks: (typeof _movementSupersessionLinks === 'object') ? _movementSupersessionLinks : {},
            postRetitleLinks: _postRetitleLinks || {}
        };
        if (options.allowMassDelete) payloadObj.allowMassDelete = true;
        const result = await _postAppsScriptJson(url, payloadObj, '還原');
        if (result.success === false) {
            var clearMsg = (typeof PostgldSync !== 'undefined')
                ? PostgldSync.saveFailureMessage(result) : '';
            if (clearMsg) { _clearPendingOperation(); throw new Error(clearMsg); }
            if (result.code === 'REVISION_CONFLICT') {
                // Cloud moved since the diff was shown: stop, reload for a
                // fresh comparison. Never auto-retry as an overwrite.
                _clearPendingOperation();
                var conflictRevision = result.currentRevision !== undefined && result.currentRevision !== null
                    ? Number(result.currentRevision) : _tabBaseRevision;
                setSyncStatus('stale', undefined, result.message || result.error);
                setGdriveStatus('雲端已有較新版本 #' + conflictRevision + '；還原未執行，正在載入供你比較。', 'text-amber-600');
                await autoSyncFromGdrive(url);
                if (!_pendingSyncConflict && _hasLocalSyncChanges()) {
                    _showSyncConflict(null, conflictRevision,
                        '雲端版本已前進至 #' + conflictRevision + '（本分頁基於 #' + _tabBaseRevision + '）。本機資料完整保留。請先「立即同步」取得雲端資料比較，再選擇採用雲端或以本機版本還原。');
                }
                return false;
            }
            if (result.code === 'MASS_DELETE_BLOCKED') {
                _clearPendingOperation();
                setSyncStatus('draft', undefined, result.message || result.error);
                if (window.confirm('還原被攔截：' + (result.sheet || '工作表') + ' 將由 ' +
                        result.existingRows + ' 行跌至 ' + result.incomingRows + ' 行。\n\n' +
                        '這可能是誤刪或本機資料不完整。確定這次大量刪除是有意的，並繼續還原嗎？')) {
                    return _restoreLocalSnapshotToCloud({ allowMassDelete: true });
                }
                setGdriveStatus('已取消還原；雲端及本機資料均未被更改。', 'text-amber-600');
                showToast('已取消大量刪除還原；本機資料保留。', 'warning', 6000);
                return false;
            }
            throw new Error(result.message || result.error || '未知錯誤');
        }
        _markAuditAccepted(result.acceptedEventIds || []);
        _clearPendingOperation();
        _clearSyncConflict();
        _pendingOpConflicts = [];
        _renderOpConflicts();
        _photoDirtyNames = {};
        _lastSavePath = 'restoreSnapshot';
        var localSnap = _localSyncSnapshot();
        _rememberSyncBaseline(result.revision, localSnap, localSnap);
        _refreshRemoteMetaFromSnapshot(localSnap);
        _broadcastSaved(_tabBaseRevision);
        addLog('Admin restore: ' + records.length + ' records, revision #' + result.revision, 'info');
        setSyncStatus('synced', records.length);
        setGdriveStatus('✓ 已還原雲端至版本 #' + result.revision + '（管理員 restoreSnapshot）' +
            (result.duplicate ? '（重送已確認，未重複寫入）' : ''), 'text-emerald-600');
        showToast('管理員還原完成：雲端版本 #' + result.revision + '。其他裝置將於下次同步取得還原後資料。', 'success', 8000);
        return true;
    } catch(e) {
        setSyncStatus('failed', undefined, e.message);
        setGdriveStatus('⚠ 還原失敗：' + e.message, 'text-red-500');
        showToast('還原失敗：' + e.message, 'error', 8000);
        return false;
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = '以本機快照還原雲端（管理員）'; }
    }
}

// Settings entry point (admin only): fetch the cloud, show diff counts vs
// local, require type-RESTORE (plus a separate mass-delete confirm when a
// sheet would trip the guard), then restore. Disaster recovery / seeding
// only — normal save is delta.
async function restoreSnapshotFromLocal() {
    if (!isAdmin()) { showToast('還原雲端只限管理員模式。', 'warning', 6000); return; }
    var url = _gasScriptUrl();
    if (!url) { showToast('請先設定 Apps Script 連結。', 'warning'); return; }
    if (typeof PostgldSync === 'undefined') { showToast('同步模組未載入。', 'error'); return; }
    var status = document.getElementById('restoreSnapshotStatus');
    function setStatus(text) {
        if (status) { status.textContent = text; status.classList.remove('hidden'); }
    }
    setStatus('⟳ 正在讀取雲端資料以計算差異…');
    try {
        var fetchUrl = new URL(url);
        fetchUrl.searchParams.set('mode', 'snapshot');
        var json = await fetchAppsScript(fetchUrl.toString(), { allowErrorJson: true });
        if (!json || json.success === false || !Array.isArray(json.Movements)) {
            throw new Error((json && (json.message || json.error)) ||
                '無法讀取雲端快照（Apps Script 版本太舊？請先部署 Step 3 GAS）。');
        }
        var data = readRemoteData(json, url);
        var plan = PostgldSync.planRestore(
            _localSyncSnapshot(), _remoteSyncSnapshot(data), _baseSnapshot);
        var countsText = plan.drops.map(function(d) {
            return d.sheet + '：本機 ' + d.local + ' / 雲端 ' + d.cloud +
                (d.blocked ? '（大量刪除）' : '');
        }).join('\n');
        if (!window.confirm('管理員還原：以本機完整快照覆蓋雲端版本 #' + data.revision + '？\n\n' +
                _diffSummaryText(plan.diff) + '\n\n' + countsText + '\n\n' +
                '不會逐筆合併；雲端獨有紀錄可能被移除，無法還原。' +
                'Drive 相片按人物保留：空白相片欄不會刪除 Drive 相片，' +
                '與已遷移相片相同的舊 chunks 不會被復活。')) {
            setStatus('已取消還原；雲端及本機資料均未被更改。');
            return;
        }
        var typed = window.prompt('最後確認：請輸入 RESTORE 以執行管理員還原。');
        if (!PostgldSync.restoreConfirmationOk(typed)) {
            setStatus('已取消還原（未輸入 RESTORE）；雲端及本機資料均未被更改。');
            showToast('已取消還原（未輸入 RESTORE）。', 'warning', 6000);
            return;
        }
        var allowMassDelete = false;
        if (plan.requiresMassDelete) {
            var blockedText = plan.drops.filter(function(d) { return d.blocked; })
                .map(function(d) { return d.sheet + ' ' + d.cloud + ' → ' + d.local + ' 行'; })
                .join('；');
            if (!window.confirm('大量刪除警告：' + blockedText + '。\n\n確定這是刻意的還原，並容許大量刪除嗎？')) {
                setStatus('已取消還原（未確認大量刪除）；雲端及本機資料均未被更改。');
                return;
            }
            allowMassDelete = true;
        }
        _setTabBaseRevision(data.revision);
        setStatus('⟳ 正在還原雲端…');
        var ok = await _restoreLocalSnapshotToCloud({ allowMassDelete: allowMassDelete });
        setStatus(ok ? '✓ 還原完成，雲端版本 #' + _tabBaseRevision + '。'
                     : '⚠ 還原未完成，請看上方狀態訊息。');
    } catch(e) {
        setStatus('⚠ 還原中止：' + e.message);
        showToast('還原中止：' + e.message, 'error', 8000);
    }
}

function setGdriveStatus(msg, colorClass) {
    const el = document.getElementById('gdriveSyncStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = `mt-2 text-xs ${colorClass}`;
    el.classList.remove('hidden');
}

async function fetchFromGdrive() {
    const link = document.getElementById('gdriveLink').value.trim();
    if (!link) { showToast('請先輸入並儲存 Google Drive 分享連結。', 'warning'); return; }
    localStorage.setItem('sys_gdrive_link', link);
    // Manual 「立即同步」 always verifies against a full canonical
    // download — never the revision early-return.
    await autoSyncFromGdrive(link, { forceFull: true });
}

function _remoteColumn(headers, names) {
    for (var i = 0; i < names.length; i++) {
        var exact = headers.indexOf(names[i]);
        if (exact >= 0) return exact;
    }
    return -1;
}

function _remoteValue(row, index) { return index >= 0 && row[index] != null ? row[index] : ''; }
function _remoteTrue(value) { return value === true || String(value).toUpperCase() === 'TRUE' || String(value) === '1'; }
function _remoteDate(value) {
    if (value instanceof Date) return formatEffectiveDate(value);
    var text = String(value || '').trim();
    // A Sheet Date cell from older GAS arrives as a UTC instant
    // (2026-03-31T16:00:00Z for 1 Apr HKT): taking the YYYY-MM-DD prefix
    // shows one day early. Convert instants to the Hong Kong date;
    // date-only values pass through unchanged.
    var instant = text.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    if (instant) {
        var parsed = new Date(text);
        if (!isNaN(parsed)) {
            try {
                var hk = new Intl.DateTimeFormat('en-CA', {
                    timeZone: 'Asia/Hong_Kong',
                    year: 'numeric', month: '2-digit', day: '2-digit'
                }).format(parsed);
                return formatEffectiveDate(hk);
            } catch (e) { /* fall through to prefix */ }
        }
    }
    var iso = text.match(/^(\d{4}-\d{2}-\d{2})/);
    if (iso) return formatEffectiveDate(iso[1]);
    // Canonical dd.MM.yyyy text (padded or not) normalises to padded;
    // never parse it with new Date() (invalid / US-order in browsers).
    var dmy = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    return dmy ? formatEffectiveDate(text) : text;
}

function readRemoteData(json) {
    var result = { records: [], colleagueData: {}, postData: {}, nicknames: {}, notes: {}, images: {}, roleNotes: {}, overrides: {}, supersessionLinks: {}, movementSupersessionLinks: {}, colleaguesMeta: {}, postsMeta: {}, noticesMeta: {}, revision: Number(json && (json.revision !== undefined ? json.revision : json._revision) || 0), snapshotHash: String((json && json.snapshotHash) || '') };
    if (!json || typeof json !== 'object') return result;
    var noticeMetaById = {};
    var noticesSheet = Array.isArray(json.Notices) ? json.Notices : null;
    if (noticesSheet && noticesSheet.length > 1) {
        var nh = noticesSheet[0].map(String);
        var ni = { id:_remoteColumn(nh,['Notice ID']), pn:_remoteColumn(nh,['PN No.']), status:_remoteColumn(nh,['Status']),
            review:_remoteColumn(nh,['Review Status']), source:_remoteColumn(nh,['Source File']), supersededBy:_remoteColumn(nh,['Superseded By']), version:_remoteColumn(nh,['Version']) };
        for (var nr=1; nr<noticesSheet.length; nr++) {
            var nrow=noticesSheet[nr]; if(!Array.isArray(nrow)) continue;
            var npn=String(_remoteValue(nrow,ni.pn)||'').trim(); if(!npn) continue;
            var nstatus=String(_remoteValue(nrow,ni.status)||'').trim();
            if (nstatus === 'active') nstatus = 'valid';
            var nmeta={ noticeId:String(_remoteValue(nrow,ni.id)||''), status:nstatus,
                supersededBy:String(_remoteValue(nrow,ni.supersededBy)||''),
                reviewStatus:String(_remoteValue(nrow,ni.review)||''), sourceFile:String(_remoteValue(nrow,ni.source)||''), version:parseInt(_remoteValue(nrow,ni.version),10)||0 };
            result.noticesMeta[npn]=nmeta;
            if (nmeta.noticeId) noticeMetaById[nmeta.noticeId]=nmeta;
        }
    }
    var movementSheet = Array.isArray(json.Movements) ? json.Movements : null;
    if (movementSheet && movementSheet.length) {
        var mh = movementSheet[0].map(String);
        var mi = {
            name:_remoteColumn(mh,['Name','姓名 (Name)']), fromPost:_remoteColumn(mh,['From Post','原職 (From Post)']), fromDept:_remoteColumn(mh,['From Dept','原部門 (From Dept)']),
            toPost:_remoteColumn(mh,['To Post','現職 (To Post)']), toDept:_remoteColumn(mh,['To Dept','現部門 (To Dept)']), date:_remoteColumn(mh,['Effective Date','生效日期']),
            pn:_remoteColumn(mh,['PN No.']), remark:_remoteColumn(mh,['Raw Remark','Remark','備註 (Remark)']), id:_remoteColumn(mh,['Movement ID']),
            superseded:_remoteColumn(mh,['Superseded']), cancelled:_remoteColumn(mh,['Cancelled']),
            remarkType:_remoteColumn(mh,['Remark Type']), personId:_remoteColumn(mh,['Person ID']),
            fromPostId:_remoteColumn(mh,['From Post ID']), fromDeptId:_remoteColumn(mh,['From Dept ID']),
            toPostId:_remoteColumn(mh,['To Post ID']), toDeptId:_remoteColumn(mh,['To Dept ID']),
            noticeId:_remoteColumn(mh,['Notice ID']), sourceType:_remoteColumn(mh,['Source Type']),
            reviewStatus:_remoteColumn(mh,['Review Status']), validationStatus:_remoteColumn(mh,['Validation Status']), version:_remoteColumn(mh,['Version']),
            validationIssues:_remoteColumn(mh,['Validation Issues']), acting:_remoteColumn(mh,['Acting Flag']),
            movementType:_remoteColumn(mh,['MovementType','Movement Type']), departureReason:_remoteColumn(mh,['DepartureReason','Departure Reason'])
        };
        for (var mr=1; mr<movementSheet.length; mr++) {
            var row=movementSheet[mr]; if(!Array.isArray(row)) continue;
            var _nid=String(_remoteValue(row,mi.noticeId)||'');
            var _nmeta=noticeMetaById[_nid]||{};
            var rec={ name:String(_remoteValue(row,mi.name)||''), from_post:String(_remoteValue(row,mi.fromPost)||''), from_dept:String(_remoteValue(row,mi.fromDept)||''), to_post:String(_remoteValue(row,mi.toPost)||''), to_dept:String(_remoteValue(row,mi.toDept)||''), date:_remoteDate(_remoteValue(row,mi.date)), remark:String(_remoteValue(row,mi.remark)||''), posting_notice:String(_remoteValue(row,mi.pn)||''), _movementId:String(_remoteValue(row,mi.id)||''), supersededFlag:_remoteTrue(_remoteValue(row,mi.superseded)), cancelledFlag:_remoteTrue(_remoteValue(row,mi.cancelled)),
                actingFlag:_remoteTrue(_remoteValue(row,mi.acting)), remarkType:String(_remoteValue(row,mi.remarkType)||''),
                reviewStatus:String(_remoteValue(row,mi.reviewStatus)||''), validationStatus:String(_remoteValue(row,mi.validationStatus)||''),
                validationIssues:String(_remoteValue(row,mi.validationIssues)||''), sourceType:String(_remoteValue(row,mi.sourceType)||''),
                noticeStatus:_nmeta.status||'', noticeSupersededBy:_nmeta.supersededBy||'',
                personId:String(_remoteValue(row,mi.personId)||''), fromPostId:String(_remoteValue(row,mi.fromPostId)||''),
                fromDeptId:String(_remoteValue(row,mi.fromDeptId)||''), toPostId:String(_remoteValue(row,mi.toPostId)||''),
                toDeptId:String(_remoteValue(row,mi.toDeptId)||''), noticeId:_nid, version:parseInt(_remoteValue(row,mi.version),10)||0 };
            if (mi.movementType >= 0) rec.movementType = String(_remoteValue(row,mi.movementType)||'');
            if (mi.departureReason >= 0) rec.departureReason = String(_remoteValue(row,mi.departureReason)||'');
            _normaliseDepartureRecord(rec);
            if (rec.name) result.records.push(rec);
        }
    } else {
        var recordsSheet=json.Records;
        if(Array.isArray(recordsSheet)&&recordsSheet.length>1){
            var rh=recordsSheet[0].map(function(x){return String(x||'').trim();});
            var ri={name:_remoteColumn(rh,['姓名 (Name)','Name']),fromPost:_remoteColumn(rh,['原職 (From Post)','From Post']),fromDept:_remoteColumn(rh,['原部門 (From Dept)','From Dept']),toPost:_remoteColumn(rh,['現職 (To Post)','To Post']),toDept:_remoteColumn(rh,['現部門 (To Dept)','To Dept']),date:_remoteColumn(rh,['生效日期','Effective Date']),remark:_remoteColumn(rh,['備註 (Remark)','Remark']),pn:_remoteColumn(rh,['PN No.']),superseded:_remoteColumn(rh,['Superseded']),cancelled:_remoteColumn(rh,['Cancelled'])};
            for(var r=1;r<recordsSheet.length;r++){var rr=recordsSheet[r];if(!Array.isArray(rr))continue;var rec={name:String(_remoteValue(rr,ri.name)||''),from_post:String(_remoteValue(rr,ri.fromPost)||''),from_dept:String(_remoteValue(rr,ri.fromDept)||''),to_post:String(_remoteValue(rr,ri.toPost)||''),to_dept:String(_remoteValue(rr,ri.toDept)||''),date:_remoteDate(_remoteValue(rr,ri.date)),remark:String(_remoteValue(rr,ri.remark)||''),posting_notice:String(_remoteValue(rr,ri.pn)||''),supersededFlag:_remoteTrue(_remoteValue(rr,ri.superseded)),cancelledFlag:_remoteTrue(_remoteValue(rr,ri.cancelled))};if(rec.name)result.records.push(rec);}
        }
    }
    var colleagueSheet=json.Colleagues;
    if(Array.isArray(colleagueSheet)&&colleagueSheet.length>1){
        var ch=colleagueSheet[0].map(String); var ci={name:_remoteColumn(ch,['Name','姓名 (Name)']),nick:_remoteColumn(ch,['Nickname','暱稱 (Nickname)']),notes:_remoteColumn(ch,['Notes','人物備註','Person Remark']),imageFile:_remoteColumn(ch,['Image Filename','人物相片檔名']),personId:_remoteColumn(ch,['Person ID']),rank:_remoteColumn(ch,['Inferred Rank']),contact:_remoteColumn(ch,['Contact URL']),version:_remoteColumn(ch,['Version']),imageVersion:_remoteColumn(ch,['ImageVersion']),imageFileId:_remoteColumn(ch,['ImageFileId']),imageThumbFileId:_remoteColumn(ch,['ImageThumbFileId']),imageHash:_remoteColumn(ch,['ImageHash']),title:_remoteColumn(ch,['Title','稱謂 (Title)','稱謂'])};
        var dataCols=[]; for(var c=0;c<ch.length;c++) if(/Image Data \d+|人物相片資料_\d+/.test(ch[c])) dataCols.push(c);
        for(var cr=1;cr<colleagueSheet.length;cr++){var crow=colleagueSheet[cr];if(!Array.isArray(crow))continue;var name=String(_remoteValue(crow,ci.name)||'').trim();if(!name)continue;var img='';dataCols.forEach(function(idx){img+=String(crow[idx]||'');});result.nicknames[name]=String(_remoteValue(crow,ci.nick)||'');result.notes[name]=String(_remoteValue(crow,ci.notes)||'');result.images[name]=img;result.colleaguesMeta[name]={personId:String(_remoteValue(crow,ci.personId)||''),contactUrl:String(_remoteValue(crow,ci.contact)||''),inferredRank:String(_remoteValue(crow,ci.rank)||''),imageFilename:String(_remoteValue(crow,ci.imageFile)||''),version:parseInt(_remoteValue(crow,ci.version),10)||0,imageVersion:parseInt(_remoteValue(crow,ci.imageVersion),10)||0,imageFileId:String(_remoteValue(crow,ci.imageFileId)||''),imageThumbFileId:String(_remoteValue(crow,ci.imageThumbFileId)||''),imageHash:String(_remoteValue(crow,ci.imageHash)||'')};if(ci.title>=0)result.colleaguesMeta[name].title=String(_remoteValue(crow,ci.title)||'');if(img&&result.colleaguesMeta[name].imageHash)_recordPhotoHash(name,result.colleaguesMeta[name].imageHash,img);}
    }
    var postsSheet=json.Posts;
    if(Array.isArray(postsSheet)&&postsSheet.length>1){var ph=postsSheet[0].map(String);var pi={post:_remoteColumn(ph,['Post Title','職位 (Post)']),dept:_remoteColumn(ph,['Department','部門 (Department)']),status:_remoteColumn(ph,['Status','狀態 (Status)']),remark:_remoteColumn(ph,['Role Note','崗位備註 (Remark)']),postId:_remoteColumn(ph,['Post ID']),rank:_remoteColumn(ph,['Rank Group']),holder:_remoteColumn(ph,['Current Holder']),since:_remoteColumn(ph,['Current Since']),version:_remoteColumn(ph,['Version'])};for(var pr=1;pr<postsSheet.length;pr++){var prow=postsSheet[pr];if(!Array.isArray(prow))continue;var post=String(_remoteValue(prow,pi.post)||'').trim(),dept=String(_remoteValue(prow,pi.dept)||'').trim(),status=String(_remoteValue(prow,pi.status)||'').trim(),remark=String(_remoteValue(prow,pi.remark)||'').trim();if(post||dept){var key=getRoleKey(post,dept);result.postData[key]={post:post,dept:dept,status:status,remark:remark};result.roleNotes[key]=remark;result.postsMeta[key]={postId:String(_remoteValue(prow,pi.postId)||''),rankGroup:String(_remoteValue(prow,pi.rank)||''),status:status,holder:String(_remoteValue(prow,pi.holder)||''),since:_remoteDate(_remoteValue(prow,pi.since)),version:parseInt(_remoteValue(prow,pi.version),10)||0};if(status==='deleted')result.overrides[key]='deleted';}}}
    // Variant-spelling Posts rows merge into one post entry (display
    // spelling, winning row's ID/version, every variant row listed);
    // otherwise the last row read would silently overwrite the others.
    if (typeof PostgldSync !== 'undefined' && PostgldSync.canonicalPostMaps) {
        var mergedPostMaps = PostgldSync.canonicalPostMaps(result,
            PostgldSync.postDisplaySpellings(result.records,
                json.postRetitleLinks || {}));
        result.roleNotes = mergedPostMaps.roleNotes;
        result.overrides = mergedPostMaps.overrides;
        result.postsMeta = mergedPostMaps.postsMeta;
    }
    var links=json.supersessionLinks||json._supersessionLinks; if(links&&typeof links==='object')result.supersessionLinks=links;
    var movementLinks=json.movementSupersessionLinks||json._movementSupersessionLinks; if(movementLinks&&typeof movementLinks==='object')result.movementSupersessionLinks=movementLinks;
    if (json.validationDismissals && typeof json.validationDismissals==='object') {
        result.validationDismissals = json.validationDismissals;
        result.validationDismissalsSupported = true;
    }
    if (json.postRetitleLinks !== undefined) {
        result.postRetitleLinks =
            (json.postRetitleLinks && typeof json.postRetitleLinks === 'object')
                ? json.postRetitleLinks : {};
        result.postRetitleSupported = true;
    }
    return result;
}

function applyRemoteDataToLocal(data) {
    if (!data || !Array.isArray(data.records)) return 0;
    var _metaById = {};
    data.records.forEach(function(r) { if (r && r._movementId) _metaById[r._movementId] = r; });
    _lastRemoteMeta = {
        recordsById: _metaById,
        colleaguesMeta: data.colleaguesMeta || {},
        postsMeta: data.postsMeta || {},
        noticesMeta: data.noticesMeta || {}
    };
    records = normaliseLocalRecordDates(data.records);
    personNicknames = _canonicalisePersonMap(data.nicknames || {});
    personNotes = _canonicalisePersonMap(data.notes || {});
    // Server Title column wins on adopt/sync; keep local explicit titles
    // for people the server has no title for yet (pre-GAS-deploy edits).
    var _remoteTitles = {};
    Object.keys(data.colleaguesMeta || {}).forEach(function(nm) {
        var m = data.colleaguesMeta[nm] || {};
        if (Object.prototype.hasOwnProperty.call(m, 'title') && m.title) {
            _remoteTitles[_bareName(nm)] = _normaliseTitle(m.title);
        }
    });
    Object.keys(personTitles || {}).forEach(function(nm) {
        if (!_remoteTitles[_bareName(nm)] && personTitles[nm]) {
            _remoteTitles[_bareName(nm)] = personTitles[nm];
        }
    });
    personTitles = _remoteTitles;
    // Empty chunks after Drive migration must not wipe local bodies.
    personImages = _mergeRemoteImages(data.images || {}, data.colleaguesMeta || {});
    roleNotes = data.roleNotes || {};
    postOverrides = data.overrides || {};
    if (typeof _supersessionLinks !== 'undefined') _supersessionLinks = data.supersessionLinks || {};
    if (typeof _movementSupersessionLinks !== 'undefined') _movementSupersessionLinks = data.movementSupersessionLinks || {};
    if (data.validationDismissalsSupported) {
        _dismissalsSupported = true;
        _validationDismissals = _mergeRemoteDismissals(data.validationDismissals || {});
        _persistDismissals();
    }
    if (data.postRetitleSupported || data.postRetitleLinks !== undefined) {
        _applyRemotePostRetitleLinks(data.postRetitleLinks || {});
    }
    if (typeof syncCanonicalStores === 'function') syncCanonicalStores(records);
    if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
    localStorage.setItem('sys_posting_records_pro', JSON.stringify(records));
    localStorage.setItem('sys_person_nicknames_pro', JSON.stringify(personNicknames));
    localStorage.setItem('sys_person_notes_pro', JSON.stringify(personNotes));
    try { localStorage.setItem('sys_person_titles_pro', JSON.stringify(personTitles)); } catch (e) {}
    localStorage.setItem('sys_person_images_pro', JSON.stringify(personImages));
    localStorage.setItem('sys_role_notes_pro', JSON.stringify(roleNotes));
    localStorage.setItem('sys_post_overrides', JSON.stringify(postOverrides));
    localStorage.setItem('sys_supersession_links_pro', JSON.stringify(_supersessionLinks || {}));
    localStorage.setItem('sys_movement_supersession_links_pro', JSON.stringify(_movementSupersessionLinks || {}));
    _markAllDirty();
    _invalidateAllCaches();
    return records.length;
}

function _finalizeReadSync(remoteCount) {
    _remoteSyncInProgress = false;
    if (!_startupSyncComplete) _startupSyncComplete = true;
    setSyncStatus('synced', remoteCount);
    setGdriveStatus('✓ 已同步 ' + remoteCount + ' 筆紀錄', 'text-emerald-600');
    addLog('Sync from Google Sheets: ' + remoteCount + ' movements', 'info');
    if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
    if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
    if (_currentTab === 'history' && historyTarget && historyTarget.value) renderHistoryView();
    _scheduleIdle(function() {
        if (typeof revalidateAll === 'function') revalidateAll();
    });
}


// ---- sync diagnostics (3l): make sync outcome observable in Settings ----
var _syncDiag = { mode: '-', result: '-', revision: '-', hash: '-', at: '-' };
function _recordSyncDiag(mode, result, revision, hash) {
    _syncDiag = { mode: mode || '-', result: result || '-',
        revision: (revision === undefined || revision === null || revision === '') ? '-' : String(revision),
        hash: hash ? String(hash).slice(0, 10) : '-',
        at: new Date().toLocaleTimeString('en-GB') };
    try { localStorage.setItem('sys_sync_diag', JSON.stringify(_syncDiag)); } catch (e) {}
    _renderSyncDiag();
}
function _renderSyncDiag() {
    var el = document.getElementById('syncDiagStatus');
    if (!el) return;
    var recovery = '-';
    try { recovery = localStorage.getItem('sys_recovery_sync_3k') ? 'done' : 'pending'; } catch (e) {}
    var storedHash = '';
    try { storedHash = localStorage.getItem('sys_base_snapshot_hash') || ''; } catch (e) {}
    el.textContent = '版本 ' + (window.__postgldAssetVersion || '?') +
        '｜上次同步 ' + _syncDiag.at + ' ' + _syncDiag.mode + '/' + _syncDiag.result +
        '｜雲端 revision #' + _syncDiag.revision + ' hash ' + _syncDiag.hash +
        '｜基線 hash ' + (storedHash ? storedHash.slice(0, 10) : 'none') +
        '｜recovery ' + recovery + '｜本機 ' + (records || []).length + ' 筆';
}
// Admin escape hatch: download canonical and adopt it unconditionally,
// discarding local differences (explicit confirm; never automatic).
async function forceDownloadCloud() {
    var link = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
    if (!link || !convertGdriveLink(link)) { showToast('請先設定 Apps Script 連結。', 'warning'); return; }
    if (!window.confirm('強制下載雲端版本並取代本機資料？\n\n本機未上載的改動將被丟棄，無法還原。雲端資料不受影響。')) return;
    var parsed = convertGdriveLink(link);
    setGdriveStatus('⟳ 強制下載雲端資料…', 'text-blue-500');
    try {
        var url = new URL(parsed.url);
        url.searchParams.set('mode', 'canonical');
        var json = await fetchAppsScript(url.toString());
        var data = readRemoteData(json, link);
        applyRemoteDataToLocal(data);
        _clearSyncConflict();
        _clearPendingOperation();
        try { localStorage.setItem('sys_recovery_sync_3k', '1'); } catch (e) {}
        _rememberSyncBaseline(data.revision, _remoteSyncSnapshot(data), null, data.snapshotHash);
        _recordSyncDiag('force-download', 'adopted', data.revision, data.snapshotHash);
        _finalizeReadSync(data.records.length);
        showToast('已強制採用雲端版本 #' + data.revision + '（' + data.records.length + ' 筆）。', 'success', 6000);
    } catch (err) {
        _recordSyncDiag('force-download', 'failed: ' + err.message, '-', '');
        setGdriveStatus('⚠ 強制下載失敗：' + err.message, 'text-red-500');
    }
}

// ---- Records date reconciliation (3m, admin) ------------------------------
// Legacy Records tab holds pre-ratchet dates; Movements drifted earlier.
// Dry-run first (compareRecords), apply only after seeing the summary.
var _recordsCompareResult = null;
var _recordsReconcileRunning = false;

function _recordsDeltaText(dist) {
    var keys = Object.keys(dist || {}).sort(function(a, b) {
        return parseInt(a, 10) - parseInt(b, 10);
    });
    if (!keys.length) return '（無差異）';
    return keys.map(function(k) { return k + ' 日 × ' + dist[k]; }).join('、');
}
function _renderRecordsCompare(r, appliedChanged) {
    var el = document.getElementById('recordsReconcileStatus');
    if (!el) return;
    var lines = [];
    if (appliedChanged !== undefined && appliedChanged !== null) {
        lines.push('✅ 已修正 ' + appliedChanged + ' 筆 Movements 生效日期（revision #' +
            r.revision + '）。');
    }
    lines.push('Records ' + r.recordsRows + ' 筆｜Movements ' + r.movementsRows + ' 筆');
    lines.push('配對成功 ' + r.matched + '：日期相同 ' + r.matchedSameDate +
        '、日期不同 ' + r.matchedDifferingDate);
    lines.push('日期差分佈（Records − Movements，正數 = Movements 較早）：' +
        _recordsDeltaText(r.deltaDistribution));
    lines.push('Records 獨有 ' + r.recordsOnly + '｜Movements 獨有 ' + r.movementsOnly +
        '｜含糊配對 ' + r.ambiguousKeys + ' 組（Records ' + r.ambiguousRecordsRows +
        ' 筆 / Movements ' + r.ambiguousMovementsRows + ' 筆，不會自動修正）');
    lines.push('稱謂不同（只報告，不修正）：' + r.titleDiffs + ' 筆' +
        (r.invalidDateRows ? '｜日期無法解析 ' + r.invalidDateRows + ' 筆' : ''));
    (r.differingSample || []).slice(0, 10).forEach(function(d) {
        lines.push('• ' + d.name + ' PN ' + d.pn + '：Movements ' + d.movementsDate +
            ' → Records ' + d.recordsDate + '（' +
            (d.deltaDays > 0 ? '+' : '') + d.deltaDays + ' 日）');
    });
    if ((r.differingSample || []).length > 10 || r.matchedDifferingDate > 10) {
        lines.push('…（只顯示首 10 筆差異樣本）');
    }
    (r.ambiguousSample || []).slice(0, 5).forEach(function(a) {
        lines.push('⚠ 含糊：' + a.name + ' PN ' + a.pn + ' Records 行 ' +
            (a.recordsRows || []).join(',') + ' / Movements 行 ' +
            (a.movementsRows || []).join(',') + '，需人手檢查');
    });
    el.textContent = lines.join('\n');
    el.classList.remove('hidden');
}
async function compareRecordsDates() {
    if (!isAdmin() || _recordsReconcileRunning) return;
    var url = _gasScriptUrl();
    if (!url) { showToast('請先設定 Apps Script 連結。', 'warning'); return; }
    var btn = document.getElementById('compareRecordsBtn');
    var applyBtn = document.getElementById('applyRecordsDatesBtn');
    _recordsReconcileRunning = true;
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 比對中…'; }
    if (applyBtn) applyBtn.disabled = true;
    _recordsCompareResult = null;
    try {
        var actor = _actorIdentity();
        var result = await _postAppsScriptJson(url, {
            pwd: localStorage.getItem('sys_api_pwd') || '', schemaVersion: 3,
            action: 'compareRecords',
            actorId: actor.actorId, actorName: actor.actorName
        }, '比對 Records 日期');
        if (_isUnknownActionResult(result)) {
            throw new Error('GAS 未支援 compareRecords（舊版本），請先部署新版 Apps Script（ping 3.10-records-reconcile）。');
        }
        if (!result || result.success === false) {
            throw new Error((result && (result.message || result.error)) || '比對失敗');
        }
        _recordsCompareResult = result;
        _renderRecordsCompare(result, null);
        if (applyBtn) applyBtn.disabled = !(result.matchedDifferingDate > 0);
        setGdriveStatus('✓ Records 比對完成：日期不同 ' + result.matchedDifferingDate +
            ' 筆，含糊 ' + result.ambiguousKeys + ' 組。未寫入任何資料。',
            result.matchedDifferingDate ? 'text-amber-600' : 'text-emerald-600');
        addLog('compareRecords dry-run: differing=' + result.matchedDifferingDate +
            ' ambiguous=' + result.ambiguousKeys, 'info');
    } catch (e) {
        var el = document.getElementById('recordsReconcileStatus');
        if (el) { el.textContent = '⚠ 比對失敗：' + e.message; el.classList.remove('hidden'); }
        setGdriveStatus('⚠ Records 比對失敗：' + e.message, 'text-red-500');
    } finally {
        _recordsReconcileRunning = false;
        if (btn) { btn.disabled = false; btn.textContent = '比對 Records 日期（dry-run）'; }
    }
}
async function applyRecordsDates() {
    if (!isAdmin() || _recordsReconcileRunning) return;
    if (!_recordsCompareResult || !(_recordsCompareResult.matchedDifferingDate > 0)) {
        showToast('請先「比對 Records 日期」查看 dry-run 結果。', 'warning');
        return;
    }
    var url = _gasScriptUrl();
    if (!url) { showToast('請先設定 Apps Script 連結。', 'warning'); return; }
    var count = _recordsCompareResult.matchedDifferingDate;
    if (!window.confirm('以 Records 日期修正 Movements 生效日期？\n\n' +
        '將修正 ' + count + ' 筆（日期差分佈：' +
        _recordsDeltaText(_recordsCompareResult.deltaDistribution) + '）。\n' +
        '只改 Movements 生效日期，不改稱謂或其他欄位；Records 不會被修改；' +
        '含糊配對 ' + _recordsCompareResult.ambiguousKeys + ' 組不會自動修正。')) return;
    var btn = document.getElementById('applyRecordsDatesBtn');
    _recordsReconcileRunning = true;
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 修正中…'; }
    try {
        var actor = _actorIdentity();
        var result = await _postAppsScriptJson(url, {
            pwd: localStorage.getItem('sys_api_pwd') || '', schemaVersion: 3,
            action: 'applyRecordsDates', confirm: 'APPLY_RECORDS_DATES',
            actorId: actor.actorId, actorName: actor.actorName,
            batchId: _newOperationId()
        }, '修正 Records 日期');
        if (_isUnknownActionResult(result)) {
            throw new Error('GAS 未支援 applyRecordsDates（舊版本），請先部署新版 Apps Script（ping 3.10-records-reconcile）。');
        }
        if (!result || result.success === false) {
            throw new Error((result && (result.message || result.error)) || '修正失敗');
        }
        _recordsCompareResult = null;
        _renderRecordsCompare(result, result.changed || 0);
        setGdriveStatus('✓ 已修正 ' + (result.changed || 0) +
            ' 筆生效日期，正在強制同步…', 'text-emerald-600');
        addLog('applyRecordsDates: changed=' + (result.changed || 0) +
            ' revision=' + result.revision, 'info');
        showToast('已修正 ' + (result.changed || 0) + ' 筆生效日期。', 'success', 6000);
        await autoSyncFromGdrive(url, { forceFull: true });
    } catch (e) {
        var el = document.getElementById('recordsReconcileStatus');
        if (el) { el.textContent = '⚠ 修正失敗：' + e.message; el.classList.remove('hidden'); }
        setGdriveStatus('⚠ Records 日期修正失敗：' + e.message, 'text-red-500');
        if (btn && _recordsCompareResult) btn.disabled = false;
    } finally {
        _recordsReconcileRunning = false;
        if (btn) btn.textContent = '以 Records 日期修正 Movements';
    }
}

async function autoSyncFromGdrive(rawLink, opts) {
    // One-time recovery verification on upgrade to 3k: even a stored hash
    // that matches proves nothing if it was baselined over stale shifted
    // local data (e.g. via changes feed / save before this fix). Force one
    // full canonical sync; flag is set only after canonical data has been
    // processed (adopt or conflict panel), so a failed fetch retries.
    var _recoverySync = false;
    try { _recoverySync = !localStorage.getItem('sys_recovery_sync_3k'); } catch (e) {}
    var _forceFullSync = !!(opts && opts.forceFull) || _recoverySync;
    var parsed = convertGdriveLink(rawLink);
    if (!parsed) {
        setGdriveStatus('⚠ 連結格式不正確，請貼上 Apps Script Web App URL。', 'text-amber-600');
        return;
    }
    _remoteSyncInProgress = true;
    setGdriveStatus('⟳ 正在讀取雲端資料…', 'text-blue-500');
    setSyncStatus('fetching');

    var timeoutId = setTimeout(function() {
        if (_remoteSyncInProgress) {
            setGdriveStatus('⚠ 同步時間較長，請稍候…（逾時？請檢查網絡連接）', 'text-amber-600');
        }
    }, 120000);

    try {
        // Step 2b load path: revision pre-check, then changes feed when the
        // local copy is clean. Any doubt falls through to canonical sync.
        if (!_forceFullSync && _tabRevisionKnown && _baseSnapshot &&
            Number(_baseSnapshotRevision) === Number(_tabBaseRevision) &&
            typeof PostgldSync !== 'undefined') {
            try {
                var revUrl = new URL(parsed.url);
                revUrl.searchParams.set('mode', 'revision');
                var revJson = await fetchAppsScript(revUrl.toString(), { allowErrorJson: true });
                var _storedHash = '';
                try { _storedHash = localStorage.getItem('sys_base_snapshot_hash') || ''; } catch (e) {}
                // Only a verified hash MATCH may shortcut. Unknown (pre-hash
                // baseline), drift (manual Sheet edit / old-format hash) or
                // unavailable (old GAS) all force the full canonical sync
                // below — a matching revision alone proves nothing.
                var _hashState = PostgldSync.syncHashState(_storedHash,
                    revJson && revJson.snapshotHash);
                var _hashDrift = _hashState !== 'match';
                if (_hashDrift) {
                    addLog('Baseline hash ' + _hashState + '; full sync to verify against Sheet.', 'info');
                }
                if (revJson && revJson.success && !_hashDrift && Number(revJson.revision) === Number(_tabBaseRevision)) {
                    clearTimeout(timeoutId);
                    _remoteSyncInProgress = false;
                    if (!_startupSyncComplete) _startupSyncComplete = true;
                    if (_hasLocalSyncChanges()) {
                        setSyncStatus('draft');
                        setGdriveStatus('雲端版本 #' + _tabBaseRevision + ' 未有改變；本機有未上載改動，保留不覆蓋。', 'text-amber-600');
                    } else {
                        setSyncStatus('synced', records.length);
                        setGdriveStatus('✓ 已同步至版本 #' + _tabBaseRevision + '（revision 檢查：無改變，未下載）', 'text-emerald-600');
                        _recordSyncDiag('revision', 'no-download', _tabBaseRevision, _storedHash);
                    }
                    return;
                }
                if (revJson && revJson.success && !_hashDrift && !_hasLocalSyncChanges() &&
                    !_pendingOpConflicts.length) {
                    var chUrl = new URL(parsed.url);
                    chUrl.searchParams.set('mode', 'changes');
                    chUrl.searchParams.set('since', String(_tabBaseRevision));
                    var chJson = await fetchAppsScript(chUrl.toString(), { allowErrorJson: true });
                    if (chJson && chJson.success && Array.isArray(chJson.ops) && !chJson.hasMore) {
                        var appliedFeed = PostgldSync.applyChangeOps(_baseSnapshot, chJson.ops);
                        (appliedFeed.photoInvalidations || []).forEach(function(inv) {
                            _invalidatePersonPhoto(inv.personId);
                        });
                        if (!appliedFeed.needsFullSync) {
                            clearTimeout(timeoutId);
                            _applySnapshotToLocal(appliedFeed.snapshot);
                            _clearSyncConflict();
                            _rememberSyncBaseline(chJson.revision, appliedFeed.snapshot, appliedFeed.snapshot, chJson.snapshotHash);
                            _finalizeReadSync(records.length);
                            // Refetch photos that are on screen right now;
                            // off-screen placeholders stay viewport-lazy.
                            _rescanPendingPhotos();
                            setGdriveStatus('✓ 已同步至版本 #' + chJson.revision +
                                '（changes feed：' + chJson.ops.length + ' 項）', 'text-emerald-600');
                            return;
                        }
                    }
                }
            } catch (preErr) {
                // Old GAS without revision/changes modes: canonical below.
                addLog('Revision/changes pre-check unavailable, full sync: ' + preErr.message, 'info');
            }
        }
        var fetchUrl = new URL(parsed.url);
        fetchUrl.searchParams.set('mode', 'canonical');
        var json = await fetchAppsScript(fetchUrl.toString());
        clearTimeout(timeoutId);
        await new Promise(function(resolve) { setTimeout(resolve, 0); });
        var data = readRemoteData(json, rawLink);
        // Canonical field presence proves server support even when local
        // pending edits are retained below without applying remote data:
        // the next delta save may then push pending retitle links.
        if (data.postRetitleLinks !== undefined) _setPostRetitleSupported(true);
        var localFp = _syncFingerprint();
        var localDirty = _hasLocalSyncChanges(localFp);
        var sameSnapshot = _syncFingerprint(data) === localFp;
        // Same revision as this tab's base snapshot: the cloud has not
        // moved, so any content difference is unsaved local edits, not a
        // conflict. Keep local data; delta save will upload it.
        var _storedHash2 = '';
        try { _storedHash2 = localStorage.getItem('sys_base_snapshot_hash') || ''; } catch (e) {}
        // Unknown/drift/unavailable hash: local differences may be stale
        // shifted data, not genuine edits — never silently retain them
        // behind a same-revision shortcut; fall through to the conflict
        // panel (counts shown, edits preserved until the user chooses).
        // A manual force sync likewise always surfaces the panel.
        var _manualSheetDrift = (typeof PostgldSync !== 'undefined')
            ? PostgldSync.syncHashState(_storedHash2, data.snapshotHash) !== 'match'
            : true;
        if (localDirty && !sameSnapshot && !_manualSheetDrift && !_forceFullSync && _tabRevisionKnown && _baseSnapshot &&
            Number(data.revision) === Number(_tabBaseRevision) &&
            Number(_baseSnapshotRevision) === Number(_tabBaseRevision)) {
            clearTimeout(timeoutId);
            _remoteSyncInProgress = false;
            if (!_startupSyncComplete) _startupSyncComplete = true;
            setSyncStatus('draft');
            setGdriveStatus('雲端版本 #' + data.revision + ' 未有改變；本機有未上載改動，保留不覆蓋。按「儲存」以 delta 上載。', 'text-amber-600');
            return;
        }
        if (localDirty && !sameSnapshot && _isPhotoMetaOnlyDiff(data)) {
            // Only Drive photo identity/marker format changed (migration):
            // adopt cloud meta, keep matching local bodies, re-baseline.
            localDirty = false;
            sameSnapshot = true;
        }
        if (localDirty && !sameSnapshot) {
            _showSyncConflict(data, data.revision,
                '本機有未上載或不同的資料；雲端版本 #' + data.revision + '（' + data.records.length + ' 筆），本機 ' + records.length + ' 筆（本分頁基於版本 #' + _tabBaseRevision + '）。請選擇採用雲端版本，或以本機版本還原雲端（管理員還原，需輸入 RESTORE；不會逐筆合併）。');
            try { localStorage.setItem('sys_recovery_sync_3k', '1'); } catch (e) {}
            setGdriveStatus('⚠ 發現本機／雲端差異；請在衝突提示中選擇採用雲端或以本機版本還原。', 'text-amber-600');
            _recordSyncDiag(_forceFullSync ? 'canonical(forced)' : 'canonical', 'conflict-panel', data.revision, data.snapshotHash);
            _remoteSyncInProgress = false;
            if (!_startupSyncComplete) _startupSyncComplete = true;
            return;
        }
        applyRemoteDataToLocal(data);
        _clearSyncConflict();
        try { localStorage.setItem('sys_recovery_sync_3k', '1'); } catch (e) {}
        _rememberSyncBaseline(data.revision, _remoteSyncSnapshot(data), null, data.snapshotHash);
        _recordSyncDiag(_forceFullSync ? 'canonical(forced)' : 'canonical', 'adopted', data.revision, data.snapshotHash);
        _finalizeReadSync(data.records.length);
    } catch (err) {
        clearTimeout(timeoutId);
        console.error('GDrive sync error:', err);
        _remoteSyncInProgress = false;
        if (!_startupSyncComplete) _startupSyncComplete = true;
        var hint = '⚠ 同步失敗：' + err.message;
        setGdriveStatus(hint, 'text-red-500');
        addLog('Google Drive 同步失敗：' + err.message, 'error');
        setSyncStatus('failed', undefined, err.message);
        _recordSyncDiag('sync', 'failed: ' + err.message, '-', '');
    }
}

function saveApiKey() {
    const apiKey = document.getElementById('apiKey').value.trim();
    localStorage.setItem('deepseek_api_key_pro', apiKey);
    addLog("API Key 已更新並儲存。", "info");
    showToast("API Key 已儲存", 'success');
}

function toggleDbSearchClearBtn() {
    var input = document.getElementById('dbSearch');
    var btn = document.getElementById('dbSearchClearBtn');
    if (!input || !btn) return;
    if ((input.value || '').trim()) btn.classList.remove('hidden');
    else btn.classList.add('hidden');
}

function _onDbSearchInput() {
    toggleDbSearchClearBtn();
    _markViewDirty('database');
    _debounce('dbSearch', function() { renderDatabaseTable(); }, 150);
}

function _onCurrentSearchInput() {
    var el = document.getElementById('currentSearch');
    var clearBtn = document.getElementById('currentSearchClearBtn');
    if (clearBtn) { (el && el.value) ? clearBtn.classList.remove('hidden') : clearBtn.classList.add('hidden'); }
    _markViewDirty('current');
    _debounce('currentSearch', function() { renderCurrentTable(); }, 150);
}

function clearDbSearch() {
    var input = document.getElementById('dbSearch');
    if (!input) return;
    input.value = '';
    _markViewDirty('database');
    renderDatabaseTable();
    toggleDbSearchClearBtn();
    input.focus();
}

function renderDbCards() { renderDatabaseTable(); }
function renderCurrentCards() { renderCurrentTable(); }

function openManualSection() {
    switchTab('manual');
    clearManualForm();
}

function addLog(msg, type = 'default') {
    const consoleBox = document.getElementById('logConsole');
    const colorClass = type === 'error' ? 'text-red-400' : (type === 'info' ? 'text-blue-400' : 'text-green-400');
    consoleBox.innerHTML += `<div class="${colorClass} mb-1">> [${new Date().toLocaleTimeString()}] ${msg}</div>`;
    consoleBox.scrollTop = consoleBox.scrollHeight;
}

function parseDateKey(dateValue) {
  try { return effectiveDateToKey(dateValue); } catch (e) { return ''; }
}

function cleanDirectoryName(name) {
    return (name || '')
        .replace(/^(Miss|Ms|Mr\.?|Mrs|Dr\.?|Madam)\s+/i, '')
        .replace(/\((Miss|Ms|Mr|Mrs|Dr|Madam)\)/gi, '')
        .replace(/-/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function getCurrentRecordByName(name) {
    return (records || [])
        .filter(r => _samePerson(r.name, name))
        .sort((a, b) => parseDateKey(b.date).localeCompare(parseDateKey(a.date)))[0] || null;
}

function buildDirectoryUrl(name, dept = '') {
    const currentRec = getCurrentRecordByName(name);
    const cleanName = cleanDirectoryName(name);
    const currentDept = (currentRec && (currentRec.to_dept || '').trim()) || (dept || '').trim();
    let url = `https://www.directory.gov.hk/basic_search2.jsp?fullname=${encodeURIComponent(cleanName)}&lang=eng`;
    if (currentDept) url += `&ou=${encodeURIComponent('ou=' + currentDept)}`;
    return url;
}

function getLatestRecordByName(name) {
    return (records || [])
        .filter(r => _samePerson(r.name, name))
        .sort((a, b) => parseDateKey(b.date).localeCompare(parseDateKey(a.date)))[0] || null;
}

function getCurrentHolderByRole(post, dept) {
    var canonical = _canonicalPostIdentity(getRoleKey(post, dept || ''));
    return (records || [])
        .filter(function(r) {
            var k = getRoleKey(r.to_post, r.to_dept);
            return k !== '||' && !_isDeparture(r) &&
                _canonicalPostIdentity(k) === canonical;
        })
        .sort((a, b) => parseDateKey(b.date).localeCompare(parseDateKey(a.date)))[0] || null;
}

function updateContactButton() {
    const btn = document.getElementById('contactBtn');
    if (!btn) return;

    let contactName = '';
    let contactDept = '';

    if (historyTarget.type === 'name') {
        const currentRec = getCurrentRecordByName(historyTarget.value);
        contactName = historyTarget.value || '';
        contactDept = currentRec ? (currentRec.to_dept || '') : '';
    } else if (historyTarget.type === 'role') {
        const holder = getCurrentHolderByRole(historyTarget.value, historyTarget.dept || '');
        if (holder) {
            contactName = holder.name || '';
            const currentRec = getCurrentRecordByName(holder.name || '');
            contactDept = currentRec ? (currentRec.to_dept || holder.to_dept || historyTarget.dept || '') : (holder.to_dept || historyTarget.dept || '');
        }
    }

    if (contactName) {
        btn.dataset.url = buildDirectoryUrl(contactName, contactDept);
        btn.classList.remove('hidden');
    } else {
        btn.dataset.url = '';
        btn.classList.add('hidden');
    }
}

function openSelectedContact() {
    const btn = document.getElementById('contactBtn');
    if (!btn || !btn.dataset.url) return;
    window.open(btn.dataset.url, '_blank', 'noopener,noreferrer');
}

function getRoleKey(post, dept = '') {
    return `${(post || '').trim()}||${(dept || '').trim()}`;
}

function updateSelectionRemarkPanel() {
    const panel = document.getElementById('selectionRemarkPanel');
    const label = document.getElementById('selectionRemarkLabel');
    const input = document.getElementById('selectionRemarkInput');
    if (!panel || !label || !input) return;

    if (!isAdmin()) {
        panel.classList.add('hidden');
        var prPanel0 = document.getElementById('postRetitlePanel');
        if (prPanel0) prPanel0.classList.add('hidden');
        return;
    }

    if (historyTarget.type === 'name') {
        const titleGroup = document.getElementById('selectionTitleGroup');
        const titleInput = document.getElementById('selectionTitleInput');
        if (titleGroup) titleGroup.classList.remove('hidden');
        if (titleInput) titleInput.value = _personTitle(historyTarget.value) || '';
        const nickGroup = document.getElementById('selectionNicknameGroup');
        const nickInput = document.getElementById('selectionNicknameInput');
        if (nickGroup) nickGroup.classList.remove('hidden');
        if (nickInput) nickInput.value = _personMapGet(personNicknames, historyTarget.value) || '';
        label.innerText = '人物備註';
        input.value = _personMapGet(personNotes, historyTarget.value) || '';
        input.placeholder = '可輸入聯絡提示或其他資料...';
        panel.classList.remove('hidden');

        const delBtn = document.getElementById('toggleDeletePostBtn');
        if (delBtn) delBtn.classList.add('hidden');
        var prPanel1 = document.getElementById('postRetitlePanel');
        if (prPanel1) prPanel1.classList.add('hidden');
        return;
    }

    if (historyTarget.type === 'role') {
        const titleGroup = document.getElementById('selectionTitleGroup');
        if (titleGroup) titleGroup.classList.add('hidden');
        const nickGroup = document.getElementById('selectionNicknameGroup');
        if (nickGroup) nickGroup.classList.add('hidden');
        const key = getRoleKey(historyTarget.value, historyTarget.dept || '');
        label.innerText = '崗位備註';
        input.value = _postRoleNote(key);
        input.placeholder = '可輸入這個崗位的工作說明、注意事項或其他資料...';
        panel.classList.remove('hidden');

        const delBtn = document.getElementById('toggleDeletePostBtn');
        if (delBtn) {
            delBtn.classList.remove('hidden');
            if (_isPostObsolete(key)) {
                delBtn.textContent = '取消撤銷標記 (Restore)';
                delBtn.className = 'w-full bg-emerald-50 hover:bg-emerald-100 text-emerald-600 text-xs font-bold py-2 rounded-lg transition-all border border-emerald-200 mt-2';
            } else {
                delBtn.textContent = '將此崗位標記為「已撤銷」 (Mark as Obsolete)';
                delBtn.className = 'w-full bg-red-50 hover:bg-red-100 text-red-600 text-xs font-bold py-2 rounded-lg transition-all border border-red-200 mt-2';
            }
        }
        renderPostRetitlePanel();
        return;
    }

    panel.classList.add('hidden');
    var prPanel2 = document.getElementById('postRetitlePanel');
    if (prPanel2) prPanel2.classList.add('hidden');
}

// ---- post retitle link UI (admin, role history panel) --------------------
// Pick old + new post (searchable datalist of known posts; a brand-new
// title may be typed free-text and inherits the old dept), optional
// effective date. Movements keep their original title strings.
function _knownPostKeys() {
    // One entry per post identity, display spelling. Retitle old and
    // new titles are different identities and both stay listed (the
    // panel links them); spelling variants collapse to one.
    var byIdentity = {};
    var add = function(k) {
        if (!k || k === '||') return;
        var identity = _postIdentityKey(k);
        if (!identity || byIdentity[identity]) return;
        var display = _postDisplayKey(k);
        byIdentity[identity] =
            _postIdentityKey(display) === identity ? display : k;
    };
    (records || []).forEach(function(r) {
        add(getRoleKey(r.from_post, r.from_dept));
        if (!_isDeparture(r)) add(getRoleKey(r.to_post, r.to_dept));
    });
    Object.keys(roleNotes || {}).forEach(add);
    Object.keys(postOverrides || {}).forEach(add);
    if (_lastRemoteMeta && _lastRemoteMeta.postsMeta) {
        Object.keys(_lastRemoteMeta.postsMeta).forEach(add);
    }
    try {
        if (typeof getCurrentOccupancy === 'function') {
            var occupancy = getCurrentOccupancy() || {};
            Object.keys(occupancy).forEach(function(k) {
                var e = occupancy[k] || {};
                add(e.postDisplayKey ||
                    ((e.postTitle || '') + '||' + (e.deptName || '')));
            });
        }
    } catch (e) {}
    Object.keys(_postRetitleLinks || {}).forEach(function(oldKey) {
        add(oldKey);
        add((_postRetitleLinks[oldKey] || {}).retitledToKey);
    });
    if (historyTarget && historyTarget.type === 'role') {
        add(getRoleKey(historyTarget.value, historyTarget.dept || ''));
    }
    return Object.keys(byIdentity).map(function(idk) {
        return byIdentity[idk];
    }).sort(function(a, b) {
        return _postKeyLabel(a).localeCompare(_postKeyLabel(b), 'en');
    });
}
function _parsePostKeyInput(value, fallbackDept) {
    var text = String(value || '').trim();
    if (!text) return '';
    var known = _knownPostKeys();
    if (text.indexOf('||') >= 0) {
        var parts = text.split('||');
        var title = (parts[0] || '').trim();
        var dept = parts.slice(1).join('||').trim();
        if (!title) return '';
        var typed = getRoleKey(title, dept);
        // A typed spelling variant resolves to the known post's
        // display spelling instead of creating a phantom variant.
        for (var i = 0; i < known.length; i++) {
            if (_postIdentityKey(known[i]) === _postIdentityKey(typed)) {
                return known[i];
            }
        }
        return typed;
    }
    for (var j = 0; j < known.length; j++) {
        if (_postKeyLabel(known[j]) === text || known[j] === text) {
            return known[j];
        }
        var knownParts = _splitPostKey(known[j]);
        if (_searchIdentityText(knownParts.title) ===
            _searchIdentityText(text)) {
            return known[j];
        }
    }
    // Free-text new title (not yet in any movement): same dept as old.
    return getRoleKey(text, fallbackDept || '');
}
function renderPostRetitlePanel() {
    var panel = document.getElementById('postRetitlePanel');
    if (!panel) return;
    if (!isAdmin() || !historyTarget || historyTarget.type !== 'role') {
        panel.classList.add('hidden');
        return;
    }
    panel.classList.remove('hidden');
    var currentKey = getRoleKey(historyTarget.value, historyTarget.dept || '');
    var canonical = _canonicalPostIdentity(currentKey);
    var currentEl = document.getElementById('postRetitleCurrent');
    if (currentEl) {
        var note = '目前崗位：' + _postDisplayLabel(currentKey);
        var ownLinkKey = Object.keys(_postRetitleLinks || {}).filter(
            function(k) {
                return _postIdentityKey(k) === _postIdentityKey(currentKey);
            })[0];
        if (ownLinkKey) {
            note += '；已連結至新名稱 ' + _postDisplayLabel(currentKey) +
                '，清單將以新名稱顯示。';
        } else if (_postRetitleAliases(currentKey).length > 1) {
            note += '；舊名稱 ' + _postRetitleDisplayChain(currentKey)
                .slice(0, -1).map(_postKeyLabel).join(' \u2192 ') +
                ' 已連結至此崗位。';
        }
        if (!_postRetitleSupported) {
            note += '（雲端尚未支援改名連結：先存本機，部署新版 Apps Script 後同步上載。）';
        }
        currentEl.textContent = note;
    }
    var datalist = document.getElementById('postRetitlePostOptions');
    if (datalist) {
        datalist.innerHTML = _knownPostKeys().map(function(k) {
            var parts = _splitPostKey(k);
            return '<option value="' + escapeHtml(parts.title + ' || ' + parts.dept) +
                '" label="' + escapeHtml(_postKeyLabel(k)) + '"></option>';
        }).join('');
    }
    var oldInput = document.getElementById('postRetitleOldInput');
    var newInput = document.getElementById('postRetitleNewInput');
    var dateInput = document.getElementById('postRetitleEffectiveDate');
    // Prefill old = current post; never clobber typing for same target.
    if (oldInput && oldInput.dataset.forKey !== currentKey) {
        var cp = _splitPostKey(currentKey);
        oldInput.value = cp.title + ' || ' + cp.dept;
        oldInput.dataset.forKey = currentKey;
        if (newInput) newInput.value = '';
        if (dateInput) dateInput.value = '';
    }
    var listEl = document.getElementById('postRetitleLinksList');
    if (listEl) {
        var oldKeys = Object.keys(_postRetitleLinks || {}).sort();
        if (!oldKeys.length) {
            listEl.innerHTML = '<p class="text-[11px] text-slate-400">尚無改名連結。</p>';
        } else {
            listEl.innerHTML = oldKeys.map(function(oldKey) {
                var link = _postRetitleLinks[oldKey] || {};
                var inChain = _canonicalPostIdentity(oldKey) === canonical;
                return '<div class="flex items-center gap-2 text-[11px] ' +
                    (inChain ? 'text-slate-700 font-bold' : 'text-slate-500') + '">' +
                    '<span class="flex-1 min-w-0">' +
                    escapeHtml(_postKeyLabel(oldKey)) + ' \u2192 ' +
                    escapeHtml(_postKeyLabel(link.retitledToKey)) +
                    (link.effectiveDate
                        ? '（' + escapeHtml(link.effectiveDate) + '）' : '') +
                    '</span>' +
                    '<button type="button" onclick="unlinkPostRetitle(\'' +
                    escapeJsHtml(oldKey) + '\')" ' +
                    'class="shrink-0 bg-white hover:bg-red-50 text-red-600 font-bold px-2 py-1 rounded-md border border-red-200">解除連結</button>' +
                    '</div>';
            }).join('');
        }
    }
}
function _afterPostRetitleChange(message) {
    _persistPostRetitleLinks();
    _markAllDirty();
    _invalidateAllCaches();
    renderPostRetitlePanel();
    _renderVisibleTab();
    showToast(message, 'success', 4000);
    // Trigger save like togglePostDeletion does.
    _scheduleIdle(function() {
        var gdriveUrl = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
        if (gdriveUrl && gdriveUrl.includes('script.google.com')) { saveAllToSheets(); }
    });
}
function linkPostRetitle() {
    if (!isAdmin()) return;
    if (!historyTarget || historyTarget.type !== 'role') return;
    var currentKey = getRoleKey(historyTarget.value, historyTarget.dept || '');
    var oldInput = document.getElementById('postRetitleOldInput');
    var newInput = document.getElementById('postRetitleNewInput');
    var dateInput = document.getElementById('postRetitleEffectiveDate');
    var oldKey = _parsePostKeyInput(oldInput ? oldInput.value : '',
        historyTarget.dept || '') || currentKey;
    var newKey = _parsePostKeyInput(newInput ? newInput.value : '',
        _splitPostKey(oldKey).dept || historyTarget.dept || '');
    var effectiveDate = dateInput ? String(dateInput.value || '').trim() : '';
    if (!newKey) {
        showToast('請選擇或輸入新崗位名稱。', 'warning');
        return;
    }
    if (typeof PostgldSync !== 'undefined' && PostgldSync.validatePostRetitleLink) {
        var check = PostgldSync.validatePostRetitleLink(
            _postRetitleLinks, oldKey, newKey);
        if (!check.ok) {
            showToast(check.error, 'error', 6000);
            return;
        }
        if (check.samePost) {
            // Punctuation/space-only difference: already one post.
            showToast(check.message, 'info', 6000);
            return;
        }
    }
    var existingKey = Object.keys(_postRetitleLinks || {}).filter(
        function(k) {
            return _postIdentityKey(k) === _postIdentityKey(oldKey);
        })[0];
    var existing = existingKey ? _postRetitleLinks[existingKey] : null;
    if (existing &&
        _postIdentityKey(existing.retitledToKey) ===
            _postIdentityKey(newKey) &&
        (existing.effectiveDate || '') === effectiveDate) {
        showToast('此改名連結已存在。', 'info');
        return;
    }
    var next = Object.assign({}, _postRetitleLinks);
    Object.keys(next).forEach(function(k) {
        if (_postIdentityKey(k) === _postIdentityKey(oldKey)) delete next[k];
    });
    next[oldKey] = {
        retitledToKey: newKey,
        effectiveDate: effectiveDate,
        version: existing ? (existing.version || 0) : 0
    };
    _setPostRetitleLinks(next);
    addLog('崗位改名連結：' + _postKeyLabel(oldKey) + ' \u2192 ' +
        _postKeyLabel(newKey) +
        (effectiveDate ? '（' + effectiveDate + '）' : ''), 'info');
    _afterPostRetitleChange('已連結改名：' + _postKeyLabel(oldKey) +
        ' \u2192 ' + _postKeyLabel(newKey) + '（儲存後同步至雲端）');
}
function unlinkPostRetitle(oldKey) {
    if (!isAdmin()) return;
    var storedKey = Object.keys(_postRetitleLinks || {}).filter(
        function(k) {
            return _postIdentityKey(k) === _postIdentityKey(oldKey);
        })[0];
    if (!storedKey) return;
    var next = Object.assign({}, _postRetitleLinks);
    delete next[storedKey];
    _setPostRetitleLinks(next);
    addLog('解除崗位改名連結：' + _postKeyLabel(storedKey), 'info');
    _afterPostRetitleChange('已解除改名連結：' + _postKeyLabel(storedKey));
}

function togglePostDeletion() {
    if (!isAdmin()) return;
    if (historyTarget.type !== 'role') return;
    const key = getRoleKey(historyTarget.value, historyTarget.dept || '');
    if (_isPostObsolete(key)) {
        // Explicit 'active' so a stale variant-spelling 'deleted'
        // row cannot resurrect the mark on the next sync; buildOps
        // converges every variant Posts row to active.
        _postMapSet(postOverrides, key, 'active');
        addLog(`恢復崗位：${historyTarget.value}`, 'info');
    } else {
        _postMapSet(postOverrides, key, 'deleted');
        addLog(`標記崗位已撤銷：${historyTarget.value}`, 'info');
    }
    localStorage.setItem('sys_post_overrides', JSON.stringify(postOverrides));
    _markAllDirty();
    updateSelectionRemarkPanel();
    _renderVisibleTab();

    _scheduleIdle(function() {
        var gdriveUrl = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
        if (gdriveUrl && gdriveUrl.includes('script.google.com')) { saveAllToSheets(); }
    });
}

function saveSelectionRemark() {
    if (!isAdmin()) return;
    const input = document.getElementById('selectionRemarkInput');
    if (!input) return;
    const value = input.value.trim();

    if (historyTarget.type === 'name') {
        const titleInput = document.getElementById('selectionTitleInput');
        if (titleInput) _setPersonTitle(historyTarget.value, titleInput.value, true);
        const nickInput = document.getElementById('selectionNicknameInput');
        const nickValue = nickInput ? nickInput.value.trim() : '';

        _personMapSet(personNicknames, historyTarget.value, nickValue);
        _personMapSet(personNotes, historyTarget.value, value);

        localStorage.setItem('sys_person_nicknames_pro', JSON.stringify(personNicknames));
        localStorage.setItem('sys_person_notes_pro', JSON.stringify(personNotes));
        addLog('已保存人物資料：' + historyTarget.value, 'info');

        _markAllDirty();
        _renderVisibleTab();
        return;
    }

    if (historyTarget.type === 'role') {
        const nickGroup = document.getElementById('selectionNicknameGroup');
        if (nickGroup) nickGroup.classList.add('hidden');
        const key = getRoleKey(historyTarget.value, historyTarget.dept || '');
        _postMapSet(roleNotes, key, value);

        localStorage.setItem('sys_post_overrides', JSON.stringify(postOverrides));
        localStorage.setItem('sys_role_notes_pro', JSON.stringify(roleNotes));
        addLog('已保存崗位備註：' + historyTarget.value + ' (' + (historyTarget.dept || '') + ')', 'info');
    }

    _markAllDirty();
    _scheduleIdle(function() {
        var gdriveUrl = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
        if (gdriveUrl && gdriveUrl.includes('script.google.com')) { saveAllToSheets(); }
    });
}

// Split a combined 'Miss CHAN…' / 'CHAN…, (Miss)' into title + bare name.
function splitPersonName(nameStr) {
    var n = (nameStr || '').trim().replace(/\s+/g, ' ');
    return { title: _extractTitle(n), name: _bareName(n) };
}
function formatPersonName(nameStr) {
    return splitPersonName(nameStr).name;
}

// Show/hide departure fields: Departure hides To Post/Dept (no
// destination) and shows the reason selector; Posting does the reverse.
function _syncDepartureForm(prefix) {
    var typeEl = document.getElementById(prefix + 'MovementType');
    var isDep = typeEl && typeEl.value === 'Departure';
    var reasonWrap = document.getElementById(prefix + 'DepartureReasonWrap');
    var toPostWrap = document.getElementById(prefix + 'ToPostWrap');
    var toDeptWrap = document.getElementById(prefix + 'ToDeptWrap');
    if (reasonWrap) reasonWrap.classList.toggle('hidden', !isDep);
    if (toPostWrap) toPostWrap.classList.toggle('hidden', !!isDep);
    if (toDeptWrap) toDeptWrap.classList.toggle('hidden', !!isDep);
}
function _readDepartureForm(prefix) {
    var type = document.getElementById(prefix + 'MovementType')?.value || 'Posting';
    var reason = document.getElementById(prefix + 'DepartureReason')?.value || '';
    return type === 'Departure'
        ? { movementType: 'Departure', departureReason: reason || 'Resignation' }
        : { movementType: 'Posting', departureReason: '' };
}

function clearManualForm() {
    ['manualTitle','manualName','manualFromPost','manualFromDept','manualToPost','manualToDept','manualDate','manualPN','manualRemark'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    var mt = document.getElementById('manualMovementType');
    if (mt) mt.value = 'Posting';
    _syncDepartureForm('manual');
}

function addManualRecord() {
    if (!isAdmin()) return;
    var manualSplit = splitPersonName(document.getElementById('manualName')?.value || '');
    var rec = {
        title: _normaliseTitle(document.getElementById('manualTitle')?.value || '') || manualSplit.title,
        name: manualSplit.name,
        from_post: (document.getElementById('manualFromPost')?.value || '').trim(),
        from_dept: (document.getElementById('manualFromDept')?.value || '').trim(),
        to_post: (document.getElementById('manualToPost')?.value || '').trim(),
        to_dept: (document.getElementById('manualToDept')?.value || '').trim(),
        date: (document.getElementById('manualDate')?.value || '').trim(),
        posting_notice: (document.getElementById('manualPN')?.value || '').trim(),
        remark: (document.getElementById('manualRemark')?.value || '').trim()
    };
    Object.assign(rec, _readDepartureForm('manual'));
    _normaliseDepartureRecord(rec);

    if (!rec.name || !rec.date ||
        (rec.movementType !== 'Departure' && (!rec.to_post || !rec.to_dept))) {
        showToast(rec.movementType === 'Departure'
            ? '請最少填寫姓名及生效日期（離職紀錄建議填原職）。'
            : '請最少填寫姓名、現職、現部門及生效日期。', 'warning');
        return;
    }

    if (rec.title) _setPersonTitle(rec.name, rec.title);
    var idx = records.findIndex(function(r) {
        return _samePerson(r.name, rec.name) &&
               (r.posting_notice || '').trim() === rec.posting_notice &&
               (r.date || '').trim() === rec.date;
    });

    if (typeof ensureRecordMeta === 'function') {
        if (idx > -1) {
            var oldSnap = JSON.parse(JSON.stringify(records[idx]));
            var changedFields = _diffFields(oldSnap, rec);
            stampRecordMeta(records[idx], 'admin', '');
            records[idx] = Object.assign(records[idx], rec);
            records[idx]._updatedAt = new Date().toISOString();
            records[idx]._updatedBy = 'admin';
            recordAuditEvent('EDIT', records[idx], {
                performedBy: 'admin',
                snapshot: oldSnap,
                fieldsChanged: changedFields,
                before: _pickFields(oldSnap, changedFields),
                after: _pickFields(records[idx], changedFields)
            });
        } else {
            rec = ensureRecordMeta(rec, 'manual');
            records.unshift(rec);
            recordAuditEvent('CREATE', rec, { performedBy: 'admin', snapshot: null });
        }
    } else {
        if (idx > -1) records[idx] = Object.assign(records[idx], rec);
        else records.unshift(rec);
    }

        saveAndSync();
        updateUndoButton();
    clearManualForm();
    updateUndoButton();
    addLog('已人手新增/更新紀錄：' + rec.name, 'info');
    switchTab('database');
}

function _diffFields(oldRec, newRec) {
    var fields = [];
    var keys = ['name', 'from_post', 'from_dept', 'to_post', 'to_dept', 'movementType', 'departureReason', 'date', 'posting_notice', 'remark'];
    for (var i = 0; i < keys.length; i++) {
        if ((oldRec[keys[i]] || '') !== (newRec[keys[i]] || '')) fields.push(keys[i]);
    }
    return fields;
}

function _pickFields(rec, fields) {
    var obj = {};
    for (var i = 0; i < fields.length; i++) {
        obj[fields[i]] = rec[fields[i]] || '';
    }
    return obj;
}

function splitExcelSafeText(text, chunkSize = 30000) {
    const value = text || '';
    if (!value) return [];
    const chunks = [];
    for (let i = 0; i < value.length; i += chunkSize) {
        chunks.push(value.slice(i, i + chunkSize));
    }
    return chunks;
}

function combineExcelSafeText(row, prefix = '人物相片資料_') {
    if (!row || typeof row !== 'object') return '';
    const chunkKeys = Object.keys(row)
        .filter(key => key.startsWith(prefix))
        .sort((a, b) => {
            const na = parseInt(a.replace(prefix, ''), 10) || 0;
            const nb = parseInt(b.replace(prefix, ''), 10) || 0;
            return na - nb;
        });
    if (chunkKeys.length) return chunkKeys.map(key => row[key] || '').join('');
    return row['人物相片資料 (Data URL)'] || row['人物相片資料'] || row['Person Photo Data URL'] || row['Photo Data URL'] || '';
}

function syncPersonImages() {
    localStorage.setItem('sys_person_images_pro', JSON.stringify(personImages));
}

function updatePersonImagePanel() {
    const panel = document.getElementById('personImagePanel');
    const preview = document.getElementById('personImagePreview');
    const uploadLabel = document.getElementById('personImageUploadLabel');
    const removeBtn = document.getElementById('removePersonImageBtn');
    const ceaseBtn = document.getElementById('ceaseActingBtn');
    const input = document.getElementById('personImageInput');
    if (!panel || !preview || !uploadLabel || !removeBtn || !input) return;

    const isPerson = historyTarget.type === 'name' && historyTarget.value;
    const img = isPerson ? _personPhotoSrc(historyTarget.value, 'full') : '';
    const photoMeta = isPerson ? _personMeta(historyTarget.value) : null;
    const hasDrivePhoto = !!(photoMeta && !_photoDeletedLocally(historyTarget.value) &&
        typeof PostgldSync !== 'undefined' &&
        PostgldSync.metaHasDrivePhoto(photoMeta));

    if (isPerson && isAdmin()) {
        uploadLabel.classList.remove('hidden');
        if (ceaseBtn) {
            var isActing = false;
            if (typeof getOccupancySnapshot === 'function') {
                var snapshot = getOccupancySnapshot(getAsOfDateKey());
                for (var key in snapshot) {
                    if (snapshot.hasOwnProperty(key) && snapshot[key].actingHolder && _samePerson(snapshot[key].actingHolder.name, historyTarget.value)) {
                        if (!isActingTagOverridden(snapshot[key])) {
                            isActing = true;
                        }
                        break;
                    }
                }
            }
            if (isActing) ceaseBtn.classList.remove('hidden');
            else ceaseBtn.classList.add('hidden');
        }
    } else {
        uploadLabel.classList.add('hidden');
        if (ceaseBtn) ceaseBtn.classList.add('hidden');
        input.value = '';
    }

    if (img || hasDrivePhoto) {
        preview.src = img || _PHOTO_PLACEHOLDER_SRC;
        if (photoMeta && photoMeta.personId) {
            preview.setAttribute('data-person-id', String(photoMeta.personId));
            preview.setAttribute('data-photo-kind', 'full');
            if (!img) preview.setAttribute('data-photo-pending', '1');
            else preview.removeAttribute('data-photo-pending');
        }
        panel.classList.remove('hidden');
        if (isAdmin()) removeBtn.classList.remove('hidden');
        else removeBtn.classList.add('hidden');
        if (hasDrivePhoto) {
            // Full-size fetch in background; thumb (if shown) swaps to full.
            var detailName = historyTarget.value;
            _ensurePersonPhoto(detailName, 'full').then(function(dataUrl) {
                if (dataUrl && historyTarget.type === 'name' &&
                    historyTarget.value === detailName) {
                    preview.src = dataUrl;
                    preview.removeAttribute('data-photo-pending');
                }
            });
        }
    } else {
        preview.removeAttribute('src');
        preview.removeAttribute('data-person-id');
        panel.classList.add('hidden');
        removeBtn.classList.add('hidden');
    }
}

function handlePersonImageUpload(event) {
    if (!isAdmin()) return;
    const file = event.target.files && event.target.files[0];
    if (!file || historyTarget.type !== 'name' || !historyTarget.value) return;

    const reader = new FileReader();
    reader.onload = function(e) {
        const img = new Image();
        img.onload = function() {
            const MAX = 400;
            const scale = Math.min(1, MAX / Math.max(img.width, img.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            const compressed = canvas.toDataURL('image/jpeg', 0.75);
            const thumb = _makeThumbDataUrl(img, 160);
            const personName = _bareName(historyTarget.value);
            const previousBody = _personMapGet(personImages, personName) || '';
            _personMapSet(personImages, personName, compressed);
            _markPhotoDirty(personName);
            syncPersonImages();
            updatePersonImagePanel();
            addLog(`已保存人物相片：${personName}（${Math.round(compressed.length/1024)}KB）`, 'info');
            var uploadPromise = _uploadPersonPhoto(personName, compressed, thumb);
            _pendingPhotoOps.add(uploadPromise);
            uploadPromise.then(function(outcome) {
                if (outcome === 'conflict') {
                    // Someone else changed the photo: do not overwrite.
                    _personMapSet(personImages, personName, previousBody);
                    _clearPhotoDirty(personName);
                    syncPersonImages();
                    var conflictMsg = '⚠ 相片衝突：' + personName +
                        ' 的相片已被其他人更新（ImageVersion 不符），你的相片未有上載，雲端相片未被覆蓋。正在重新同步…';
                    setGdriveStatus(conflictMsg, 'text-amber-600');
                    showToast(conflictMsg, 'warning', 9000);
                    var gasUrl = _gasScriptUrl();
                    if (gasUrl) {
                        autoSyncFromGdrive(gasUrl).then(function() {
                            _ensurePersonPhoto(personName, 'full');
                            updatePersonImagePanel();
                        });
                    } else {
                        updatePersonImagePanel();
                    }
                } else if (outcome === 'legacy') {
                    // Old GAS / no person identity yet: delta or snapshot
                    // save carries the body in the legacy chunk format.
                    addLog('相片將於儲存時以舊格式上載：' + personName, 'info');
                }
                updatePersonImagePanel();
            }).finally(function() { _pendingPhotoOps.delete(uploadPromise); });
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function removePersonImage() {
    if (!isAdmin()) return;
    if (historyTarget.type !== 'name' || !historyTarget.value) return;
    const personName = _bareName(historyTarget.value);
    const previousBody = _personMapGet(personImages, personName) || '';
    _personMapSet(personImages, personName, '');
    _markPhotoDirty(personName);
    syncPersonImages();
    updatePersonImagePanel();
    const input = document.getElementById('personImageInput');
    if (input) input.value = '';
    addLog(`已移除人物相片：${personName}`, 'info');
    var deletePromise = _deletePersonPhoto(personName);
    _pendingPhotoOps.add(deletePromise);
    deletePromise.then(function(outcome) {
        if (outcome === 'conflict') {
            if (previousBody) _personMapSet(personImages, personName, previousBody);
            _clearPhotoDirty(personName);
            syncPersonImages();
            var conflictMsg = '⚠ 相片衝突：' + personName +
                ' 的相片已被其他人更新，刪除未有執行，雲端相片未被覆蓋。正在重新同步…';
            setGdriveStatus(conflictMsg, 'text-amber-600');
            showToast(conflictMsg, 'warning', 9000);
            var gasUrl = _gasScriptUrl();
            if (gasUrl) {
                autoSyncFromGdrive(gasUrl).then(function() {
                    _ensurePersonPhoto(personName, 'full');
                    updatePersonImagePanel();
                });
            }
        } else if (outcome === 'legacy') {
            addLog('相片刪除將於儲存時以舊格式同步：' + personName, 'info');
        }
        updatePersonImagePanel();
    }).finally(function() { _pendingPhotoOps.delete(deletePromise); });
}

function _persistActingOverrides() {
    try { localStorage.setItem('sys_acting_tag_overrides', JSON.stringify(actingTagOverrides)); } catch(e) {}
}

function _getActingEntryForPerson(personName) {
    if (!personName || typeof getOccupancySnapshot !== 'function') return null;
    var snapshot = getOccupancySnapshot(getAsOfDateKey());
    var keys = Object.keys(snapshot);
    for (var i = 0; i < keys.length; i++) {
        var e = snapshot[keys[i]];
        if (e.actingHolder && _samePerson(e.actingHolder.name, personName)) {
            return { entry: e, postKey: keys[i], actingMovId: e.actingHolder.movementId || '' };
        }
    }
    return null;
}

function isActingTagOverridden(rowOrEntry) {
    if (!rowOrEntry) return false;
    var actingMovId = rowOrEntry.actingMovId || '';
    if (!actingMovId && rowOrEntry.actingHolder) {
        actingMovId = rowOrEntry.actingHolder.movementId || '';
    }
    var postKey = rowOrEntry.postKey || '';
    if (actingMovId && actingTagOverrides[actingMovId]) return true;
    if (postKey && actingTagOverrides[postKey]) return true;
    // Stored under a spelling variant of the post key (or the raw
    // Title||Dept key from before identity keys): match by identity.
    if (postKey) {
        var identity = postKey.indexOf('||') >= 0
            ? _canonicalPostIdentity(postKey) : postKey;
        var keys = Object.keys(actingTagOverrides || {});
        for (var i = 0; i < keys.length; i++) {
            if (keys[i].indexOf('||') >= 0 &&
                _canonicalPostIdentity(keys[i]) === identity &&
                actingTagOverrides[keys[i]]) return true;
        }
    }
    return false;
}

function markCeaseActing() {
    if (!isAdmin()) return;
    if (historyTarget.type !== 'name' || !historyTarget.value) return;
    var personName = historyTarget.value;

    var actingInfo = _getActingEntryForPerson(personName);
    if (!actingInfo) {
        showToast(personName + ' 目前沒有署任狀態。', 'warning');
        var ceaseBtn = document.getElementById('ceaseActingBtn');
        if (ceaseBtn) ceaseBtn.classList.add('hidden');
        return;
    }

    var postTitle = actingInfo.entry.postTitle || '';
    var deptName  = actingInfo.entry.deptName || '';
    var movId = actingInfo.actingMovId;

    if (!confirm('確定要移除 ' + personName + ' 的署任標籤？\n\n崗位：' + postTitle + (deptName ? ' (' + deptName + ')' : '') +
        '\n\n此操作只會隱藏 UI 上的署任標籤，不會新增或修改任何記錄。')) return;

    // Set override by acting movementId, with postKey fallback
    if (movId) actingTagOverrides[movId] = true;
    actingTagOverrides[actingInfo.postKey] = true;
    _persistActingOverrides();

    _invalidateAllCaches();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();

    if (document.getElementById('currentTableBody')) _scheduleRender('cur', renderCurrentTable);
    if (historyTarget && historyTarget.value) renderHistoryView();
    updatePersonImagePanel();

    addLog('已移除 ' + personName + ' 的署任標籤 (movement: ' + (movId || actingInfo.postKey) + ')', 'info');
    showToast('已移除 ' + personName + ' 的署任標籤。', 'success', 4000);
}

// AI import upsert match. Departures match by colleague + reason + PN
// (re-extracting a notice updates the departure instead of duplicating
// it, even if the AI varies the date/from-post slightly); postings match
// by colleague + PN + date + destination post, so two lines for the same
// person in one notice (acting + substantive) stay separate and a
// departure never overwrites a posting line or vice versa.
function _findAiImportIndex(normalized) {
    var dep = _departureInfo(normalized);
    var pn = (normalized.posting_notice || '').trim();
    return records.findIndex(function(r) {
        if (!_samePerson(r.name, normalized.name)) return false;
        var rDep = _departureInfo(r);
        if (dep.movementType === 'Departure' || rDep.movementType === 'Departure') {
            if (dep.movementType !== 'Departure' || rDep.movementType !== 'Departure') return false;
            if (dep.departureReason !== rDep.departureReason) return false;
            if (pn && (r.posting_notice || '').trim() === pn) return true;
            return (r.date || '').trim() === (normalized.date || '').trim() &&
                _searchIdentityText(r.from_post) ===
                    _searchIdentityText(normalized.from_post) &&
                (!(r.from_dept || '').trim() ||
                 !(normalized.from_dept || '').trim() ||
                 _searchIdentityText(r.from_dept) ===
                    _searchIdentityText(normalized.from_dept));
        }
        // Post identity: re-extracting a notice where the AI emits
        // the other punctuation spelling updates the same movement
        // instead of duplicating it; dept must also match by identity
        // when both sides state it.
        return (r.posting_notice || '').trim() === pn &&
            (r.date || '').trim() === (normalized.date || '').trim() &&
            _searchIdentityText(r.to_post) ===
                _searchIdentityText(normalized.to_post) &&
            (!(r.to_dept || '').trim() ||
             !(normalized.to_dept || '').trim() ||
             _searchIdentityText(r.to_dept) ===
                _searchIdentityText(normalized.to_dept));
    });
}

async function processPDF() {
    if (!isAdmin()) return;
    const apiKey = document.getElementById('apiKey').value.trim();
    const fileInput = document.getElementById('pdfFile');
    const files = fileInput.files;

    if (!apiKey || files.length === 0) {
        addLog("錯誤：請填寫 API Key 並選取最少一份 PDF", 'error');
        return;
    }

    localStorage.setItem('deepseek_api_key_pro', apiKey);
    const btn = document.getElementById('processBtn');
    btn.disabled = true;
    btn.innerHTML = '正在解析中...';

    let totalAffected = 0;

    try {
        await _loadClientLibrary(PDFJS_SCRIPT_URL);
        pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        for (let f = 0; f < files.length; f++) {
            const file = files[f];
            addLog(`[${f + 1}/${files.length}] 正在讀取 PDF 內容: ${file.name}...`);
            const arrayBuffer = await file.arrayBuffer();
            const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

            let fullText = "";
            for (let i = 1; i <= pdf.numPages; i++) {
                const page = await pdf.getPage(i);
                const content = await page.getTextContent();
                fullText += content.items.map(item => item.str).join(' ') + '\n';
            }

            addLog(`[${f + 1}/${files.length}] 完成讀取，發送至 DeepSeek AI 分析...`);
            const result = await callDeepSeek(apiKey, fullText);

            if (!Array.isArray(result) || result.length === 0) {
                addLog(`[${f + 1}/${files.length}] 警告：AI 未返回有效紀錄，將跳過此檔案。`, 'error');
                continue;
            }

            let fileAffected = 0;
            const normalizedRows = [];
            result.forEach(newRec => {
                // Title (稱謂) and bare name are separate fields. The AI
                // is asked to split them; defensively split again here if
                // it returns a combined name anyway. No title indicated
                // keeps the legacy assumption: title = Mr.
                const aiSplit = splitPersonName(newRec.name || '');
                const aiTitle = _normaliseTitle(newRec.title) || aiSplit.title || 'Mr';
                let normalized = {
                    title: aiTitle,
                    name: aiSplit.name,
                    from_post: (newRec.from_post || '').trim(),
                    from_dept: (newRec.from_dept || '').trim(),
                    to_post: (newRec.to_post || '').trim(),
                    to_dept: (newRec.to_dept || '').trim(),
                    date: (newRec.date || '').trim(),
                    remark: (newRec.remark || '').trim(),
                    posting_notice: (newRec.posting_notice || '').trim(),
                    movementType: (newRec.movementType || newRec.movement_type || '').trim(),
                    departureReason: (newRec.departureReason || newRec.departure_reason || '').trim()
                };
                // Defensive: AI may still put Resignation/Retirement in
                // to_post/to_dept, or state it only in the remark with no
                // destination. Canonicalise to a departure movement.
                if (!_isDeparture(normalized) && !normalized.to_post && !normalized.to_dept) {
                    var remarkReason = /retir/i.test(normalized.remark) ? 'Retirement'
                        : /resign/i.test(normalized.remark) ? 'Resignation'
                        : /transfer\s*out/i.test(normalized.remark) ? 'Transfer-out' : '';
                    if (remarkReason) {
                        normalized.movementType = 'Departure';
                        normalized.departureReason = remarkReason;
                    }
                }
                _normaliseDepartureRecord(normalized);
                if (normalized.name) normalizedRows.push(normalized);
            });

            // Remark-only departures: a resigning/retiring predecessor
            // often has no line of their own and appears only in the
            // successor's Remarks ("vice Ms X who resigned"). The AI is
            // asked to emit a separate Departure record; synthesise it
            // deterministically here in case it missed it. Deduped
            // against this batch and existing records, so re-extracting
            // the same notice never duplicates the departure.
            const rowsToImport = (typeof PostgldSync !== 'undefined' &&
                    PostgldSync.synthesizeRemarkDepartures)
                ? PostgldSync.synthesizeRemarkDepartures(normalizedRows, records)
                : normalizedRows;

            rowsToImport.forEach(normalized => {
                if (normalized.name && normalized.title) {
                    _setPersonTitle(normalized.name, normalized.title);
                }

                const idx = _findAiImportIndex(normalized);

                if (idx > -1) {
                    if (typeof ensureRecordMeta === 'function') {
                        var oldSnap = JSON.parse(JSON.stringify(records[idx]));
                        var changedFields = _diffFields(oldSnap, normalized);
                        stampRecordMeta(records[idx], 'ai', '');
                        Object.assign(records[idx], normalized);
                        records[idx]._updatedAt = new Date().toISOString();
                        records[idx]._updatedBy = 'ai';
                        recordAuditEvent('EDIT', records[idx], {
                            performedBy: 'ai',
                            snapshot: oldSnap,
                            fieldsChanged: changedFields,
                            before: _pickFields(oldSnap, changedFields),
                            after: _pickFields(records[idx], changedFields)
                        });
                    } else {
                        records[idx] = Object.assign(records[idx], normalized);
                    }
                } else {
                    if (typeof ensureRecordMeta === 'function') {
                        normalized = ensureRecordMeta(normalized, 'ai-extract');
                        recordAuditEvent('AI_EXTRACT', normalized, { performedBy: 'ai', snapshot: null });
                    }
                    records.unshift(normalized);
                }
                fileAffected++;
                totalAffected++;
            });

            addLog(`[${f + 1}/${files.length}] 解析成功！${file.name} 提取了 ${fileAffected} 筆數據。`, 'info');
        }

        saveAndSync();
        _markAllDirty();
        _invalidateAllCaches();
        renderDatabaseTable();
        switchTab('database');
        addLog(`✅ 總共處理了 ${files.length} 份檔案，合共新增/更新了 ${totalAffected} 筆數據。`, 'info');

        fileInput.value = "";
        document.getElementById('fileName').innerText = '未選取檔案';

    } catch (err) {
        addLog(`失敗: ${err.message}`, 'error');
        console.error(err);
    } finally {
        btn.disabled = false;
        btn.innerText = "運行 AI 解析提取";
    }
}

async function callDeepSeek(apiKey, text) {
    const systemPrompt = `Extract  personnel moves from the Posting Notice text into a JSON array.
Rules:
1. Look for Posting Notice No (e.g., 1/2018 or 4/2026).
2. For each person, identify Title, Name, From Post, From Dept, To Post, To Dept, Date (DD.MM.YYYY), and Remarks.
3. Title (稱謂) and Name are SEPARATE fields: put the courtesy title (Miss, Ms, Mrs, Mr, Dr, Madam) in "title" WITHOUT brackets or period, and the bare name WITHOUT any title in "name" (e.g. title="Miss", name="CHAN Wai-man"). Titles may appear as (Miss), Ms., or after the name; extract them into "title" wherever they appear. If "Name & Rank" are combined, ignore the Rank part. If there is NO title indicated for a person, assume title="Mr" (e.g. title="Mr", name="CHU Tik-lun").
4. In older formats (e.g. 2018), "From" and "To" might be structured differently. E.g. "From: ASO(P&I)SD ", so from_post="ASO(P&I)SD", from_dept="".
5. If someone is a "New appointee" in the From column, set from_post="New appointee" and from_dept="".
6. Departures: if a person retires, resigns or transfers out (no destination post), set movementType="Departure" and departureReason to exactly one of "Retirement", "Resignation", "Transfer-out", with to_post="" and to_dept="". NEVER put Resignation/Retirement in to_post or to_dept. All other moves: movementType="Posting", departureReason="".
7. Remark-only departures: in these notices every movement is a table line (Name & Rank | From | To | Date | Remarks), BUT a colleague who resigned/retired/transferred out usually has NO line of their own — their name and status appear only in the Remarks of the successor replacing them (e.g. successor remark "vice Ms X who resigned", "to replace Mr Y on his retirement", "vice Ms Z (transferred out on 15.5.2027)"). For each such predecessor, ALSO emit a separate Departure record: title and bare name split as in rule 3, movementType="Departure", departureReason matching the status word, from_post/from_dept = the successor's to_post/to_dept (the post being vacated), to_post="" and to_dept="", posting_notice = the same notice number, date = the departure date stated in the remark if present, otherwise the successor line's date. Set that record's remark to "Extracted from remarks of PN <notice no>." when the date is stated, or "Extracted from remarks of PN <notice no>; departure date not stated, assumed successor effective date." when it is not. Keep the successor's own Posting record and its remark unchanged. Do NOT emit a departure for a bare "vice Ms X" / acting / cease-acting remark with no explicit resigned/retired/transferred-out status, for leave, or when the predecessor already has their own line in the notice.
Return ONLY a raw JSON array. Fields: title, name, from_post, from_dept, to_post, to_dept, movementType, departureReason, date, remark, posting_notice. No markdown, no markdown blocks.`;

    const response = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model: 'deepseek-v4-flash',
            thinking: { type: "enabled" },
            reasoning_effort: "high",
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: text }
            ],
            temperature: 0
        })
    });

    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`API Connection Failed: ${response.status} ${errText}`);
    }

    const data = await response.json();
    const raw = (data?.choices?.[0]?.message?.content || '').trim();

    if (!raw) {
        throw new Error('AI 回傳為空');
    }

    const cleaned = raw.replace(/```json|```/gi, '').trim();
    const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
    const parsed = JSON.parse(arrayMatch ? arrayMatch[0] : cleaned);

    const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.records)
            ? parsed.records
            : [];

    return arr.map(item => ({
        title: item.title || item.Title || '',
        name: item.name || '',
        from_post: item.from_post || item.fromPost || '',
        from_dept: item.from_dept || item.fromDept || '',
        to_post: item.to_post || item.toPost || '',
        to_dept: item.to_dept || item.toDept || '',
        date: item.date || '',
        remark: item.remark || '',
        posting_notice: item.posting_notice || item.postingNotice || item.pn_no || item.pnNo || '',
        movementType: item.movementType || item.movement_type || '',
        departureReason: item.departureReason || item.departure_reason || ''
    }));
}

function sortTable(key) {
    if (sortState.key === key) sortState.direction = sortState.direction === 'asc' ? 'desc' : 'asc';
    else { sortState.key = key; sortState.direction = 'asc'; }
    _markViewDirty('database');
    renderDatabaseTable();
}

let currentSortState = { key: 'date', direction: 'desc' };

function sortCurrentTable(key) {
    if (currentSortState.key === key) {
        currentSortState.direction = currentSortState.direction === 'asc' ? 'desc' : 'asc';
    } else {
        currentSortState.key = key;
        currentSortState.direction = key === 'date' || key === 'pn' ? 'desc' : 'asc';
    }
    _markViewDirty('current');
    _debounce('currentSort', function() { renderCurrentTable(); }, 50);
}

function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}
function escapeJsHtml(s) {
    return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\\\'");
}

function sortCurrentTable(key) {
    if (currentSortState.key === key) {
        currentSortState.direction = currentSortState.direction === 'asc' ? 'desc' : 'asc';
    } else {
        currentSortState.key = key;
        currentSortState.direction = key === 'date' || key === 'pn' ? 'desc' : 'asc';
    }
    renderCurrentTable();
}

function updateCurrentSortIndicators() {
    ['name', 'date', 'pn', 'role'].forEach(k => {
        const el = document.getElementById(`currentSort_${k}`);
        if (!el) return;
        if (currentSortState.key === k) {
            el.textContent = currentSortState.direction === 'asc' ? '↑' : '↓';
        } else {
            el.textContent = '';
        }
    });
}

function _isMobileViewport() {
    try { return window.matchMedia('(max-width: 767px)').matches; }
    catch (e) { return false; }
}

var _breakpointListenerInit = false;
function _initBreakpointListener() {
    if (_breakpointListenerInit) return;
    _breakpointListenerInit = true;
    try {
        var mq = window.matchMedia('(max-width: 767px)');
        var onChange = function() {
            _markViewDirty('current');
            _markViewDirty('database');
            if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
            if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
        };
        if (mq.addEventListener) mq.addEventListener('change', onChange);
        else if (mq.addListener) mq.addListener(onChange);
    } catch (e) {}
}

// Insert prebuilt row/card HTML in chunks across frames: one innerHTML
// with ~300 rows (plus Tailwind CDN's MutationObserver rescanning the
// churn) blocked the main thread after every edit. All rows still render
// (search/print semantics unchanged), just spread over a few frames.
var _curRenderToken = 0;
function _insertHtmlChunked(el, parts, token) {
    var CHUNK = 100;
    el.innerHTML = parts.slice(0, CHUNK).join('');
    _scanPendingPhotos();
    if (parts.length <= CHUNK) return;
    var cursor = CHUNK;
    function next() {
        if (token !== _curRenderToken) return;
        el.insertAdjacentHTML('beforeend', parts.slice(cursor, cursor + CHUNK).join(''));
        _scanPendingPhotos();
        cursor += CHUNK;
        if (cursor < parts.length) requestAnimationFrame(next);
    }
    requestAnimationFrame(next);
}

// ---- 現任 avatar grid + dept/rank filters (3w) ---------------------------
// View/filter state persists per device. Default view is the avatar
// grid grouped by department; 列表 restores the previous table/cards.
var _currentView = 'avatar';
// '' = all departments; the sentinel selects blank-department rows
// only (a raw '' option value would collide with 全部部門).
var _CURRENT_DEPT_BLANK = '__blank_dept__';
var _currentDeptFilter = '';
var _currentRankFilter = [];
(function _loadCurrentViewState() {
    try {
        var v = localStorage.getItem('sys_current_view_pro');
        if (v === 'avatar' || v === 'list') _currentView = v;
        _currentDeptFilter = localStorage.getItem('sys_current_dept_filter_pro') || '';
        var ranks = JSON.parse(localStorage.getItem('sys_current_rank_filter_pro') || '[]');
        if (Array.isArray(ranks)) {
            var valid = (typeof PostgldSync !== 'undefined' && PostgldSync.CURRENT_RANKS) || [];
            _currentRankFilter = ranks.filter(function(r) {
                return valid.indexOf(r) >= 0 || r === '其他';
            });
        }
    } catch (e) {}
})();
function _saveCurrentViewState() {
    try {
        localStorage.setItem('sys_current_view_pro', _currentView);
        localStorage.setItem('sys_current_dept_filter_pro', _currentDeptFilter || '');
        localStorage.setItem('sys_current_rank_filter_pro', JSON.stringify(_currentRankFilter));
    } catch (e) {}
}
function setCurrentView(view) {
    _currentView = view === 'list' ? 'list' : 'avatar';
    _saveCurrentViewState();
    renderCurrentTable();
}
function onCurrentDeptFilterChange() {
    var sel = document.getElementById('currentDeptFilter');
    _currentDeptFilter = sel ? sel.value : '';
    _saveCurrentViewState();
    renderCurrentTable();
}
function toggleCurrentRank(rank) {
    var i = _currentRankFilter.indexOf(rank);
    if (i >= 0) _currentRankFilter.splice(i, 1);
    else _currentRankFilter.push(rank);
    _saveCurrentViewState();
    renderCurrentTable();
}
function clearCurrentFilters() {
    _currentDeptFilter = '';
    _currentRankFilter = [];
    _saveCurrentViewState();
    renderCurrentTable();
}
function _currentRankOf(post) {
    return (typeof PostgldSync !== 'undefined' && PostgldSync.postRankOf)
        ? PostgldSync.postRankOf(post) : '其他';
}
function _currentDeptFilterValues() {
    if (!_currentDeptFilter) return [];
    return [_currentDeptFilter === _CURRENT_DEPT_BLANK ? '' : _currentDeptFilter];
}
function _applyCurrentFilters(rows) {
    if (typeof PostgldSync !== 'undefined' && PostgldSync.filterCurrentRows) {
        return PostgldSync.filterCurrentRows(rows, {
            depts: _currentDeptFilterValues(),
            ranks: _currentRankFilter
        });
    }
    return rows;
}

// Generic avatar follows Title: Mr = male, Miss/Ms/Mrs/Madam = female,
// Dr/unknown = neutral. Flat inline-SVG silhouette (distinct hair and
// clothing) on a coloured disc from a name hash. Real photo (or pending
// Drive thumb) always takes precedence. The colleague's nickname (if
// any) rides as a pill beside the avatar; no nickname = no pill.
var _AVATAR_PALETTE = [
    ['#dbeafe', '#2563eb'], ['#dcfce7', '#059669'], ['#fef3c7', '#d97706'],
    ['#fce7f3', '#db2777'], ['#ede9fe', '#7c3aed'], ['#cffafe', '#0891b2'],
    ['#fee2e2', '#dc2626'], ['#e0e7ff', '#4f46e5'], ['#ccfbf1', '#0d9488'],
    ['#ffedd5', '#ea580c']
];
function _genericAvatarHtml(name) {
    var bare = _bareName(name);
    var title = _personTitle(name);
    var variant = title === 'Mr' ? 'male'
        : (title === 'Miss' || title === 'Ms' || title === 'Mrs' || title === 'Madam')
            ? 'female' : 'neutral';
    var hash = 0;
    for (var i = 0; i < bare.length; i++) hash = ((hash << 5) - hash + bare.charCodeAt(i)) | 0;
    var pal = _AVATAR_PALETTE[Math.abs(hash) % _AVATAR_PALETTE.length];
    var skin = '#f2c9a0', hair = '#475569';
    var head, body;
    if (variant === 'female') {
        // Long hair framing the face + blouse with collar notch.
        head = '<path d="M32 7c-8.5 0-14 6.5-14 16 0 6 1.5 12 4 16l3.5-1.5C24 34 23.2 29 23.8 24.5 24.5 19 27.5 16 32 16s7.5 3 8.2 8.5c.6 4.5-.2 9.5-1.7 13L42 39c2.5-4 4-10 4-16 0-9.5-5.5-16-14-16z" fill="' + hair + '"/>' +
               '<circle cx="32" cy="24" r="8.5" fill="' + skin + '"/>' +
               '<path d="M23.5 22c.5-6 4-9.5 8.5-9.5s8 3.5 8.5 9.5c-2.5-3-5.5-4.5-8.5-4.5s-6 1.5-8.5 4.5z" fill="' + hair + '"/>';
        body = '<path d="M14 64c1-11 8-17 18-17s17 6 18 17z" fill="' + pal[1] + '"/>' +
               '<path d="M27 47l5 6 5-6-2.5-1.2L32 49l-2.5-3.2z" fill="#fff" opacity=".85"/>';
    } else if (variant === 'male') {
        // Short hair cap + shirt with tie.
        head = '<circle cx="32" cy="24" r="9" fill="' + skin + '"/>' +
               '<path d="M23 21.5c0-5 4-8.5 9-8.5s9 3.5 9 8.5l-.2 2.5c-2-3.2-5-4.8-8.8-4.8s-6.8 1.6-8.8 4.8z" fill="' + hair + '"/>';
        body = '<path d="M13 64c1-11 9-17 19-17s18 6 19 17z" fill="' + pal[1] + '"/>' +
               '<path d="M27.5 47L32 53l4.5-6-2-1-2.5 3-2.5-3z" fill="#fff" opacity=".9"/>' +
               '<path d="M30.8 52h2.4l-.6 9h-1.2z" fill="#1e293b" opacity=".55"/>';
    } else {
        head = '<circle cx="32" cy="24" r="9" fill="' + skin + '"/>' +
               '<path d="M23.5 21c1-5.5 4.5-8.5 8.5-8.5s7.5 3 8.5 8.5c-2.5-3-5.5-4.5-8.5-4.5s-6 1.5-8.5 4.5z" fill="' + hair + '"/>';
        body = '<path d="M13 64c1-11 9-17 19-17s18 6 19 17z" fill="' + pal[1] + '"/>';
    }
    return '<span class="tile-avatar tile-avatar-svg" style="display:inline-block;background:' + pal[0] + '">' +
        '<svg viewBox="0 0 64 64" width="100%" height="100%" role="img" aria-label="' + escapeHtml(_displayName(name)) + '">' +
        head + body + '</svg></span>';
}
function _tileAvatarHtml(name, nickname) {
    var bare = _bareName(name);
    var src = _personPhotoSrc(bare, 'thumb');
    var meta = _personMeta(bare);
    var hasDrive = meta && meta.personId && !_photoDeletedLocally(bare) &&
        typeof PostgldSync !== 'undefined' && PostgldSync.metaHasDrivePhoto(meta);
    var avatar = (src || hasDrive)
        ? _avatarHtml(name, 'tile-avatar',
            'tile-avatar bg-blue-100 text-blue-600 text-xl font-bold inline-flex items-center justify-center',
            'span')
        : _genericAvatarHtml(name);
    var nick = String(nickname || '').trim();
    if (!nick) return avatar;
    // Nickname pill beside the avatar (photo or generic alike); long
    // nicknames truncate via CSS, full text in the title tooltip.
    return '<span class="tile-avatar-wrap">' + avatar +
        '<span class="tile-nick-pill" title="' + escapeHtml(nick) + '">' +
        escapeHtml(nick) + '</span></span>';
}
function _vacantAvatarHtml(obsolete) {
    var bg = obsolete ? '#f1f5f9' : '#fef3c7';
    var fg = obsolete ? '#94a3b8' : '#d97706';
    return '<span class="tile-avatar tile-avatar-svg" style="display:inline-block;background:' + bg + '">' +
        '<svg viewBox="0 0 64 64" width="100%" height="100%" role="img" aria-label="' + (obsolete ? '已撤銷' : '空缺') + '">' +
        '<circle cx="32" cy="24" r="9" fill="none" stroke="' + fg + '" stroke-width="2.5" stroke-dasharray="4 3"/>' +
        '<path d="M14 62c2-10 9-15 18-15s16 5 18 15" fill="none" stroke="' + fg + '" stroke-width="2.5" stroke-dasharray="4 3"/>' +
        '<text x="32" y="29" text-anchor="middle" font-size="13" font-weight="800" fill="' + fg + '">?</text>' +
        '</svg></span>';
}

function _currentTileHtml(r) {
    var occupied = !r.isVacant && !r.isDeleted && !!r.name;
    // Nickname pill comes from the Nickname field only; a ', Athena'
    // suffix is part of the displayed name itself.
    var nick = r.name ? String(_personMapGet(personNicknames, r.name) || '').trim() : '';
    var badges = '';
    if (r.isDeleted) badges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-200 text-slate-600">已撤銷 Obsolete</span>';
    if (r.isActing && !isActingTagOverridden(r)) badges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-700">署任</span>';
    if (r.onAttachment) badges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-cyan-100 text-cyan-700">借調</span>';
    if (r.isFutureIncoming) badges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-700">到任</span>';
    var avatar, nameHtml;
    if (occupied || (r.isDeleted && r.name)) {
        // Nickname shows in the pill beside the avatar only — not
        // repeated in the name line.
        avatar = _tileAvatarHtml(r.name, nick);
        nameHtml = escapeHtml(_displayName(r.name));
    } else if (r.isDeleted) {
        avatar = _vacantAvatarHtml(true);
        nameHtml = '已撤銷';
    } else {
        avatar = _vacantAvatarHtml(false);
        nameHtml = '空缺 Vacant';
    }
    var click = (occupied || (r.isDeleted && r.name))
        ? 'viewHistory(\'name\', \'' + escapeJsHtml(r.name) + '\')'
        : 'viewHistory(\'role\', \'' + escapeJsHtml(r.to_post) + '\', \'' + escapeJsHtml(r.to_dept) + '\')';
    var cls = 'current-tile' + (r.isDeleted ? ' is-obsolete' : r.isVacant ? ' is-vacant'
        : r.isFutureIncoming ? ' is-future' : r.isActing ? ' is-acting' : '');
    return '<div class="' + cls + '" role="button" tabindex="0" onclick="' + click + '"' +
        ' onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();' + click + '}"' +
        ' title="' + escapeHtml((r.name ? _displayName(r.name) + ' · ' : '') + r.to_post + (r.to_dept ? ' (' + r.to_dept + ')' : '')) + '">' +
        avatar +
        '<div class="tile-name">' + nameHtml + '</div>' +
        '<div class="tile-post" onclick="event.stopPropagation(); viewHistory(\'role\', \'' +
            escapeJsHtml(r.to_post) + '\', \'' + escapeJsHtml(r.to_dept) + '\')">' +
            escapeHtml(r.to_post) + '</div>' +
        ((r.date || r.posting_notice)
            ? '<div class="tile-meta">' + escapeHtml(r.date || '') +
              (r.posting_notice ? ' · PN ' + escapeHtml(r.posting_notice) : '') + '</div>' : '') +
        (badges ? '<div class="tile-badges">' + badges + '</div>' : '') +
        '</div>';
}

// Filter bar: dept dropdown (single-select; ~70 depts make chips
// unwieldy) + rank chips (multi-toggle). Counts reflect the other
// active filters + search, so each control shows what it would yield.
var _currentDeptOptionsSig = '';
function _renderCurrentFilterBar(allRows, searchedRows, filteredRows) {
    var bar = document.getElementById('currentFilterBar');
    if (!bar) return;
    var avatarBtn = document.getElementById('currentViewAvatarBtn');
    var listBtn = document.getElementById('currentViewListBtn');
    if (avatarBtn) avatarBtn.classList.toggle('active', _currentView === 'avatar');
    if (listBtn) listBtn.classList.toggle('active', _currentView === 'list');

    var rankOnly = (typeof PostgldSync !== 'undefined' && PostgldSync.filterCurrentRows)
        ? PostgldSync.filterCurrentRows(searchedRows, { depts: [], ranks: _currentRankFilter })
        : searchedRows;
    var deptOnly = (_currentDeptFilter &&
        typeof PostgldSync !== 'undefined' && PostgldSync.filterCurrentRows)
        ? PostgldSync.filterCurrentRows(searchedRows,
            { depts: _currentDeptFilterValues(), ranks: [] })
        : searchedRows;

    // One option per department identity ('Govt Lab'/'GovtLab' merge);
    // option value is the display spelling, blank dept uses sentinel.
    var deptInfos = (typeof PostgldSync !== 'undefined' &&
        PostgldSync.deptDisplaySpellings)
        ? PostgldSync.deptDisplaySpellings(rankOnly)
        : [];
    // Migrate a persisted variant spelling to the display spelling so
    // the dropdown shows the active filter (matching is by identity
    // either way).
    if (_currentDeptFilter && _currentDeptFilter !== _CURRENT_DEPT_BLANK &&
        typeof PostgldSync !== 'undefined' && PostgldSync.postIdentityPart) {
        var filterId = PostgldSync.postIdentityPart(_currentDeptFilter);
        for (var di2 = 0; di2 < deptInfos.length; di2++) {
            if (deptInfos[di2].identity === filterId &&
                deptInfos[di2].dept !== _currentDeptFilter) {
                _currentDeptFilter = deptInfos[di2].dept;
                _saveCurrentViewState();
                break;
            }
        }
    }
    var deptValue = function(info) {
        return info.identity ? info.dept : _CURRENT_DEPT_BLANK;
    };
    if (_currentDeptFilter &&
        !deptInfos.some(function(info) {
            return deptValue(info) === _currentDeptFilter;
        })) {
        deptInfos.push({ identity: _currentDeptFilter === _CURRENT_DEPT_BLANK
            ? '' : _currentDeptFilter, dept: _currentDeptFilter === _CURRENT_DEPT_BLANK
            ? '' : _currentDeptFilter, count: 0 });
    }
    var sel = document.getElementById('currentDeptFilter');
    if (sel) {
        var sig = deptInfos.map(function(info) {
            return deptValue(info) + ':' + info.count;
        }).join('|');
        if (sig !== _currentDeptOptionsSig) {
            _currentDeptOptionsSig = sig;
            sel.innerHTML = '<option value="">全部部門 (' + rankOnly.length + ')</option>' +
                deptInfos.map(function(info) {
                    return '<option value="' + escapeHtml(deptValue(info)) + '">' +
                        escapeHtml(info.dept || '未填部門') + ' (' + info.count + ')</option>';
                }).join('');
        }
        if (sel.value !== _currentDeptFilter) sel.value = _currentDeptFilter;
    }

    var chipsEl = document.getElementById('currentRankChips');
    if (chipsEl) {
        var rankCounts = {};
        deptOnly.forEach(function(r) {
            var rk = _currentRankOf(r.to_post);
            rankCounts[rk] = (rankCounts[rk] || 0) + 1;
        });
        var ranks = ((typeof PostgldSync !== 'undefined' && PostgldSync.CURRENT_RANKS) ||
            ['C', 'PSO', 'CSO', 'SSO', 'SO', 'ASO']).slice();
        if (rankCounts['其他'] || _currentRankFilter.indexOf('其他') >= 0) ranks.push('其他');
        chipsEl.innerHTML = ranks.map(function(rk) {
            var active = _currentRankFilter.indexOf(rk) >= 0;
            return '<button type="button" class="current-rank-chip' + (active ? ' active' : '') +
                '" aria-pressed="' + active + '" onclick="toggleCurrentRank(\'' + rk + '\')">' +
                rk + '<small>' + (rankCounts[rk] || 0) + '</small></button>';
        }).join('');
    }

    var clearBtn = document.getElementById('currentFilterClearBtn');
    if (clearBtn) {
        clearBtn.classList.toggle('hidden', !_currentDeptFilter && !_currentRankFilter.length);
    }
    var countEl = document.getElementById('currentFilterCount');
    if (countEl) {
        countEl.textContent = '顯示 ' + filteredRows.length + ' / ' + allRows.length + ' 個職位';
    }
}

// Avatar grid grouped by department. Section shells render at once;
// tiles fill in 60-per-frame slices so ~460 tiles never block input.
function _renderCurrentAvatarGrid(rows, token) {
    var grid = document.getElementById('currentAvatarGrid');
    if (!grid) return;
    if (!rows.length) {
        grid.innerHTML = '<div class="current-avatar-empty">暫無符合條件的職位</div>';
        return;
    }
    var groups = (typeof PostgldSync !== 'undefined' && PostgldSync.groupCurrentRowsByDept)
        ? PostgldSync.groupCurrentRowsByDept(rows)
        : [{ dept: '', rows: rows }];
    grid.innerHTML = groups.map(function(g, gi) {
        var occupied = g.rows.filter(function(r) { return !r.isVacant && !r.isDeleted && r.name; }).length;
        var vacant = g.rows.filter(function(r) { return r.isVacant; }).length;
        var obsolete = g.rows.filter(function(r) { return r.isDeleted; }).length;
        var summary = g.rows.length + ' 個職位 · ' + occupied + ' 有人在任' +
            (vacant ? ' · ' + vacant + ' 空缺' : '') +
            (obsolete ? ' · ' + obsolete + ' 已撤銷' : '');
        return '<section class="current-dept-section">' +
            '<div class="current-dept-header"' +
            (g.dept ? ' onclick="viewHistory(\'dept\', \'' + escapeJsHtml(g.dept) + '\')" title="查看部門頁"' : '') + '>' +
            '<h5>' + escapeHtml(g.dept || '未填部門') + '</h5>' +
            '<span class="dept-count">' + summary + '</span></div>' +
            '<div class="current-tile-grid" id="currentTileGrid' + gi + '"></div></section>';
    }).join('');
    var queue = [];
    groups.forEach(function(g, gi) {
        var el = document.getElementById('currentTileGrid' + gi);
        if (el) queue.push({ el: el, parts: g.rows.map(_currentTileHtml), cursor: 0 });
    });
    function fill() {
        if (token !== _curRenderToken) return;
        var budget = 60;
        while (queue.length && budget > 0) {
            var job = queue[0];
            var take = Math.min(budget, job.parts.length - job.cursor);
            job.el.insertAdjacentHTML('beforeend',
                job.parts.slice(job.cursor, job.cursor + take).join(''));
            job.cursor += take;
            budget -= take;
            if (job.cursor >= job.parts.length) queue.shift();
        }
        _scanPendingPhotos();
        if (queue.length) requestAnimationFrame(fill);
    }
    fill();
}

function renderCurrentTable() {
    var curToken = ++_curRenderToken;
    var search = (document.getElementById('currentSearch')?.value || '').toLowerCase();
    var clearBtn = document.getElementById('currentSearchClearBtn');
    if (clearBtn) { search ? clearBtn.classList.remove('hidden') : clearBtn.classList.add('hidden'); }

    var searchedRows = _getMemoCurrentRows();
    var allRows = _memoCurrent.allResult || searchedRows;
    var rows = _applyCurrentFilters(searchedRows);
    _renderCurrentFilterBar(allRows, searchedRows, rows);
    var asOfKey = getAsOfDateKey();
    var occupancySummary = typeof getOccupancySummary === 'function'
        ? getOccupancySummary(asOfKey)
        : { total: rows.length, occupied: rows.filter(function(r) { return !r.isVacant && !r.isDeleted; }).length, vacant: rows.filter(function(r) { return r.isVacant; }).length };
    var validationSummary = typeof getValidationSummary === 'function' ? getValidationSummary() : { warning: 0, error: 0 };
    var asOfCaption = document.getElementById('currentAsOfCaption');
    if (asOfCaption) asOfCaption.textContent = '截至 ' + (document.getElementById('asOfDatePicker')?.value || '今天') + '，按有效日期逐筆還原；已取消或被取代的調動不會改變持有人。';
    [['currentStatTotal', occupancySummary.total], ['currentStatOccupied', occupancySummary.occupied], ['currentStatVacant', occupancySummary.vacant], ['currentStatReview', (validationSummary.warning || 0) + (validationSummary.error || 0)]].forEach(function(pair) {
        var metric = document.getElementById(pair[0]);
        if (metric) metric.textContent = String(pair[1] || 0);
    });

    if (typeof updateCurrentSortIndicators === 'function') updateCurrentSortIndicators();

    var tbody = document.getElementById('currentTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    var avatarGrid = document.getElementById('currentAvatarGrid');
    var tableWrap = document.getElementById('currentTableWrap');
    if (_currentView === 'avatar') {
        if (tableWrap) tableWrap.style.display = 'none';
        var cardBodyHide = document.getElementById('currentCardBody');
        if (cardBodyHide) { cardBodyHide.style.display = 'none'; cardBodyHide.innerHTML = ''; }
        if (avatarGrid) avatarGrid.style.display = '';
        _renderCurrentAvatarGrid(rows, curToken);
        return;
    }
    if (avatarGrid) { avatarGrid.style.display = 'none'; avatarGrid.innerHTML = ''; }
    if (tableWrap) tableWrap.style.display = '';
    var cardBodyShow = document.getElementById('currentCardBody');
    if (cardBodyShow) cardBodyShow.style.display = '';

    var mobile = _isMobileViewport();
    if (rows.length === 0) {
        var cbody0 = document.getElementById('currentCardBody');
        if (mobile) {
            tbody.innerHTML = '';
            if (cbody0) cbody0.innerHTML = '<div class="py-12 text-center text-slate-400 text-sm">暫無紀錄</div>';
        } else {
            tbody.innerHTML = '<tr><td colspan="5" class="px-6 py-12 text-center text-slate-400 text-sm">暫無紀錄</td></tr>';
            if (cbody0) cbody0.innerHTML = '';
        }
        return;
    }

    var tableParts = [];
    if (!mobile) {
    for (var ri = 0; ri < rows.length; ri++) {
        var r = rows[ri];
        var nick = (r.isVacant || r.isDeleted) ? '' : (_personMapGet(personNicknames, r.name) || '');
        var avatarHtml = '';
        if (!r.isVacant && !r.isDeleted) {
            avatarHtml = _avatarHtml(r.name,
                'w-8 h-8 rounded-full object-cover inline-block mr-2 align-middle',
                'w-8 h-8 rounded-full bg-blue-100 text-blue-600 text-xs font-bold inline-flex items-center justify-center mr-2 align-middle',
                'span');
        }

        var curRowClass = 'hover:bg-slate-50 transition-colors' + (r.isDeleted ? ' bg-slate-100/50 opacity-60' : (r.isVacant ? ' bg-amber-50/30' : (r.isFutureIncoming ? ' bg-indigo-50/50' : (r.isActing ? ' bg-purple-50/20' : ''))));
        if (typeof isNoticeSupersededByAdmin === 'function' && r.posting_notice && r.posting_notice !== '-' && isNoticeSupersededByAdmin(r.posting_notice)) {
            curRowClass += ' superseded-row';
        }
        if (typeof isMovementSupersededByLink === 'function' && r.rawRecord) {
            var cMov0 = _resolveCanonicalMovement(r.rawRecord);
            if (cMov0 && cMov0.movementId && isMovementSupersededByLink(cMov0.movementId)) {
                curRowClass += ' superseded-row';
            }
        }

        var nameContent = '';
        if (r.isDeleted) {
            nameContent = '<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-100 text-slate-500 text-xs font-bold border border-slate-200"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"></path></svg>已撤銷 (Obsolete)</span>';
        } else if (r.isVacant) {
            nameContent = '<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-50 text-amber-700 text-xs font-bold border border-amber-200"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path></svg>懸空 (Vacant)</span>';
        } else {
            nameContent = avatarHtml + '<span class="align-middle">' + escapeHtml(_displayName(r.name)) + (nick ? ' <span class="text-slate-400 font-normal ml-1 text-[11px]">(' + escapeHtml(nick) + ')</span>' : '') + '</span>';
        }

        var badges = '';
        if (r.isActing && !isActingTagOverridden(r)) badges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-700 ml-1.5 align-middle">署任</span>';
        if (r.onAttachment) badges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-cyan-100 text-cyan-700 ml-1 align-middle">借調</span>';
        if (r.isFutureIncoming) badges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-700 ml-1.5 align-middle">到任</span>';

        tableParts.push(
            '<tr class="' + curRowClass + '">' +
            '<td class="px-6 py-4 font-bold ' + ((r.isVacant || r.isDeleted) ? '' : 'text-blue-600 cursor-pointer hover:underline') + ' whitespace-nowrap"' + ((r.isVacant || r.isDeleted) ? '' : ' onclick="viewHistory(\'name\', \'' + escapeJsHtml(r.name) + '\')"') + '>' +
                nameContent + badges +
            '</td>' +
            '<td class="px-6 py-4 cursor-pointer hover:text-blue-500" onclick="viewHistory(\'role\', \'' + escapeJsHtml(r.to_post) + '\', \'' + escapeJsHtml(r.to_dept) + '\')">' +
                '<div class="font-medium text-blue-800">' + escapeHtml(r.to_post) + '</div>' +
                '<div class="text-[10px] text-blue-400 font-bold hover:underline" onclick="event.stopPropagation(); viewHistory(\'dept\', \'' + escapeJsHtml(r.to_dept) + '\')">' + escapeHtml(r.to_dept) + '</div>' +
            '</td>' +
            '<td class="px-6 py-4 text-slate-500 font-mono text-xs">' + escapeHtml(r.date) + '</td>' +
            '<td class="px-6 py-4 text-xs font-bold text-blue-500 cursor-pointer hover:underline" onclick="viewHistory(\'pn\', \'' + escapeJsHtml(r.posting_notice) + '\')">' + escapeHtml(r.posting_notice || '-') + ' ' + _renderNoticeStatusBadge(r.posting_notice, r.rawRecord || r) + '</td>' +
            '<td class="px-6 py-4 flex gap-3">' +
                (isAdmin() && r.rawRecord ? '<button onclick="openEditModalByName(\'' + escapeJsHtml(r.rawRecord.name) + '\', \'' + escapeJsHtml(r.rawRecord.posting_notice) + '\')" class="text-blue-500 hover:text-blue-700 font-bold text-xs uppercase tracking-tighter">修改</button>' : '') +
            '</td></tr>'
        );
    }
    _insertHtmlChunked(tbody, tableParts, curToken);
    }

    var currentCardBody = document.getElementById('currentCardBody');
    if (mobile && currentCardBody) {
        var cardParts = [];
        for (var rj = 0; rj < rows.length; rj++) {
            var rc = rows[rj];
            var cn = (rc.isVacant || rc.isDeleted) ? '' : (_personMapGet(personNicknames, rc.name) || '');
            var cav = '';
            if (rc.isDeleted) {
                cav = '<div class="w-10 h-10 rounded-full bg-slate-100 text-slate-400 text-sm flex items-center justify-center shrink-0"><svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"></path></svg></div>';
            } else if (rc.isVacant) {
                cav = '<div class="w-10 h-10 rounded-full bg-amber-100 text-amber-600 text-sm flex items-center justify-center shrink-0"><svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path></svg></div>';
            } else {
                cav = _avatarHtml(rc.name,
                    'w-10 h-10 rounded-full object-cover shrink-0',
                    'w-10 h-10 rounded-full bg-blue-100 text-blue-600 text-sm font-bold flex items-center justify-center shrink-0',
                    'div');
            }

            var mobBadges = '';
            if (rc.isActing && !isActingTagOverridden(rc)) mobBadges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-700 ml-1">署任</span>';
            if (rc.onAttachment) mobBadges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-cyan-100 text-cyan-700 ml-1">借調</span>';
            if (rc.isFutureIncoming) mobBadges += '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-700 ml-1">到任</span>';

            var cnContent = '';
            if (rc.isDeleted) {
                cnContent = '<div class="font-bold text-slate-500 text-base">已撤銷 (Obsolete)</div>';
            } else if (rc.isVacant) {
                cnContent = '<div class="font-bold text-amber-700 text-base">懸空 (Vacant)</div>';
            } else {
                cnContent = '<div class="font-bold text-blue-600 text-base cursor-pointer hover:underline" onclick="viewHistory(\'name\', \'' + escapeJsHtml(rc.name) + '\')">' + escapeHtml(_displayName(rc.name)) + (cn ? ' <span class="text-slate-400 font-normal ml-1 text-sm">(' + escapeHtml(cn) + ')</span>' : '') + mobBadges + '</div>';
            }

            cardParts.push(
                '<div class="p-4 flex gap-4 bg-white items-center border-b border-slate-50' + (rc.isDeleted ? ' bg-slate-100/50 opacity-60' : (rc.isVacant ? ' bg-amber-50/20' : (rc.isFutureIncoming ? ' bg-indigo-50/50' : (rc.isActing ? ' bg-purple-50/20' : '')))) + '">' +
                cav +
                '<div class="flex-1 min-w-0">' +
                    cnContent +
                    '<div class="font-medium text-slate-800 text-sm mt-0.5 cursor-pointer hover:text-blue-600 hover:underline" onclick="viewHistory(\'role\', \'' + escapeJsHtml(rc.to_post) + '\', \'' + escapeJsHtml(rc.to_dept) + '\')">' + escapeHtml(rc.to_post) + '</div>' +
                    '<div class="text-[10px] font-bold text-slate-400 cursor-pointer hover:text-blue-500 hover:underline" onclick="event.stopPropagation(); viewHistory(\'dept\', \'' + escapeJsHtml(rc.to_dept) + '\')">' + escapeHtml(rc.to_dept) + '</div>' +
                '</div>' +
                '<div class="text-right shrink-0">' +
                    '<div class="text-[10px] text-slate-400 font-mono mb-1">' + escapeHtml(rc.date) + '</div>' +
                    '<div class="text-[10px] font-bold text-blue-500 cursor-pointer hover:underline" onclick="viewHistory(\'pn\', \'' + escapeJsHtml(rc.posting_notice) + '\')">' + escapeHtml(rc.posting_notice) + ' ' + _renderNoticeStatusBadge(rc.posting_notice, rc.rawRecord || rc) + '</div>' +
                '</div></div>'
            );
        }
        _insertHtmlChunked(currentCardBody, cardParts, curToken);
    } else if (currentCardBody) {
        currentCardBody.innerHTML = '';
    }
}

var _dbRenderToken = 0;
function renderDatabaseTable() {
    var token = ++_dbRenderToken;
    var filtered = _getMemoDbRows();
    var tbody = document.getElementById('dbTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';
    var rc = document.getElementById('recordCount'); if (rc) rc.innerText = filtered.length;

    var mobile = _isMobileViewport();
    if (filtered.length === 0) {
        var cb2 = document.getElementById('dbCardBody');
        if (mobile) {
            tbody.innerHTML = '';
            if (cb2) cb2.innerHTML = '<div class="py-12 text-center text-slate-400 text-sm">暫無紀錄</div>';
        } else {
            tbody.innerHTML = '<tr><td colspan="7" class="px-6 py-12 text-center text-slate-400 text-sm">暫無紀錄</td></tr>';
            if (cb2) cb2.innerHTML = '';
        }
        return;
    }

    var recIndexMap = new Map();
    for (var ri0 = 0; ri0 < records.length; ri0++) recIndexMap.set(records[ri0], ri0);

    var adminMode = isAdmin();
    function buildDbRowHtml(r) {
        var idx = recIndexMap.has(r) ? recIndexMap.get(r) : -1;
        var v = getValidationForRecordByIndex(idx);
        var ns = '';
        if (typeof isNoticeSupersededByAdmin === 'function' && r.posting_notice) {
            if (isNoticeSupersededByAdmin(r.posting_notice)) ns = ' superseded-row';
        }
        if (!ns && typeof isMovementSupersededByLink === 'function') {
            var cMovD = _resolveCanonicalMovement(r);
            if (cMovD && cMovD.movementId && isMovementSupersededByLink(cMovD.movementId)) {
                ns = ' superseded-row';
            }
        }
        return '<tr class="hover:bg-slate-50 transition-colors' + ns + '">' +
            '<td class="px-6 py-4 font-bold text-blue-600 cursor-pointer hover:underline" onclick="viewHistory(\'name\', \'' + escapeJsHtml(r.name) + '\')">' + escapeHtml(_displayName(r.name)) + _departureBadge(r) + '</td>' +
            '<td class="px-6 py-4 cursor-pointer hover:text-blue-500" onclick="viewHistory(\'role\', \'' + escapeJsHtml(r.from_post) + '\', \'' + escapeJsHtml(r.from_dept) + '\')">' +
                '<div class="font-medium">' + escapeHtml(r.from_post) + _obsoleteTagHtml(getRoleKey(r.from_post, r.from_dept)) + '</div><div class="text-[10px] text-slate-400 font-bold hover:underline" onclick="event.stopPropagation(); viewHistory(\'dept\', \'' + escapeJsHtml(r.from_dept) + '\')">' + escapeHtml(r.from_dept) + '</div>' +
            '</td>' +
            (_isDeparture(r)
                ? '<td class="px-6 py-4"><div class="font-medium text-amber-700">' + escapeHtml(_departureLabel(r)) + '</div><div class="text-[10px] text-slate-400 font-bold">離職 Departure</div></td>'
                : '<td class="px-6 py-4 cursor-pointer hover:text-blue-500" onclick="viewHistory(\'role\', \'' + escapeJsHtml(r.to_post) + '\', \'' + escapeJsHtml(r.to_dept) + '\')">' +
                '<div class="font-medium text-blue-800">' + escapeHtml(r.to_post) + _obsoleteTagHtml(getRoleKey(r.to_post, r.to_dept)) + '</div><div class="text-[10px] text-blue-400 font-bold hover:underline" onclick="event.stopPropagation(); viewHistory(\'dept\', \'' + escapeJsHtml(r.to_dept) + '\')">' + escapeHtml(r.to_dept) + '</div>' +
            '</td>') +
            '<td class="px-6 py-4 text-slate-500 font-mono text-xs">' + escapeHtml(r.date) + '</td>' +
            '<td class="px-6 py-4 text-xs font-bold text-blue-500 cursor-pointer hover:underline" onclick="viewHistory(\'pn\', \'' + escapeJsHtml(r.posting_notice) + '\')">' + escapeHtml(r.posting_notice) + ' ' + _renderNoticeStatusBadge(r.posting_notice, r) + '</td>' +
            '<td class="px-6 py-4 admin-only">' + renderValidationBadge(v.severity, v.overridden) + (v.issues && v.issues.length > 0 ? '<div class="text-[10px] text-slate-600 mt-1 leading-relaxed space-y-0.5" title="' + escapeJsHtml(v.issues.map(function(iss) { return iss.message; }).join('\n')) + '">' + v.issues.map(function(iss) { return '<div>' + escapeHtml(iss.message) + '</div>'; }).join('') + '</div>' : '') + '</td>' +
            '<td class="px-6 py-4 flex gap-3">' +
                (adminMode ? '<button onclick="openEditModalByName(\'' + escapeJsHtml(r.name) + '\', \'' + escapeJsHtml(r.posting_notice) + '\')" class="text-blue-500 hover:text-blue-700 font-bold text-xs uppercase tracking-tighter">修改</button>' +
                '<button onclick="deleteRecord(\'' + escapeJsHtml(r.name) + '\', \'' + escapeJsHtml(r.posting_notice) + '\')" class="text-red-500 hover:text-red-700 font-bold text-xs uppercase tracking-tighter">刪除</button>' : '') +
            '</td></tr>';
    }

    var CHUNK = 150;
    if (!mobile) {
    var firstEnd = Math.min(filtered.length, CHUNK);
    var firstParts = [];
    for (var fi = 0; fi < firstEnd; fi++) firstParts.push(buildDbRowHtml(filtered[fi]));
    tbody.innerHTML = firstParts.join('');

    if (firstEnd < filtered.length) {
        var cursor = firstEnd;
        function renderNextChunk() {
            if (token !== _dbRenderToken) return;
            var end = Math.min(filtered.length, cursor + CHUNK);
            var parts = [];
            for (var k = cursor; k < end; k++) parts.push(buildDbRowHtml(filtered[k]));
            tbody.insertAdjacentHTML('beforeend', parts.join(''));
            cursor = end;
            if (cursor < filtered.length) requestAnimationFrame(renderNextChunk);
        }
        requestAnimationFrame(renderNextChunk);
    }
    }

    var cardBody = document.getElementById('dbCardBody');
    if (mobile && cardBody) {
        cardBody.innerHTML = '';
        var cardFirstEnd = Math.min(filtered.length, CHUNK);
        function buildCardHtml(r2) {
            var idx2 = recIndexMap.has(r2) ? recIndexMap.get(r2) : -1;
            return '<div class="p-4 space-y-3 bg-white border-b border-slate-50">' +
                '<div class="flex justify-between items-start">' +
                    '<div class="font-bold text-blue-600 text-base cursor-pointer" onclick="viewHistory(\'name\', \'' + escapeJsHtml(r2.name) + '\')">' + escapeHtml(_displayName(r2.name)) + _departureBadge(r2) + '</div>' +
                    '<div class="text-[10px] text-slate-400 font-mono">' + escapeHtml(r2.date) + '</div>' +
                '</div>' +
                '<div class="grid grid-cols-2 gap-2 text-sm mt-2">' +
                    '<div><div class="text-[10px] text-slate-400 mb-0.5">原職</div><div class="font-medium text-slate-700">' + escapeHtml(r2.from_post) + _obsoleteTagHtml(getRoleKey(r2.from_post, r2.from_dept)) + '</div><div class="text-[10px] font-bold text-slate-400">' + escapeHtml(r2.from_dept) + '</div></div>' +
                    (_isDeparture(r2)
                        ? '<div><div class="text-[10px] text-amber-500 mb-0.5">離職</div><div class="font-medium text-amber-700">' + escapeHtml(_departureLabel(r2)) + '</div></div>'
                        : '<div><div class="text-[10px] text-blue-400 mb-0.5">現職</div><div class="font-medium text-blue-800">' + escapeHtml(r2.to_post) + _obsoleteTagHtml(getRoleKey(r2.to_post, r2.to_dept)) + '</div><div class="text-[10px] font-bold text-blue-400">' + escapeHtml(r2.to_dept) + '</div></div>') +
                '</div>' +
                '<div class="flex justify-between items-center pt-3 mt-3 border-t border-slate-50">' +
                    '<div class="text-[10px] font-bold text-blue-500">' + escapeHtml(r2.posting_notice) + ' ' + _renderNoticeStatusBadge(r2.posting_notice, r2) + '</div>' +
                    (adminMode ? '<div class="flex gap-4"><button onclick="editRecord(' + idx2 + ')" class="text-slate-500 font-bold text-xs">編輯</button><button onclick="deleteRecord(' + idx2 + ')" class="text-red-500 font-bold text-xs">刪除</button></div>' : '') +
                '</div></div>';
        }
        var cardFirstParts = [];
        for (var fj = 0; fj < cardFirstEnd; fj++) cardFirstParts.push(buildCardHtml(filtered[fj]));
        cardBody.innerHTML = cardFirstParts.join('');
        if (cardFirstEnd < filtered.length) {
            var cardCursor = cardFirstEnd;
            function renderNextCardChunk() {
                if (token !== _dbRenderToken) return;
                var end = Math.min(filtered.length, cardCursor + CHUNK);
                var parts = [];
                for (var k = cardCursor; k < end; k++) parts.push(buildCardHtml(filtered[k]));
                cardBody.insertAdjacentHTML('beforeend', parts.join(''));
                cardCursor = end;
                if (cardCursor < filtered.length) requestAnimationFrame(renderNextCardChunk);
            }
            requestAnimationFrame(renderNextCardChunk);
        }
    } else if (cardBody) {
        cardBody.innerHTML = '';
    }
}

function viewHistory(type, value, dept) {
    historyTarget = { type: type, value: type === 'name' ? _bareName(value) : value, dept: dept || '' };
    switchTab('history');
}

// Rows currently displayed in the history timeline (person / post /
// PN focus, same order and filter as rendered) — the copy button
// copies exactly these. Department cards are not movements: empty.
var _currentHistoryRows = [];
function _setHistoryCopyRows(rows) {
    _currentHistoryRows = (rows || []).slice();
    var btn = document.getElementById('historyCopyBtn');
    if (btn) btn.disabled = _currentHistoryRows.length === 0;
}
function copyHistoryMovements() {
    var rows = _currentHistoryRows || [];
    if (!rows.length) {
        showToast('沒有紀錄可複製', 'warning');
        return;
    }
    var focusLabel = '';
    if (historyTarget.type === 'name') {
        focusLabel = _displayName(historyTarget.value);
    } else if (historyTarget.type === 'role') {
        // Current (canonical/display) title, not a retitle chain.
        focusLabel = _postDisplayLabel(
            getRoleKey(historyTarget.value, historyTarget.dept || ''));
    } else if (historyTarget.type === 'pn') {
        focusLabel = historyTarget.value || '';
    }
    var text = (typeof PostgldSync !== 'undefined' && PostgldSync.formatHistoryCopyText)
        ? PostgldSync.formatHistoryCopyText(rows, {
            focusType: historyTarget.type,
            focusLabel: focusLabel,
            nameOf: function(r) { return _displayName(r.name); } })
        : '';
    if (!text) {
        showToast('複製失敗：沒有可複製內容', 'error');
        return;
    }
    function done() { showToast('已複製 ' + rows.length + ' 筆', 'success'); }
    function fallback() {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        if (ok) done();
        else showToast('複製失敗，請再試一次', 'error');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, fallback);
    } else {
        fallback();
    }
}

function renderHistoryView() {
    if (!historyTarget.value) return;

    var focusNameEl = document.getElementById('currentFocusName');
    var focusTypeEl = document.getElementById('currentFocusType');
    var historyCountEl = document.getElementById('historyCount');
    var historyTitleEl = document.getElementById('historyPanelTitle');
    var historyTableContainerEl = document.getElementById('historyTableContainer');
    var deptMainPanelEl = document.getElementById('deptMainPanel');
    var tbody = document.getElementById('historyTableBody');
    if (!focusNameEl || !focusTypeEl || !historyCountEl || !historyTitleEl || !historyTableContainerEl || !deptMainPanelEl || !tbody) return;

    if (historyTarget.type === 'role') {
        var key = getRoleKey(historyTarget.value, historyTarget.dept || '');
        var isDeleted = _isPostObsolete(key);
        var displayChain = _postRetitleDisplayChain(key);
        var baseName = displayChain.length > 1
            ? displayChain.map(_postKeyLabel).join(' \u2192 ')
            : _postDisplayLabel(key);
        if (isDeleted) {
            focusNameEl.innerHTML = escapeHtml(baseName) + ' <span class="ml-2 inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-slate-100 text-slate-500 text-sm font-bold border border-slate-200 align-middle"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"></path></svg>已撤銷 (Obsolete)</span>';
        } else {
            focusNameEl.innerText = baseName;
        }
    } else {
        var nick = _personMapGet(personNicknames, historyTarget.value);
        var depStatus = historyTarget.type === 'name' ? _personDepartureStatus(historyTarget.value) : null;
        focusNameEl.innerHTML = escapeHtml(nick ? _displayName(historyTarget.value) + ' (' + nick + ')' : _displayName(historyTarget.value)) +
            (depStatus ? ' <span class="ml-2 inline-flex items-center px-2.5 py-0.5 rounded-md bg-amber-100 text-amber-800 text-sm font-bold border border-amber-200 align-middle">' +
                escapeHtml(_departureLabel({ movementType: 'Departure', departureReason: depStatus.reason })) +
                (depStatus.date ? ' · ' + escapeHtml(depStatus.date) : '') + '</span>' : '');
    }

    var focusTypeStr = '人物歷史追蹤';
    if (historyTarget.type === 'role') focusTypeStr = '崗位歷史追蹤';
    if (historyTarget.type === 'dept') focusTypeStr = '部門相關崗位與現職人員';
    if (historyTarget.type === 'pn') focusTypeStr = 'Posting Notice 內容';
    focusTypeEl.innerText = focusTypeStr;
    updateContactButton();
    updateSelectionRemarkPanel();
    updatePersonImagePanel();

    var supPanel = document.getElementById('supersessionAdminPanel');
    if (supPanel) {
        supPanel.classList.toggle('hidden', !isAdmin());
        if (isAdmin()) _renderSupersessionChain();
    }

    if (historyTarget.type === 'dept') {
        var deptRows = _getMemoHistoryDeptRows(historyTarget.value);
        historyTitleEl.innerText = '部門相關崗位與現職人員';
        historyCountEl.innerText = deptRows.length + ' 個崗位';
        _setHistoryCopyRows([]);
        historyTableContainerEl.classList.add('hidden');
        tbody.innerHTML = '';

        if (deptRows.length > 0) {
            var html = '<div class="grid grid-cols-1 md:grid-cols-2 gap-4">';
            for (var di = 0; di < deptRows.length; di++) {
                var dr = deptRows[di];
                var drObsolete = dr.isObsolete || _isPostObsolete(dr.to_post + '||' + dr.to_dept);
                html += '<div class="p-4 rounded-xl border ' + (drObsolete ? 'bg-slate-50 border-slate-200' : dr.isVacant ? 'bg-amber-50 border-amber-200' : 'bg-emerald-50 border-emerald-100') + '">' +
                    '<div class="font-bold ' + (drObsolete ? 'text-slate-500' : 'text-slate-800') + ' text-sm cursor-pointer hover:underline" onclick="viewHistory(\'role\', \'' + escapeJsHtml(dr.to_post) + '\', \'' + escapeJsHtml(dr.to_dept) + '\')">' + escapeHtml(dr.to_post) + ' (' + escapeHtml(dr.to_dept) + ')' + (drObsolete ? _obsoleteTagHtml(dr.to_post + '||' + dr.to_dept) : '') + '</div>' +
                    (dr.isVacant && !drObsolete
                        ? '<div class="text-amber-700 mt-2 text-sm font-semibold">空缺 Vacant</div>'
                        : '<div class="text-slate-600 mt-2 text-sm">現職人員：<span class="font-semibold ' + (drObsolete ? 'text-slate-500' : 'text-emerald-700') + ' cursor-pointer hover:underline" onclick="viewHistory(\'name\', \'' + escapeJsHtml(dr.name) + '\')">' + escapeHtml(_displayName(dr.name)) + '</span></div>') +
                    '<div class="text-[11px] text-slate-400 mt-2">生效日期：' + escapeHtml(dr.date) + ' ・ PN：<span class="cursor-pointer hover:underline" onclick="viewHistory(\'pn\', \'' + escapeJsHtml(dr.posting_notice) + '\')">' + escapeHtml(dr.posting_notice) + '</span></div>' +
                '</div>';
            }
            html += '</div>';
            deptMainPanelEl.innerHTML = html;
        } else {
            deptMainPanelEl.innerHTML = '<div class="text-slate-500 text-sm">沒有找到該部門的現職崗位資料。</div>';
        }
        deptMainPanelEl.classList.remove('hidden');
        return;
    }

    deptMainPanelEl.classList.add('hidden');
    deptMainPanelEl.innerHTML = '';
    historyTableContainerEl.classList.remove('hidden');
    historyTitleEl.innerText = '歷史時間軸 / 人物清單';

    var filtered = _getMemoHistoryRows();
    var derivedStatuses = (historyTarget.type === 'role' || historyTarget.type === 'name')
        ? _computeDerivedStatuses(filtered, historyTarget.type)
        : {};
    historyCountEl.innerText = filtered.length + ' 筆紀錄';
    _setHistoryCopyRows(filtered);
    tbody.innerHTML = '';

    var histRecIndexMap = new Map();
    for (var hri = 0; hri < records.length; hri++) histRecIndexMap.set(records[hri], hri);
    for (var hi = 0; hi < filtered.length; hi++) {
        var r = filtered[hi];
        var v = getValidationForRecordByIndex(histRecIndexMap.has(r) ? histRecIndexMap.get(r) : -1);
        var hns = '';
        var canonicalMov = null;
        if (typeof isNoticeSupersededByAdmin === 'function' && r.posting_notice) {
            var superByH = isNoticeSupersededByAdmin(r.posting_notice);
            if (superByH) hns = ' superseded-row';
            if (r.cancelledFlag) hns = ' cancelled-row';
        }
        // Check movement-level supersession for row styling
        if (!hns && typeof isMovementSupersededByLink === 'function') {
            canonicalMov = _resolveCanonicalMovement(r);
            if (canonicalMov && canonicalMov.movementId && isMovementSupersededByLink(canonicalMov.movementId)) {
                hns = ' superseded-row';
            }
        }
        if (derivedStatuses[hi] === 'valid') hns += ' history-active-row';
        if (derivedStatuses[hi] === 'future' && !hns) hns += ' history-future-row';
        var tr = document.createElement('tr');
        if (hns) tr.className = hns;
        tr.innerHTML =
            '<td class="px-6 py-4 font-bold ' + (historyTarget.type === 'name' ? 'text-slate-900' : 'text-blue-600 cursor-pointer hover:underline') + '"' + (historyTarget.type !== 'name' ? ' onclick="viewHistory(\'name\', \'' + escapeJsHtml(r.name) + '\')"' : '') + '>' + escapeHtml(_displayName(r.name)) + '</td>' +
            '<td class="px-6 py-4 text-xs">' +
                '<div class="mb-1">' +
                    '<button type="button" class="text-slate-500 hover:text-blue-600 hover:underline text-left" onclick="viewHistory(\'role\', \'' + escapeJsHtml(r.from_post) + '\', \'' + escapeJsHtml(r.from_dept) + '\')">' + escapeHtml(r.from_post || '-') + '</button>' + _obsoleteTagHtml(getRoleKey(r.from_post, r.from_dept)) +
                    '<span class="text-slate-400 mx-1">(</span><button type="button" class="text-slate-400 hover:text-blue-600 hover:underline" onclick="viewHistory(\'dept\', \'' + escapeJsHtml(r.from_dept) + '\')">' + escapeHtml(r.from_dept || '-') + '</button><span class="text-slate-400 mx-1">)</span>' +
                    '<span class="mx-2 text-blue-400">→</span>' +
                '</div>' +
                (_isDeparture(r)
                    ? '<div class="font-bold text-amber-700">' + escapeHtml(_departureLabel(r)) + _departureBadge(r) + '</div>'
                    : '<div>' +
                    '<button type="button" class="font-bold text-blue-700 hover:underline text-left" onclick="viewHistory(\'role\', \'' + escapeJsHtml(r.to_post) + '\', \'' + escapeJsHtml(r.to_dept) + '\')">' + escapeHtml(r.to_post || '-') + '</button>' + _obsoleteTagHtml(getRoleKey(r.to_post, r.to_dept)) +
                    '<span class="text-blue-600 mx-1">(</span><button type="button" class="text-blue-600 font-bold hover:underline" onclick="viewHistory(\'dept\', \'' + escapeJsHtml(r.to_dept) + '\')">' + escapeHtml(r.to_dept || '-') + '</button><span class="text-blue-600 mx-1">)</span>' +
                '</div>') +
            '</td>' +
            '<td class="px-6 py-4 text-xs font-mono">' + escapeHtml(r.date || '') + _renderDerivedStatusBadge(derivedStatuses[hi] || '') + '</td>' +
            '<td class="px-6 py-4 text-[10px] font-bold text-blue-500 cursor-pointer hover:underline" onclick="viewHistory(\'pn\', \'' + escapeJsHtml(r.posting_notice) + '\')">' + escapeHtml(r.posting_notice || '-') + ' ' + _renderNoticeStatusBadge(r.posting_notice, r) + '</td>' +
            '<td class="px-6 py-4 admin-only">' + renderValidationBadge(v.severity, v.overridden) + (v.issues && v.issues.length > 0 ? '<div class="text-[10px] text-slate-600 mt-1 leading-relaxed space-y-0.5">' + v.issues.map(function(iss) { return '<div>' + escapeHtml(iss.message) + '</div>'; }).join('') + '</div>' : '') + '</td>' +
            '<td class="px-6 py-4 flex gap-3">' +
                (isAdmin() ? '<button onclick="openEditModalByName(\'' + escapeJsHtml(r.name) + '\', \'' + escapeJsHtml(r.posting_notice) + '\')" class="text-blue-500 hover:underline text-xs">編輯</button>' +
                '<button onclick="deleteRecord(\'' + escapeJsHtml(r.name) + '\', \'' + escapeJsHtml(r.posting_notice) + '\')" class="text-red-500 hover:underline text-xs">刪除</button>' : '') +
            '</td>';
        tbody.appendChild(tr);
    }
}

function _renderDerivedStatusBadge(status) {
    if (!status) return '';
    var labels = {
        valid:  { label: 'VALID',  css: 'derived-active' },
        past:   { label: 'PAST',   css: 'derived-past' },
        future: { label: 'FUTURE', css: 'derived-future' }
    };
    var m = labels[status] || labels.past;
    return ' <span class="derived-status-badge ' + m.css + '">' + m.label + '</span>';
}

function _computeDerivedStatuses(filtered, targetType) {
    var statusMap = {};
    if (targetType !== 'role' && targetType !== 'name') return statusMap;
    var todayKey = (function() {
        var d = new Date();
        return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    })();

    var bestPastIdx = -1, bestPastDk = '', latestDepartureDk = '';
    var roleCanonical = (targetType === 'role' && historyTarget)
        ? _canonicalPostIdentity(getRoleKey(historyTarget.value, historyTarget.dept || ''))
        : '';
    for (var i = 0; i < filtered.length; i++) {
        var r = filtered[i];
        var dk = _cachedDateKey(r.date) || '';
        if (dk > todayKey) {
            statusMap[i] = 'future';
            continue;
        }
        if (r.supersededFlag || r.cancelledFlag) continue;
        if (typeof isNoticeSupersededByAdmin === 'function' && r.posting_notice) {
            if (isNoticeSupersededByAdmin(r.posting_notice)) continue;
        }
        // Check movement-level supersession links
        if (typeof isMovementSupersededByLink === 'function') {
            var cMov = _resolveCanonicalMovement(r);
            if (cMov && cMov.movementId && isMovementSupersededByLink(cMov.movementId)) continue;
        }
        // A departure ends tenure: it is never the VALID current holder,
        // and an earlier posting it ends is PAST.
        if (_isDeparture(r)) {
            if (dk > latestDepartureDk) latestDepartureDk = dk;
            continue;
        }
        // Defensive: role timeline is landing-only, so every row joins
        // here; a non-joining row (should one ever be passed in) ends
        // tenure like a departure and is never the VALID holder.
        if (roleCanonical) {
            var toK = getRoleKey(r.to_post, r.to_dept);
            var joinsHere = toK !== '||' &&
                _canonicalPostIdentity(toK) === roleCanonical;
            if (!joinsHere) {
                if (dk > latestDepartureDk) latestDepartureDk = dk;
                continue;
            }
        }
        if (dk > bestPastDk) {
            bestPastDk = dk;
            bestPastIdx = i;
        }
    }

    if (latestDepartureDk && latestDepartureDk >= bestPastDk) bestPastIdx = -1;
    for (var j = 0; j < filtered.length; j++) {
        if (statusMap[j]) continue;
        if (j === bestPastIdx) {
            statusMap[j] = 'valid';
        } else if (bestPastIdx >= 0) {
            statusMap[j] = 'past';
        }
    }

    return statusMap;
}

function _getMemoHistoryDeptRows(deptName) {
    // Department 現職 cards follow the 現任 rule at the as-of date:
    // latest landing <= as-of holds, unless that holder then left
    // (<= as-of) — then the post shows vacant, no fallback.
    var asOfDate = typeof getAsOfDateKey === 'function'
        ? getAsOfDateKey() : '99999999';
    var latestByRole = {};
    for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (r.supersededFlag || r.cancelledFlag) continue;
        var dk = _cachedDateKey(r.date || '');
        if (!dk || dk > asOfDate) continue;
        if (_isLandingRecord(r)) {
            var d = (r.to_dept || '').trim();
            var post = (r.to_post || '').trim();
            if (!post) continue;
            // Collapse alias titles / spelling variants into the one
            // post; the row belongs to the display dept (and stays
            // findable from any dept spelling / old dept name),
            // displayed under the display title.
            var canonical = _canonicalPostIdentity(post + '||' + d);
            var cParts = _splitPostKey(_postDisplayKey(post + '||' + d));
            var deptIdentity = _searchIdentityText(deptName);
            if (_searchIdentityText(d) !== deptIdentity &&
                _searchIdentityText(cParts.dept) !== deptIdentity) continue;
            var ex = latestByRole[canonical];
            if (!ex || _recordOrderKey(r) >= _recordOrderKey(ex)) {
                var clone = Object.assign({}, r);
                clone.to_post = cParts.title;
                clone.to_dept = cParts.dept;
                clone.isObsolete = _isPostObsolete(cParts.title + '||' + cParts.dept);
                clone.isVacant = false;
                clone._landingKind = _landingKindRecord(r);
                latestByRole[canonical] = clone;
            }
        }
    }
    // Leaving pass: latest lander's later leaving record vacates.
    Object.keys(latestByRole).forEach(function(canonical) {
        var holder = latestByRole[canonical];
        var leaving = null;
        for (var j = 0; j < records.length; j++) {
            var r = records[j];
            if (r.supersededFlag || r.cancelledFlag) continue;
            var dk = _cachedDateKey(r.date || '');
            if (!dk || dk > asOfDate) continue;
            if (!_samePerson(r.name, holder.name)) continue;
            if (_recordOrderKey(r) <= _recordOrderKey(holder)) continue;
            var fk = getRoleKey(r.from_post, r.from_dept);
            if (fk === '||' || _canonicalPostIdentity(fk) !== canonical) continue;
            var tk = getRoleKey(r.to_post, r.to_dept);
            var tkCanon = tk !== '||' ? _canonicalPostIdentity(tk) : '||';
            if (!_isLeavingRecord(r, canonical, tkCanon, holder._landingKind)) continue;
            if (!leaving || _recordOrderKey(r) >= _recordOrderKey(leaving)) leaving = r;
        }
        if (leaving && !holder.isObsolete) {
            holder.isVacant = true;
            holder.name = '';
            holder.date = leaving.date;
            holder.posting_notice = leaving.posting_notice;
        }
    });
    var rows = Object.values(latestByRole);
    rows.sort(function(a, b) { return (a.to_post || '').localeCompare(b.to_post || '', 'en') || (a.name || '').localeCompare(b.name || '', 'en'); });
    return rows;
}

function triggerImport() {
    if (!isAdmin()) return;
    document.getElementById('excelImport').click();
}

// Excel date cells arrive from SheetJS as serial numbers (or Date
// objects with cellDates). Convert by calendar arithmetic in UTC —
// a serial is a day count, not an instant, so no timezone can shift
// it. Text dates pass through unchanged.
function _excelDateText(value) {
    if (typeof value === 'number' && isFinite(value) && value > 0) {
        var utc = new Date(Date.UTC(1899, 11, 30) +
            Math.floor(value) * 86400000);
        return String(utc.getUTCDate()).padStart(2, '0') + '.' +
            String(utc.getUTCMonth() + 1).padStart(2, '0') + '.' +
            utc.getUTCFullYear();
    }
    if (value instanceof Date && !isNaN(value)) {
        var atUtcMidnight = value.getUTCHours() === 0 &&
            value.getUTCMinutes() === 0 && value.getUTCSeconds() === 0;
        var y = atUtcMidnight ? value.getUTCFullYear() : value.getFullYear();
        var m = (atUtcMidnight ? value.getUTCMonth() : value.getMonth()) + 1;
        var d = atUtcMidnight ? value.getUTCDate() : value.getDate();
        return String(d).padStart(2, '0') + '.' +
            String(m).padStart(2, '0') + '.' + y;
    }
    return value == null ? '' : String(value).trim();
}

async function importFromExcel(e) {
    if (!isAdmin()) return;
    const file = e.target.files[0];
    if (!file) return;

    try {
        await _loadClientLibrary(SHEETJS_SCRIPT_URL);
    } catch (err) {
        showToast('無法載入 Excel 匯入功能，請檢查網絡後重試。', 'error', 6000);
        e.target.value = '';
        return;
    }

    const reader = new FileReader();
    reader.onload = function(e) {
        const data = new Uint8Array(e.target.result);
        const workbook = XLSX.read(data, { type: 'array' });
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const imported = XLSX.utils.sheet_to_json(firstSheet);

        const cleaned = imported.map(item => {
            const split = splitPersonName(item['姓名 (Name)'] || item['Name'] || item.name || '');
            const title = _normaliseTitle(item['稱謂 (Title)'] || item['Title'] || item.title || '') || split.title;
            if (split.name && title) _setPersonTitle(split.name, title);
            var depImport = _departureInfo({
                movementType: item['紀錄類型 (Movement Type)'] || item['MovementType'] || item.movementType || '',
                departureReason: item['離職原因 (Departure Reason)'] || item['DepartureReason'] || item.departureReason || '',
                to_post: item['現職 (To Post)'] || item['To Post'] || item.to_post || item.toPost || '',
                to_dept: item['現部門 (To Dept)'] || item['To Dept'] || item.to_dept || item.toDept || ''
            });
            return {
            title: title,
            name: split.name,
            movementType: depImport.movementType,
            departureReason: depImport.departureReason,
            from_post: item['原職 (From Post)'] || item['From Post'] || item.from_post || item.fromPost || '',
            from_dept: item['原部門 (From Dept)'] || item['From Dept'] || item.from_dept || item.fromDept || '',
            to_post: depImport.movementType === 'Departure' ? '' : (item['現職 (To Post)'] || item['To Post'] || item.to_post || item.toPost || ''),
            to_dept: depImport.movementType === 'Departure' ? '' : (item['現部門 (To Dept)'] || item['To Dept'] || item.to_dept || item.toDept || ''),
            date: _excelDateText(item['生效日期'] || item['Date'] || item.date || ''),
            remark: item['備註 (Remark)'] || item['Remark'] || item.remark || '',
            posting_notice:
                item['PN No.'] ||
                item['Posting No.'] ||
                item['Posting Notice No.'] ||
                item['PN'] ||
                item.posting_notice ||
                item.postingNotice ||
                item.pn_no ||
                item.pnNo ||
                ''
            };
        });

        imported.forEach(item => {
            const personName = item['姓名 (Name)'] || item['Name'] || item.name || '';
            const personRemark = item['人物備註'] || item['Person Remark'] || item['Person Note'] || '';
            if (personName && personRemark) _personMapSet(personNotes, personName, personRemark);

            const fromPost = item['原職 (From Post)'] || item['From Post'] || item.from_post || item.fromPost || '';
            const fromDept = item['原部門 (From Dept)'] || item['From Dept'] || item.from_dept || item.fromDept || '';
            const toPost = item['現職 (To Post)'] || item['To Post'] || item.to_post || item.toPost || '';
            const toDept = item['現部門 (To Dept)'] || item['To Dept'] || item.to_dept || item.toDept || '';
            const fromRoleRemark = item['原崗位備註'] || item['From Role Remark'] || '';
            const toRoleRemark = item['現崗位備註'] || item['To Role Remark'] || '';

            if (fromPost && fromRoleRemark) _postMapSet(roleNotes, getRoleKey(fromPost, fromDept), fromRoleRemark);
            if (toPost && toRoleRemark) _postMapSet(roleNotes, getRoleKey(toPost, toDept), toRoleRemark);
        });

        const colleagueSheetName = workbook.SheetNames.find(name => name === 'Colleagues');
        if (colleagueSheetName) {
            const colleagueRows = XLSX.utils.sheet_to_json(workbook.Sheets[colleagueSheetName]);
            colleagueRows.forEach(row => {
                const personSplit = splitPersonName(row['姓名 (Name)'] || row['Name'] || '');
                const personName = personSplit.name;
                const personTitle = _normaliseTitle(row['稱謂 (Title)'] || row['Title'] || row.title || '') || personSplit.title;
                if (personName && personTitle) _setPersonTitle(personName, personTitle);
                const personRemark = row['人物備註'] || row['Person Remark'] || row['Person Note'] || '';
                const photoData = combineExcelSafeText(row, '人物相片資料_');
                if (personName && personRemark) _personMapSet(personNotes, personName, personRemark);
                if (personName && photoData) { _personMapSet(personImages, personName, photoData); _markPhotoDirty(personName); }
            });
        }

        const photoSheetName = workbook.SheetNames.find(name => name === 'PersonPhotos');
        if (photoSheetName) {
            const photoRows = XLSX.utils.sheet_to_json(workbook.Sheets[photoSheetName]);
            photoRows.forEach(row => {
                const personName = row['姓名 (Name)'] || row['Name'] || '';
                const photoData = combineExcelSafeText(row, '人物相片資料_') || row['人物相片'] || row['Person Photo'] || '';
                if (personName && photoData) { _personMapSet(personImages, personName, photoData); _markPhotoDirty(personName); }
            });
        }

        localStorage.setItem('sys_person_notes_pro', JSON.stringify(personNotes));
        localStorage.setItem('sys_role_notes_pro', JSON.stringify(roleNotes));
        localStorage.setItem('sys_person_images_pro', JSON.stringify(personImages));

        // Prepend cleaned records with metadata to existing records
        var oldRecords = records;
        records = cleaned.map(function(r) {
            r.posting_notice = r.posting_notice || r.postingNotice || r.pn_no || r.pnNo || '';
            return r;
        });

        if (typeof ensureRecordMeta === 'function') {
            for (var ic = 0; ic < records.length; ic++) {
                records[ic] = ensureRecordMeta(records[ic], 'excel-import');
                recordAuditEvent('IMPORT_EXCEL', records[ic], { performedBy: 'import', snapshot: null });
            }
        }

        records = records.concat(oldRecords);
        saveAndSync();
        updateUndoButton();
        showToast('成功匯入 ' + cleaned.length + ' 筆紀錄！', 'success');
        switchTab('database');
        e.target.value = '';
    };
    reader.readAsArrayBuffer(file);
}

async function exportToExcel() {
    if (!isAdmin()) return;
    try {
        await _loadClientLibrary(SHEETJS_SCRIPT_URL);
        const normalizedRecords = (records || []).map(r => ({
            name: r.name || '',
            from_post: r.from_post || '',
            from_dept: r.from_dept || '',
            to_post: _isDeparture(r) ? '' : (r.to_post || ''),
            to_dept: _isDeparture(r) ? '' : (r.to_dept || ''),
            date: r.date || '',
            remark: r.remark || '',
            posting_notice: r.posting_notice || r.postingNotice || r.pn_no || r.pnNo || '',
            movementType: _departureInfo(r).movementType,
            departureReason: _departureInfo(r).departureReason
        }));

        const recordRows = normalizedRecords.map(r => ({
            '稱謂 (Title)': _normaliseTitle(r.title) || _personTitle(r.name) || '',
            '姓名 (Name)': _bareName(r.name),
            '原職 (From Post)': r.from_post,
            '原部門 (From Dept)': r.from_dept,
            '原崗位備註': _postRoleNote(getRoleKey(r.from_post, r.from_dept)),
            '現職 (To Post)': r.to_post,
            '現部門 (To Dept)': r.to_dept,
            '現崗位備註': r.movementType === 'Departure' ? '' : _postRoleNote(getRoleKey(r.to_post, r.to_dept)),
            '紀錄類型 (Movement Type)': r.movementType,
            '離職原因 (Departure Reason)': r.departureReason,
            '生效日期': r.date,
            '備註 (Remark)': r.remark,
            'PN No.': r.posting_notice
        }));

        const colleagueNames = Array.from(new Set([
            ...normalizedRecords.map(r => _bareName(r.name)).filter(Boolean),
            ...Object.keys(personNotes || {}).map(n => _bareName(n)),
            ...Object.keys(personImages || {}).map(n => _bareName(n))
        ])).sort((a, b) => a.localeCompare(b, 'en'));

        const colleagueRows = colleagueNames.map(name => {
            const imgData = _personPhotoSrc(name, 'full') || '';
            const imgChunks = splitExcelSafeText(imgData, 30000);
            const row = {
                '稱謂 (Title)': _personTitle(name) || '',
                '姓名 (Name)': name,
                '人物備註': _personMapGet(personNotes, name) || '',
                '人物相片檔名': imgData ? `${name}.jpg` : ''
            };
            imgChunks.forEach((chunk, idx) => {
                row[`人物相片資料_${idx + 1}`] = chunk;
            });
            return row;
        });

        const postState = new Map();
        const chronoRecords = [...records].sort((a, b) =>
            (parseDateKey(a.date) || '').localeCompare(parseDateKey(b.date) || '')
        );
        chronoRecords.forEach(r => {
            // Post-state dedupes by post identity: spelling variants
            // and alias titles are one post, shown under the display
            // spelling. Records sheet above keeps original strings.
            const fromKey = getRoleKey(r.from_post, r.from_dept);
            const toKey = getRoleKey(r.to_post, r.to_dept);
            // Latest landing holds, unless that holder then left
            // the post — then vacant, no fallback (現任 rule).
            var fromCanon = fromKey !== '||' ? _canonicalPostIdentity(fromKey) : '||';
            var toCanon = toKey !== '||' ? _canonicalPostIdentity(toKey) : '||';
            var fromState = fromCanon !== '||' ? postState.get(fromCanon) : null;
            if (fromState && fromState.status === 'occupied' &&
                _samePerson(r.name, fromState.holder) &&
                _isLeavingRecord(r, fromCanon, toCanon, fromState.kind)) {
                postState.set(fromCanon, { status: 'vacant', holder: '', record: r, displayKey: fromState.displayKey });
            } else if (fromCanon !== '||' && !postState.has(fromCanon)) {
                postState.set(fromCanon, { status: 'vacant', holder: '', record: r, displayKey: _postDisplayKey(fromKey) });
            }
            if (_isLandingRecord(r) && toCanon !== '||') postState.set(toCanon, { status: 'occupied', holder: r.name, record: r, kind: _landingKindRecord(r), displayKey: _postDisplayKey(toKey) });
        });

        const allPostIdentities = new Set([...postState.keys(),
            ...Object.keys(roleNotes||{}).map(k => _canonicalPostIdentity(k)),
            ...Object.keys(postOverrides||{}).map(k => _canonicalPostIdentity(k))]);
        allPostIdentities.delete('');

        const postRows = [...allPostIdentities].map(identity => {
            const computed = postState.get(identity) || { status: 'vacant', holder: '' };
            const storedKey = Object.keys(roleNotes || {})
                .concat(Object.keys(postOverrides || {}))
                .find(k => _canonicalPostIdentity(k) === identity);
            const displayKey = computed.displayKey ||
                _postDisplayMap()[identity] || storedKey || identity;
            const parts = _splitPostKey(displayKey);
            const post = parts.title || '';
            const dept = parts.dept || '';
            let status = computed.status;
            if (_isPostObsolete(displayKey)) status = 'deleted';
            let note = _postRoleNote(displayKey);
            return {
                '職位 (Post)': post,
                '部門 (Department)': dept,
                '狀態 (Status)': status,
                '現任 (Holder)': status === 'occupied' ? _displayName(computed.holder) : '',
                '崗位備註 (Remark)': note
            };
        });

        const recordsWs = XLSX.utils.json_to_sheet(recordRows.length ? recordRows : [{
            '稱謂 (Title)': '',
            '姓名 (Name)': '',
            '原職 (From Post)': '',
            '原部門 (From Dept)': '',
            '原崗位備註': '',
            '現職 (To Post)': '',
            '現部門 (To Dept)': '',
            '現崗位備註': '',
            '紀錄類型 (Movement Type)': '',
            '離職原因 (Departure Reason)': '',
            '生效日期': '',
            '備註 (Remark)': '',
            'PN No.': ''
        }]);

      // Convert 「生效日期」 from text into genuine Excel date cells.
var effectiveDateColumn = 10; // after 稱謂 + 紀錄類型 + 離職原因, zero-based
var effectiveDateHeader = '生效日期';

for (var i = 0; i < recordRows.length; i++) {
    var sourceDate = recordRows[i][effectiveDateHeader];

    if (!sourceDate) continue;

    // Accept YYYY-MM-DD and the legacy D.M.YYYY / DD.MM.YYYY formats.
    var iso = normaliseEffectiveDate(sourceDate);
    var parts = iso.split('-');

    // Construct locally to avoid a Hong Kong/UTC one-day date shift.
    var excelDate = new Date(
        Number(parts[0]),
        Number(parts[1]) - 1,
        Number(parts[2])
    );

    // Row 1 is the Excel header, so first data row uses zero-based row 1.
    var cellAddress = XLSX.utils.encode_cell({
        r: i + 1,
        c: effectiveDateColumn
    });

    recordsWs[cellAddress] = {
        t: 'd',
        v: excelDate,
        z: 'dd.mm.yyyy'
    };
}

        const colleaguesWs = XLSX.utils.json_to_sheet(colleagueRows.length ? colleagueRows : [{
            '稱謂 (Title)': '',
            '姓名 (Name)': '',
            '人物備註': '',
            '人物相片檔名': '',
            '人物相片資料_1': ''
        }]);

        const postsWs = XLSX.utils.json_to_sheet(postRows.length ? postRows : [{
            '職位 (Post)': '',
            '部門 (Department)': '',
            '狀態 (Status)': '',
            '現任 (Holder)': '',
            '崗位備註 (Remark)': ''
        }]);

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, recordsWs, 'Records');
        XLSX.utils.book_append_sheet(wb, colleaguesWs, 'Colleagues');
        XLSX.utils.book_append_sheet(wb, postsWs, 'Posts');
        XLSX.writeFile(wb, `_Posting_Export_${new Date().toISOString().slice(0,10)}.xlsx`, {
          cellDates: true
        });
        addLog('Excel 已成功導出。', 'info');
    } catch (err) {
        console.error('exportToExcel error:', err);
        showToast('導出 Excel 失敗：' + (err && err.message ? err.message : String(err)), 'error', 6000);
    }
}

function deleteRecord(name, pn) {
    if (!isAdmin()) return;
    var idx = records.findIndex(function(r) { return (r.name || '') === name && (r.posting_notice || '') === pn; });
    if (idx < 0) return;
    if (confirm('確定要刪除 ' + name + ' 於 ' + pn + ' 的調動紀錄嗎？')) {
        if (typeof ensureRecordMeta === 'function') {
            var snap = JSON.parse(JSON.stringify(records[idx]));
            recordAuditEvent('DELETE', snap, {
                performedBy: 'admin',
                snapshot: snap
            });
        }
        records.splice(idx, 1);
        _markAllDirty();
        _invalidateAllCaches();
        // Rebuild canonical stores NOW, before any render: occupancy
        // replays MovementStore, so rendering first (store still
        // holding the deleted movement) caches a ghost holder.
        // Deletes are rare; the ~150ms seed is acceptable here.
        if (typeof syncCanonicalStores === 'function') {
            syncCanonicalStores(records, { skipMetadataPersist: true });
        }
        saveAndSync();
        if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
        _renderVisibleTab();
        updateUndoButton();
        addLog('已刪除 ' + name + ' 的紀錄', 'info');
    }
}

function openEditModalByName(name, pn) {
    if (!isAdmin()) return;
    const idx = records.findIndex(r => (r.name || '') === name && (r.posting_notice || '') === pn);
    if (idx === -1) return;
    const r = records[idx];
    document.getElementById('editIndex').value = idx;
    var editTitleEl = document.getElementById('editTitle');
    if (editTitleEl) editTitleEl.value = _normaliseTitle(r.title) || _personTitle(r.name) || '';
    document.getElementById('editName').value = _bareName(r.name);
    document.getElementById('editFromPost').value = r.from_post;
    document.getElementById('editFromDept').value = r.from_dept;
    var depEdit = _departureInfo(r);
    var editTypeEl = document.getElementById('editMovementType');
    if (editTypeEl) editTypeEl.value = depEdit.movementType;
    var editReasonEl = document.getElementById('editDepartureReason');
    if (editReasonEl && depEdit.departureReason) editReasonEl.value = depEdit.departureReason;
    document.getElementById('editToPost').value = depEdit.movementType === 'Departure' ? '' : r.to_post;
    document.getElementById('editToDept').value = depEdit.movementType === 'Departure' ? '' : r.to_dept;
    _syncDepartureForm('edit');
    document.getElementById('editDate').value = r.date;
    document.getElementById('editPN').value = r.posting_notice;
    document.getElementById('editRemark').value = r.remark;
    document.getElementById('editModal').classList.remove('hidden');
}

function saveEdit() {
    if (!isAdmin()) return;
    var idx = parseInt(document.getElementById('editIndex').value, 10);
    if (isNaN(idx) || idx < 0 || idx >= records.length) return;

    var editSplit = splitPersonName(document.getElementById('editName').value);
    var newRec = {
        title: _normaliseTitle(document.getElementById('editTitle')?.value || '') || editSplit.title,
        name: editSplit.name,
        from_post: document.getElementById('editFromPost').value,
        from_dept: document.getElementById('editFromDept').value,
        to_post: document.getElementById('editToPost').value,
        to_dept: document.getElementById('editToDept').value,
        date: document.getElementById('editDate').value,
        posting_notice: document.getElementById('editPN').value,
        remark: document.getElementById('editRemark').value
    };
    Object.assign(newRec, _readDepartureForm('edit'));
    _normaliseDepartureRecord(newRec);

    try {
        newRec.dateISO = normaliseEffectiveDate(newRec.date);
        newRec.date = formatEffectiveDate(newRec.dateISO);
    } catch (e) {
        newRec.dateISO = '';
    }
    // Explicit title field: latest wins, clearing clears the colleague title.
    _setPersonTitle(newRec.name, newRec.title, true);

    if (typeof ensureRecordMeta === 'function') {
        var oldSnap = JSON.parse(JSON.stringify(records[idx]));
        var changedFields = _diffFields(oldSnap, newRec);
        stampRecordMeta(records[idx], 'admin', '');
        Object.assign(records[idx], newRec);
        records[idx]._updatedAt = new Date().toISOString();
        records[idx]._updatedBy = 'admin';
        recordAuditEvent('EDIT', records[idx], {
            performedBy: 'admin',
            snapshot: oldSnap,
            fieldsChanged: changedFields,
            before: _pickFields(oldSnap, changedFields),
            after: _pickFields(records[idx], changedFields)
        });
    } else {
        records[idx] = newRec;
    }

    saveAndSync(true);
    closeEditModal();
    _markAllDirty();
    if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
    else if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
    else if (_currentTab === 'history' && historyTarget && historyTarget.value) _scheduleRender('hist', renderHistoryView);
    updateUndoButton();
}

function closeEditModal() { document.getElementById('editModal').classList.add('hidden'); }

function saveAndSync(skipMetadataPersist) {
    localStorage.setItem('sys_posting_records_pro', JSON.stringify(records));
    setSyncStatus('draft');
    _markAllDirty();
    _invalidateAllCaches();

    _scheduleCanonicalSync(skipMetadataPersist);
}

function _saveLocalOnly() {
    localStorage.setItem('sys_posting_records_pro', JSON.stringify(records));
    setSyncStatus('draft');
    _markAllDirty();
    _invalidateAllCaches();
}

function _saveAndAutoSyncSheets() {
    saveAndSync();
    var gdriveUrl = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
    if (gdriveUrl && gdriveUrl.includes('script.google.com')) {
        _scheduleIdle(function() { saveAllToSheets(); });
    }
}

function clearAllRecords() {
    if (!isAdmin()) return;
    if (confirm("確定清空數據庫？這無法還原。")) {
        if (typeof recordBulkAuditEvent === 'function') {
            recordBulkAuditEvent('DELETE', records.length, 'admin', 'manual');
        }
        records = [];
        _markAllDirty();
        _invalidateAllCaches();
        if (typeof syncCanonicalStores === 'function') {
            syncCanonicalStores(records, { skipMetadataPersist: true });
        }
        saveAndSync();
        updateUndoButton();
        _scheduleRender('db', renderDatabaseTable);
    }
}

_onDocumentReady(function() {
    const el = document.getElementById('gdriveLink');
    if (el && !el.value) el.value = "https://docs.google.com/spreadsheets/d/1peldK8LUPpjXtJy0jzfp_xy7kaPaPKcY4nAcd92JKjQ/edit?usp=sharing";
});

document.addEventListener('keydown', function(e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        var activeEl = document.activeElement;
        if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) return;
        e.preventDefault();
        if (typeof undoLastAction === 'function') undoLastAction();
    }
    if (e.key === 'Escape') {
        var issuePanel = document.getElementById('issuePanel');
        if (issuePanel && issuePanel.classList.contains('open')) {
            closeIssuePanel();
        }
    }
});

function savePagePwd() {
    const pwd = document.getElementById('settingPagePwd').value.trim();
    if(pwd) {
        localStorage.setItem('sys_page_pwd', pwd);
        addLog("已設定網頁鎖定密碼", "info");
        showToast("網頁密碼已設定。下次重新整理頁面時將會要求輸入密碼。", 'success', 5000);
    } else {
        localStorage.removeItem('sys_page_pwd');
        addLog("已移除網頁鎖定密碼", "info");
        showToast("已解除網頁鎖定。", 'info');
    }
}

function saveApiPwd() {
    const pwd = document.getElementById('settingApiPwd').value.trim();
    localStorage.setItem('sys_api_pwd', pwd);
    addLog("已儲存 Apps Script 密碼", "info");
}

function saveAdminPwd() {
    const pwd = document.getElementById('settingAdminPwd').value.trim();
    if (pwd) {
        localStorage.setItem('sys_admin_pwd', pwd);
        addLog("已設定管理員密碼", "info");
        showToast("管理員密碼已更新。", 'success', 5000);
    } else {
        localStorage.removeItem('sys_admin_pwd');
        addLog("已移除管理員密碼", "info");
        showToast("已清除管理員密碼。", 'info');
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  ADMIN — SUPERSESSION CHAIN MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════

function linkSupersession() {
    if (!isAdmin()) return;
    var superPn = (document.getElementById('supersedingPnInput')?.value || '').trim();
    var subPn   = (document.getElementById('supersededPnInput')?.value || '').trim();
    if (!superPn || !subPn) { showToast('請填寫兩個 PN。', 'warning'); return; }
    if (superPn.replace(/\s+/g,'') === subPn.replace(/\s+/g,'')) { showToast('不能自己取代自己。', 'warning'); return; }

    var result = typeof registerNoticeSupersession === 'function'
        ? registerNoticeSupersession(superPn, subPn, 'admin')
        : null;
    if (result) {
        showToast('PN ' + superPn + ' 已標記為取代 PN ' + subPn, 'success');
        addLog('Supersession linked: PN ' + superPn + ' supersedes PN ' + subPn, 'info');
    } else {
        showToast('連結失敗。請確認兩個 PN 都存在。', 'error');
        return;
    }

    _markAllDirty();
    _invalidateAllCaches();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();

    _scheduleCanonicalSync(false);

    _renderVisibleTab();
    _renderSupersessionChain();
}

function unlinkSupersession(pnRaw) {
    if (!isAdmin()) return;
    if (typeof unlinkNoticeSupersession !== 'function') return;
    var result = unlinkNoticeSupersession(pnRaw);

    if (!result || !result.deleted) {
        showToast('找不到 PN ' + pnRaw + ' 的取代連結', 'warning');
        _renderSupersessionChain();
        return;
    }

    // Also clean up ALL corresponding movement-level links in this notice
    if (typeof _movementSupersessionLinks === 'object' && typeof MovementStore !== 'undefined') {
        for (var mi = 0; mi < MovementStore.length; mi++) {
            var mn = MovementStore[mi];
            var movPn = NoticeStore[mn.noticeId] ? NoticeStore[mn.noticeId].noticeNumber : '';
            if (movPn === pnRaw) {
                if (typeof unlinkMovementSupersession === 'function') {
                    unlinkMovementSupersession(mn.movementId);
                }
                mn.supersededFlag = false;
            }
        }
    }

    // Force immediate notice status recompute
    if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();

    showToast('已清除 PN ' + pnRaw + ' 的取代連結 (' + result.removedEdges + ' edges)', 'info');
    addLog('Supersession unlinked: ' + pnRaw, 'info');

    _markAllDirty();
    _invalidateAllCaches();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();

    _scheduleCanonicalSync(false);

    _renderVisibleTab();
    _renderSupersessionChain();
}

function _renderSupersessionChain() {
    var container = document.getElementById('supersessionChainContainer');
    if (!container) return;

    if (!historyTarget || !historyTarget.value) {
        container.innerHTML = '';
        return;
    }

    var scope = getSupersessionScopeForHistoryTarget();
    if (!scope) {
        container.innerHTML = '';
        return;
    }

    var hasNoticeLinks = (typeof _supersessionLinks === 'object' && Object.keys(_supersessionLinks).length > 0);
    var hasMovementLinks = (typeof _movementSupersessionLinks === 'object' && Object.keys(_movementSupersessionLinks).length > 0);

    var html = '<div class="space-y-2 mt-3">';
    var seen = {};
    var renderedCount = 0;

    // Show notice-level links filtered to scope
    if (hasNoticeLinks && typeof NoticeStore !== 'undefined') {
        var nlinks = Object.keys(_supersessionLinks);
        for (var ni = 0; ni < nlinks.length; ni++) {
            var nid = nlinks[ni];
            if (seen['n_' + nid]) continue;
            var nlink = _supersessionLinks[nid];
            if (!nlink.supersededByNoticeId && !nlink.supersedesNoticeIds.length) continue;

            var noticeNumber = (NoticeStore[nid] || {}).noticeNumber || nid;
            var superById = nlink.supersededByNoticeId;
            var superPnum = superById ? ((NoticeStore[superById] || {}).noticeNumber || '') : '';
            var supersedesNids = nlink.supersedesNoticeIds || [];

            var isRelated = scope.relatedNoticeIds.indexOf(nid) >= 0 ||
                            scope.relatedNoticeNumbers.indexOf(noticeNumber) >= 0 ||
                            (superById && (scope.relatedNoticeIds.indexOf(superById) >= 0)) ||
                            (superPnum && (scope.relatedNoticeNumbers.indexOf(superPnum) >= 0));

            if (!isRelated) {
                for (var nj = 0; nj < supersedesNids.length; nj++) {
                    if (scope.relatedNoticeIds.indexOf(supersedesNids[nj]) >= 0) { isRelated = true; break; }
                    var sNum = (NoticeStore[supersedesNids[nj]] || {}).noticeNumber || '';
                    if (sNum && scope.relatedNoticeNumbers.indexOf(sNum) >= 0) { isRelated = true; break; }
                }
            }

            if (!isRelated) continue;

            seen['n_' + nid] = true;
            renderedCount++;
            html += '<div class="p-2 bg-white rounded-lg border border-slate-200">';
            html += '<span class="text-[11px] font-bold text-slate-700">PN ' + escapeHtml(noticeNumber) + '</span>';
            if (superById) {
                html += '<span class="text-[10px] text-slate-400 ml-2">← <span class="font-bold text-amber-600">PN ' + escapeHtml(superPnum || superById) + '</span></span>';
            }
            if (supersedesNids && supersedesNids.length > 0) {
                html += '<div class="text-[10px] text-slate-500 mt-1 ml-1">取代：';
                for (nj = 0; nj < supersedesNids.length; nj++) {
                    var snid = supersedesNids[nj];
                    seen['n_' + snid] = true;
                    var sn = (NoticeStore[snid] || {}).noticeNumber || snid;
                    html += '<span class="font-bold text-indigo-600">PN ' + escapeHtml(sn) + '</span>';
                    if (nj < supersedesNids.length - 1) html += ', ';
                }
                html += '</div>';
            }
            html += '<button onclick="unlinkSupersession(\'' + escapeJsHtml(noticeNumber) + '\')" class="text-[10px] font-bold text-red-500 hover:text-red-700 ml-2">✕</button>';
            html += '</div>';
        }
    }

    // Show movement-level links filtered to scope
    if (hasMovementLinks && typeof MovementStore !== 'undefined') {
        var mlinks = Object.keys(_movementSupersessionLinks);
        var hasRenderableMov = false;
        for (var mi = 0; mi < mlinks.length; mi++) {
            var movId = mlinks[mi];
            if (seen['m_' + movId]) continue;
            var mlink = _movementSupersessionLinks[movId];
            if (!mlink.supersededByMovementId) continue;

            var superMovId = mlink.supersededByMovementId;
            var isRelated = scope.relatedMovementIds.indexOf(movId) >= 0 ||
                            scope.relatedMovementIds.indexOf(superMovId) >= 0;

            // Also check if either movement's notice is in scope
            if (!isRelated) {
                var checkMov = null, checkSuper = null;
                for (var ix = 0; ix < MovementStore.length; ix++) {
                    if (MovementStore[ix].movementId === movId) checkMov = MovementStore[ix];
                    if (MovementStore[ix].movementId === superMovId) checkSuper = MovementStore[ix];
                }
                if (checkMov && checkMov.noticeId && scope.relatedNoticeIds.indexOf(checkMov.noticeId) >= 0) isRelated = true;
                if (checkSuper && checkSuper.noticeId && scope.relatedNoticeIds.indexOf(checkSuper.noticeId) >= 0) isRelated = true;
            }

            if (!isRelated) continue;

            seen['m_' + movId] = true;
            if (!hasRenderableMov) {
                html += '<div class="text-[10px] font-bold text-emerald-600 uppercase mt-3 mb-1">Movement-level</div>';
                hasRenderableMov = true;
            }
            renderedCount++;

            var subMov = null, superMov = null;
            for (ix = 0; ix < MovementStore.length; ix++) {
                if (MovementStore[ix].movementId === movId) subMov = MovementStore[ix];
                if (MovementStore[ix].movementId === superMovId) superMov = MovementStore[ix];
            }

            var subName = subMov ? ((PersonStore[subMov.personId] || {}).name || '?') : movId;
            var superName = superMov ? ((PersonStore[superMov.personId] || {}).name || '?') : superMovId;
            var subPN = subMov ? ((NoticeStore[subMov.noticeId] || {}).noticeNumber || '') : '';
            var superPN = superMov ? ((NoticeStore[superMov.noticeId] || {}).noticeNumber || '') : '';

            html += '<div class="p-2 bg-white rounded-lg border border-emerald-200">' +
                '<div class="flex justify-between items-center">' +
                    '<span class="text-[10px] font-bold text-slate-600">' + escapeHtml(subName) + ' ↻</span>' +
                    '<span class="text-[9px] text-slate-400">' + escapeHtml(subPN) + '</span>' +
                '</div>' +
                '<div class="text-[10px] text-emerald-600 mt-0.5">← 被 <span class="font-bold">' + escapeHtml(superName) + '</span> 取代' +
                    ' <span class="text-[9px] text-slate-400">' + escapeHtml(superPN) + '</span></div>' +
                '<button onclick="unlinkMovementSupersessionUI(\'' + escapeJsHtml(movId) + '\')" class="text-[9px] font-bold text-red-500 hover:text-red-700 mt-1">✕ 移除</button>' +
            '</div>';
        }
    }

    html += '</div>';

    if (renderedCount === 0) {
        container.innerHTML = '<div class="text-[10px] text-slate-400 italic">沒有與此選定對象相關的 supersession 記錄</div>';
    } else {
        container.innerHTML = html;
    }
}

function getSupersessionScopeForHistoryTarget() {
    if (!historyTarget || !historyTarget.value) return null;

    var relatedNoticeIds = [];
    var relatedNoticeNumbers = [];
    var relatedMovementIds = [];
    var movements = [];

    if (historyTarget.type === 'name' && typeof findMovementsByPersonName === 'function') {
        movements = findMovementsByPersonName(historyTarget.value);
    } else if (historyTarget.type === 'role' && typeof findMovementsByRole === 'function') {
        movements = findMovementsByRole(historyTarget.value, historyTarget.dept || '');
    } else if (historyTarget.type === 'pn' && typeof findMovementsByNotice === 'function') {
        movements = findMovementsByNotice(historyTarget.value);
    }

    // Also include movements from filtered records if canonical lookups are unavailable
    if (movements.length === 0) {
        var filtered = typeof _getMemoHistoryRows === 'function' ? _getMemoHistoryRows() : [];
        for (var f = 0; f < filtered.length; f++) {
            var r = filtered[f];
            var cMov = _resolveCanonicalMovement(r);
            if (cMov) movements.push(cMov);
        }
    }

    var seenNids = {}, seenMovs = {};
    for (var i = 0; i < movements.length; i++) {
        var m = movements[i];
        if (m.movementId && !seenMovs[m.movementId]) {
            seenMovs[m.movementId] = true;
            relatedMovementIds.push(m.movementId);
        }
        if (m.noticeId && !seenNids[m.noticeId]) {
            seenNids[m.noticeId] = true;
            relatedNoticeIds.push(m.noticeId);
            var notice = NoticeStore[m.noticeId];
            if (notice && notice.noticeNumber && relatedNoticeNumbers.indexOf(notice.noticeNumber) < 0) {
                relatedNoticeNumbers.push(notice.noticeNumber);
            }
        }
    }

    return {
        relatedMovementIds: relatedMovementIds,
        relatedNoticeIds: relatedNoticeIds,
        relatedNoticeNumbers: relatedNoticeNumbers
    };
}

function linkMovementSupersessionUI() {
    if (!isAdmin()) return;
    if (typeof registerMovementSupersession !== 'function') {
        showToast('Movement-level supersession not available', 'warning');
        return;
    }
    var superInput = document.getElementById('supersedingPnInput');
    var subInput = document.getElementById('supersededPnInput');
    if (!superInput || !subInput) return;
    var superPn = superInput.value.trim();
    var subPn = subInput.value.trim();
    if (!superPn || !subPn) { showToast('請填寫兩個 PN', 'warning'); return; }
    if (!historyTarget || historyTarget.type !== 'name' || !historyTarget.value) {
        showToast('請先選定一個人物以識別 movement record', 'warning');
        return;
    }
    var supersedingMovs = typeof findMovementsByNotice === 'function' ? findMovementsByNotice(superPn) : [];
    var supersededMovs = typeof findMovementsByNotice === 'function' ? findMovementsByNotice(subPn) : [];
    supersedingMovs = supersedingMovs.filter(function(m) { return (PersonStore[m.personId] || {}).name === historyTarget.value; });
    supersededMovs = supersededMovs.filter(function(m) { return (PersonStore[m.personId] || {}).name === historyTarget.value; });
    if (supersedingMovs.length === 0 || supersededMovs.length === 0) {
        showToast('找不到對應的 movement record', 'warning');
        return;
    }
    var linked = 0;
    for (var si = 0; si < supersededMovs.length; si++) {
        for (var sj = 0; sj < supersedingMovs.length; sj++) {
            var result = registerMovementSupersession(supersedingMovs[sj].movementId, supersededMovs[si].movementId, 'admin', 'Manual link by admin');
            if (result) linked++;
        }
    }
    showToast('已建立 ' + linked + ' 條 movement-level 取代連結', 'success');
    // Force immediate notice status recompute
    if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
    _markAllDirty();
    _invalidateAllCaches();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();
    _scheduleCanonicalSync(false);
    _renderSupersessionChain();
    _renderVisibleTab();
}

function unlinkMovementSupersessionUI(movementId) {
    if (!isAdmin()) return;
    if (typeof unlinkMovementSupersession !== 'function') return;
    unlinkMovementSupersession(movementId);

    // Clear remark-based superseded flag on the movement so it doesn't re-trigger
    for (var mi = 0; mi < MovementStore.length; mi++) {
        if (MovementStore[mi].movementId === movementId) {
            MovementStore[mi].supersededFlag = false;
            break;
        }
    }

    // Force immediate notice status recompute
    if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
    showToast('已移除 movement-level 取代連結', 'info');
    _markAllDirty();
    _invalidateAllCaches();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();
    _scheduleCanonicalSync(false);
    _renderVisibleTab();
    _renderSupersessionChain();
}

function unlockPage() {
    const input = document.getElementById('pagePasswordInput').value.trim();
    const saved = localStorage.getItem('sys_page_pwd');

    if (input === 'RESET' || input === saved) {
        const ov = document.getElementById('passwordOverlay');
        ov.classList.add('hidden');
        ov.classList.add('pointer-events-none');
        ov.style.display = 'none';
        document.body.style.overflow = '';
        var initialTab = _currentTab || 'current';
        _currentTab = null;
        switchTab(initialTab);
        if (isAdmin()) _scheduleAdminValidation();
        if (_pendingStartupSyncUrl) {
            var startupSyncUrl = _pendingStartupSyncUrl;
            _pendingStartupSyncUrl = '';
            setSyncStatus('fetching');
            updateSyncBadge();
            autoSyncFromGdrive(startupSyncUrl);
        }
    } else {
        document.getElementById('passwordError').classList.remove('hidden');
    }
}

_onDocumentReady(() => {
    if (!localStorage.getItem('sys_page_pwd')) {
        localStorage.setItem('sys_page_pwd', '1234');
    }

    if (!localStorage.getItem('sys_admin_pwd')) {
        localStorage.setItem('sys_admin_pwd', 'Simon123');
    }

    const savedPagePwd = localStorage.getItem('sys_page_pwd');
    const savedApiPwd = localStorage.getItem('sys_api_pwd');
    const savedAdminPwd = localStorage.getItem('sys_admin_pwd');
    if (savedPagePwd) document.getElementById('settingPagePwd').value = savedPagePwd;
    if (savedApiPwd) document.getElementById('settingApiPwd').value = savedApiPwd;
    if (savedAdminPwd) document.getElementById('settingAdminPwd').value = savedAdminPwd;

});

function getAsOfDateKey() {
    var picker = document.getElementById('asOfDatePicker');
    if (picker && picker.value) {
        var parts = picker.value.split('-');
        if (parts.length === 3) return parts[0] + parts[1] + parts[2];
    }
    // default to today
    var d = new Date();
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}

function resetAsOfDate() {
    var picker = document.getElementById('asOfDatePicker');
    if (picker) picker.value = '';
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();
    _markViewDirty('current');
    renderCurrentTable();
}

function onAsOfDateChange() {
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();
    _markViewDirty('current');
    renderCurrentTable();
}

(function initDatePicker() {
    var picker = document.getElementById('asOfDatePicker');
    if (picker) {
        var d = new Date();
        picker.value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
})();

// ═══════════════════════════════════════════════════════════════════════════
//  ADMIN — ISSUE RESOLUTION PANEL
// ═══════════════════════════════════════════════════════════════════════════

var _issueFilter = 'all';
var _issueGroupsCache = null;
var _issueCollapsed = {};

function openIssuePanel() {
    if (!isAdmin()) return;
    revalidateAll();
    _issueGroupsCache = _groupIssues(_validationCache);
    _issueFilter = 'all';
    _renderIssuePanel();

    var overlay = document.getElementById('issuePanelOverlay');
    var panel = document.getElementById('issuePanel');
    if (!overlay || !panel) return;
    overlay.classList.remove('hidden');
    panel.classList.remove('hidden');
    // Force reflow then animate in
    panel.offsetHeight;
    panel.classList.add('open');
}

function closeIssuePanel() {
    var overlay = document.getElementById('issuePanelOverlay');
    var panel = document.getElementById('issuePanel');
    if (!overlay || !panel) return;
    panel.classList.remove('open');
    setTimeout(function() {
        panel.classList.add('hidden');
        overlay.classList.add('hidden');
    }, 250);
}

function _setIssueFilter(filter) {
    _issueFilter = filter;
    var tabs = document.querySelectorAll('#issueFilterTabs .issue-filter-tab');
    for (var t = 0; t < tabs.length; t++) {
        tabs[t].classList.toggle('issue-filter-active', tabs[t].getAttribute('data-filter') === filter);
    }
    _renderIssuePanel();
}

function _renderIssuePanel() {
    var body = document.getElementById('issuePanelBody');
    var summaryEl = document.getElementById('issuePanelSummary');
    if (!body || !_issueGroupsCache) return;

    var groups = _issueGroupsCache;
    var totalIssues = 0;
    var totalUnresolvedIssues = 0;

    // Count stats
    for (var gi = 0; gi < groups.length; gi++) {
        var items = _filterGroupItems(groups[gi]);
        totalIssues += items.length;
        for (var ii = 0; ii < items.length; ii++) {
            if (!items[ii].overridden && items[ii].ruleSeverity !== 'ok') totalUnresolvedIssues++;
        }
    }

    if (summaryEl) {
        var cache = _validationCache;
        if (cache) {
            summaryEl.textContent = cache.summary.error + ' error records · ' + cache.summary.warning + ' warning records · ' + cache.summary.ok + ' ok  |  ' + totalUnresolvedIssues + ' unresolved issues';
        }
    }

    if (totalIssues === 0) {
        body.innerHTML = '<div class="issue-empty"><div class="issue-empty-icon">✓</div><p>沒有符合此篩選的問題。</p></div>';
        return;
    }

    var html = '';
    for (gi = 0; gi < groups.length; gi++) {
        var group = groups[gi];
        var filteredItems = _filterGroupItems(group);
        if (filteredItems.length === 0) continue;

        var sevClass = group.maxSeverity === 'error' ? 'sev-error' : (group.maxSeverity === 'warning' ? 'sev-warning' : 'sev-ok');
        var sevLabel = group.maxSeverity === 'error' ? 'ERROR' : (group.maxSeverity === 'warning' ? 'WARNING' : 'RESOLVED');
        var collapseKey = group.groupKey || (group.ruleId + '|' + group.maxSeverity);
        var isOpen = _issueCollapsed[collapseKey] !== true;

        // Rule description lookup
        var ruleDesc = group.ruleId;
        if (typeof VALIDATION_RULES !== 'undefined') {
            for (var rd = 0; rd < VALIDATION_RULES.length; rd++) {
                if (VALIDATION_RULES[rd].id === group.ruleId) {
                    ruleDesc = VALIDATION_RULES[rd].name + ' — ' + VALIDATION_RULES[rd].desc;
                    break;
                }
            }
        }

        html += '<div class="issue-group">' +
            '<div class="issue-group-header ' + sevClass + (isOpen ? ' open' : '') + '" onclick="_issueCollapsed[\'' + collapseKey + '\'] = !_issueCollapsed[\'' + collapseKey + '\']; _renderIssuePanel()">' +
                '<div><span class="font-mono text-[10px] mr-1.5">' + escapeHtml(group.ruleId) + '</span><span>' + escapeHtml(ruleDesc) + '</span></div>' +
                '<div class="flex items-center gap-2"><span class="issue-group-count">' + filteredItems.length + '</span><span class="text-[10px] font-bold opacity-70">' + sevLabel + '</span><span class="text-[10px]">' + (isOpen ? '▾' : '▸') + '</span></div>' +
            '</div>';

        if (isOpen) {
            for (ii = 0; ii < filteredItems.length; ii++) {
                var item = filteredItems[ii];
                var rec = records[item.index];
                var overriddenClass = item.overridden ? ' overridden' : '';
                var avatarLetter = rec ? (rec.name || '?')[0] : '?';
                var sevBadge = item.ruleSeverity === 'error'
                    ? '<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-red-100 text-red-700">ERR</span>'
                    : (item.ruleSeverity === 'warning'
                        ? '<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">WARN</span>'
                        : '<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">OK</span>');

                var metaHtml = '';
                if (rec) {
                    metaHtml = '<span>Post: <b>' + escapeHtml((rec.to_post || rec.from_post || '-').substring(0, 30)) + '</b></span>';
                    if (rec.to_dept || rec.from_dept) metaHtml += '<span>Dept: <b>' + escapeHtml((rec.to_dept || rec.from_dept || '-').substring(0, 20)) + '</b></span>';
                    if (rec.posting_notice) metaHtml += '<span class="issue-card-pn cursor-pointer hover:underline" onclick="event.stopPropagation(); viewHistory(\'pn\', \'' + escapeJsHtml(rec.posting_notice) + '\')">PN ' + escapeHtml(rec.posting_notice) + '</span>';
                    if (rec.date) metaHtml += '<span>' + escapeHtml(rec.date) + '</span>';
                }

                var actionsHtml = '';
                if (group.maxSeverity !== 'ok' || _issueFilter === 'supersession') {
                    // Suggest supersede for C02, C03, C04, C07
                    var isSupCandidate = ['C02','C03','C04','C07','C08'].indexOf(group.ruleId) >= 0;
                    if (isSupCandidate && rec && rec.posting_notice) {
                        actionsHtml += '<button onclick="event.stopPropagation(); _issueQuickSupersede(' + item.index + ')" class="issue-quick-btn act-supersede">↻ 取代</button>';
                    }
                    if (item.overridden) {
                        actionsHtml += '<button onclick="event.stopPropagation(); _issueQuickUnignore(\'' + escapeJsHtml(item.dismissalKey) + '\')" class="issue-quick-btn act-unignore">↩ 取消忽略</button>';
                    } else {
                        actionsHtml += '<button onclick="event.stopPropagation(); _issueQuickIgnore(\'' + escapeJsHtml(item.dismissalKey) + '\')" class="issue-quick-btn act-ignore">✕ 忽略</button>';
                    }
                    actionsHtml += '<button onclick="event.stopPropagation(); _issueQuickJump(' + item.index + ')" class="issue-quick-btn act-jump">→ 跳轉</button>';
                    actionsHtml += '<button onclick="event.stopPropagation(); _issueQuickIgnore(\'' + escapeJsHtml(item.dismissalKey) + '\')" class="issue-quick-btn act-approve">✓ 通過</button>';
                }

                html += '<div class="issue-card' + overriddenClass + '" onclick="_issueQuickJump(' + item.index + ')">' +
                    '<div class="issue-card-info">' +
                        '<div class="issue-card-avatar bg-blue-100 text-blue-600">' + escapeHtml(avatarLetter) + '</div>' +
                        '<div class="issue-card-detail">' +
                            '<div class="issue-card-name">' + escapeHtml(rec ? (rec.name || '(unnamed)') : '(unnamed)') + '</div>' +
                            '<div class="issue-card-meta">' + metaHtml + '</div>' +
                        '</div>' +
                        '<div class="shrink-0">' + sevBadge + '</div>' +
                    '</div>' +
                    '<div class="issue-card-message">' + escapeHtml(item.message) + (item.overridden ? ' <span class="text-purple-600 font-bold">[Admin Override]</span>' : '') + '</div>' +
                    (actionsHtml ? '<div class="issue-card-actions">' + actionsHtml + '</div>' : '') +
                '</div>';
            }
        }
        html += '</div>';
    }

    body.innerHTML = html;
}

function _groupIssues(validationCache) {
    if (!validationCache || !validationCache.results) return [];
    var groups = {};
    var results = validationCache.results;

    for (var i = 0; i < results.length; i++) {
        var r = results[i];
        if (!r.issues || r.issues.length === 0) continue;

        for (var j = 0; j < r.issues.length; j++) {
            var iss = r.issues[j];
            var ruleId = iss.ruleId;
            var sev = iss.severity || 'ok';
            var groupKey = ruleId + '|' + sev;
            if (!groups[groupKey]) {
                groups[groupKey] = { groupKey: groupKey, ruleId: ruleId, maxSeverity: sev, items: [] };
            }
            groups[groupKey].items.push({
                index: r.index,
                ruleId: ruleId,
                ruleSeverity: sev,
                message: iss.message,
                dismissalKey: iss.dismissalKey || '',
                overridden: !!iss.dismissed,
                recordSeverity: r.severity
            });
        }
    }

    // Sort: errors first, then warnings, then ok/resolved
    var groupList = [];
    for (var key in groups) { groupList.push(groups[key]); }
    groupList.sort(function(a, b) {
        var sevOrder = { error: 0, warning: 1, ok: 2 };
        var diff = (sevOrder[a.maxSeverity] ?? 2) - (sevOrder[b.maxSeverity] ?? 2);
        if (diff !== 0) return diff;
        return String(a.ruleId || '').localeCompare(String(b.ruleId || ''));
    });

    return groupList;
}

function _filterGroupItems(group) {
    return group.items.filter(function(item) {
        if (_issueFilter === 'error') return item.ruleSeverity === 'error' && !item.overridden;
        if (_issueFilter === 'warning') return item.ruleSeverity === 'warning' && !item.overridden;
        if (_issueFilter === 'unresolved') return (item.ruleSeverity === 'error' || item.ruleSeverity === 'warning') && !item.overridden;
        if (_issueFilter === 'supersession') {
            return ['C02','C03','C04','C07','C08'].indexOf(item.ruleId) >= 0 && !item.overridden;
        }
        return true; // 'all'
    });
}

// ---- quick actions ----------------------------------------------------------

function _issueQuickSupersede(recIdx) {
    if (!isAdmin() || recIdx < 0 || recIdx >= records.length) return;
    var rec = records[recIdx];
    var pn = rec.posting_notice || '';
    var superInput = document.getElementById('supersedingPnInput');
    var subInput  = document.getElementById('supersededPnInput');
    if (subInput) subInput.value = pn;
    if (superInput) { superInput.value = ''; superInput.focus(); }
    showToast('Movement-level: 在上方輸入取代的 PN (取代 PN 入上面、被取代 PN 入下面)，再到 History 點「鏈接 Movement 取代」', 'info', 6000);
    viewHistory('name', rec.name);
    closeIssuePanel();
    setTimeout(function() { _renderSupersessionChain(); }, 300);
}





function _dismissalEntryFromKey(key) {
    var parts = String(key || '').split('|');
    if (parts.length < 3) return null;
    return { movementId: parts[0], ruleId: parts[1],
             fingerprint: parts.slice(2).join('|'), version: 0 };
}
function _afterDismissalChange(message) {
    _persistDismissals();
    revalidateAll();
    _issueGroupsCache = _groupIssues(_validationCache);
    _renderIssuePanel();
    updateValidationBadge();
    if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
    showToast(message, 'info', 3000);
    // Persist server-side (Links edge) via the normal delta save; if
    // other blocking errors exist the save pauses and the dismissal
    // rides along with the next manual save — local copy already safe.
    _saveAndAutoSyncSheets();
}
function _issueQuickIgnore(dismissalKey) {
    if (!isAdmin()) return;
    var entry = _dismissalEntryFromKey(dismissalKey);
    if (!entry) return;
    _validationDismissals[dismissalKey] = entry;
    _afterDismissalChange('已忽略此問題（儲存後同步至雲端，其他裝置亦生效）');
}
function _issueQuickUnignore(dismissalKey) {
    if (!isAdmin()) return;
    delete _validationDismissals[dismissalKey];
    _afterDismissalChange('已取消忽略此問題');
}
function _issueQuickJump(recIdx) {
    if (recIdx < 0 || recIdx >= records.length) return;
    var rec = records[recIdx];
    closeIssuePanel();
    setTimeout(function() {
        viewHistory('name', rec.name);
    }, 260);
}


// ---- bulk actions -----------------------------------------------------------

function _bulkIgnoreWarnings() {
    if (!isAdmin()) return;
    if (!_validationCache || !_validationCache.results) return;
    var count = 0;
    for (var i = 0; i < _validationCache.results.length; i++) {
        var r = _validationCache.results[i];
        (r.issues || []).forEach(function(iss) {
            if (iss.severity === 'warning' && !iss.dismissed && iss.dismissalKey) {
                var entry = _dismissalEntryFromKey(iss.dismissalKey);
                if (entry) { _validationDismissals[iss.dismissalKey] = entry; count++; }
            }
        });
    }
    _persistDismissals();
    revalidateAll();
    _issueGroupsCache = _groupIssues(_validationCache);
    _renderIssuePanel();
    updateValidationBadge();
    if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
    showToast('已忽略 ' + count + ' 個警告', 'success', 3000);
    _saveAndAutoSyncSheets();
}

function _bulkAutoLinkSupersession() {
    if (!isAdmin()) return;
    if (!_validationCache || !_validationCache.results) return;
    if (typeof registerNoticeSupersession !== 'function' && typeof registerMovementSupersession !== 'function') {
        showToast('取代鏈接功能未載入', 'error');
        return;
    }

    var linked = 0;
    var canDoMovement = (typeof registerMovementSupersession === 'function' && typeof MovementStore !== 'undefined');
    var canDoNotice = (typeof registerNoticeSupersession === 'function');

    function _linkMovements(recSuper, recSub) {
        if (!canDoMovement) return false;
        var superMovs = MovementStore.filter(function(m) {
            var p = PersonStore[m.personId]; return p && _samePerson(p.name, recSuper.name) && m.effectiveDate === recSuper.date;
        });
        var subMovs = MovementStore.filter(function(m) {
            var p = PersonStore[m.personId]; return p && p.name === recSub.name && m.effectiveDate === recSub.date;
        });
        var done = false;
        for (var si = 0; si < superMovs.length; si++) {
            for (var sj = 0; sj < subMovs.length; sj++) {
                if (registerMovementSupersession(superMovs[si].movementId, subMovs[sj].movementId, 'auto-bulk', 'Auto-linked from validation conflict')) {
                    done = true;
                }
            }
        }
        return done;
    }

    // Find C02/C03 conflicts where both records have different PNs and one implies supersession
    // Strategy: for C02 (person same-date multi-post), the movement with the higher PN likely supersedes
    for (var i = 0; i < _validationCache.results.length; i++) {
        var r = _validationCache.results[i];
        if (r.overridden || !r.issues) continue;
        for (var j = 0; j < r.issues.length; j++) {
            var iss = r.issues[j];
            if (iss.ruleId !== 'C02' && iss.ruleId !== 'C03') continue;
            if (iss.severity === 'ok') continue;

            // Find the conflicting records for this person/post on the same date
            var recA = records[r.index];
            if (!recA || !recA.posting_notice) continue;

            var dateK = typeof _cachedDateKey === 'function' ? _cachedDateKey(recA.date) : '';
            var searchName = recA.name;

            for (var k = i + 1; k < _validationCache.results.length; k++) {
                var r2 = _validationCache.results[k];
                if (r2.overridden) continue;
                if (!r2.issues) continue;
                var hasConflict = false;
                for (var m = 0; m < r2.issues.length; m++) {
                    if (r2.issues[m].ruleId === iss.ruleId) { hasConflict = true; break; }
                }
                if (!hasConflict) continue;

                var recB = records[r2.index];
                if (!recB || !recB.posting_notice || recB.name !== searchName) continue;
                if (recA.posting_notice === recB.posting_notice) continue;

                var dateK2 = typeof _cachedDateKey === 'function' ? _cachedDateKey(recB.date) : '';
                if (dateK !== dateK2) continue;

                // Determine which PN is newer (higher number = supersedes)
                var scoreA = 0, scoreB = 0;
                var matchA = String(recA.posting_notice).match(/(\d+)\s*\/\s*(\d{4})/);
                var matchB = String(recB.posting_notice).match(/(\d+)\s*\/\s*(\d{4})/);
                if (matchA) scoreA = parseInt(matchA[2]) * 10000 + parseInt(matchA[1]);
                if (matchB) scoreB = parseInt(matchB[2]) * 10000 + parseInt(matchB[1]);

                if (scoreA > scoreB) {
                    if (_linkMovements(recA, recB)) linked++;
                    else if (canDoNotice) { registerNoticeSupersession(recA.posting_notice, recB.posting_notice, 'auto-bulk'); linked++; }
                } else if (scoreB > scoreA) {
                    if (_linkMovements(recB, recA)) linked++;
                    else if (canDoNotice) { registerNoticeSupersession(recB.posting_notice, recA.posting_notice, 'auto-bulk'); linked++; }
                }
            }
        }
    }

    // Also link C04/C07 candidates
    for (i = 0; i < _validationCache.results.length; i++) {
        var rs = _validationCache.results[i];
        if (rs.overridden || !rs.issues) continue;
        for (j = 0; j < rs.issues.length; j++) {
            var isc = rs.issues[j];
            if (isc.ruleId !== 'C04' && isc.ruleId !== 'C07' && isc.ruleId !== 'C08') continue;
            if (isc.severity === 'ok') continue;
            var recC = records[rs.index];
            if (!recC || !recC.posting_notice) continue;
            // Extract referenced PN from the message
            var pnMatch = isc.message.match(/(\d+\s*\/\s*\d{4})/);
            if (pnMatch) {
                var refPn = pnMatch[1].replace(/\s+/g, '');
                if (refPn !== recC.posting_notice.replace(/\s+/g, '')) {
                    if (canDoMovement && typeof findMovementsByNotice === 'function') {
                        var superMovs = findMovementsByNotice(recC.posting_notice);
                        var subMovs = findMovementsByNotice(refPn);
                        for (var sm = 0; sm < superMovs.length; sm++) {
                            for (var sb = 0; sb < subMovs.length; sb++) {
                                if (typeof sameMovementDestination === 'function'
                                    ? sameMovementDestination(superMovs[sm], subMovs[sb])
                                    : (superMovs[sm].toPostId === subMovs[sb].toPostId &&
                                       superMovs[sm].toDeptId === subMovs[sb].toDeptId)) {
                                    if (registerMovementSupersession(superMovs[sm].movementId, subMovs[sb].movementId, 'auto-bulk', 'Auto-linked from C04/C07 validation'))
                                        linked++;
                                }
                            }
                        }
                    } else if (canDoNotice) {
                        registerNoticeSupersession(recC.posting_notice, refPn, 'auto-bulk');
                        linked++;
                    }
                }
            }
        }
    }

    _markAllDirty();
    _invalidateAllCaches();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();
    _scheduleIdle(function() {
        if (typeof syncCanonicalStores === 'function') syncCanonicalStores(records);
        if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
        if (typeof revalidateAll === 'function') revalidateAll();
    });
    revalidateAll();
    _issueGroupsCache = _groupIssues(_validationCache);
    _renderIssuePanel();
    updateValidationBadge();
    if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
    if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
    showToast('自動鏈接了 ' + linked + ' 組取代關係', 'success', 4000);
}

function _bulkAutoLinkMovementSupersession() {
    if (!isAdmin()) return;
    if (typeof registerMovementSupersession !== 'function') {
        showToast('Movement-level supersession not available', 'warning');
        return;
    }
    if (!_validationCache || !_validationCache.results) return;

    var linked = 0;
    for (var i = 0; i < _validationCache.results.length; i++) {
        var r = _validationCache.results[i];
        if (r.overridden || !r.issues) continue;
        for (var j = 0; j < r.issues.length; j++) {
            var iss = r.issues[j];
            if (iss.ruleId !== 'C02' && iss.ruleId !== 'C03') continue;
            if (iss.severity === 'ok') continue;
            var recA = records[r.index];
            if (!recA || !recA.posting_notice) continue;
            var dateK = typeof _cachedDateKey === 'function' ? _cachedDateKey(recA.date) : '';
            var searchName = recA.name;

            for (var k = i + 1; k < _validationCache.results.length; k++) {
                var r2 = _validationCache.results[k];
                if (r2.overridden || !r2.issues) continue;
                var hasConflict = false;
                for (var m = 0; m < r2.issues.length; m++) {
                    if (r2.issues[m].ruleId === iss.ruleId) { hasConflict = true; break; }
                }
                if (!hasConflict) continue;
                var recB = records[r2.index];
                if (!recB || !recB.posting_notice || recB.name !== searchName) continue;
                if (recA.posting_notice === recB.posting_notice) continue;
                var dateK2 = typeof _cachedDateKey === 'function' ? _cachedDateKey(recB.date) : '';
                if (dateK !== dateK2) continue;

                var matchA = String(recA.posting_notice).match(/(\d+)\s*\/\s*(\d{4})/);
                var matchB = String(recB.posting_notice).match(/(\d+)\s*\/\s*(\d{4})/);
                var scoreA = matchA ? parseInt(matchA[2]) * 10000 + parseInt(matchA[1]) : 0;
                var scoreB = matchB ? parseInt(matchB[2]) * 10000 + parseInt(matchB[1]) : 0;

                var recSuper, recSub;
                if (scoreA > scoreB) { recSuper = recA; recSub = recB; }
                else if (scoreB > scoreA) { recSuper = recB; recSub = recA; }
                else continue;

                var superMovs = MovementStore.filter(function(m) {
                    var p = PersonStore[m.personId]; return p && _samePerson(p.name, recSuper.name) && m.effectiveDate === recSuper.date && m.toPostId && m.toDeptId;
                });
                var subMovs = MovementStore.filter(function(m) {
                    var p = PersonStore[m.personId]; return p && p.name === recSub.name && m.effectiveDate === recSub.date && m.toPostId && m.toDeptId;
                });

                for (var sm = 0; sm < superMovs.length; sm++) {
                    for (var sb = 0; sb < subMovs.length; sb++) {
                        if (superMovs[sm].toPostId === subMovs[sb].toPostId &&
                            superMovs[sm].toDeptId === subMovs[sb].toDeptId) {
                            if (registerMovementSupersession(superMovs[sm].movementId, subMovs[sb].movementId, 'auto-bulk', 'Auto-linked movement supersession'))
                                linked++;
                        }
                    }
                }
            }
        }
    }

    _markAllDirty();
    _invalidateAllCaches();
    if (typeof invalidateOccupancyCache === 'function') invalidateOccupancyCache();
    _scheduleIdle(function() {
        if (typeof syncCanonicalStores === 'function') syncCanonicalStores(records);
        if (typeof resolveNoticeStatuses === 'function') resolveNoticeStatuses();
        if (typeof revalidateAll === 'function') revalidateAll();
    });
    revalidateAll();
    _issueGroupsCache = _groupIssues(_validationCache);
    _renderIssuePanel();
    updateValidationBadge();
    if (_currentTab === 'database') _scheduleRender('db', renderDatabaseTable);
    if (_currentTab === 'current') _scheduleRender('cur', renderCurrentTable);
    _renderSupersessionChain();
    showToast('已建立 ' + linked + ' 條 movement-level 取代連結', 'success', 4000);
}

function _bulkRevalidate() {
    if (!isAdmin()) return;
    revalidateAll();
    _issueGroupsCache = _groupIssues(_validationCache);
    _renderIssuePanel();
    updateValidationBadge();
    showToast('重新驗證完成', 'success', 2000);
}

async function runDiagnostics() {
    var out = document.getElementById('diagOutput');
    if (!out) return;
    out.classList.remove('hidden');
    out.innerHTML = '<div class="diag-check">🔄 診斷中…</div>';

    var lines = [];
    function add(status, text) { lines.push('<div class="diag-' + status + '">' + text + '</div>'); }

    add('check', 'localStorage 狀態:');
    add('check', '  records: ' + (records ? records.length : 0) + ' 筆');
    add('check', '  nicknames: ' + Object.keys(personNicknames || {}).length + ' 人');
    add('check', '  notes: ' + Object.keys(personNotes || {}).length + ' 人');
    add('check', '  images: ' + Object.keys(personImages || {}).length + ' 人');
    add('check', '  roleNotes: ' + Object.keys(roleNotes || {}).length + ' 崗位');
    add('check', '  postOverrides: ' + Object.keys(postOverrides || {}).length + ' 個');
    var pagePwd = localStorage.getItem('sys_page_pwd');
    var apiPwd = localStorage.getItem('sys_api_pwd');
    var adminPwd = localStorage.getItem('sys_admin_pwd');
    add('check', '  page password: ' + (pagePwd ? '已設定' : '未設定'));
    add('check', '  API password: ' + (apiPwd ? '已設定' : '未設定'));
    add('check', '  admin password: ' + (adminPwd ? '已設定' : '未設定'));

    var gdriveUrl = document.getElementById('gdriveLink') ? document.getElementById('gdriveLink').value.trim() : '';
    add('check', '');
    add('check', 'Apps Script URL:');
    if (!gdriveUrl) {
        add('warn', '  未設定');
    } else if (!gdriveUrl.includes('script.google.com')) {
        add('warn', '  格式不正確: ' + gdriveUrl.substring(0, 50));
    } else {
        add('check', '  ' + gdriveUrl.substring(0, 60) + '…');
        add('check', '  正在測試連線…');
        try {
            var result = await fetchAppsScript(gdriveUrl);
            var sheetNames = Object.keys(result).filter(function(k) { return k !== 'success' && k !== 'error'; });
            add('ok', '  ✓ 連線成功');
            add('ok', '  工作表: ' + sheetNames.join(', '));
            sheetNames.forEach(function(name) {
                var rows = result[name];
                if (Array.isArray(rows)) add('ok', '  ' + name + ': ' + rows.length + ' 行');
                else add('warn', '  ' + name + ': 非陣列格式');
            });
        } catch (e) {
            add('fail', '  ✗ 連線失敗: ' + e.message);
        }
    }

    add('check', '');
    add('check', '同步狀態:');
    add('check', '  status: ' + syncState.status);
    add('check', '  lastSync: ' + (syncState.lastSync || '(無)'));
    add('check', '  localCount: ' + syncState.localCount);
    add('check', '  remoteCount: ' + syncState.remoteCount);
    if (syncState.error) add('fail', '  error: ' + syncState.error);

    add('check', '');
    add('check', '驗證狀態:');
    if (_validationCache) {
        add(_validationCache.summary.error > 0 ? 'fail' : 'ok', '  ok: ' + _validationCache.summary.ok + ' / warning: ' + _validationCache.summary.warning + ' / error: ' + _validationCache.summary.error);
        add(_validationCache.errorsBlocking > 0 ? 'fail' : 'check', '  blocking errors: ' + _validationCache.errorsBlocking);
    } else {
        add('warn', '  尚未執行驗證。請重新載入頁面。');
    }

    add('check', '');
    add('check', 'Audit Trail:');
    if (typeof getAuditSummary === 'function') {
        var asum = getAuditSummary();
        add('check', '  total events: ' + asum.totalEvents);
        add('check', '  undo stack: ' + asum.undoStackSize + ' available');
        if (asum.lastEvent) {
            add('check', '  last event: ' + asum.lastEvent.summary);
            add('check', '    by: ' + asum.lastEvent.performedBy + ' at ' + asum.lastEvent.timestamp.substring(0,19));
        }
        var actionKeys = Object.keys(asum.actions);
        if (actionKeys.length > 0) {
            add('check', '  actions: ' + actionKeys.map(function(k) { return k + '=' + asum.actions[k]; }).join(', '));
        }
    } else {
        add('warn', '  audit-trail.js not loaded');
    }

    add('check', '');
    add('check', 'Supersession Links:');
    if (typeof _supersessionLinks === 'object' && typeof NoticeStore === 'object') {
        var slCount = Object.keys(_supersessionLinks).length;
        add('check', '  total links: ' + slCount);
        if (slCount > 0) {
            var supCount = 0;
            for (var nid in _supersessionLinks) {
                if (_supersessionLinks[nid].supersededByNoticeId) supCount++;
            }
            add('check', '  superseded notices: ' + supCount);
            // Sample first 3
            var shown = 0;
            for (nid in _supersessionLinks) {
                if (shown >= 3) break;
                var n = NoticeStore[nid];
                var pn = n ? n.noticeNumber : nid;
                var by = _supersessionLinks[nid].supersededByNoticeId;
                var byPn = by && NoticeStore[by] ? NoticeStore[by].noticeNumber : (by || '');
                add('check', '  PN ' + pn + (by ? ' → superseded by PN ' + byPn : ' → supersedes: ' + (_supersessionLinks[nid].supersedesNoticeIds || []).join(', ')));
                shown++;
            }
        }
    } else {
        add('warn', '  data-model not initialized');
    }

    add('check', '');
    add('check', 'PN No. 格式抽樣 (前5筆):');
    var sample = (records || []).slice(0, 5);
    if (sample.length === 0) {
        add('check', '  (無紀錄)');
    } else {
        sample.forEach(function(r) {
            var pn = r.posting_notice || '(空)';
            var suspect = /^\d{4}-\d{2}-\d{2}T/.test(pn);
            add(suspect ? 'warn' : 'ok', '  ' + r.name + ': ' + pn + (suspect ? ' ⚠ 疑似日期格式' : ''));
        });
    }

    out.innerHTML = lines.join('');
}