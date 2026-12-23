// ==========================================================================
// Posting Manager — As-Of-Date Occupancy Engine
// ==========================================================================
// Reconstructs post occupancy at any selected date (Puk's rule,
// refined 2026-12-23): the holder is the person of the latest
// LANDING movement into the post with effective date <= the selected
// date, UNLESS that holder then has a later (still <= selected date)
// active movement leaving that post, in which case it is vacant —
// no fallback to an earlier lander. Earlier landers without a leave
// record are simply superseded by the latest landing, and future
// landing/leaving movements (> selected date) never affect the view.
//
// Dependencies, loaded before this file:
//   - data-model-4.js
//   - MovementStore, PersonStore, PostStore, DeptStore, NoticeStore
//   - isMovementActiveForOccupancy()
//   - normalisePersonName(), hashId() where available
//
// Required script order:
//   remark-parser.js
//   data-model-4.js
//   validation-engine-6.js
//   as-of-date-engine.js
//   audit-trail.js
//   app.js
// ==========================================================================

'use strict';

// ---- cache ----------------------------------------------------------------

var OCCUPANCY_CACHE = {};
var OCCUPANCY_CACHE_DATE = '';
var MOVEMENTS_SORTED = null;
// Cache of the retitle alias maps built from the global
// _postRetitleLinks object (see postKey). Keyed by object identity;
// invalidateOccupancyCache() also clears it, so an in-place mutation
// of the link map is picked up whenever the app invalidates on a
// link change.
var _occupancyRetitleCacheSource = null;
var _occupancyRetitleAlias = null;

function invalidateOccupancyCache() {
  OCCUPANCY_CACHE = {};
  OCCUPANCY_CACHE_DATE = '';
  MOVEMENTS_SORTED = null;
  _occupancyRetitleCacheSource = null;
  _occupancyRetitleAlias = null;
}

// ---- date and sorting helpers ---------------------------------------------

function formatTodayKey() {
  var date = new Date();

  return String(date.getFullYear()) +
    String(date.getMonth() + 1).padStart(2, '0') +
    String(date.getDate()).padStart(2, '0');
}

function formatDisplayDate(dateKey) {
  var key = String(dateKey || '');

  if (!/^\d{8}$/.test(key)) {
    return key;
  }

  return key.substring(6, 8) + '.' +
    key.substring(4, 6) + '.' +
    key.substring(0, 4);
}

function pnToSortable(raw) {
  if (!raw) {
    return 0;
  }

  var match = String(raw).match(/(\d{1,4})\s*\/\s*(\d{4})/);

  if (match) {
    return parseInt(match[2], 10) * 10000 + parseInt(match[1], 10);
  }

  var numeric = parseInt(raw, 10);
  return isNaN(numeric) ? 0 : numeric;
}

function compareMovements(a, b) {
  var dateA = a.effectiveDateKey || '';
  var dateB = b.effectiveDateKey || '';

  if (dateA !== dateB) {
    return dateA.localeCompare(dateB);
  }

  var noticeA = a.noticeId && NoticeStore[a.noticeId]
    ? NoticeStore[a.noticeId].noticeNumber
    : '';

  var noticeB = b.noticeId && NoticeStore[b.noticeId]
    ? NoticeStore[b.noticeId].noticeNumber
    : '';

  var pnA = pnToSortable(noticeA);
  var pnB = pnToSortable(noticeB);

  if (pnA !== pnB) {
    return pnA - pnB;
  }

  var updatedA = a.updatedAt || a.createdAt || '';
  var updatedB = b.updatedAt || b.createdAt || '';

  if (updatedA !== updatedB) {
    return updatedA > updatedB ? 1 : -1;
  }

  return 0;
}

function getSortedMovements() {
  if (MOVEMENTS_SORTED) {
    return MOVEMENTS_SORTED;
  }

  var source = Array.isArray(MovementStore)
    ? MovementStore
    : [];

  MOVEMENTS_SORTED = source.filter(function(movement) {
    if (typeof isMovementActiveForOccupancy === 'function') {
      return isMovementActiveForOccupancy(movement);
    }

    return !movement.cancelledFlag && !movement.supersededFlag;
  });

  MOVEMENTS_SORTED.sort(compareMovements);

  return MOVEMENTS_SORTED;
}

// ---- post helpers ----------------------------------------------------------

// Post identity is punctuation/space-insensitive: ASO(A1) and
// ASO(A)1, ASO(P&IA) and ASO(P&I)A, dept 'Plan D'/'PlanD' are ONE
// occupancy entry; SO(SD) vs SO(S&D) differ (& / + kept). Identity
// key = alphanumeric+&/+ uppercase of
// title and dept, separator kept (accented Latin / CJK letters kept).
// Keep in sync with sync-utils.js postIdentityPart.
//
// Post-retitle links (global _postRetitleLinks, set by the app):
//   { "OldTitle||Dept": { retitledToKey: "NewTitle||Dept", ... } }
// A retitled post is also ONE occupancy entry, under the canonical
// (new) title's identity. Matching is by identity, the old->new chain
// is followed cycle-safely, and a link may change the department. The
// same title in a different department stays a distinct post unless
// linked. A punctuation-only link is a self-edge and is dropped: the
// variants already merge without it. Display spelling (entry
// postTitle/deptName) is resolved per snapshot from movement mentions
// (most recent, majority tie-break); the state key itself is the
// identity key and must never be shown to the user.

function _occupancyIdentityPart(value) {
  return String(value || '').toUpperCase()
    .replace(/[^A-Z0-9&/+\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
}

function _occupancySplitKey(key) {
  var s = String(key || '');
  var sep = s.indexOf('||');
  if (sep < 0) return null;
  return [s.slice(0, sep), s.slice(sep + 2)];
}

function _occupancyIdentityKey(post, dept) {
  var title = _occupancyIdentityPart(post);
  if (!title) return '';
  return title + '||' + _occupancyIdentityPart(dept);
}

function _occupancyKeyIdentity(key) {
  var parts = _occupancySplitKey(key);
  if (!parts) return '';
  return _occupancyIdentityKey(parts[0], parts[1]);
}

// { alias: {identityOld: identityNew},
//   targetDisplay: {identityNew: "NewTitle||Dept"} }
// targetDisplay is the display-spelling fallback for a retitled post
// with no mention stated under the new title yet. Malformed and
// punctuation-only (self-identity) entries are skipped; first entry
// wins on an identity collision.
function _occupancyRetitleMaps() {
  var links = (typeof _postRetitleLinks !== 'undefined')
    ? _postRetitleLinks : null;
  if (!links || typeof links !== 'object') {
    _occupancyRetitleCacheSource = null;
    _occupancyRetitleAlias = null;
    return null;
  }
  if (_occupancyRetitleCacheSource === links && _occupancyRetitleAlias) {
    return _occupancyRetitleAlias;
  }

  var alias = {};
  var targetDisplay = {};
  Object.keys(links).sort().forEach(function(oldKey) {
    var entry = links[oldKey];
    var target = typeof entry === 'string'
      ? entry : (entry && entry.retitledToKey);
    var oldParts = _occupancySplitKey(oldKey);
    var newParts = _occupancySplitKey(target);
    if (!oldParts || !newParts) return;
    var from = _occupancyIdentityKey(oldParts[0], oldParts[1]);
    var to = _occupancyIdentityKey(newParts[0], newParts[1]);
    if (!from || !to || from === to) return;
    if (!String(oldParts[1]).trim() || !String(newParts[1]).trim()) return;
    var display = String(newParts[0]).trim() + '||' +
      String(newParts[1]).trim();
    if (alias[from] === undefined) alias[from] = to;
    if (targetDisplay[to] === undefined) targetDisplay[to] = display;
  });

  _occupancyRetitleCacheSource = links;
  _occupancyRetitleAlias = { alias: alias, targetDisplay: targetDisplay };
  return _occupancyRetitleAlias;
}

function _occupancyCanonicalIdentity(identity, maps) {
  var path = [];
  var current = identity;
  while (maps && maps.alias[current] !== undefined) {
    var seenAt = path.indexOf(current);
    if (seenAt >= 0) {
      // Cycle (e.g. A->B->A): every member canonicalises to the
      // lexicographically smallest member, so they share one entry.
      return path.slice(seenAt).sort()[0];
    }
    path.push(current);
    current = maps.alias[current];
  }
  return current;
}

// Canonical post identity key for a title/dept pair, across spelling
// variants and retitle links. Blank title keeps the legacy '||'
// sentinel that callers filter out.
function postKey(post, dept) {
  if (!String(post || '').trim()) return '||';
  var identity = _occupancyIdentityKey(post, dept);
  if (!identity) return '||';
  return _occupancyCanonicalIdentity(identity, _occupancyRetitleMaps());
}

// Canonicalise an existing "Title||Dept" key string (any spelling) to
// the post identity key.
function _occupancyCanonicalKeyString(key) {
  var parts = _occupancySplitKey(key);
  if (!parts) return key;
  return postKey(parts[0], parts[1]);
}

// Display spelling per canonical identity from mentions on or before
// the selected date: most recent mention wins, majority breaks ties,
// spelling order makes it deterministic. Mentions stated under a
// retitled post's old title do not compete (the new title shows);
// with none, the link target spelling is the fallback.
function _occupancyDisplaySpellings(movements, selectedDateKey) {
  var maps = _occupancyRetitleMaps();
  var groups = {};
  var fallback = {};
  (movements || []).forEach(function(movement) {
    var dateKey = movement.effectiveDateKey || '';
    if (!/^\d{8}$/.test(dateKey) || dateKey > selectedDateKey) return;
    var pairs = [
      getPostPair(movement, 'from'),
      movement.movementType === 'Departure'
        ? null : getPostPair(movement, 'to')
    ];
    pairs.forEach(function(pair) {
      if (!pair || !pair.postTitle || !pair.deptName) return;
      var spelling = pair.postTitle.trim() + '||' + pair.deptName.trim();
      var identity = _occupancyIdentityKey(pair.postTitle, pair.deptName);
      var canonical = _occupancyCanonicalIdentity(identity, maps);
      if (!fallback[canonical]) {
        fallback[canonical] = (maps && maps.targetDisplay[canonical]) ||
          spelling;
      }
      if (identity !== canonical) return;
      if (!groups[canonical]) groups[canonical] = {};
      var g = groups[canonical][spelling] ||
        (groups[canonical][spelling] = { count: 0, latest: '' });
      g.count++;
      if (dateKey > g.latest) g.latest = dateKey;
    });
  });
  var out = {};
  Object.keys(fallback).forEach(function(canonical) {
    var spellings = groups[canonical] || {};
    var keys = Object.keys(spellings);
    var chosen = fallback[canonical];
    if (keys.length) {
      keys.sort(function(a, b) {
        var ga = spellings[a], gb = spellings[b];
        if (ga.latest !== gb.latest) return ga.latest < gb.latest ? 1 : -1;
        if (ga.count !== gb.count) return gb.count - ga.count;
        return a < b ? -1 : 1;
      });
      chosen = keys[0];
    }
    var parts = _occupancySplitKey(chosen) || [chosen, ''];
    out[canonical] = {
      key: chosen, title: parts[0], dept: parts[1]
    };
  });
  return out;
}

function getPostPair(movement, direction) {
  var postId = direction === 'from'
    ? movement.fromPostId
    : movement.toPostId;

  var deptId = direction === 'from'
    ? movement.fromDeptId
    : movement.toDeptId;

  var post = PostStore[postId];
  var dept = DeptStore[deptId];

  if (!post || !dept) {
    return null;
  }

  return {
    key: postKey(post.title, dept.name),
    postTitle: post.title || '',
    deptName: dept.name || ''
  };
}

function getCurrentOverrideStatus(key, selectedDateKey) {
  /*
   * postOverrides contains only present-state instructions and does not
   * contain an effective date. Therefore it is applied only to today.
   * Keys are stored "Title||Dept" strings in any spelling; matching is
   * by post identity, so a mark stored under ASO(A1) applies to the
   * ASO(A)1 entry. An obsolete override recorded under a retitled
   * post's OLD title must not hide the canonical (new-title) entry:
   * only overrides whose own identity is the canonical identity
   * apply. An explicit 'active' (restore) wins over a stale variant
   * 'deleted'.
   */
  if (selectedDateKey !== formatTodayKey()) {
    return '';
  }
  if (typeof postOverrides === 'undefined' || !postOverrides) {
    return '';
  }
  var maps = _occupancyRetitleMaps();
  var canonical = _occupancyCanonicalKeyString(key);
  var status = '';
  Object.keys(postOverrides).forEach(function(overrideKey) {
    var identity = _occupancyKeyIdentity(overrideKey);
    if (!identity || identity !== canonical) return;
    if (_occupancyCanonicalIdentity(identity, maps) !== identity) return;
    if (postOverrides[overrideKey] === 'active') status = 'active';
    else if (postOverrides[overrideKey] === 'deleted' &&
        status !== 'active') status = 'deleted';
  });
  return status;
}

function ensureEntry(state, key, movement, selectedDateKey, display) {
  if (!state[key]) {
    // key is the canonical identity key; title/dept shown come from
    // the display spelling resolver, never from splitting the
    // identity key (ASOA1 is not a title).
    var isObsolete = getCurrentOverrideStatus(key, selectedDateKey) === 'deleted';
    var title = display ? display.title : '';
    var dept = display ? display.dept : '';
    if (!title && movement) {
      var pair = getPostPair(movement, 'to') ||
        getPostPair(movement, 'from');
      if (pair) { title = pair.postTitle; dept = pair.deptName; }
    }

    state[key] = {
      postKey: key,
      postDisplayKey: title ? title + '||' + dept : key,
      postTitle: title,
      deptName: dept,
      substantiveHolder: null,
      actingHolder: null,
      futureIncoming: null,
      landingMovement: null,
      landingKind: '',
      isVacant: !isObsolete,
      isObsolete: isObsolete,
      lastMovement: movement || null,
      heldSince: ''
    };
  } else if (display && display.title &&
      state[key].postDisplayKey !== display.key) {
    state[key].postDisplayKey = display.key;
    state[key].postTitle = display.title;
    state[key].deptName = display.dept;
  }

  if (
    movement &&
    (
      !state[key].lastMovement ||
      compareMovements(movement, state[key].lastMovement) > 0
    )
  ) {
    state[key].lastMovement = movement;
  }

  return state[key];
}

function holderFromMovement(movement) {
  var person = PersonStore[movement.personId];

  return {
    personId: movement.personId || '',
    name: person ? person.name || '' : '',
    nickname: person ? person.nickname || '' : '',
    image: person ? person.image || '' : '',
    effectiveDate: movement.effectiveDate || '',
    effectiveDateKey: movement.effectiveDateKey || '',
    movementId: movement.movementId || '',
    onAttachment: false
  };
}

function refreshVacancy(entry) {
  entry.isVacant = !entry.isObsolete &&
    !entry.substantiveHolder &&
    !entry.actingHolder;
}

// Latest-landing assignment: the newest landing movement for a post
// replaces whatever holder was there, of either kind. No person-level
// bookkeeping: a person who is the latest lander of several posts
// holds all of them in this view.
function assignLatestLanding(entry, holder, movement, kind) {
  if (kind === 'acting') {
    holder.actingType = holder.actingType || 'acting';
    entry.actingHolder = holder;
    entry.substantiveHolder = null;
  } else {
    if (kind === 'attachment') holder.onAttachment = true;
    entry.substantiveHolder = holder;
    entry.actingHolder = null;
  }
  entry.isVacant = false;
  entry.heldSince = movement.effectiveDate || '';
  entry.lastMovement = movement;
  entry.landingMovement = movement;
  entry.landingKind = kind;
}

// Person identity for leaving checks: Person ID, or title-insensitive
// name identity when duplicate Person IDs exist for one colleague
// (', Nickname' suffix stays part of identity).
function _occupancyPersonKey(movement) {
  var person = PersonStore[movement.personId];
  var name = person ? person.name || '' : '';
  var bare = name.replace(/^\(\s*(?:miss|ms|mrs|mr|dr|madam)\.?\s*\)\s+/i, '')
    .replace(/^(?:miss|ms|mrs|mr|dr|madam)\.?\s+/i, '');
  var key = bare.toLowerCase()
    .replace(/[^a-z0-9\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
  return key || ('id:' + (movement.personId || ''));
}

// Does this movement leave the canonical from-post, ending the
// tenure of its latest lander? Mirrors validation tenure-end /
// pre-4h replay semantics, kind-aware:
// - Departure / transfer-out from the post: leaves.
// - No-pay leave: leaves only to a different canonical post
//   (same-post or destination-less no-pay leave does not).
// - Cease-acting: to a different post leaves; same post only ends
//   an ACTING holding (a substantive holder stays).
// - Retitled/redeployed/general movement to the SAME canonical
//   post (retitle link / spelling variant) is a landing, not leaving.
// - Anything else stated from the post — general posting, acting
//   or attachment appointment elsewhere, retitle to an unlinked new
//   title, destination blank — leaves it.
function _isLeavingMovement(movement, fromKey, toKey, landingKind) {
  if (!fromKey) return false;
  if (movement.movementType === 'Departure') return true;
  var remarkType = String(
    movement.parsedRemarkType || 'general').toLowerCase();
  if (remarkType === 'transfer-out') return true;
  if (remarkType === 'no-pay-leave') {
    return !!toKey && toKey !== fromKey;
  }
  if (remarkType === 'cease-acting') {
    return toKey !== fromKey || landingKind === 'acting';
  }
  if (toKey && toKey === fromKey) return false;
  return true;
}

// Landing classification, mirroring validation's appointment kind
// (validation tenure logic itself is unchanged): substantive /
// acting / attachment appointments land; departure, transfer-out,
// no-pay-leave and same-post cease-acting appoint nobody.
function _landingKind(movement, fromKey, toKey) {
  if (!toKey) return '';
  var remarkType = String(
    movement.parsedRemarkType || 'general').toLowerCase();
  if (remarkType === 'acting' ||
      remarkType === 'continue-acting' ||
      remarkType === 'fill-temporary-post') return 'acting';
  if (remarkType === 'retitled' || remarkType === 'redeployed') {
    return /\b(?:continue|continues|continuing)\s+acting\b|\bto\s+act\b|\bacting\s+as\b/i
      .test(movement.remark || '') ? 'acting' : 'substantive';
  }
  if (remarkType === 'cease-acting') {
    // From = acting post given up, to = substantive post taken up;
    // same canonical post only ends the acting assignment.
    return fromKey === toKey ? '' : 'substantive';
  }
  if (remarkType === 'no-pay-leave' ||
      remarkType === 'transfer-out') return '';
  if (remarkType === 'attachment') return 'attachment';
  return 'substantive';
}

// ---- snapshot replay ------------------------------------------------------

function getOccupancySnapshot(asOfDate) {
  var selectedDateKey = String(asOfDate || formatTodayKey());

  if (!/^\d{8}$/.test(selectedDateKey)) {
    selectedDateKey = formatTodayKey();
  }

  if (OCCUPANCY_CACHE_DATE === selectedDateKey) {
    return OCCUPANCY_CACHE;
  }

  var movements = getSortedMovements();
  var state = {};
  var displaySpellings = _occupancyDisplaySpellings(
    movements, selectedDateKey);

  /*
   * Latest landing wins, then its holder's own later leaving
   * movement vacates. Movements are sorted by effective date, then
   * PN (year, then number), then updated/created time; a full tie
   * keeps source order and the later record in that order wins —
   * so a same-day successor landing occupies, and a same-day
   * leaving record ordered after the landing vacates. Only
   * movements at or before the selected date count, either way.
   */
  for (var i = 0; i < movements.length; i++) {
    var movement = movements[i];
    var movementDateKey = movement.effectiveDateKey || '';
    if (
      !/^\d{8}$/.test(movementDateKey) ||
      movementDateKey > selectedDateKey
    ) {
      continue;
    }

    var fromPair = getPostPair(movement, 'from');
    // Departure movements appoint nobody: destination blank, and a
    // legacy fake destination (Retirement/Resignation) is not a post.
    var toPair = movement.movementType === 'Departure'
      ? null : getPostPair(movement, 'to');
    var fromKey = fromPair ? fromPair.key : '';
    var toKey = toPair ? toPair.key : '';

    // Leaving: only the current latest lander's own later movement
    // from this canonical post vacates it (no fallback). An earlier
    // lander leaving after a successor landed changes nothing.
    // Obsolete entries keep showing their latest lander, greyed.
    if (fromKey && state[fromKey] && !state[fromKey].isObsolete) {
      var fromEntry = state[fromKey];
      var currentHolder = fromEntry.substantiveHolder ||
        fromEntry.actingHolder;
      if (currentHolder && fromEntry.landingMovement &&
          _occupancyPersonKey(movement) ===
            _occupancyPersonKey(fromEntry.landingMovement) &&
          _isLeavingMovement(movement, fromKey, toKey,
            fromEntry.landingKind)) {
        fromEntry.substantiveHolder = null;
        fromEntry.actingHolder = null;
        fromEntry.landingMovement = null;
        fromEntry.landingKind = '';
        fromEntry.isVacant = true;
        fromEntry.heldSince = movement.effectiveDate || '';
        fromEntry.lastMovement = movement;
      }
    }

    var kind = _landingKind(movement, fromKey, toKey);
    if (!kind) continue;

    var entry = ensureEntry(
      state, toKey, movement, selectedDateKey,
      displaySpellings[toKey]);
    var holder = holderFromMovement(movement);
    if (kind === 'acting') {
      var remarkType = String(
        movement.parsedRemarkType || '').toLowerCase();
      holder.actingType =
        remarkType === 'fill-temporary-post' ? 'temporary'
        : remarkType === 'retitled' || remarkType === 'redeployed'
          ? 'continue-acting' : remarkType;
    }
    assignLatestLanding(entry, holder, movement, kind);
  }

  /*
   * Include every post that was known on or before the selected date.
   * This includes vacant historical posts but excludes posts that first
   * occur only in future movements.
   */
  for (var j = 0; j < movements.length; j++) {
    var knownMovement = movements[j];
    var knownDateKey = knownMovement.effectiveDateKey || '';

    if (
      !/^\d{8}$/.test(knownDateKey) ||
      knownDateKey > selectedDateKey
    ) {
      continue;
    }

    var pairs = [
      getPostPair(knownMovement, 'from'),
      knownMovement.movementType === 'Departure'
        ? null : getPostPair(knownMovement, 'to')
    ];

    for (var p = 0; p < pairs.length; p++) {
      if (!pairs[p]) {
        continue;
      }

      // Known-post entry: vacant when no landing yet. Keep the
      // latest mention as lastMovement for its date/PN display;
      // an occupied entry keeps its landing movement instead.
      var knownEntry = ensureEntry(
        state,
        pairs[p].key,
        null,
        selectedDateKey,
        displaySpellings[pairs[p].key]
      );
      if (!knownEntry.substantiveHolder &&
          !knownEntry.actingHolder &&
          (!knownEntry.lastMovement ||
            compareMovements(knownMovement, knownEntry.lastMovement) > 0)) {
        knownEntry.lastMovement = knownMovement;
        knownEntry.heldSince = knownMovement.effectiveDate || '';
      }
    }
  }

  /*
   * Legacy overrides have no historical date, so apply them only in the
   * present-day view. They deliberately do not alter past snapshots.
   */
  if (
    selectedDateKey === formatTodayKey() &&
    typeof postOverrides !== 'undefined' &&
    postOverrides
  ) {
    /*
     * Overrides group by post identity: a mark stored under any
     * spelling variant applies to the one entry, and an explicit
     * 'active' restore wins over a stale variant 'deleted'. An
     * override recorded under a retitled post's OLD title neither
     * hides the canonical entry nor creates a separate old-title
     * entry. Summaries therefore count each post once.
     */
    var retitleMaps = _occupancyRetitleMaps();
    var overrideStatus = {}; // identity -> 'deleted' | 'active' | other
    var overrideDisplay = {}; // identity -> display spelling
    Object.keys(postOverrides).forEach(function(overrideKey) {
      var identity = _occupancyKeyIdentity(overrideKey);
      if (!identity) return;
      if (_occupancyCanonicalIdentity(identity, retitleMaps) !==
          identity) {
        return;
      }
      var value = postOverrides[overrideKey];
      if (value === 'active') overrideStatus[identity] = 'active';
      else if (value === 'deleted') {
        if (overrideStatus[identity] !== 'active') {
          overrideStatus[identity] = 'deleted';
        }
      } else if (!overrideStatus[identity]) {
        overrideStatus[identity] = value;
      }
      if (!overrideDisplay[identity]) {
        var parts = _occupancySplitKey(overrideKey) || ['', ''];
        overrideDisplay[identity] = {
          key: overrideKey, title: parts[0], dept: parts[1]
        };
      }
    });

    Object.keys(overrideStatus).forEach(function(identity) {
      if (!state[identity]) {
        ensureEntry(
          state,
          identity,
          null,
          selectedDateKey,
          displaySpellings[identity] || overrideDisplay[identity]
        );
      }

      if (overrideStatus[identity] === 'deleted') {
        // Obsolete marking retained; the latest lander stays shown
        // as holder (greyed in the UI), never vacant.
        state[identity].isObsolete = true;
        state[identity].isVacant = false;
      } else {
        state[identity].isObsolete = false;
        refreshVacancy(state[identity]);
      }
    });
  }

  OCCUPANCY_CACHE = state;
  OCCUPANCY_CACHE_DATE = selectedDateKey;

  return state;
}

// ---- public query functions ----------------------------------------------

function getCurrentOccupancy() {
  return getOccupancySnapshot(formatTodayKey());
}

function getOccupancyAtDate(inputDate) {
  var dateKey = formatTodayKey();

  if (typeof effectiveDateToKey === 'function') {
    try {
      dateKey = effectiveDateToKey(inputDate);
    } catch (error) {
      dateKey = formatTodayKey();
    }
  } else if (typeof parseDateToKey === 'function') {
    dateKey = parseDateToKey(inputDate) || formatTodayKey();
  }

  return getOccupancySnapshot(dateKey);
}

function getOccupancyAtDisplayDate(displayDate) {
  return getOccupancyAtDate(displayDate);
}

function getFutureEffectiveMovements() {
  var todayKey = formatTodayKey();

  return getSortedMovements().filter(function(movement) {
    return (movement.effectiveDateKey || '') > todayKey;
  });
}

function getPostTimeline(targetPostKey) {
  var movements = getSortedMovements();
  var timeline = [];
  // A timeline asked for under the old title or any spelling variant
  // returns the canonical post's movements (stated under any title /
  // spelling); each entry still shows the movement's original from/to
  // title and dept strings.
  var canonicalTargetKey = _occupancyCanonicalKeyString(targetPostKey);

  for (var i = 0; i < movements.length; i++) {
    var movement = movements[i];
    var fromPair = getPostPair(movement, 'from');
    var toPair = getPostPair(movement, 'to');

    var isSource = fromPair && fromPair.key === canonicalTargetKey;
    var isDestination = toPair && toPair.key === canonicalTargetKey;

    if (!isSource && !isDestination) {
      continue;
    }

    timeline.push({
      date: movement.effectiveDate || '',
      dateKey: movement.effectiveDateKey || '',
      person: PersonStore[movement.personId] || null,
      fromPost: isSource ? fromPair.postTitle : null,
      fromDept: isSource ? fromPair.deptName : null,
      toPost: isDestination ? toPair.postTitle : null,
      toDept: isDestination ? toPair.deptName : null,
      remarkType: movement.parsedRemarkType || '',
      movement: movement
    });
  }

  timeline.sort(function(a, b) {
    return (a.dateKey || '').localeCompare(b.dateKey || '');
  });

  return timeline;
}

function getPersonAppointments(personName) {
  var normalisedName = typeof normalisePersonName === 'function'
    ? normalisePersonName(personName).toLowerCase()
    : String(personName || '').trim().toLowerCase();

  var personId = typeof hashId === 'function'
    ? hashId(normalisedName)
    : '';

  var movements = getSortedMovements();
  var appointments = [];

  for (var i = 0; i < movements.length; i++) {
    var movement = movements[i];

    if (movement.personId !== personId) {
      continue;
    }

    var fromPair = getPostPair(movement, 'from');
    var toPair = getPostPair(movement, 'to');

    appointments.push({
      date: movement.effectiveDate || '',
      dateKey: movement.effectiveDateKey || '',
      fromPost: fromPair ? fromPair.postTitle : '',
      fromDept: fromPair ? fromPair.deptName : '',
      toPost: toPair ? toPair.postTitle : '',
      toDept: toPair ? toPair.deptName : '',
      remarkType: movement.parsedRemarkType || '',
      noticeNumber: NoticeStore[movement.noticeId]
        ? NoticeStore[movement.noticeId].noticeNumber
        : '',
      movement: movement
    });
  }

  appointments.sort(function(a, b) {
    return (a.dateKey || '').localeCompare(b.dateKey || '');
  });

  return appointments;
}

function getOccupancySummary(asOfDate) {
  var selectedDateKey = asOfDate || formatTodayKey();
  var snapshot = getOccupancySnapshot(selectedDateKey);
  var keys = Object.keys(snapshot);

  var occupied = 0;
  var vacant = 0;
  var obsolete = 0;
  var acting = 0;
  var futureIncoming = 0;

  for (var i = 0; i < keys.length; i++) {
    var entry = snapshot[keys[i]];

    if (entry.isObsolete) {
      obsolete++;
    } else if (entry.isVacant) {
      vacant++;
    } else {
      occupied++;
    }

    if (entry.actingHolder) {
      acting++;
    }

    if (entry.futureIncoming) {
      futureIncoming++;
    }
  }

  return {
    total: keys.length,
    occupied: occupied,
    vacant: vacant,
    obsolete: obsolete,
    acting: acting,
    futureIncoming: futureIncoming,
    asOfDate: selectedDateKey
  };
}

// ---- adapter for renderCurrentTable() ------------------------------------

function occupancyToRows(snapshot, sortKey, sortDir) {
  sortKey = sortKey || 'date';
  sortDir = sortDir || 'desc';

  var keys = Object.keys(snapshot || {});
  var rows = [];

  for (var i = 0; i < keys.length; i++) {
    var entry = snapshot[keys[i]];

    if (!entry || entry.postKey === '||') {
      continue;
    }

    var holder = entry.substantiveHolder || entry.actingHolder;

    var notice = entry.lastMovement &&
      NoticeStore[entry.lastMovement.noticeId]
      ? NoticeStore[entry.lastMovement.noticeId].noticeNumber
      : '';

    rows.push({
      postKey: entry.postKey,
      postDisplayKey: entry.postDisplayKey ||
        ((entry.postTitle || '') + '||' + (entry.deptName || '')),

      name: holder ? holder.name : '',
      personId: holder ? holder.personId : '',

      /*
       * Required compatibility fields:
       * - app.js legacy/current renderer: to_post, to_dept, posting_notice
       * - earlier occupancy renderer: topost, todept, postingnotice
       */
      to_post: entry.postTitle || '',
      to_dept: entry.deptName || '',
      topost: entry.postTitle || '',
      todept: entry.deptName || '',

      date: entry.heldSince || '',
      dateKey: holder ? (holder.effectiveDateKey || '') : '',

      posting_notice: notice,
      postingnotice: notice,

      isVacant: !!entry.isVacant && !entry.isObsolete,
      isDeleted: !!entry.isObsolete,
      isActing: !!entry.actingHolder,
      isFutureIncoming: !!entry.futureIncoming,
      onAttachment: holder ? !!holder.onAttachment : false,

      substantiveHolder: entry.substantiveHolder,
      actingHolder: entry.actingHolder,
      futureIncoming: entry.futureIncoming,

      rawRecord: {
        name: holder ? holder.name : '',

        to_post: entry.postTitle || '',
        to_dept: entry.deptName || '',
        topost: entry.postTitle || '',
        todept: entry.deptName || '',

        date: entry.heldSince || '',

        posting_notice: notice,
        postingnotice: notice
      }
    });
  }

  rows.sort(function(a, b) {
    var valueA;
    var valueB;

    if (sortKey === 'name') {
      valueA = a.name || '';
      valueB = b.name || '';

      return sortDir === 'asc'
        ? valueA.localeCompare(valueB, 'en')
        : valueB.localeCompare(valueA, 'en');
    }

    if (sortKey === 'role') {
      valueA = a.to_post || a.topost || '';
      valueB = b.to_post || b.topost || '';

      return sortDir === 'asc'
        ? valueA.localeCompare(valueB, 'en')
        : valueB.localeCompare(valueA, 'en');
    }

    valueA = a.dateKey || '';
    valueB = b.dateKey || '';

    return sortDir === 'asc'
      ? valueA.localeCompare(valueB)
      : valueB.localeCompare(valueA);
  });

  return rows;
}
