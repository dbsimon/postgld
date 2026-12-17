// ==========================================================================
//  Posting Manager — Canonical Data Model
// ==========================================================================

'use strict';

// ---- stable ID generator ------------------------------------------------

function hashId(str) {
  var h = 5381;
  for (var i = 0; i < str.length; i++) {
    h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  }
  if (h < 0) h = -h;
  return ('000000' + h.toString(36)).slice(-6);
}

// ---- normalisation helpers -----------------------------------------------

// Colleague identity is the name without title: posting notices prefix
// the same person inconsistently (Miss/Ms/Mrs/Mr/Dr), titles never
// distinguish people — but a ', Nickname' suffix does (CHAN Hoi-ting,
// Athena vs , Karen; Puk 2026-12-17). Keep in sync with sync-utils.js.
function extractNicknameSuffix(name) {
  var n = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
  var m = n.match(/^(.+?),\s*([A-Za-z][A-Za-z'\u2019-]*)$/);
  if (!m || m[1].trim().split(' ').length < 2) return '';
  return m[2];
}
function stripNicknameSuffix(name) {
  var n = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
  return extractNicknameSuffix(n) ? n.replace(/,\s*[A-Za-z][A-Za-z'\u2019-]*$/, '').trim() : n;
}
function stripTitlePrefix(name) {
  var n = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
  if (!n) return '';
  var m = n.match(/^(.+?)[,\s]+\(?\s*(?:miss|ms|mrs|mr|dr|madam)\.?\s*\)?\s*$/i);
  if (m && /[A-Za-z\u00C0-\u024F\u4E00-\u9FFF]/.test(m[1]) &&
      !/^(?:miss|ms|mrs|mr|dr|madam)\.?$/i.test(m[1].trim())) {
    n = m[1].trim().replace(/,$/, '').trim();
  }
  n = n.replace(/^\(\s*(?:miss|ms|mrs|mr|dr|madam)\.?\s*\)\s*/i, '').trim();
  var stripped = n.replace(/^(?:miss|ms|mrs|mr|dr|madam)\.?\s+/i, '').trim();
  if (stripped && /[A-Za-z\u00C0-\u024F\u4E00-\u9FFF]/.test(stripped)) n = stripped;
  return n;
}

function barePersonName(name) { return stripTitlePrefix(name); }

// Canonical colleague title (稱謂), stored/displayed separately from the
// bare name; never part of identity. Keep in sync with sync-utils.js.
var TITLE_CANON = { miss:'Miss', ms:'Ms', mrs:'Mrs', mr:'Mr', dr:'Dr', madam:'Madam' };
function normaliseTitle(title) {
  var t = String(title == null ? '' : title).trim().replace(/\s+/g, ' ')
    .replace(/^\(|\)$/g, '').trim();
  if (!t) return '';
  return TITLE_CANON[t.toLowerCase().replace(/\.$/, '')] || t;
}
function extractTitle(name) {
  var n = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
  if (!n) return '';
  var m = n.match(/^\(\s*(miss|ms|mrs|mr|dr|madam)\.?\s*\)\s+\S/i) ||
          n.match(/^(miss|ms|mrs|mr|dr|madam)\.?\s+\S/i) ||
          n.match(/\S[,\s]+\(?\s*(miss|ms|mrs|mr|dr|madam)\.?\s*\)?\s*$/i);
  if (!m) return '';
  if (!stripTitlePrefix(n) || stripTitlePrefix(n) === n) return '';
  return normaliseTitle(m[1]);
}
function splitTitleName(name) {
  return { title: extractTitle(name), name: stripTitlePrefix(name) };
}
function composeDisplayName(title, name) {
  var bare = stripTitlePrefix(name);
  var t = normaliseTitle(title) || extractTitle(name);
  return t && bare ? t + ' ' + bare : bare;
}

// Departure movements: Retirement/Resignation/Transfer-out is a type,
// not a destination. Legacy rows put the reason in to_post/to_dept.
// Keep in sync with sync-utils.js departureInfo.
function departureReasonFromValue(v) {
  var k = String(v == null ? '' : v).toLowerCase().replace(/[^a-z\u4e00-\u9fff]+/g, '');
  if (k === 'retirement' || k === 'retire' || k === 'retired' || k === '退休') return 'Retirement';
  if (k === 'resignation' || k === 'resign' || k === 'resigned' || k === '辭職' || k === '辞职') return 'Resignation';
  if (k === 'transferout' || k === 'transferredout' || k === '調出' || k === '调出') return 'Transfer-out';
  return '';
}
function departureInfo(rec) {
  rec = rec || {};
  var reason = departureReasonFromValue(rec.departureReason || rec.DepartureReason || '');
  var type = String(rec.movementType || rec.MovementType || '').trim().toLowerCase();
  if (!reason) {
    reason = departureReasonFromValue(rec.to_post) ||
             departureReasonFromValue(rec.to_dept) || '';
    if (reason) type = 'departure';
  }
  return type === 'departure'
    ? { movementType: 'Departure', departureReason: reason }
    : { movementType: 'Posting', departureReason: '' };
}
function isDepartureRecord(rec) { return departureInfo(rec).movementType === 'Departure'; }
var DEPARTURE_REASON_LABELS = {
  'Retirement': '退休 Retirement',
  'Resignation': '辭職 Resignation',
  'Transfer-out': '調出 Transfer-out'
};
function departureReasonLabel(reason) {
  return DEPARTURE_REASON_LABELS[departureReasonFromValue(reason)] || reason || '';
}

function personIdentityKey(name) {
  return stripTitlePrefix(name).toLowerCase()
    .replace(/[^a-z0-9\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
}

function samePersonName(a, b) {
  var ka = personIdentityKey(a), kb = personIdentityKey(b);
  return !!ka && ka === kb;
}

// Value from a name-keyed map (nicknames/notes/images) by identity, so a
// photo stored under 'Miss CHAN…' is found for 'Ms CHAN…' / 'CHAN…'.
function personMapValue(map, name) {
  if (!map) return undefined;
  if (map[name] !== undefined && map[name] !== '') return map[name];
  var bare = stripTitlePrefix(name);
  if (map[bare] !== undefined && map[bare] !== '') return map[bare];
  var keys = Object.keys(map);
  for (var i = 0; i < keys.length; i++) {
    if (samePersonName(keys[i], name) && map[keys[i]] !== '' &&
        map[keys[i]] !== undefined && map[keys[i]] !== null) {
      return map[keys[i]];
    }
  }
  return map[name];
}

function normalisePersonName(name) {
  return stripTitlePrefix(name);
}

function normaliseDeptName(name) {
  return (name || '').trim().replace(/\s+/g, ' ');
}

function normalisePostTitle(title) {
  return (title || '').trim().replace(/\s+/g, ' ');
}

// Post identity is punctuation/space-insensitive: ASO(A1) and ASO(A)1,
// dept 'Plan D' and 'PlanD' are one post; SO(SD) vs SO(S&D) differ
// (& / + kept). Identity part = alphanumeric+&/+ uppercase
// (accented Latin / CJK letters kept).
// Keep in sync with sync-utils.js postIdentityPart. PostStore /
// DeptStore stay keyed by recorded spelling (title-only / name-only)
// so movement rows keep their original strings; identity merging
// happens at post+dept pair level (occupancy, validation, lookups).
function postIdentityPart(value) {
  return String(value || '').toUpperCase()
    .replace(/[^A-Z0-9&/+\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
}
function postIdentityKeyOf(post, dept) {
  var title = postIdentityPart(post);
  if (!title) return '';
  return title + '||' + postIdentityPart(dept);
}
function postIdentityKey(key) {
  var parts = String(key || '').split('||');
  return postIdentityKeyOf(parts[0], parts.slice(1).join('||'));
}
// Canonical identity across retitle links when sync-utils is loaded.
function canonicalPostIdentityOf(post, dept) {
  var key = (post || '') + '||' + (dept || '');
  if (typeof PostgldSync !== 'undefined' &&
      PostgldSync.canonicalPostIdentity) {
    return PostgldSync.canonicalPostIdentity(key,
      (typeof _postRetitleLinks !== 'undefined') ? _postRetitleLinks : {});
  }
  return postIdentityKey(key);
}

function extractNoticeNumber(raw) {
  var s = (raw || '').trim();
  var m = s.match(/^(\d{1,4})\s*\/\s*(\d{4})$/);
  if (m) {
    var num = parseInt(m[1], 10);
    var yr = parseInt(m[2], 10);
    return { number: num, year: yr, serial: String(num).padStart(4, '0') + '/' + yr };
  }
  return { number: 0, year: 0, serial: s || '' };
}


// ---- canonical date-only helpers (added by true-date patch) -------------
function normaliseEffectiveDate(value) {
  if (value instanceof Date && !isNaN(value)) {
    return value.getFullYear() + '-' + String(value.getMonth() + 1).padStart(2, '0') + '-' + String(value.getDate()).padStart(2, '0');
  }
  var s = String(value == null ? '' : value).trim();
  var iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  var dmy = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  var key = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  var y, m, d;
  if (iso) { y = +iso[1]; m = +iso[2]; d = +iso[3]; }
  else if (dmy) { d = +dmy[1]; m = +dmy[2]; y = +dmy[3]; }
  else if (key) { y = +key[1]; m = +key[2]; d = +key[3]; }
  else throw new Error('Invalid Effective Date: ' + s);
  var check = new Date(y, m - 1, d);
  if (check.getFullYear() !== y || check.getMonth() !== m - 1 || check.getDate() !== d) throw new Error('Invalid calendar date: ' + s);
  return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}
function effectiveDateToKey(value) { return normaliseEffectiveDate(value).replace(/-/g, ''); }
function formatEffectiveDate(value) { var iso = normaliseEffectiveDate(value).split('-'); return iso[2] + '.' + iso[1] + '.' + iso[0]; }

function parseDateToKey(dateValue) {
  try { return effectiveDateToKey(dateValue); } catch (e) { return ''; }
}

// ---- canonical stores ----------------------------------------------------

var PersonStore   = {};
var PostStore     = {};
var DeptStore     = {};
var MovementStore = [];
var NoticeStore   = {};

// ---- supersession links (admin-managed, notice-level legacy) --------------

var _supersessionLinks = (function() {
  try { return JSON.parse(localStorage.getItem('sys_supersession_links_pro') || '{}'); }
  catch(e) { return {}; }
})();

function _persistSupersessionLinks() {
  try { localStorage.setItem('sys_supersession_links_pro', JSON.stringify(_supersessionLinks)); } catch(e) {}
}

function _pnToNoticeId(pnRaw) {
  var parsed = extractNoticeNumber(pnRaw);
  return parsed.serial ? hashId(parsed.serial) : hashId((pnRaw || '').trim());
}

function registerNoticeSupersession(supersedingPn, supersededPn, linkedBy) {
  supersedingPn = (supersedingPn || '').trim();
  supersededPn  = (supersededPn || '').trim();
  if (!supersedingPn || !supersededPn || supersedingPn.replace(/\s+/g,'') === supersededPn.replace(/\s+/g,'')) return null;

  var sid = _pnToNoticeId(supersedingPn);
  var did = _pnToNoticeId(supersededPn);

  if (!_supersessionLinks[sid]) {
    _supersessionLinks[sid] = { supersededByNoticeId: '', supersedesNoticeIds: [], linkedAt: '', linkedBy: '' };
  }
  if (_supersessionLinks[sid].supersedesNoticeIds.indexOf(did) < 0) {
    _supersessionLinks[sid].supersedesNoticeIds.push(did);
  }
  _supersessionLinks[sid].linkedAt = new Date().toISOString();
  _supersessionLinks[sid].linkedBy = linkedBy || 'admin';

  if (!_supersessionLinks[did]) {
    _supersessionLinks[did] = { supersededByNoticeId: '', supersedesNoticeIds: [], linkedAt: '', linkedBy: '' };
  }
  _supersessionLinks[did].supersededByNoticeId = sid;
  _supersessionLinks[did].linkedAt = new Date().toISOString();
  _supersessionLinks[did].linkedBy = linkedBy || 'admin';

  _persistSupersessionLinks();
  resolveNoticeStatuses();

  return { supersedingId: sid, supersededId: did };
}

function unlinkNoticeSupersession(noticePn, noticeIdToRemove) {
  var nid = _pnToNoticeId(noticePn);
  if (!_supersessionLinks[nid]) return { deleted: false, removedEdges: 0, removedNoticeIds: [] };

  var removedEdges = 0;
  var removedNoticeIds = [];

  if (noticeIdToRemove) {
    var targetId = _pnToNoticeId(typeof noticeIdToRemove === 'string' ? noticeIdToRemove : '');
    var idx = (_supersessionLinks[nid].supersedesNoticeIds || []).indexOf(targetId);
    if (idx >= 0) {
      _supersessionLinks[nid].supersedesNoticeIds.splice(idx, 1);
      removedEdges++;
    }
    if (_supersessionLinks[targetId] && _supersessionLinks[targetId].supersededByNoticeId === nid) {
      _supersessionLinks[targetId].supersededByNoticeId = '';
      removedEdges++;
    }
  } else {
    var nids = Object.keys(_supersessionLinks);
    for (var i = 0; i < nids.length; i++) {
      var k = nids[i];
      if (_supersessionLinks[k].supersededByNoticeId === nid) {
        _supersessionLinks[k].supersededByNoticeId = '';
        removedEdges++;
        removedNoticeIds.push(k);
      }
      var sidx = (_supersessionLinks[k].supersedesNoticeIds || []).indexOf(nid);
      if (sidx >= 0) {
        _supersessionLinks[k].supersedesNoticeIds.splice(sidx, 1);
        removedEdges++;
      }
    }
    delete _supersessionLinks[nid];
    removedNoticeIds.push(nid);
    removedEdges++;
  }

  var allKeys = Object.keys(_supersessionLinks);
  for (var j = 0; j < allKeys.length; j++) {
    var k2 = allKeys[j];
    var link = _supersessionLinks[k2];
    if (!link.supersededByNoticeId && (!link.supersedesNoticeIds || link.supersedesNoticeIds.length === 0)) {
      delete _supersessionLinks[k2];
    }
  }

  _persistSupersessionLinks();
  resolveNoticeStatuses();

  return { deleted: true, removedEdges: removedEdges, removedNoticeIds: removedNoticeIds };
}

function isNoticeSupersededByAdmin(pnRaw) {
  var nid = _pnToNoticeId(pnRaw);
  if (_supersessionLinks[nid] && _supersessionLinks[nid].supersededByNoticeId) {
    var superById = _supersessionLinks[nid].supersededByNoticeId;
    return NoticeStore[superById] ? NoticeStore[superById].noticeNumber : superById;
  }
  return null;
}

function getSupersessionChain(pnRaw) {
  var nid = _pnToNoticeId(pnRaw);
  var chain = [nid];
  var cur = nid;
  while (_supersessionLinks[cur] && _supersessionLinks[cur].supersededByNoticeId) {
    cur = _supersessionLinks[cur].supersededByNoticeId;
    if (chain.indexOf(cur) >= 0) break;
    chain.push(cur);
  }
  cur = nid;
  var prefix = [];
  var visited = {};
  while (_supersessionLinks[cur]) {
    var supers = _supersessionLinks[cur].supersedesNoticeIds || [];
    for (var i = 0; i < supers.length; i++) {
      if (visited[supers[i]]) continue;
      visited[supers[i]] = true;
      prefix.unshift(supers[i]);
      var sub = supers[i];
      while (_supersessionLinks[sub]) {
        var subSupers = _supersessionLinks[sub].supersedesNoticeIds || [];
        for (var j = 0; j < subSupers.length; j++) {
          if (visited[subSupers[j]]) continue;
          visited[subSupers[j]] = true;
          prefix.unshift(subSupers[j]);
        }
        sub = _supersessionLinks[sub].supersededByNoticeId || '';
        if (!sub || chain.indexOf(sub) >= 0) break;
      }
    }
    break;
  }
  return prefix.concat(chain);
}

// ==========================================================================
//  Movement-level supersession (authoritative)
// ==========================================================================

var _movementSupersessionLinks = (function() {
  try { return JSON.parse(localStorage.getItem('sys_movement_supersession_links_pro') || '{}'); }
  catch(e) { return {}; }
})();

function _persistMovementSupersessionLinks() {
  try { localStorage.setItem('sys_movement_supersession_links_pro', JSON.stringify(_movementSupersessionLinks)); } catch(e) {}
}

function registerMovementSupersession(supersedingMovId, supersededMovId, linkedBy, note) {
  supersedingMovId = (supersedingMovId || '').trim();
  supersededMovId  = (supersededMovId  || '').trim();
  if (!supersedingMovId || !supersededMovId || supersedingMovId === supersededMovId) return null;

  var entry = _movementSupersessionLinks[supersededMovId] || {};
  entry.supersededByMovementId = supersedingMovId;
  entry.linkedAt = new Date().toISOString();
  entry.linkedBy = linkedBy || 'admin';
  entry.note = note || '';
  _movementSupersessionLinks[supersededMovId] = entry;

  _persistMovementSupersessionLinks();
  return { supersedingMovId: supersedingMovId, supersededMovId: supersededMovId };
}

function unlinkMovementSupersession(movementId) {
  movementId = (movementId || '').trim();
  if (_movementSupersessionLinks[movementId]) {
    delete _movementSupersessionLinks[movementId];
    _persistMovementSupersessionLinks();
    return true;
  }
  return false;
}

function isMovementSupersededByLink(movementId) {
  movementId = (movementId || '').trim();
  var link = _movementSupersessionLinks[movementId];
  if (link && link.supersededByMovementId) return link.supersededByMovementId;
  return null;
}

// Same destination post by identity (spelling variants / retitle
// aliases are one post), for supersession matching.
function sameMovementDestination(a, b) {
  if (!a || !b) return false;
  if (a.toPostId && a.toPostId === b.toPostId &&
      a.toDeptId === b.toDeptId) return true;
  var aPost = PostStore[a.toPostId], aDept = DeptStore[a.toDeptId];
  var bPost = PostStore[b.toPostId], bDept = DeptStore[b.toDeptId];
  if (!aPost || !aDept || !bPost || !bDept) return false;
  return canonicalPostIdentityOf(aPost.title, aDept.name) ===
    canonicalPostIdentityOf(bPost.title, bDept.name);
}

function migrateNoticeSupersessionToMovement() {
  var linksCreated = 0;
  var nids = Object.keys(_supersessionLinks);
  for (var i = 0; i < nids.length; i++) {
    var nid = nids[i];
    var sl = _supersessionLinks[nid];
    if (!sl.supersededByNoticeId) continue;
    var superNid = sl.supersededByNoticeId;
    var supersededMovs = MovementStore.filter(function(m) { return m.noticeId === nid; });
    var supersedingMovs = MovementStore.filter(function(m) { return m.noticeId === superNid; });
    for (var sm = 0; sm < supersededMovs.length; sm++) {
      var subMov = supersededMovs[sm];
      for (var sp = 0; sp < supersedingMovs.length; sp++) {
        var superMov = supersedingMovs[sp];
        if (sameMovementDestination(subMov, superMov)) {
          registerMovementSupersession(superMov.movementId, subMov.movementId, 'migration', 'Migrated from notice-level supersession');
          linksCreated++;
        }
      }
    }
  }
  if (linksCreated > 0) _persistMovementSupersessionLinks();
  return linksCreated;
}

function resolveNoticeStatuses() {
  var noticeIds = Object.keys(NoticeStore);

  for (var i = 0; i < noticeIds.length; i++) {
    NoticeStore[noticeIds[i]].status = 'valid';
    NoticeStore[noticeIds[i]].supersededByNoticeId = '';
    NoticeStore[noticeIds[i]].supersedesNoticeIds = [];
  }

  // Single pass over movements (was: one full filter per notice).
  var countsByNotice = {};
  for (var mi = 0; mi < MovementStore.length; mi++) {
    var mm = MovementStore[mi];
    if (!mm.noticeId || !NoticeStore[mm.noticeId]) continue;
    var entry = countsByNotice[mm.noticeId];
    if (!entry) entry = countsByNotice[mm.noticeId] = { total: 0, cancelled: 0, superseded: 0 };
    entry.total++;
    if (mm.cancelledFlag) entry.cancelled++;
    else if (mm.supersededFlag || isMovementSupersededByLink(mm.movementId)) entry.superseded++;
  }
  for (i = 0; i < noticeIds.length; i++) {
    var nid = noticeIds[i];
    var counts = countsByNotice[nid];
    if (!counts || counts.total === 0) continue;
    var nonCancelledCount = counts.total - counts.cancelled;
    if (counts.cancelled === counts.total) {
      NoticeStore[nid].status = 'cancelled';
    } else if (nonCancelledCount > 0 && counts.superseded === nonCancelledCount) {
      NoticeStore[nid].status = 'superseded';
    }
  }

  for (i = 0; i < noticeIds.length; i++) {
    var nnid = noticeIds[i];
    if (_supersessionLinks[nnid]) {
      var sl = _supersessionLinks[nnid];
      if (sl.supersededByNoticeId && NoticeStore[sl.supersededByNoticeId]) {
        NoticeStore[nnid].supersededByNoticeId = sl.supersededByNoticeId;
        NoticeStore[nnid].supersededByNoticeNumber = NoticeStore[sl.supersededByNoticeId].noticeNumber;
      }
      var supers = sl.supersedesNoticeIds || [];
      for (var k = 0; k < supers.length; k++) {
        if (NoticeStore[supers[k]] && NoticeStore[nnid].supersedesNoticeIds.indexOf(supers[k]) < 0) {
          NoticeStore[nnid].supersedesNoticeIds.push(supers[k]);
        }
      }
    }
  }
}

function getMovementStatus(movement) {
  if (!movement) return 'valid';

  var todayKey = (function() {
    var d = new Date();
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  })();
  if (movement.effectiveDateKey && movement.effectiveDateKey > todayKey) {
    return 'future';
  }

  if (movement.cancelledFlag) return 'cancelled';

  if (movement.movementId && isMovementSupersededByLink(movement.movementId)) {
    return 'superseded';
  }

  if (movement.supersededFlag) return 'superseded';

  if (movement.noticeId) {
    var notice = NoticeStore[movement.noticeId];
    if (notice && (notice.status === 'superseded' || notice.status === 'cancelled')) {
      return notice.status;
    }
  }

  if (movement.needsReview && movement.validationStatus === 'warning') return 'warning';

  return 'valid';
}

function isMovementActiveForOccupancy(movement) {
  if (!movement) return false;
  if (movement.supersededFlag || movement.cancelledFlag) return false;
  if (movement.movementId && isMovementSupersededByLink(movement.movementId)) return false;
  if (movement.noticeId) {
    var notice = NoticeStore[movement.noticeId];
    if (notice && (notice.status === 'superseded' || notice.status === 'cancelled')) return false;
  }
  return true;
}

// Current departure status: departed iff the person's latest active
// movement (by effective date) is a departure. A later posting
// reactivates them. Returns null when active / unknown.
function getPersonDepartureStatus(personId) {
  var latest = null;
  (MovementStore || []).forEach(function(m) {
    if (m.personId !== personId) return;
    if (!isMovementActiveForOccupancy(m)) return;
    if (!latest || String(m.effectiveDateKey || '') >= String(latest.effectiveDateKey || '')) {
      latest = m;
    }
  });
  if (!latest || latest.movementType !== 'Departure') return null;
  return { departed: true, reason: latest.departureReason || '',
           date: latest.effectiveDate || '', movementId: latest.movementId || '' };
}

function dumpSupersessionLinks() {
  console.log('=== Supersession Links ===');
  console.log('Raw links:', _supersessionLinks);
  console.log('Movement links:', _movementSupersessionLinks);
  console.log('Notice statuses:');
  var nids = Object.keys(NoticeStore);
  for (var i = 0; i < nids.length; i++) {
    var n = NoticeStore[nids[i]];
    console.log('  ' + n.noticeNumber + ' → ' + n.status);
  }
}

// ---- entity constructors -------------------------------------------------

function createPerson(name, meta) {
  meta = meta || {};
  var norm = normalisePersonName(name);  // bare name (display + identity)
  // Local canonical ID derives from the identity key only, so Miss/Ms
  // variants are one PersonStore entry. The persisted Colleagues Person
  // ID is resolved in the sync layer (existing server ID wins there);
  // this ID is the identity for genuinely new colleagues.
  var id = hashId(personIdentityKey(name));
  var incomingTitle = normaliseTitle(meta.title) || extractTitle(name);
  if (PersonStore[id]) {
    // Latest non-empty title wins (Miss -> Ms over the years), judged by
    // movement date when known; explicit edits pass titleForce.
    if (incomingTitle && (meta.titleForce || !PersonStore[id].title ||
        String(meta.titleDate || '') >= String(PersonStore[id].titleDate || ''))) {
      PersonStore[id].title = incomingTitle;
      if (meta.titleDate) PersonStore[id].titleDate = meta.titleDate;
    }
    if (meta.nickname && !PersonStore[id].nickname) PersonStore[id].nickname = meta.nickname;
    if (meta.notes && !PersonStore[id].notes)       PersonStore[id].notes    = meta.notes;
    if (meta.image && !PersonStore[id].image)       PersonStore[id].image    = meta.image;
    if (name && PersonStore[id].aliases.indexOf(name) === -1) {
      PersonStore[id].aliases.push(name);
    }
    return PersonStore[id];
  }
  PersonStore[id] = {
    personId:  id,
    name:      norm,
    title:     incomingTitle,
    titleDate: meta.titleDate || '',
    nameRaw:   name,
    aliases:   name ? [name] : [],
    nickname:  meta.nickname  || '',
    notes:     meta.notes     || '',
    image:     meta.image     || '',
    contactUrl: buildDirectoryUrlForPerson(norm, ''),
    // Title is not a rank and varies per notice: never derive from it.
    inferredRank:  'Unknown',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  return PersonStore[id];
}

function buildDirectoryUrlForPerson(name, dept) {
  var clean = (name || '').replace(/^(Miss|Ms|Mr\.?|Mrs|Dr\.?|Madam)\s+/i, '')
    .replace(/\((Miss|Ms|Mr|Mrs|Dr|Madam)\)/gi, '').replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  var url = 'https://www.directory.gov.hk/basic_search2.jsp?fullname=' + encodeURIComponent(clean) + '&lang=eng';
  if (dept) url += '&ou=' + encodeURIComponent('ou=' + dept);
  return url;
}

function deduceRankFromName(name) {
  var m = (name || '').match(/^(Miss|Ms|Mr\.?|Mr|Mrs|Dr\.?|Dr|Madam)\b/i);
  return m ? m[1].replace(/\.$/, '') : 'Unknown';
}

function createPost(title) {
  var norm = normalisePostTitle(title);
  if (!norm) return null;
  var id = hashId(norm.toLowerCase());
  if (PostStore[id]) return PostStore[id];
  PostStore[id] = {
    postId:      id,
    title:       norm,
    titleRaw:    title,
    rankGroup:   classifyRank(norm),
    roleNote:    '',
    createdAt:   new Date().toISOString(),
    updatedAt:   new Date().toISOString()
  };
  return PostStore[id];
}

var RANK_ORDER = ['C', 'PSO', 'CSO', 'SSO', 'SO', 'ASO'];

function classifyRank(title) {
  var s = (title || '').trim();
  for (var i = 0; i < RANK_ORDER.length; i++) {
    if (s === RANK_ORDER[i] || s.indexOf(RANK_ORDER[i] + '(') === 0 || s.indexOf(RANK_ORDER[i] + ' ') === 0) {
      return RANK_ORDER[i];
    }
  }
  return 'OTHER';
}

function createDept(name) {
  var norm = normaliseDeptName(name);
  if (!norm) return null;
  var id = hashId(norm.toLowerCase());
  if (DeptStore[id]) return DeptStore[id];
  DeptStore[id] = {
    deptId:      id,
    name:        norm,
    nameRaw:     name,
    parentDeptId: '',
    createdAt:   new Date().toISOString(),
    updatedAt:   new Date().toISOString()
  };
  return DeptStore[id];
}

function createNotice(pnRaw, sourceFile) {
  var parsed = extractNoticeNumber(pnRaw);
  var id = parsed.serial ? hashId(parsed.serial) : hashId(pnRaw || 'unknown');
  if (NoticeStore[id]) {
    if (sourceFile && !NoticeStore[id].sourceFile) NoticeStore[id].sourceFile = sourceFile;
    return NoticeStore[id];
  }
  NoticeStore[id] = {
    noticeId:    id,
    noticeNumber: pnRaw,
    serial:      parsed.serial,
    issuedMonth: parsed.number,
    issuedYear:  parsed.year,
    sourceFile:  sourceFile || '',
    status:      'valid',
    reviewStatus:'unreviewed',
    supersededByNoticeId:   '',
    supersededByNoticeNumber:'',
    supersedesNoticeIds:    [],
    createdAt:   new Date().toISOString(),
    updatedAt:   new Date().toISOString()
  };
  return NoticeStore[id];
}

function movementHasSameCore(existing, core) {
  return existing.personId === core.personId &&
    (existing.fromPostId || '') === core.fromPostId &&
    (existing.fromDeptId || '') === core.fromDeptId &&
    (existing.toPostId || '') === core.toPostId &&
    (existing.toDeptId || '') === core.toDeptId &&
    (existing.effectiveDateKey || '') === core.effectiveDateKey &&
    (existing.noticeId || '') === core.noticeId;
}

// Map indexes over MovementStore (Step 1b): duplicate-core and ID lookups
// were O(n) scans per createMovement, making seedCanonicalFromFlat O(n^2).
// The index is rebuilt whenever the store array identity or length changes
// outside createMovement; createMovement itself keeps it up to date.
var _movementCoreIndex = null;
var _movementIdIndex = null;
var _movementIndexRef = null;
var _movementIndexSize = -1;

function _movementCoreKey(core) {
  return JSON.stringify([
    core.personId || '', core.fromPostId || '', core.fromDeptId || '',
    core.toPostId || '', core.toDeptId || '', core.effectiveDateKey || '',
    core.noticeId || ''
  ]);
}

function _ensureMovementIndex() {
  if (_movementCoreIndex && _movementIndexRef === MovementStore &&
      _movementIndexSize === MovementStore.length) {
    return;
  }
  _movementCoreIndex = new Map();
  _movementIdIndex = new Set();
  for (var i = 0; i < MovementStore.length; i++) {
    var m = MovementStore[i];
    var key = _movementCoreKey(m);
    if (!_movementCoreIndex.has(key)) _movementCoreIndex.set(key, m);
    if (m.movementId) _movementIdIndex.add(m.movementId);
  }
  _movementIndexRef = MovementStore;
  _movementIndexSize = MovementStore.length;
}

function createUniqueMovementId(seed) {
  _ensureMovementIndex();
  var movementId = hashId(seed);
  var suffix = 1;

  while (_movementIdIndex.has(movementId)) {
    movementId = hashId(seed + '|' + suffix++);
  }

  return movementId;
}

function createMovement(flatRec, sourceType) {
  // Departure (incl. legacy fake-post rows): no destination post/dept is
  // created, so 'Resignation' never becomes a PostStore entry or holder.
  var dep = departureInfo(flatRec);
  flatRec.movementType = dep.movementType;
  flatRec.departureReason = dep.departureReason;
  if (dep.movementType === 'Departure') { flatRec.to_post = ''; flatRec.to_dept = ''; }
  flatRec.dateISO = normaliseEffectiveDate(flatRec.dateISO || flatRec.date);
  flatRec.date = formatEffectiveDate(flatRec.dateISO);
  sourceType = sourceType || 'manual';

  var person     = createPerson(flatRec.name,  { title: flatRec.title || '', titleDate: flatRec.dateISO || '', nickname: personMapValue(personNicknames, flatRec.name), notes: personMapValue(personNotes, flatRec.name), image: personMapValue(personImages, flatRec.name) });
  var fromPost   = flatRec.from_post ? createPost(flatRec.from_post) : null;
  var fromDept   = flatRec.from_dept ? createDept(flatRec.from_dept) : null;
  var toPost     = flatRec.to_post   ? createPost(flatRec.to_post)   : null;
  var toDept     = flatRec.to_dept   ? createDept(flatRec.to_dept)   : null;
  var notice     = createNotice(flatRec.posting_notice, '');

  var dateKey = parseDateToKey(flatRec.date);
  var core = {
    personId: person.personId,
    fromPostId: fromPost ? fromPost.postId : '',
    fromDeptId: fromDept ? fromDept.deptId : '',
    toPostId: toPost ? toPost.postId : '',
    toDeptId: toDept ? toDept.deptId : '',
    effectiveDateKey: dateKey,
    noticeId: notice.noticeId
  };

  _ensureMovementIndex();
  var existingCore = _movementCoreIndex.get(_movementCoreKey(core));
  if (existingCore && movementHasSameCore(existingCore, core)) {
    return updateMovementFromFlat(existingCore, flatRec, sourceType);
  }

  /*
   * Include both department IDs in the deterministic identity. If an older
   * record already exists with the same logical core, the duplicate lookup
   * above preserves its ID; a genuine hash collision instead gets a stable
   * suffix rather than replacing another movement.
   */
  var seed = JSON.stringify([
    core.personId,
    core.fromPostId,
    core.fromDeptId,
    core.toPostId,
    core.toDeptId,
    core.effectiveDateKey,
    core.noticeId
  ]);
  var importedMovementId = String(flatRec._movementId || '').trim();
  var importedIdIsTaken = importedMovementId && _movementIdIndex.has(importedMovementId);
  var movementId = importedMovementId && !importedIdIsTaken
    ? importedMovementId
    : createUniqueMovementId(seed);

  var remarkMeta = typeof parsePostingRemark === 'function'
    ? parsePostingRemark(flatRec.remark || '')
    : parseRemark(flatRec.remark || '');
  var validation = validateMovement(flatRec);

  var valStatus = 'ok';
  if (validation.hasErrors) {
    valStatus = 'error';
  } else if (!validation.valid) {
    valStatus = 'warning';
  }

  var mov = {
    movementId:           movementId,
    personId:             person.personId,
    fromPostId:           fromPost ? fromPost.postId : '',
    fromDeptId:           fromDept ? fromDept.deptId : '',
    toPostId:             toPost ? toPost.postId : '',
    toDeptId:             toDept ? toDept.deptId : '',
    effectiveDate:        flatRec.date || '',
    effectiveDateKey:     dateKey,
    noticeId:             notice.noticeId,
    remark:               flatRec.remark || '',
    parsedRemarkType:     remarkMeta.primaryRemarkType || remarkMeta.type || 'general',
    parsedFlags:          remarkMeta.parsedFlags || remarkMeta.flags || [],
    linkedViceName:       remarkMeta.linkedViceName       || '',
    linkedPnReference:    remarkMeta.linkedPnReference    || '',
    attachmentFlag:       remarkMeta.attachmentFlag       || false,
    temporaryPostFlag:    remarkMeta.temporaryPostFlag    || false,
    redeployedFlag:       remarkMeta.redeployedFlag       || false,
    retitledFlag:         remarkMeta.retitledFlag         || false,
    movementType:         dep.movementType,
    departureReason:      dep.departureReason,
    supersededFlag:       flatRec.supersededFlag !== undefined ? !!flatRec.supersededFlag : (remarkMeta.supersededFlag || false),
    cancelledFlag:        flatRec.cancelledFlag !== undefined ? !!flatRec.cancelledFlag : (remarkMeta.cancelledFlag || false),
    parserConfidence:     remarkMeta.parserConfidence     || 'low',
    needsReview:          remarkMeta.needsReview          || false,
    supersedesMovementId: flatRec.supersedesMovementId || '',
    supersededByMovementId: flatRec.supersededByMovementId || '',
    sourceType:           sourceType,
    reviewStatus:         'unreviewed',
    validationStatus:     valStatus,
    validationIssues:     validation.issues,
    createdAt:            new Date().toISOString(),
    updatedAt:            new Date().toISOString()
  };

  MovementStore.push(mov);
  if (_movementCoreIndex && _movementIndexRef === MovementStore) {
    var newKey = _movementCoreKey(mov);
    if (!_movementCoreIndex.has(newKey)) _movementCoreIndex.set(newKey, mov);
    if (mov.movementId) _movementIdIndex.add(mov.movementId);
    _movementIndexSize = MovementStore.length;
  }
  return mov;
}

function updateMovementFromFlat(existing, flatRec, sourceType) {
  var depU = departureInfo(flatRec);
  existing.movementType = depU.movementType;
  existing.departureReason = depU.departureReason;
  if (depU.movementType === 'Departure') {
    existing.toPostId = ''; existing.toDeptId = '';
    flatRec.to_post = ''; flatRec.to_dept = '';
  }
  flatRec.dateISO = normaliseEffectiveDate(flatRec.dateISO || flatRec.date);
  flatRec.date = formatEffectiveDate(flatRec.dateISO);
  existing.remark = flatRec.remark || existing.remark;
  var meta = typeof parsePostingRemark === 'function'
    ? parsePostingRemark(flatRec.remark || '')
    : parseRemark(flatRec.remark || '');
  existing.parsedRemarkType  = meta.primaryRemarkType || meta.type || existing.parsedRemarkType;
  existing.parsedFlags       = meta.parsedFlags       || meta.flags || existing.parsedFlags;
  existing.linkedViceName    = meta.linkedViceName    || existing.linkedViceName    || '';
  existing.linkedPnReference = meta.linkedPnReference || existing.linkedPnReference || '';
  existing.attachmentFlag    = meta.attachmentFlag    || existing.attachmentFlag    || false;
  existing.temporaryPostFlag = meta.temporaryPostFlag || existing.temporaryPostFlag || false;
  existing.redeployedFlag    = meta.redeployedFlag    || existing.redeployedFlag    || false;
  existing.retitledFlag      = meta.retitledFlag      || existing.retitledFlag      || false;
  existing.supersededFlag    = flatRec.supersededFlag !== undefined ? !!flatRec.supersededFlag : (meta.supersededFlag || existing.supersededFlag || false);
  existing.cancelledFlag     = flatRec.cancelledFlag !== undefined ? !!flatRec.cancelledFlag : (meta.cancelledFlag || existing.cancelledFlag || false);
  existing.supersedesMovementId = flatRec.supersedesMovementId || existing.supersedesMovementId || '';
  existing.supersededByMovementId = flatRec.supersededByMovementId || existing.supersededByMovementId || '';
  existing.parserConfidence  = meta.parserConfidence  || existing.parserConfidence  || 'low';
  existing.needsReview       = meta.needsReview       || existing.needsReview       || false;
  existing.sourceType = sourceType || existing.sourceType;
  existing.updatedAt = new Date().toISOString();
  return existing;
}

function parseRemark(remark) {
  if (typeof parsePostingRemark === 'function') {
    var parsed = parsePostingRemark(remark);
    return { type:  parsed.primaryRemarkType || 'general', flags: parsed.parsedFlags || [] };
  }
  var text = (remark || '').trim().toLowerCase();
  var result = { type: 'general', flags: [] };
  if (!text) return result;
  if (/\bacting\b|\(acting\)/.test(text)) result.type = 'acting';
  if (/\bpromotion\b/.test(text))   result.flags.push('promotion');
  if (/\btransfer\b/.test(text))    result.flags.push('transfer');
  return result;
}

var adminOverrides = (function() {
  try { return JSON.parse(localStorage.getItem('sys_admin_overrides_pro') || '{}'); }
  catch(e) { return {}; }
})();

function setAdminOverride(index, value) {
  adminOverrides[index] = value;
  try { localStorage.setItem('sys_admin_overrides_pro', JSON.stringify(adminOverrides)); } catch(e) {}
}

function clearAdminOverrides() {
  adminOverrides = {};
  try { localStorage.setItem('sys_admin_overrides_pro', '{}'); } catch(e) {}
}

// While seedCanonicalFromFlat rebuilds the stores, per-movement validation
// must NOT run validateMovementV2: that revalidates ALL records, so seeding
// N movements cost N full validations (1083 x validateAllRecords — the
// edit-freeze). Seed validates once, in batch, after the loop instead.
var _seedingCanonical = false;

function validateMovement(rec) {
  var allRecords = typeof records !== 'undefined' ? records : [];
  if (!_seedingCanonical && typeof validateMovementV2 === 'function') {
    return validateMovementV2(rec, allRecords);
  }
  var issues = [];
  if (!rec.name || rec.name.trim() === '')           issues.push('[R01] missing name');
  if (!rec.to_post || rec.to_post.trim() === '')     issues.push('[R04] missing to_post');
  if (!rec.to_dept || rec.to_dept.trim() === '')     issues.push('[R05] missing to_dept');
  if (!rec.date || rec.date.trim() === '')           issues.push('[R02] missing date');
  if (!rec.posting_notice || rec.posting_notice.trim() === '') issues.push('[R03] missing posting_notice');
  if (rec.posting_notice && /^\d{4}-\d{2}-\d{2}T/.test(rec.posting_notice))
    issues.push('[S01] PN No. may be a date');
  var dk = parseDateToKey(rec.date);
  if (dk && (dk < '20000101' || dk > '21000101'))
    issues.push('[S02] date out of plausible range: ' + rec.date);
  var hasErrors = issues.some(function(s) { return s.indexOf('[R0') === 0 || s.indexOf('[S01]') === 0; });
  return { valid: issues.length === 0, issues: issues, severity: hasErrors ? 'error' : (issues.length > 0 ? 'warning' : 'ok'), hasErrors: hasErrors };
}

// ---- migration layer ----------------------------------------------------

function seedCanonicalFromFlat(recordsArray) {
  if (!recordsArray) return;
  PersonStore = {}; PostStore = {}; DeptStore = {}; MovementStore = []; NoticeStore = {};
  var seeded = [];
  _seedingCanonical = true;
  try {
    for (var i = 0; i < recordsArray.length; i++) {
      seeded.push(createMovement(recordsArray[i], 'import'));
    }
  } finally {
    _seedingCanonical = false;
  }
  resolveNoticeStatuses();
  applyMetadata();
  // One batch validation for the whole seed (was: one full validation per
  // movement inside createMovement). Results are index-aligned with
  // recordsArray; deduped cores share a movement, last assignment wins.
  if (typeof validateAllRecords === 'function' && recordsArray.length) {
    try {
      var full = validateAllRecords(recordsArray, {
        adminOverride: (typeof adminOverrides !== 'undefined' ? adminOverrides : {})
      });
      for (var j = 0; j < seeded.length && j < full.results.length; j++) {
        var mov = seeded[j], res = full.results[j];
        if (!mov || !res) continue;
        mov.validationStatus = res.severity || 'ok';
        mov.validationIssues = (res.issues || []).map(function(iss) {
          return '[' + iss.ruleId + '] ' + iss.message;
        });
      }
    } catch (e) { /* single-record statuses from createMovement remain */ }
  }
}

function applyMetadata() {
  // Identity-keyed: metadata stored under any title variant applies to
  // the one canonical person.
  for (var id in PersonStore) {
    var p = PersonStore[id];
    var nick = personMapValue(personNicknames, p.name);
    if (nick && !p.nickname) p.nickname = nick;
    var notes = personMapValue(personNotes, p.name);
    if (notes && !p.notes) p.notes = notes;
    var image = personMapValue(personImages, p.name);
    if (image && !p.image) p.image = image;
  }
  // Role notes keyed under any spelling variant apply to every
  // PostStore title entity of that identity (title-only store).
  Object.keys(roleNotes).sort().forEach(function(key) {
    if (!roleNotes[key]) return;
    var titleIdentity = postIdentityPart(key.split('||')[0]);
    if (!titleIdentity) return;
    Object.keys(PostStore).forEach(function(pid) {
      if (postIdentityPart(PostStore[pid].title) === titleIdentity &&
          !PostStore[pid].roleNote) {
        PostStore[pid].roleNote = roleNotes[key];
      }
    });
  });
}

function exportCanonicalToFlat() {
  var flat = [];
  for (var i = 0; i < MovementStore.length; i++) {
    var m = MovementStore[i];
    var person     = PersonStore[m.personId];
    var fromPost   = PostStore[m.fromPostId];
    var fromDept   = DeptStore[m.fromDeptId];
    var toPost     = PostStore[m.toPostId];
    var toDept     = DeptStore[m.toDeptId];
    var notice     = NoticeStore[m.noticeId];
    flat.push({
      name:           person ? person.name : '',
      from_post:      fromPost ? fromPost.title : '',
      from_dept:      fromDept ? fromDept.name  : '',
      to_post:        toPost   ? toPost.title   : '',
      to_dept:        toDept   ? toDept.name    : '',
      date:           m.effectiveDate,
      remark:         m.remark,
      posting_notice: notice ? notice.noticeNumber : ''
    });
  }
  return flat;
}

// personImages can hold many base64 bodies; JSON.stringify + localStorage
// write of the whole map on every edit was a visible freeze. Persist only
// when a cheap sampled signature changes (name + length + head/mid/tail
// slices per body). Photo upload/remove persist directly in app.js, and
// Drive/IndexedDB are authoritative for migrated photos, so a sampled
// signature is safe for this local cache.
var _lastPersistedImagesSig = null;
function _personImagesSignature() {
  var names = Object.keys(personImages || {}).sort();
  var parts = [String(names.length)];
  for (var i = 0; i < names.length; i++) {
    var body = String(personImages[names[i]] || '');
    var mid = Math.floor(body.length / 2);
    parts.push(names[i] + ':' + body.length + ':' +
      body.slice(0, 48) + body.slice(mid, mid + 48) + body.slice(-48));
  }
  return parts.join('|');
}
function _persistPersonImagesIfChanged() {
  var sig = _personImagesSignature();
  if (sig === _lastPersistedImagesSig) return;
  _lastPersistedImagesSig = sig;
  try { localStorage.setItem('sys_person_images_pro', JSON.stringify(personImages)); } catch (e) {}
}

function syncMetadataToLegacy() {
  for (var id in PersonStore) {
    var p = PersonStore[id];
    // Canonical bare-name keys; drop title-variant duplicates locally so
    // the maps converge on one entry per colleague.
    [personNicknames, personNotes, personImages].forEach(function(map) {
      Object.keys(map).forEach(function(k) {
        if (k !== p.name && samePersonName(k, p.name)) delete map[k];
      });
    });
    if (p.nickname) personNicknames[p.name] = p.nickname;
    if (p.notes)    personNotes[p.name]    = p.notes;
    if (p.image)    personImages[p.name]   = p.image;
  }
  localStorage.setItem('sys_person_nicknames_pro', JSON.stringify(personNicknames));
  localStorage.setItem('sys_person_notes_pro',     JSON.stringify(personNotes));
  _persistPersonImagesIfChanged();
  // Role notes are pair-keyed (Title||Dept) in any spelling; never
  // synthesise a dept-less duplicate key from the title-only store,
  // or it re-enters sync as a separate post. Drop a dept-less legacy
  // duplicate when a full pair key for the same title exists.
  Object.keys(roleNotes).forEach(function(key) {
    var parts = key.split('||');
    if (parts.length < 2 || parts.slice(1).join('||')) return;
    var titleId = postIdentityPart(parts[0]);
    var hasPair = Object.keys(roleNotes).some(function(other) {
      var op = other.split('||');
      return op.length >= 2 && op.slice(1).join('||') &&
        postIdentityPart(op[0]) === titleId;
    });
    if (hasPair) delete roleNotes[key];
  });
  localStorage.setItem('sys_role_notes_pro', JSON.stringify(roleNotes));
}

function findMovementsByPersonName(name) {
  var pid = hashId(personIdentityKey(name));
  return MovementStore.filter(function(m) { return m.personId === pid; });
}

function findMovementsByRole(post, dept) {
  // Identity match: movements stated under any spelling variant (and,
  // via retitle links, under the old title) belong to the one post.
  // Blank dept matches any department (legacy behaviour).
  var targetTitle = post ? postIdentityPart(post) : '';
  var targetDept = dept ? postIdentityPart(dept) : '';
  var targetCanonical = (post && dept)
    ? canonicalPostIdentityOf(post, dept) : '';
  return MovementStore.filter(function(m) {
    var toPost = PostStore[m.toPostId];
    var toDept = DeptStore[m.toDeptId];
    if (targetCanonical) {
      if (!toPost || !toDept) return false;
      return canonicalPostIdentityOf(toPost.title, toDept.name) ===
        targetCanonical;
    }
    if (targetTitle &&
        (!toPost || postIdentityPart(toPost.title) !== targetTitle)) {
      return false;
    }
    if (targetDept &&
        (!toDept || postIdentityPart(toDept.name) !== targetDept)) {
      return false;
    }
    return true;
  });
}

function findMovementsByNotice(pnRaw) {
  var parsed = extractNoticeNumber(pnRaw);
  var nid = parsed.serial ? hashId(parsed.serial) : hashId(pnRaw || '');
  return MovementStore.filter(function(m) { return m.noticeId === nid; });
}

function getCurrentHolder(post, dept) {
  var postTitle = post && typeof post === 'object'
    ? post.title || ''
    : post || '';
  var deptName = dept && typeof dept === 'object'
    ? dept.name || ''
    : dept || '';

  if (PostStore[postTitle]) postTitle = PostStore[postTitle].title;
  if (DeptStore[deptName]) deptName = DeptStore[deptName].name;
  postTitle = normalisePostTitle(postTitle);
  deptName = normaliseDeptName(deptName);

  if (typeof getOccupancySnapshot === 'function') {
    try {
      var todayKey = typeof formatTodayKey === 'function'
        ? formatTodayKey()
        : (new Date().getFullYear() + String(new Date().getMonth() + 1).padStart(2, '0') + String(new Date().getDate()).padStart(2, '0'));
      var snapshot = getOccupancySnapshot(todayKey);
      var entry = snapshot[canonicalPostIdentityOf(postTitle, deptName)] ||
        snapshot[postTitle + '||' + deptName];
      var snapshotHolder = entry && (entry.substantiveHolder || entry.actingHolder);

      if (!snapshotHolder) return null;

      var snapshotMovement = null;
      for (var i = 0; i < MovementStore.length; i++) {
        if (MovementStore[i].movementId === snapshotHolder.movementId) {
          snapshotMovement = MovementStore[i];
          break;
        }
      }

      return {
        person: PersonStore[snapshotHolder.personId] || null,
        movement: snapshotMovement
      };
    } catch (error) {
      // Fall through for legacy environments with a partially loaded engine.
    }
  }

  var todayKeyFallback = typeof formatTodayKey === 'function'
    ? formatTodayKey()
    : '';
  var movs = findMovementsByRole(postTitle, deptName)
    .filter(function(m) {
      var remarkType = String(m.parsedRemarkType || '').toLowerCase();
      if (!m.toPostId || !m.toDeptId) return false;
      if (remarkType === 'transfer-out') return false;
      if (todayKeyFallback && m.effectiveDateKey > todayKeyFallback) return false;
      if (typeof isMovementActiveForOccupancy === 'function') {
        return isMovementActiveForOccupancy(m);
      }
      return !m.cancelledFlag && !m.supersededFlag;
    })
    .sort(function(a, b) {
      return (b.effectiveDateKey || '').localeCompare(a.effectiveDateKey || '');
    });
  if (movs.length === 0) return null;
  var latest = movs[0];
  return { person: PersonStore[latest.personId] || null, movement: latest };
}

function getAllDepts() {
  return Object.values(DeptStore).sort(function(a, b) { return a.name.localeCompare(b.name, 'en'); });
}

function getAllPersons() {
  return Object.values(PersonStore).sort(function(a, b) { return a.name.localeCompare(b.name, 'en'); });
}

function getValidationSummary() {
  // Prefer the app's validation cache (Step 1b): renderCurrentTable calls
  // this on every render/search, and revalidating everything each time was
  // the main typing lag. Falls back to a full validation only when no cache
  // exists yet (e.g. data-model used standalone in tests).
  var cache = null;
  try { cache = (typeof _validationCache !== 'undefined') ? _validationCache : null; } catch (e) { cache = null; }
  var unreviewed = 0;
  for (var ui = 0; ui < MovementStore.length; ui++) {
    if (MovementStore[ui].reviewStatus === 'unreviewed') unreviewed++;
  }
  if (cache && cache.summary && cache.results) {
    var issues = [];
    cache.results.forEach(function(r) {
      if (r.issues && r.issues.length) {
        issues.push({ index: r.index, person: (typeof records !== 'undefined' && records[r.index]) ? records[r.index].name : '', issues: r.issues.map(function(i) { return '[' + i.ruleId + '] ' + i.message; }), severity: r.severity, overridden: r.overridden });
      }
    });
    return { total: cache.summary.total, ok: cache.summary.ok, warning: cache.summary.warning,
      error: cache.summary.error, errorsBlocking: cache.errorsBlocking,
      unreviewed: unreviewed, issues: issues };
  }
  if (typeof validateAllRecords === 'function' && typeof records !== 'undefined') {
    var full = validateAllRecords(records, { adminOverride: adminOverrides });
    var fullIssues = [];
    full.results.forEach(function(r) {
      if (r.issues && r.issues.length) {
        fullIssues.push({ index: r.index, person: records[r.index] ? records[r.index].name : '', issues: r.issues.map(function(i) { return '[' + i.ruleId + '] ' + i.message; }), severity: r.severity, overridden: r.overridden });
      }
    });
    return { total: full.summary.total, ok: full.summary.ok, warning: full.summary.warning,
      error: full.summary.error, errorsBlocking: full.errorsBlocking,
      unreviewed: unreviewed, issues: fullIssues };
  }
  var ok = 0, warn = 0, err = 0;
  for (var vi = 0; vi < MovementStore.length; vi++) {
    if (MovementStore[vi].validationStatus === 'ok') ok++;
    else if (MovementStore[vi].validationStatus === 'warning') warn++;
    else if (MovementStore[vi].validationStatus === 'error') err++;
  }
  return { total: MovementStore.length, ok: ok, warning: warn, error: err, unreviewed: unreviewed, issues: [], errorsBlocking: err };
}

function syncCanonicalStores(recordsArray, options) {
  seedCanonicalFromFlat(recordsArray);
  // Occupancy is cached by date only and replayed from MovementStore:
  // a rebuild that swaps the store MUST drop the cache, or a render
  // that ran between the edit (cache invalidated, store still stale)
  // and this idle rebuild leaves a ghost holder cached indefinitely
  // (deleted CHAN Tai-man still 現任 SO(Admin), 2026-12-17).
  if (typeof invalidateOccupancyCache === 'function') {
    invalidateOccupancyCache();
  }
  // Honour skipMetadataPersist (app.js saveEdit passes it): a movement edit
  // does not change nicknames/notes/images/role notes, so re-persisting
  // them (photo bodies included) per edit was pure freeze.
  if (!options || !options.skipMetadataPersist) syncMetadataToLegacy();
  _persistMovementSupersessionLinks();
}

function dumpCanonical() {
  console.log('=== Canonical Data Model Dump ===');
  console.log('Persons:',     Object.keys(PersonStore).length,  PersonStore);
  console.log('Posts:',       Object.keys(PostStore).length,    PostStore);
  console.log('Departments:', Object.keys(DeptStore).length,    DeptStore);
  console.log('Movements:',   MovementStore.length,             MovementStore);
  console.log('Notices:',     Object.keys(NoticeStore).length,  NoticeStore);
  console.log('Validation:',  getValidationSummary());
}
