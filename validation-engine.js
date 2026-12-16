// ==========================================================================
//  Posting Manager — Enterprise Validation Engine  v1.0
// ==========================================================================
//  Provides comprehensive single-record and cross-record validation for
//  Posting Movements. Three-tier severity: ok | warning | error
//
//  Exports:
//    validateAllRecords(recordsArray) → { summary, results, errorsBlocking }
//    validateSingleInContext(rec, allRecords, indexInArray)
//    getValidationBadge(status) → { label, cssClass, icon }
//    VALIDATION_RULES  → array of rule descriptors (documentation)
// ==========================================================================

'use strict';

var VALIDATION_SEVERITY = { OK: 'ok', WARNING: 'warning', ERROR: 'error' };

// ---- validation rule registry (documentation) ------------------------------

var VALIDATION_RULES = [
  { id: 'R01', name: 'Required Name',       severity: 'error',   desc: 'Person name must be present and non-empty.' },
  { id: 'R02', name: 'Required Date',       severity: 'error',   desc: 'Effective date must be present and parseable.' },
  { id: 'R03', name: 'Required PN No.',     severity: 'error',   desc: 'Posting Notice number must be present.' },
  { id: 'R04', name: 'Required To Post',    severity: 'error',   desc: 'Destination post (To Post) must be present.' },
  { id: 'R05', name: 'Required To Dept',    severity: 'error',   desc: 'Destination department (To Dept) must be present.' },
  { id: 'S01', name: 'PN Date Lookalike',   severity: 'error',   desc: 'PN No. appears to be an ISO date string instead of a notice number.' },
  { id: 'S02', name: 'Date Plausibility',   severity: 'warning', desc: 'Effective date is outside plausible range (1997-01-01 to 2100-12-31).' },
  { id: 'S03', name: 'Date Format',          severity: 'warning', desc: 'Date must be YYYY-MM-DD (legacy D.M.YYYY is accepted during migration).' },
  { id: 'S04', name: 'PN Format',           severity: 'warning', desc: 'PN No. does not follow N/YYYY format.' },
  { id: 'C01', name: 'Duplicate Movement',  severity: 'error',   desc: 'Same person, same to-post, same date, same PN already exists.' },
  { id: 'C02', name: 'Person Same-Date Conflict', severity: 'error', desc: 'Same person has two or more movements on the same effective date.' },
  { id: 'C03', name: 'Post Multi-Holder Conflict', severity: 'error', desc: 'More than one person assigned to the same post on the same effective date.' },
  { id: 'C04', name: 'Supersession Chain',  severity: 'warning', desc: 'PN supersedes a prior PN that cannot be found in records.' },
  { id: 'C05', name: 'Circular Supersession', severity: 'error', desc: 'A PN supersedes another PN that in turn supersedes it (circular reference).' },
  { id: 'C06', name: 'Self-Superseding PN',  severity: 'error',  desc: 'A PN references itself as superseding.' },
  { id: 'C07', name: 'Superseded PN Still Active', severity: 'warning', desc: 'A PN marked as superseded still has non-superseded movements.' },
  { id: 'P01', name: 'Suspicious Name',     severity: 'warning', desc: 'Person name appears to contain only numeric or very short text.' },
  { id: 'D01', name: 'Departure From Post', severity: 'warning', desc: 'Departure movement should state the post being vacated (From Post).' },
  { id: 'D02', name: 'Departure Reason',    severity: 'warning', desc: 'Departure movement should state Retirement, Resignation or Transfer-out.' },
  { id: 'D03', name: 'Duplicate Departure', severity: 'warning', desc: 'Same person has another departure with no intervening posting.' }
];

// ---- helper: parse date key (mirrors parseDateToKey in data-model.js) ------

function valParseDateKey(dateValue) {
  // true-date patch: accepts YYYY-MM-DD and legacy D.M.YYYY
  try { return typeof effectiveDateToKey === 'function' ? effectiveDateToKey(dateValue) : ''; } catch (e) { return ''; }
}

// ---- helper: normalize names / posts for dedup -----------------------------

function normalizeKey(str) {
  return (str || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// Post identity is punctuation/space-insensitive: ASO(A1) and ASO(A)1,
// ASO(P&IA) and ASO(P&I)A, dept 'Plan D' and 'PlanD' are one post for
// C01/C02/C03/C07; SO(SD) vs SO(S&D) are different posts (& / + kept).
// Identity part = alphanumeric+&/+ uppercase (accented
// Latin / CJK letters kept). Keep in sync with sync-utils.js
// postIdentityPart. Issue messages keep the recorded spelling.
function postIdentityPart(value) {
  return String(value || '').toUpperCase()
    .replace(/[^A-Z0-9&/+\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
}

// ---- post-retitle links ----------------------------------------------------
// A retitled post keeps one identity across its old and new titles:
//   postRetitleLinks = { "OldTitle||Dept": { retitledToKey: "NewTitle||Dept",
//                                            effectiveDate, version } }
// The app may set the global _postRetitleLinks; validateAllRecords also
// accepts options.postRetitleLinks (an explicit value, even empty/null,
// overrides the global). Canonicalisation follows the old->new chain
// (cycle-safe) over post-identity keys, so punctuation/space spelling
// variants are one post with or without a link, the same title in a
// different department stays distinct unless a link joins them (a link
// may also change the department), and a punctuation-only link is a
// self-edge that is dropped.

function _normalisePostRoleKeyString(key) {
  var s = String(key || '');
  var sep = s.indexOf('||');
  if (sep < 0) return '';
  var post = postIdentityPart(s.slice(0, sep));
  var dept = postIdentityPart(s.slice(sep + 2));
  if (!post || !dept) return '';
  return post + '||' + dept;
}

// Alias map: normalised old role key -> normalised new role key.
// Malformed entries are skipped; on a normalised-key collision the
// first entry wins. String values are accepted as a bare retitledToKey
// (so an already-built alias map can be passed back in).
function _postRetitleAliasMap(links) {
  var alias = {};
  if (!links || typeof links !== 'object') return alias;
  Object.keys(links).forEach(function(oldKey) {
    var entry = links[oldKey];
    var target = typeof entry === 'string' ? entry : (entry && entry.retitledToKey);
    var from = _normalisePostRoleKeyString(oldKey);
    var to = _normalisePostRoleKeyString(target);
    if (!from || !to || from === to || alias[from] !== undefined) return;
    alias[from] = to;
  });
  return alias;
}

function _resolvePostRetitleLinks(explicit) {
  if (explicit !== undefined) return explicit;
  return (typeof _postRetitleLinks !== 'undefined') ? _postRetitleLinks : null;
}

function _canonicalRoleKeyFromAlias(key, alias) {
  var path = [];
  var current = key;
  while (alias && alias[current] !== undefined) {
    var seenAt = path.indexOf(current);
    if (seenAt >= 0) {
      // Cycle (e.g. A->B->A): every member canonicalises to the
      // lexicographically smallest member, so they still share one key.
      return path.slice(seenAt).sort()[0];
    }
    path.push(current);
    current = alias[current];
  }
  return current;
}

function _canonicalPostRoleKey(post, dept, links) {
  var pk = postIdentityPart(post || '');
  var dk = postIdentityPart(dept || '');
  var key = pk + '||' + dk;
  if (!pk || !dk) return key;
  var alias = _postRetitleAliasMap(_resolvePostRetitleLinks(links));
  return _canonicalRoleKeyFromAlias(key, alias);
}

// Canonical [post, dept] identity parts (retitle chain applied).
// Identity parts never contain '||', so re-splitting is safe.
function _canonicalPostParts(post, dept, alias) {
  var pk = postIdentityPart(post || '');
  var dk = postIdentityPart(dept || '');
  if (!pk || !dk) return [pk, dk];
  var canon = _canonicalRoleKeyFromAlias(pk + '||' + dk, alias);
  if (canon === pk + '||' + dk) return [pk, dk];
  var sep = canon.lastIndexOf('||');
  return [canon.slice(0, sep), canon.slice(sep + 2)];
}

// Person identity ignores title prefixes (Miss/Ms/Mrs/Mr/Dr): the same
// colleague under different titles is one person for C01/C02/C03/C07.
function personNormalizeKey(name) {
  if (typeof personIdentityKey === 'function') return personIdentityKey(name || '');
  var n = String(name || '').trim().replace(/\s+/g, ' ')
    .replace(/^\(\s*(?:miss|ms|mrs|mr|dr|madam)\.?\s*\)\s*/i, '')
    .replace(/^(?:miss|ms|mrs|mr|dr|madam)\.?\s+/i, '');
  return n.toLowerCase().replace(/[^a-z0-9\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
}

// Departure movements (Retirement/Resignation/Transfer-out) are a type,
// not a destination post. Legacy rows encoded the reason as To Post /
// To Dept ('Resignation'); recognise those so the fake-post occupancy
// conflicts clear immediately, before the GAS migration converts them.
function valDepartureReason(v) {
  var k = String(v || '').toLowerCase().replace(/[^a-z\u4e00-\u9fff]+/g, '');
  if (k === 'retirement' || k === 'retire' || k === 'retired' || k === '退休') return 'Retirement';
  if (k === 'resignation' || k === 'resign' || k === 'resigned' || k === '辭職' || k === '辞职') return 'Resignation';
  if (k === 'transferout' || k === 'transferredout' || k === '調出' || k === '调出') return 'Transfer-out';
  return '';
}
function valDepartureInfo(rec) {
  rec = rec || {};
  var reason = valDepartureReason(rec.departureReason || rec.DepartureReason || '');
  var type = String(rec.movementType || rec.MovementType || '').trim().toLowerCase();
  if (!reason) {
    reason = valDepartureReason(rec.to_post) || valDepartureReason(rec.to_dept) || '';
    if (reason) type = 'departure';
  }
  return type === 'departure'
    ? { movementType: 'Departure', departureReason: reason }
    : { movementType: 'Posting', departureReason: '' };
}
function valIsDeparture(rec) { return valDepartureInfo(rec).movementType === 'Departure'; }

// ---- single-record validation ----------------------------------------------

/**
 * Validate a single movement record in isolation (no cross-record checks).
 * @param {object} rec — flat record { name, from_post, from_dept, to_post, to_dept, date, remark, posting_notice }
 * @return {{ severity: string, issues: Array<{ ruleId, message, severity }> }}
 */
function validateSingleRecord(rec) {
  var issues = [];
  var highestSev = VALIDATION_SEVERITY.OK;

  function add(ruleId, message, severity) {
    issues.push({ ruleId: ruleId, message: message, severity: severity });
    if (severity === VALIDATION_SEVERITY.ERROR) highestSev = VALIDATION_SEVERITY.ERROR;
    else if (severity === VALIDATION_SEVERITY.WARNING && highestSev !== VALIDATION_SEVERITY.ERROR) highestSev = VALIDATION_SEVERITY.WARNING;
  }

  var name = (rec.name || '').trim();
  var date = (rec.date || '').trim();
  var pn   = (rec.posting_notice || '').trim();
  var toPost = (rec.to_post || '').trim();
  var toDept = (rec.to_dept || '').trim();
  var remark = (rec.remark || '').trim();

  // ---- R01: Required name -------------------------------------------------
  if (!name) {
    add('R01', 'Missing person name', VALIDATION_SEVERITY.ERROR);
  } else if (/^[\d\s.,;:]+$/.test(name) || name.length < 2) {
    add('P01', 'Suspicious person name: "' + name + '"', VALIDATION_SEVERITY.WARNING);
  }

  // ---- R02: Required date -------------------------------------------------
  if (!date) {
    add('R02', 'Missing effective date', VALIDATION_SEVERITY.ERROR);
  } else {
    var dk = valParseDateKey(date);
    if (!dk || dk.length < 8) {
      add('S03', 'Date format not recognized (expect DD.MM.YYYY): "' + date + '"', VALIDATION_SEVERITY.WARNING);
    } else if (!/^\d{8}$/.test(dk)) {
      add('S03', 'Date could not be parsed to YYYYMMDD: "' + date + '"', VALIDATION_SEVERITY.WARNING);
    } else {
      if (dk < '19970101' || dk > '21001231') {
        add('S02', 'Date out of plausible range (1997–2100): "' + date + '"', VALIDATION_SEVERITY.WARNING);
      }
    }
  }

  // ---- R03: Required PN No. -----------------------------------------------
  if (!pn) {
    add('R03', 'Missing PN No.', VALIDATION_SEVERITY.ERROR);
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(pn)) {
    add('S01', 'PN No. appears to be an ISO date string instead of a notice number: "' + pn + '"', VALIDATION_SEVERITY.ERROR);
  } else if (!/^\d{1,4}\s*\/\s*\d{4}$/.test(pn)) {
    add('S04', 'PN No. does not follow N/YYYY format: "' + pn + '"', VALIDATION_SEVERITY.WARNING);
  }

  // ---- R04/R05: Required destination (postings only) ---------------------
  // A departure has no destination by design; instead it should state
  // the post being vacated and the reason.
  var dep = valDepartureInfo(rec);
  if (dep.movementType === 'Departure') {
    if (!(rec.from_post || '').trim()) {
      add('D01', 'Departure without From Post (post being vacated)', VALIDATION_SEVERITY.WARNING);
    }
    if (!dep.departureReason) {
      add('D02', 'Departure without reason (Retirement / Resignation / Transfer-out)', VALIDATION_SEVERITY.WARNING);
    }
  } else {
    if (!toPost) {
      add('R04', 'Missing destination post (To Post)', VALIDATION_SEVERITY.ERROR);
    }
    if (!toDept) {
      add('R05', 'Missing destination department (To Dept)', VALIDATION_SEVERITY.ERROR);
    }
  }

  return { severity: highestSev, issues: issues };
}

// ---- cross-record validation helpers ---------------------------------------

/**
 * Build an index of records for fast lookup.
 */
function buildRecordIndex(records, links) {
  var retitleAlias = _postRetitleAliasMap(_resolvePostRetitleLinks(links));
  var idx = {
    byPersonDate: {},      // "normalizedName||dateKey" → [record indices]
    byPostDate: {},         // "normalizedPost||normalizedDept||dateKey" → [record indices]
    byPost: {},             // "normalizedPost||normalizedDept" → incoming indices
    byFromPost: {},         // "normalizedPost||normalizedDept" → departure indices
    bySignature: {},        // "normalizedName||normalizedPost||normalizedDept||dateKey||pn" → record index
    pnSet: {},              // pn → { records: [indices], supersededBy: [], supersedes: [] }
    all: records
  };
  // Only present when retitle links exist, so the no-links index shape
  // is unchanged. _hasEndedPostTenure reads it for its destKey check.
  if (Object.keys(retitleAlias).length) idx.postRetitleAlias = retitleAlias;

  for (var i = 0; i < records.length; i++) {
    var r = records[i];
    var nk = personNormalizeKey(r.name || '');
    var depIdx = valDepartureInfo(r);
    var isDepIdx = depIdx.movementType === 'Departure';
    // Departures never occupy a destination post: blank keys keep them
    // out of byPostDate/byPost (C03/C07) entirely. Destination parts are
    // canonicalised through retitle links, so byPostDate (C03), byPost
    // (C07) and the C01 signature all see one post across a retitle.
    var destParts = isDepIdx ? ['', '']
      : _canonicalPostParts(r.to_post, r.to_dept, retitleAlias);
    var pk = destParts[0];
    var dk = destParts[1];
    var dateK = valParseDateKey(r.date || '');
    var pn  = (r.posting_notice || '').trim();

    // by person + date
    var pdKey = nk + '||' + dateK;
    if (!idx.byPersonDate[pdKey]) idx.byPersonDate[pdKey] = [];
    idx.byPersonDate[pdKey].push(i);

    // by post + date
    var pdKey2 = pk + '||' + dk + '||' + dateK;
    if (!idx.byPostDate[pdKey2]) idx.byPostDate[pdKey2] = [];
    idx.byPostDate[pdKey2].push(i);

    // by post across dates, and by source post for tenure-end checks
    var roleKey = pk + '||' + dk;
    if (pk && dk) {
      if (!idx.byPost[roleKey]) idx.byPost[roleKey] = [];
      idx.byPost[roleKey].push(i);
    }
    // Source post canonicalised too: an out-movement stated under the
    // old (or the new) title ends the same canonical tenure (C07).
    var fromParts = _canonicalPostParts(r.from_post, r.from_dept, retitleAlias);
    var fromPostKey = fromParts[0] + '||' + fromParts[1];
    if (fromParts[0] && fromParts[1]) {
      if (!idx.byFromPost[fromPostKey]) idx.byFromPost[fromPostKey] = [];
      idx.byFromPost[fromPostKey].push(i);
    }

    // by signature
    var sig = nk + '||' + pk + '||' + dk + '||' + dateK + '||' + pn.toLowerCase() +
      '||' + depIdx.movementType + '||' + depIdx.departureReason + '||' +
      postIdentityPart(r.from_post || '');
    idx.bySignature[sig] = i;

    // by PN
    if (pn && !idx.pnSet[pn]) idx.pnSet[pn] = { records: [], supersededBy: [], supersedes: [] };
    if (pn) idx.pnSet[pn].records.push(i);
  }

  // index supersession references from remarks
  for (i = 0; i < records.length; i++) {
    var rec = records[i];
    var rem = (rec.remark || '').trim().toLowerCase();
    var pn = (rec.posting_notice || '').trim();
    if (!pn) continue;

    // extract PN references from remark (e.g. "supersedes PN 3/2026")
    var pnRefs = [];
    var pnRE = /(\d{1,4}\s*\/\s*\d{4})/g;
    var match;
    while ((match = pnRE.exec(rem)) !== null) {
      var refPn = match[1].replace(/\s+/g, '');
      if (refPn !== pn.replace(/\s+/g, '')) pnRefs.push(refPn);
    }

    if (pnRefs.length > 0) {
      var isSuper = /\bsupersede|replaced\s+by|amended\s+by|cancels?\b/i.test(rem);
      var isSuperBy = /\bsupersede\b/i.test(rem) && /\bby\b/i.test(rem);

      for (var j = 0; j < pnRefs.length; j++) {
        var ref = pnRefs[j];
        if (!idx.pnSet[ref]) idx.pnSet[ref] = { records: [], supersededBy: [], supersedes: [] };
        if (isSuper || isSuperBy) {
          idx.pnSet[pn].supersedes.push(ref);
          idx.pnSet[ref].supersededBy.push(pn);
        }
      }
    }

    // Also incorporate admin-defined supersession links from data-model.js
    if (typeof _supersessionLinks === 'object' && _supersessionLinks[pn.replace(/\s+/g, '')]) {
      var pnClean = pn.replace(/\s+/g, '');
      var link = _supersessionLinks[pnClean];
      if (link.supersededByNoticeId && NoticeStore[link.supersededByNoticeId]) {
        var superByPn = NoticeStore[link.supersededByNoticeId].noticeNumber.replace(/\s+/g, '');
        if (!idx.pnSet[pnClean]) idx.pnSet[pnClean] = { records: [], supersededBy: [], supersedes: [] };
        if (idx.pnSet[pnClean].supersededBy.indexOf(superByPn) < 0) {
          idx.pnSet[pnClean].supersededBy.push(superByPn);
        }
        if (!idx.pnSet[superByPn]) idx.pnSet[superByPn] = { records: [], supersededBy: [], supersedes: [] };
        if (idx.pnSet[superByPn].supersedes.indexOf(pnClean) < 0) {
          idx.pnSet[superByPn].supersedes.push(pnClean);
        }
      }
      if (link.supersedesNoticeIds && link.supersedesNoticeIds.length > 0) {
        for (var sk = 0; sk < link.supersedesNoticeIds.length; sk++) {
          var sNid = link.supersedesNoticeIds[sk];
          if (NoticeStore[sNid]) {
            var sPn = NoticeStore[sNid].noticeNumber.replace(/\s+/g,'');
            if (!idx.pnSet[pnClean]) idx.pnSet[pnClean] = { records: [], supersededBy: [], supersedes: [] };
            if (idx.pnSet[pnClean].supersedes.indexOf(sPn) < 0) {
              idx.pnSet[pnClean].supersedes.push(sPn);
            }
            if (!idx.pnSet[sPn]) idx.pnSet[sPn] = { records: [], supersededBy: [], supersedes: [] };
            if (idx.pnSet[sPn].supersededBy.indexOf(pnClean) < 0) {
              idx.pnSet[sPn].supersededBy.push(pnClean);
            }
          }
        }
      }
    }
  }

  return idx;
}

function _validationRemarkType(rec) {
  if (typeof parsePostingRemark === 'function') {
    var parsed = parsePostingRemark(rec.remark || '');
    return String(parsed.primaryRemarkType || parsed.type || 'general').toLowerCase();
  }
  var text = String(rec.remark || '').toLowerCase();
  if (/no[- ]pay leave|no pay leave/.test(text)) return 'no-pay-leave';
  if (/acting/.test(text)) return 'acting';
  if (/temporary/.test(text)) return 'fill-temporary-post';
  return 'general';
}

// What kind of appointment a movement represents, mirroring the C07 /
// as-of-date model: acting appointments sit alongside a substantive
// holding, and no-pay-leave / transfer-out / cease-acting rows appoint
// nobody to their destination. Retitled / redeployed rows DO appoint
// the named incumbent to the destination under its new title / home
// (acting only when the remark says continue acting) — counting them
// as 'none' left every retitled post vacant in occupancy. C02/C03 used
// to ignore this and counted every destination as a substantive
// holding, so e.g. a cease-acting row plus a same-day successor, or an
// acting appointment alongside a substantive post, errored as a
// multi-holder / same-date conflict.
function _validationAppointmentKind(rec) {
  if (valIsDeparture(rec)) return 'none';
  var t = _validationRemarkType(rec);
  if (t === 'acting' || t === 'continue-acting' || t === 'fill-temporary-post') return 'acting';
  if (t === 'retitled' || t === 'redeployed') {
    return /\b(?:continue|continues|continuing)\s+acting\b|\bto\s+act\b|\bacting\s+as\b/i
      .test(rec.remark || '') ? 'acting' : 'substantive';
  }
  if (t === 'no-pay-leave' || t === 'transfer-out' || t === 'cease-acting') return 'none';
  if (t === 'attachment') return 'attachment';
  return 'substantive';
}

function _isActiveValidationRecord(rec) {
  if (!rec || rec.cancelledFlag || rec.supersededFlag) return false;
  var noticeStatus = String(rec.noticeStatus || '').toLowerCase();
  if (noticeStatus === 'superseded' || noticeStatus === 'cancelled' || noticeStatus === 'canceled') return false;
  // A notice-level superseded-by LINK alone does not deactivate every
  // movement in that notice: movement-level supersession is authoritative
  // (mirrors isMovementActiveForOccupancy, which checks notice STATUS only).
  // Treating the link as inactive erased tenure ends (e.g. a whole PN's
  // out-movements), producing false C07 overlaps for later successors.
  var movementId = rec._movementId || rec.movementId || '';
  if (movementId && typeof isMovementSupersededByLink === 'function' && isMovementSupersededByLink(movementId)) return false;
  if (typeof _resolveCanonicalMovement === 'function' && typeof isMovementActiveForOccupancy === 'function') {
    var movement = _resolveCanonicalMovement(rec);
    if (movement && !isMovementActiveForOccupancy(movement)) return false;
  }
  return true;
}

function _hasEndedPostTenure(idx, priorIndex, postKey, untilDateKey, links) {
  var prior = idx.all[priorIndex];
  var priorName = personNormalizeKey(prior.name || '');
  var priorDateKey = valParseDateKey(prior.date || '');
  // postKey is canonical when it comes from C07; canonicalise anyway so
  // a caller passing the old title still finds out-movements stated
  // under either title (byFromPost is keyed canonically).
  var retitleAlias = links !== undefined
    ? _postRetitleAliasMap(_resolvePostRetitleLinks(links))
    : (idx.postRetitleAlias || {});
  var canonicalPostKey = _canonicalRoleKeyFromAlias(postKey, retitleAlias);
  var departures = idx.byFromPost[canonicalPostKey] || [];
  for (var d = 0; d < departures.length; d++) {
    var departureIndex = departures[d];
    var departure = idx.all[departureIndex];
    var departureDateKey = valParseDateKey(departure.date || '');
    if (personNormalizeKey(departure.name || '') !== priorName) continue;
    if (!departureDateKey || departureDateKey < priorDateKey || departureDateKey > untilDateKey) continue;
    if (!_isActiveValidationRecord(departure)) continue;
    if (_validationRemarkType(departure) === 'no-pay-leave' && !valIsDeparture(departure)) {
      // No-pay leave that stays in the same post (or states no destination)
      // does not end substantive tenure. No-pay leave TO a different
      // post/department (e.g. 'On no pay leave to ICAC', ASO(SV-IA)/GLD ->
      // SO(CAC)/ICAC) vacates the from-post, so a same-day successor
      // appointed vice the holder is not an overlap. Mirrors the
      // as-of-date engine's ownership rule.
      // Canonical destination: no-pay leave stated to the retitled
      // (new) title of the same post still does not end tenure.
      var destKey = _canonicalPostRoleKey(
        departure.to_post, departure.to_dept, retitleAlias);
      if (!normalizeKey(departure.to_post || '') || destKey === canonicalPostKey) continue;
    }
    return true;
  }
  return false;
}

// ---- persistent issue dismissal keys -------------------------------------
// Dismissals used to be keyed by ARRAY INDEX in localStorage only: any
// sync adopt / reorder / insert silently re-pointed them at a different
// record, so ignored errors 'kept re-emerging' (and could suppress the
// wrong record). A dismissal is now keyed by movementId (stable record
// key fallback) + ruleId + a fingerprint of the issue context
// (counterpart + message with volatile record numbers stripped), so the
// same issue stays dismissed across reload/sync/devices, while a
// materially changed issue (different counterpart/post/date in the
// message) reappears for review.
function _dismissalHash(text) {
  var h = 5381;
  var t = String(text || '');
  for (var i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
function validationIssueFingerprint(rec, issue) {
  issue = issue || {};
  var msg = String(issue.message || '')
    .replace(/record #\d+/gi, 'record')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  return _dismissalHash([issue.ruleId || '', issue.counterpartId || '',
    issue.counterpartDate || '', msg].join('|'));
}
function validationDismissalKey(rec, issue) {
  rec = rec || {}; issue = issue || {};
  var id = rec._movementId || rec.movementId || validationRecordKey(rec);
  return id + '|' + (issue.ruleId || '') + '|' +
    validationIssueFingerprint(rec, issue);
}

/**
 * Validate all records including cross-record conflict detection.
 * @param {Array} records — flat records array
 * @param {Object} options — { adminOverride: legacy index map, dismissals: {dismissalKey: entry},
 *   postRetitleLinks: retitle link map (defaults to the global _postRetitleLinks) }
 * @return {{ summary: object, results: Array<{ index, severity, issues }>, errorsBlocking: int }}
 */
function validateAllRecords(records, options) {
  options = options || {};
  var adminOverrideRaw = options.adminOverride || {};

  // Normalize override keys to strings for bulletproof access
  var adminOverride = {};
  var overrideKeys = Object.keys(adminOverrideRaw);
  for (var oi = 0; oi < overrideKeys.length; oi++) {
    var ok = overrideKeys[oi];
    if (adminOverrideRaw[ok]) adminOverride[String(ok)] = true;
  }
  var dismissals = options.dismissals || {};

  if (!records || records.length === 0) {
    return { summary: { total: 0, ok: 0, warning: 0, error: 0 }, results: [], errorsBlocking: 0 };
  }

  // An explicit options.postRetitleLinks (even empty/null) overrides
  // the global; omitting it falls back to the global _postRetitleLinks.
  var postRetitleLinks = Object.prototype.hasOwnProperty.call(options, 'postRetitleLinks')
    ? options.postRetitleLinks
    : _resolvePostRetitleLinks(undefined);
  var retitleAlias = _postRetitleAliasMap(postRetitleLinks);

  var idx = buildRecordIndex(records, postRetitleLinks);
  // Cross-record conflict rules consider ACTIVE records only: a superseded/
  // cancelled movement must not create errors on itself or on the survivor.
  var activeFlags = records.map(function(r) { return _isActiveValidationRecord(r); });
  var activeSignatureFirst = {};
  records.forEach(function(r, ri) {
    if (!activeFlags[ri]) return;
    var dep0 = valDepartureInfo(r);
    var sigParts = dep0.movementType === 'Departure' ? ['', '']
      : _canonicalPostParts(r.to_post, r.to_dept, retitleAlias);
    var sig0 = personNormalizeKey(r.name || '') + '||' +
      sigParts[0] + '||' + sigParts[1] + '||' +
      valParseDateKey(r.date || '') + '||' +
      (r.posting_notice || '').trim().toLowerCase() + '||' +
      dep0.movementType + '||' + dep0.departureReason + '||' +
      postIdentityPart(r.from_post || '');
    if (activeSignatureFirst[sig0] === undefined) activeSignatureFirst[sig0] = ri;
  });
  // Departures per person (active, chronological) for D03: a second
  // departure with no intervening posting is probably a duplicate.
  // A posting after a departure reactivates the colleague, so the next
  // departure after that is legitimate.
  var movementsByPerson = {};
  records.forEach(function(r, ri) {
    if (!activeFlags[ri]) return;
    var k = personNormalizeKey(r.name || '');
    if (!movementsByPerson[k]) movementsByPerson[k] = [];
    movementsByPerson[k].push(ri);
  });
  Object.keys(movementsByPerson).forEach(function(k) {
    movementsByPerson[k].sort(function(a, b) {
      return valParseDateKey(records[a].date || '').localeCompare(
        valParseDateKey(records[b].date || ''));
    });
  });
  var duplicateDeparture = {};
  Object.keys(movementsByPerson).forEach(function(k) {
    var departed = false;
    movementsByPerson[k].forEach(function(ri) {
      if (valIsDeparture(records[ri])) {
        if (departed) duplicateDeparture[ri] = true;
        departed = true;
      } else {
        departed = false;
      }
    });
  });

  var results = [];
  var summary = { total: records.length, ok: 0, warning: 0, error: 0 };
  var errorsBlocking = 0;
  var supersededPns = {};

  for (var i = 0; i < records.length; i++) {
    var rec = records[i];
    var single = validateSingleRecord(rec);
    var issues = single.issues.slice();

    // if adminOverride is set for this index, downgrade errors to warnings
    var isOverridden = adminOverride[i] === true;

    // ---- C01: Duplicate movement detection --------------------------------
    // Check if another record has the same signature
    var nk = personNormalizeKey(rec.name || '');
    var depRec = valDepartureInfo(rec);
    var isDepRec = depRec.movementType === 'Departure';
    // Canonical destination parts drive C01/C03/C07 below; issue
    // messages keep rec.to_post / rec.to_dept exactly as recorded.
    var recDestParts = isDepRec ? ['', '']
      : _canonicalPostParts(rec.to_post, rec.to_dept, retitleAlias);
    var pk = recDestParts[0];
    var dk = recDestParts[1];
    var dateK = valParseDateKey(rec.date || '');
    var pn  = (rec.posting_notice || '').trim().toLowerCase();
    var sig = nk + '||' + pk + '||' + dk + '||' + dateK + '||' + pn + '||' +
      depRec.movementType + '||' + depRec.departureReason + '||' +
      postIdentityPart(rec.from_post || '');

    if (activeFlags[i] && activeSignatureFirst[sig] !== undefined && activeSignatureFirst[sig] !== i) {
      issues.push({ ruleId: 'C01', message: 'Duplicate movement: same person, post, date, and PN as record #' + (activeSignatureFirst[sig] + 1), severity: VALIDATION_SEVERITY.ERROR });
    }

    // ---- C02: Person same-date conflict -----------------------------------
    var pdKey = nk + '||' + dateK;
    var sameDayRecs = (idx.byPersonDate[pdKey] || []).filter(function(ri) { return activeFlags[ri]; });
    if (activeFlags[i] && sameDayRecs.length > 1 &&
        _validationAppointmentKind(rec) === 'substantive') {
      var postsOnDate = {};
      for (var s = 0; s < sameDayRecs.length; s++) {
        var si = sameDayRecs[s];
        // Only substantive destination posts count: a same-day departure,
        // acting appointment, attachment or cease-acting row alongside a
        // substantive posting is not a person holding two posts.
        if (_validationAppointmentKind(records[si]) !== 'substantive') continue;
        // Canonical: same person to the old and the new title of one
        // retitled post on one day is one post, not two (C02).
        var sp = _canonicalPostRoleKey(
          records[si].to_post, records[si].to_dept, retitleAlias);
        postsOnDate[sp] = true;
      }
      if (Object.keys(postsOnDate).length > 1) {
        // Check if this is a supersession — one PN supersedes another with same person+date
        var isSupersessionConflict = _isSupersessionResolution(sameDayRecs, idx, records);
        if (isSupersessionConflict) {
          issues.push({ ruleId: 'C02', message: 'Person "' + rec.name + '" has ' + sameDayRecs.length + ' movements on ' + rec.date + ' to different posts — resolved by supersession', severity: VALIDATION_SEVERITY.WARNING, resolvedBy_ver: 'supersession' });
        } else {
          issues.push({ ruleId: 'C02', message: 'Person "' + rec.name + '" has ' + sameDayRecs.length + ' movements on ' + rec.date + ' to different posts', severity: VALIDATION_SEVERITY.ERROR });
        }
      }
    }

    // ---- C03: Post multi-holder conflict ----------------------------------
    var postDK = pk + '||' + dk + '||' + dateK;
    var currentKind = _validationAppointmentKind(rec);
    if (activeFlags[i] && pk && dateK &&
        (currentKind === 'substantive' || currentKind === 'attachment')) {
      var postDayRecs = (idx.byPostDate[postDK] || []).filter(function(ri) { return activeFlags[ri]; });
      if (postDayRecs.length > 1) {
        var holdersOnDate = {};
        for (var p = 0; p < postDayRecs.length; p++) {
          var pi = postDayRecs[p];
          // Acting and no-appointment rows (cease-acting, retitled, ...)
          // are not holders of the destination post; an acting holder
          // alongside the substantive holder is normal, not a conflict.
          var holderKind = _validationAppointmentKind(records[pi]);
          if (holderKind !== 'substantive' && holderKind !== 'attachment') continue;
          holdersOnDate[personNormalizeKey(records[pi].name || '')] = true;
        }
        if (Object.keys(holdersOnDate).length > 1) {
          // Check if this is a supersession — one PN supersedes another
          var isSupConflict = _isSupersessionResolution(postDayRecs, idx, records);
          if (isSupConflict) {
            issues.push({ ruleId: 'C03', message: 'Multiple persons assigned to "' + rec.to_post + '" (' + rec.to_dept + ') on ' + rec.date + ' — resolved by supersession', severity: VALIDATION_SEVERITY.WARNING, resolvedBy_ver: 'supersession' });
          } else {
            issues.push({ ruleId: 'C03', message: 'Multiple persons assigned to "' + rec.to_post + '" (' + rec.to_dept + ') on ' + rec.date, severity: VALIDATION_SEVERITY.ERROR });
          }
        }
      }
    }

    // ---- C07: Overlapping substantive post tenures -------------------------
    // A different person posted into a post does not implicitly prove that
    // the prior holder departed. Require an explicit end before the new start.
    if (pk && dk && dateK && _isActiveValidationRecord(rec)) {
      var tenureKind = _validationAppointmentKind(rec);
      if (tenureKind === 'substantive' || tenureKind === 'attachment') {
        var roleKey = pk + '||' + dk;
        var priorIncoming = idx.byPost[roleKey] || [];
        // Only the IMMEDIATE prior holder matters: an earlier holder whose
        // departure was never recorded does not make every later successor
        // an overlap once an intervening holder has come and gone.
        var latestPriorDateKey = '';
        priorIncoming.forEach(function(pi2) {
          if (pi2 === i) return;
          var pr = records[pi2];
          var pdk = valParseDateKey(pr.date || '');
          if (!pdk || pdk >= dateK || personNormalizeKey(pr.name || '') === nk) return;
          if (!_isActiveValidationRecord(pr)) return;
          var pt = _validationAppointmentKind(pr);
          if (pt !== 'substantive' && pt !== 'attachment') return;
          if (pdk > latestPriorDateKey) latestPriorDateKey = pdk;
        });
        for (var priorPos = 0; priorPos < priorIncoming.length; priorPos++) {
          var priorIndex = priorIncoming[priorPos];
          if (priorIndex === i) continue;
          var prior = records[priorIndex];
          var priorDateKey = valParseDateKey(prior.date || '');
          if (!priorDateKey || priorDateKey !== latestPriorDateKey || personNormalizeKey(prior.name || '') === nk) continue;
          if (!_isActiveValidationRecord(prior)) continue;
          var priorType = _validationAppointmentKind(prior);
          if (priorType !== 'substantive' && priorType !== 'attachment') continue;
          if (_hasEndedPostTenure(idx, priorIndex, roleKey, dateK, retitleAlias)) continue;
          issues.push({ ruleId: 'C07', counterpartId: prior._movementId || prior.movementId || validationRecordKey(prior), counterpartDate: priorDateKey, message: 'Possible overlapping tenure: ' + prior.name + ' was assigned to "' + rec.to_post + '" (' + rec.to_dept + ') before ' + rec.name + ', with no effective departure recorded.', severity: VALIDATION_SEVERITY.ERROR });
          break;
        }
      }
    }

    // ---- D03: duplicate departure ------------------------------------------
    if (activeFlags[i] && duplicateDeparture[i]) {
      issues.push({ ruleId: 'D03', message: 'Duplicate departure: ' + rec.name +
        ' already has a departure with no intervening posting', severity: VALIDATION_SEVERITY.WARNING });
    }

    // ---- C04/C05/C06: Supersession chain validation -----------------------
    if (activeFlags[i] && pn) {
      var pnData = idx.pnSet[pn.replace(/\s+/g, '')] || {};

      // Self-superseding check
      if (pnData.supersedes && pnData.supersedes.indexOf(pn.replace(/\s+/g, '')) >= 0) {
        issues.push({ ruleId: 'C06', message: 'PN ' + pn + ' references itself as superseding', severity: VALIDATION_SEVERITY.ERROR });
      }

      // Check if superseded PNs exist in records
      if (pnData.supersedes && pnData.supersedes.length > 0) {
        for (var sp = 0; sp < pnData.supersedes.length; sp++) {
          var sPn = pnData.supersedes[sp];
          if (!idx.pnSet[sPn] || idx.pnSet[sPn].records.length === 0) {
            issues.push({ ruleId: 'C04', message: 'PN ' + pn + ' supersedes PN ' + sPn + ' which is not in records', severity: VALIDATION_SEVERITY.WARNING });
          }
          // Mark the superseded PN
          supersededPns[sPn] = true;
        }
      }
    }

    // ---- Persistent dismissals (keyed, not index-based) ------------------
    issues.forEach(function(issue) {
      issue.dismissalKey = validationDismissalKey(rec, issue);
      issue.dismissed = !!dismissals[issue.dismissalKey];
    });
    if (issues.some(function(issue) { return issue.dismissed; })) isOverridden = true;

    // ---- Determine final severity -----------------------------------------
    var hasError = false;
    var hasWarning = false;
    for (var iss = 0; iss < issues.length; iss++) {
      if (issues[iss].dismissed) continue;
      if (issues[iss].severity === VALIDATION_SEVERITY.ERROR) hasError = true;
      if (issues[iss].severity === VALIDATION_SEVERITY.WARNING) hasWarning = true;
    }

    var finalSeverity;
    if (adminOverride[i] === true) {
      finalSeverity = VALIDATION_SEVERITY.OK;
    } else if (hasError) {
      finalSeverity = VALIDATION_SEVERITY.ERROR;
    } else if (hasWarning) {
      finalSeverity = VALIDATION_SEVERITY.WARNING;
    } else {
      finalSeverity = VALIDATION_SEVERITY.OK;
    }

    // ---- C07: Superseded PN still active (second pass flag) ---------------
    if (activeFlags[i] && pn && supersededPns[pn.replace(/\s+/g, '')]) {
      var isAdminResolved = (typeof isNoticeSupersededByAdmin === 'function') ? !!isNoticeSupersededByAdmin(pn) : false;
      var remarkMentions = /supersede|cancel|withdraw/i.test(rec.remark || '');
      if (remarkMentions) {
        issues.push({ ruleId: 'C07', message: 'PN ' + pn + ' is superseded — status acknowledged in remark', severity: VALIDATION_SEVERITY.OK });
      } else if (isAdminResolved) {
        var superBy = isNoticeSupersededByAdmin(pn);
        issues.push({ ruleId: 'C07', message: 'PN ' + pn + ' has been superseded by PN ' + superBy + ' (admin-confirmed)', severity: VALIDATION_SEVERITY.OK });
      } else {
        var supIssue = { ruleId: 'C07', message: 'PN ' + pn + ' is superseded but movement has no supersession remark', severity: VALIDATION_SEVERITY.WARNING };
        supIssue.dismissalKey = validationDismissalKey(rec, supIssue);
        supIssue.dismissed = !!dismissals[supIssue.dismissalKey];
        issues.push(supIssue);
        if (supIssue.dismissed) isOverridden = true;
        if (!supIssue.dismissed && adminOverride[i] !== true && finalSeverity === VALIDATION_SEVERITY.OK) finalSeverity = VALIDATION_SEVERITY.WARNING;
      }
    }

    if (finalSeverity === VALIDATION_SEVERITY.OK) {
      summary.ok++;
    } else if (finalSeverity === VALIDATION_SEVERITY.ERROR) {
      summary.error++;
      errorsBlocking++;
    } else if (finalSeverity === VALIDATION_SEVERITY.WARNING) {
      summary.warning++;
    } else {
      summary.ok++;
    }

    results.push({ index: i, movementId: rec._movementId || rec.movementId || '',
      recordKey: validationRecordKey(rec),
      severity: finalSeverity, issues: issues, overridden: isOverridden });
  }

  return { summary: summary, results: results, errorsBlocking: errorsBlocking };
}


// ---- identity-keyed validation lookup --------------------------------------
// Results are aligned to the records array they were computed from. Looking
// them up by array index against a *replaced/reordered* records array (e.g.
// right after a sync-apply, before idle revalidation) shows another
// record's issues. Key by movementId / stable record key / object identity
// instead, and verify the key matches before returning a result.
function validationRecordKey(rec) {
  rec = rec || {};
  return [personNormalizeKey(rec.name || ''), valParseDateKey(rec.date || rec.dateISO || ''),
    normalizeKey(rec.posting_notice || ''), postIdentityPart(rec.to_post || ''),
    postIdentityPart(rec.to_dept || ''), postIdentityPart(rec.from_post || ''),
    postIdentityPart(rec.from_dept || '')].join('||');
}

function buildValidationLookup(recordsAtValidation, results) {
  var byId = {}, byKey = {}, byObject = (typeof Map !== 'undefined') ? new Map() : null;
  (results || []).forEach(function(result, i) {
    var rec = (recordsAtValidation || [])[i];
    if (rec && byObject) byObject.set(rec, result);
    var id = result.movementId || (rec && (rec._movementId || rec.movementId)) || '';
    if (id && !byId[id]) byId[id] = result;
    var key = result.recordKey || (rec ? validationRecordKey(rec) : '');
    if (key && !byKey[key]) byKey[key] = result;
  });
  return { byId: byId, byKey: byKey, byObject: byObject };
}

function lookupValidation(lookup, rec) {
  var empty = { severity: 'ok', issues: [], overridden: false };
  if (!lookup || !rec) return empty;
  if (lookup.byObject && lookup.byObject.has(rec)) return lookup.byObject.get(rec);
  var id = rec._movementId || rec.movementId || '';
  if (id && lookup.byId[id]) {
    // Guard: never return a result whose stable key disagrees with rec
    // (ID reused for different data after a replace).
    var key = validationRecordKey(rec);
    if (!lookup.byId[id].recordKey || lookup.byId[id].recordKey === key) {
      return lookup.byId[id];
    }
    return empty;
  }
  var recKey = validationRecordKey(rec);
  if (lookup.byKey[recKey]) return lookup.byKey[recKey];
  return empty;
}

/**
 * Validate a single record in context of all records.
 */
function validateSingleInContext(rec, allRecords, indexInArray, options) {
  if (indexInArray === undefined) indexInArray = allRecords ? allRecords.indexOf(rec) : -1;
  // options may carry postRetitleLinks; without it validateAllRecords
  // falls back to the global _postRetitleLinks.
  var result = validateAllRecords(allRecords, options);
  if (indexInArray >= 0 && indexInArray < result.results.length) {
    return result.results[indexInArray];
  }
  // fallback: just single-record validation
  return { index: indexInArray, severity: validateSingleRecord(rec).severity, issues: validateSingleRecord(rec).issues, overridden: false };
}

/**
 * Build a combined issues string for storage (semicolon-delimited).
 */
function formatValidationIssues(issues) {
  if (!issues || issues.length === 0) return '';
  return issues.map(function(iss) { return '[' + iss.ruleId + '] ' + iss.message; }).join('; ');
}

function _countableActiveIssues(issues) {
  if (!issues || issues.length === 0) return { error: 0, warning: 0 };
  var e = 0, w = 0;
  for (var i = 0; i < issues.length; i++) {
    if (issues[i].severity === VALIDATION_SEVERITY.ERROR) e++;
    else if (issues[i].severity === VALIDATION_SEVERITY.WARNING) w++;
  }
  return { error: e, warning: w };
}

/**
 * Get a human-readable badge descriptor for a validation status.
 */
function getValidationBadge(status) {
  if (status === VALIDATION_SEVERITY.ERROR) {
    return { label: 'ERROR', cssClass: 'val-err', icon: '✕', bgClass: 'bg-red-100', textClass: 'text-red-700', borderClass: 'border-red-200' };
  }
  if (status === VALIDATION_SEVERITY.WARNING) {
    return { label: 'WARNING', cssClass: 'val-warn', icon: '⚠', bgClass: 'bg-amber-100', textClass: 'text-amber-700', borderClass: 'border-amber-200' };
  }
  return { label: 'VALID', cssClass: 'val-ok', icon: '✓', bgClass: 'bg-emerald-100', textClass: 'text-emerald-700', borderClass: 'border-emerald-200' };
}

// ---- re-validate a single record within its movement store (for app.js) ----

/**
 * Quick function: re-validate a flat record against all records,
 * using the validation engine but returning the legacy { valid, issues, severity } shape.
 */
function validateMovementV2(rec, allRecords, options) {
  allRecords = allRecords || (typeof records !== 'undefined' ? records : []);
  var idx = allRecords.indexOf(rec);
  var result;
  if (idx >= 0) {
    // options may carry postRetitleLinks; without it validateAllRecords
    // falls back to the global _postRetitleLinks.
    var full = validateAllRecords(allRecords, options);
    result = full.results[idx];
  }
  if (!result || !result.issues) {
    var single = validateSingleRecord(rec);
    result = { index: idx, severity: single.severity, issues: single.issues, overridden: false };
  }
  var hasError = false;
  for (var i = 0; i < result.issues.length; i++) {
    if (result.issues[i].severity === VALIDATION_SEVERITY.ERROR) hasError = true;
  }
  return {
    valid: result.severity === VALIDATION_SEVERITY.OK,
    issues: result.issues ? result.issues.map(function(iss) { return '[' + iss.ruleId + '] ' + iss.message; }) : [],
    severity: result.severity,
    hasErrors: hasError
  };
}

// ---- supersession conflict resolution helper -------------------------------

/**
 * Check whether a list of conflicting record indices represents a
 * supersession relationship (one PN supersedes another), which
 * means the conflict is resolved and not a real data error.
 */
function _isSupersessionResolution(recordIndices, idx, records) {
  var hasAdminLink = false;
  var hasRemarkLink = false;

  // Collect PNs from the conflicting records
  var pns = [];
  for (var i = 0; i < recordIndices.length; i++) {
    var ri = recordIndices[i];
    var r = records[ri];
    var pn = (r.posting_notice || '').trim();
    if (pn) pns.push(pn);
  }

  // Check admin-defined links: does one PN supersede another?
  for (var a = 0; a < pns.length; a++) {
    var pa = pns[a].replace(/\s+/g, '');
    for (var b = a + 1; b < pns.length; b++) {
      var pb = pns[b].replace(/\s+/g, '');
      // Check data-model admin links
      if (typeof _supersessionLinks === 'object') {
        if (_supersessionLinks[pa] && _supersessionLinks[pa].supersedesNoticeIds.indexOf(hashId(pns[b])) >= 0) hasAdminLink = true;
        if (_supersessionLinks[pb] && _supersessionLinks[pb].supersedesNoticeIds.indexOf(hashId(pns[a])) >= 0) hasAdminLink = true;
        if (_supersessionLinks[pa] && _supersessionLinks[pa].supersededByNoticeId) {
          if (_supersessionLinks[pa].supersededByNoticeId === hashId(pns[b])) hasAdminLink = true;
        }
        if (_supersessionLinks[pb] && _supersessionLinks[pb].supersededByNoticeId) {
          if (_supersessionLinks[pb].supersededByNoticeId === hashId(pns[a])) hasAdminLink = true;
        }
      }
      // Check remark-based PN references
      var pnDataA = idx.pnSet[pa] || {};
      var pnDataB = idx.pnSet[pb] || {};
      if ((pnDataA.supersedes || []).indexOf(pb) >= 0) hasRemarkLink = true;
      if ((pnDataB.supersedes || []).indexOf(pa) >= 0) hasRemarkLink = true;
      if ((pnDataA.supersededBy || []).indexOf(pb) >= 0) hasRemarkLink = true;
      if ((pnDataB.supersededBy || []).indexOf(pa) >= 0) hasRemarkLink = true;
    }
  }

  // Movement-level links / explicit superseded state also resolve it.
  var hasMovementLink = false;
  for (var m = 0; m < recordIndices.length; m++) {
    var mr = records[recordIndices[m]];
    if (!mr) continue;
    if (mr.supersededFlag || mr.noticeSupersededBy ||
        String(mr.noticeStatus || '').toLowerCase() === 'superseded') hasMovementLink = true;
    var mid = mr._movementId || mr.movementId || '';
    if (mid && typeof isMovementSupersededByLink === 'function' && isMovementSupersededByLink(mid)) hasMovementLink = true;
    if (mid && typeof _movementSupersessionLinks === 'object' && _movementSupersessionLinks) {
      var link = _movementSupersessionLinks[mid];
      if (link && (link.supersededByMovementId || link.supersededBy || link.supersedesMovementIds)) hasMovementLink = true;
    }
  }

  return hasAdminLink || hasRemarkLink || hasMovementLink;
}
