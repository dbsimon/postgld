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
  // ', Nickname' suffix ('CHAN Hoi-ting, Athena') IS part of the name
  // and identity (Puk, 2026-12-17): same-name colleagues are
  // distinguished by adding the nickname at the end of the name,
  // nothing to do with the Nickname field. Only the title is stripped.
  // extractNicknameSuffix remains for display/search helpers; it must
  // never strip identity. Head must have 2+ tokens so 'CHAN, Wai-man'
  // (surname-first) is not read as carrying a suffix.
  function extractNicknameSuffix(name) {
    var n = str(name).trim().replace(/\s+/g, ' ');
    var m = n.match(/^(.+?),\s*([A-Za-z][A-Za-z'\u2019-]*)$/);
    if (!m || m[1].trim().split(' ').length < 2) return '';
    return m[2];
  }
  function stripNicknameSuffix(name) {
    var n = str(name).trim().replace(/\s+/g, ' ');
    return extractNicknameSuffix(n) ? n.replace(/,\s*[A-Za-z][A-Za-z'\u2019-]*$/, '').trim() : n;
  }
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

  // ---- departure movements -------------------------------------------------
  // Retirement / Resignation / Transfer-out is a movement TYPE, not a
  // destination post. Legacy rows encoded it as to_post/to_dept =
  // 'Resignation' etc.; recognise those everywhere (validation, display,
  // snapshot) so conflicts clear before the GAS migration converts them.
  var DEPARTURE_REASONS = ['Retirement', 'Resignation', 'Transfer-out'];
  function departureReasonFromValue(v) {
    var k = str(v).toLowerCase().replace(/[^a-z\u4e00-\u9fff]+/g, '');
    if (k === 'retirement' || k === 'retire' || k === 'retired' || k === '退休') return 'Retirement';
    if (k === 'resignation' || k === 'resign' || k === 'resigned' || k === '辭職' || k === '辞职') return 'Resignation';
    if (k === 'transferout' || k === 'transferredout' || k === '調出' || k === '调出') return 'Transfer-out';
    return '';
  }
  function normaliseDepartureReason(v) { return departureReasonFromValue(v); }
  // Resolve {movementType, departureReason} from any record shape,
  // including legacy fake-post rows. Explicit type/reason wins; a legacy
  // to_post/to_dept reason value implies Departure.
  function departureInfo(r) {
    r = r || {};
    var reason = normaliseDepartureReason(r.departureReason || r.DepartureReason || '');
    var type = str(r.movementType || r.MovementType || '').trim().toLowerCase();
    if (!reason) {
      reason = departureReasonFromValue(r.to_post) ||
               departureReasonFromValue(r.to_dept) || '';
      if (reason) type = 'departure';
    }
    if (type === 'departure') return { movementType: 'Departure', departureReason: reason };
    return { movementType: 'Posting', departureReason: '' };
  }
  function isDepartureRecord(r) { return departureInfo(r).movementType === 'Departure'; }

  // ---- history copy text ---------------------------------------------------
  // Structured plain text for WhatsApp / MS Word (tabs preserved, so
  // Word can convert to a table). Colleague focus: header name, then
  // date<TAB>from<TAB>\u2192<TAB>to per movement. Post focus: header
  // post, then date<TAB>name \u2014 from-post per landing (blank from
  // keeps the trailing em dash). No PN in movement lines.
  // opts: {focusType:'name'|'role'|'pn', focusLabel, nameOf(row)}.
  // Without a focus, falls back to one name/path/date line per row.
  var DEPARTURE_COPY_LABELS = { 'Retirement': '\u9000\u4f11 Retirement',
    'Resignation': '\u8fad\u8077 Resignation',
    'Transfer-out': '\u8abf\u51fa Transfer-out' };
  var HISTORY_COPY_RULE = '--------------------------------------------------';
  function copyPostLabel(post, dept) {
    post = str(post).trim(); dept = str(dept).trim();
    if (post && dept) return post + ' (' + dept + ')';
    return post || dept;
  }
  function copyNameOf(r, opts) {
    return typeof opts.nameOf === 'function'
      ? str(opts.nameOf(r)).trim() : str(r.name).trim();
  }
  function copyToLabel(r) {
    var info = departureInfo(r);
    return info.movementType === 'Departure'
      ? (DEPARTURE_COPY_LABELS[info.departureReason] || '\u96e2\u8077 Departure')
      : copyPostLabel(r.to_post, r.to_dept);
  }
  function formatHistoryCopyLine(r, opts) {
    r = r || {}; opts = opts || {};
    var name = copyNameOf(r, opts);
    var from = copyPostLabel(r.from_post, r.from_dept);
    var to = copyToLabel(r);
    var date = str(r.date).trim();
    if (opts.focusType === 'name') {
      return [date, from, '\u2192', to].join('\t');
    }
    if (opts.focusType === 'role') {
      return date + '\t' + name + ' \u2014' + (from ? ' ' + from : '');
    }
    var path = from && to ? from + ' \u2192 ' + to : (from || to);
    var parts = [];
    if (name) parts.push(name);
    if (path) parts.push(path);
    if (date) parts.push(date);
    return parts.join(' \u2014 ');
  }
  function formatHistoryCopyText(rows, opts) {
    opts = opts || {};
    var lines = (rows || []).map(function (r) {
      return formatHistoryCopyLine(r, opts);
    }).filter(Boolean);
    if (!lines.length) return '';
    var label = str(opts.focusLabel).trim();
    var heading = opts.focusType === 'name' ? 'Colleague:'
      : opts.focusType === 'role' ? 'Post:'
      : opts.focusType === 'pn' ? 'Posting Notice:' : '';
    if (!heading || !label) return lines.join('\n');
    return [heading, label, HISTORY_COPY_RULE].concat(lines).join('\n');
  }

  // ---- remark-only departures ---------------------------------------------
  // In GLD posting notices a resigning/retiring colleague often has NO line
  // of their own: they appear only in the successor's Remarks, e.g.
  // "vice Ms X who resigned", "to replace Mr Y on his retirement". The
  // deterministic parser below synthesises the missing Departure record.
  // It is deliberately conservative: a courtesy title must name the
  // predecessor, an explicit resign/retire/transfer-out status must be
  // tied to that name, and a bare "vice Ms X" (acting arrangement / swap,
  // as in PN 9/2026) never creates a departure.
  var REMARK_TITLE = '(Miss|Ms|Mrs|Mr|Dr|Madam)\\.?';
  // HK name forms: "WONG Ka-yan", "WONG Ka-yan, Karen", "Chan Wai-man",
  // "CHAN T. M.". Given-name tokens are capitalised words / initials; the
  // status words that follow are lowercase, so the match stops before them.
  var REMARK_NAME = "([A-Z][A-Za-z'\\u2019-]*(?:\\s+(?:[A-Z][a-z]+(?:-[a-z]+)?|[A-Z]\\.)){1,3}" +
    "(?:,\\s*[A-Z][a-z]+)?)";
  var REMARK_STATUS =
    '(resignation|resign(?:s|ed|ing)?|retirement|retir(?:e|es|ed|ing)|' +
    'transfer[- ]out|transfer(?:s|red|ring)?\\s+out|posted\\s+out|' +
    '(?:tendered|submitted)\\s+(?:her|his|their)\\s+resignation)';
  var REMARK_NAME_STOP = { on: 1, upon: 1, following: 1, after: 1, who: 1,
    consequent: 1, due: 1, whose: 1, vice: 1, replace: 1, replacing: 1,
    her: 1, his: 1, their: 1, has: 1, have: 1, had: 1, will: 1, is: 1,
    was: 1, to: 1, be: 1, resignation: 1, retirement: 1, resigned: 1,
    retired: 1, resigning: 1, retiring: 1, transferred: 1, transfer: 1 };

  function departureReasonFromStatusText(s) {
    var t = str(s).toLowerCase();
    if (/transfer|posted\s+out/.test(t)) return 'Transfer-out';
    if (/resign/.test(t)) return 'Resignation';
    if (/retir/.test(t)) return 'Retirement';
    return '';
  }

  function cleanRemarkName(raw) {
    var parts = str(raw).trim().replace(/\s+/g, ' ').split(' ');
    // The mention regex is case-insensitive (for the keywords), so its
    // name group can over-consume connector words ("CHAN Tai-man on
    // his" before "retirement"). A real name is surname + given name(s);
    // truncate at the first connector/status word from the third token.
    for (var i = 2; i < parts.length; i++) {
      if (REMARK_NAME_STOP[parts[i].toLowerCase().replace(/,$/, '')]) {
        parts = parts.slice(0, i);
        break;
      }
    }
    return parts.join(' ').replace(/,$/, '').trim();
  }

  var MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5,
    june: 6, july: 7, august: 8, september: 9, october: 10, november: 11,
    december: 12, jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
    sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  function formatDmy(d, m, y) {
    d = parseInt(d, 10); m = parseInt(m, 10); y = parseInt(y, 10);
    if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 1900 && y <= 2100)) return '';
    var dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCDate() !== d || dt.getUTCMonth() !== m - 1) return '';
    return ('0' + d).slice(-2) + '.' + ('0' + m).slice(-2) + '.' + y;
  }
  // Date explicitly tied to the departure ("retired on 1.4.2027",
  // "with effect from 1 April 2027", "(resigned 31.3.2027)"). Only the
  // clause around the status is searched, so the successor's own line
  // date elsewhere in the remark is never borrowed as a stated date.
  function extractRemarkDepartureDate(afterStatus, wholeClause) {
    var texts = [str(afterStatus).slice(0, 90), str(wholeClause)];
    for (var i = 0; i < texts.length; i++) {
      var t = texts[i];
      var m = t.match(/(?:\bon\b|\bfrom\b|with\s+effect\s+from|effective(?:\s+from)?|w\.e\.f\.?|\(|,)\s*(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})/i) ||
              (i === 0 ? t.match(/^\s*(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})/) : null);
      if (m) { var dmy = formatDmy(m[1], m[2], m[3]); if (dmy) return dmy; }
      m = t.match(/(?:\bon\b|\bfrom\b|with\s+effect\s+from|effective(?:\s+from)?|w\.e\.f\.?|\(|,)\s*(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})/i);
      if (m && MONTHS[m[2].toLowerCase()]) {
        var dmy2 = formatDmy(m[1], MONTHS[m[2].toLowerCase()], m[3]);
        if (dmy2) return dmy2;
      }
      m = t.match(/(?:\bon\b|\bfrom\b|with\s+effect\s+from|effective(?:\s+from)?|w\.e\.f\.?|\(|,)\s*([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/i);
      if (m && MONTHS[m[1].toLowerCase()]) {
        var dmy3 = formatDmy(m[2], MONTHS[m[1].toLowerCase()], m[3]);
        if (dmy3) return dmy3;
      }
      // Whole-clause pass: only an explicit effective/from date counts
      // (it may precede the status verb).
      if (i === 0) continue;
    }
    return '';
  }

  // All explicit remark-only departure mentions in a remark:
  // [{title, name, reason, date, dateStated}] — date '' when not stated.
  function parseRemarkDepartureMentions(remark) {
    var text = str(remark).trim().replace(/\s+/g, ' ');
    if (!text) return [];
    var mentions = [];
    var seen = {};
    function addMention(title, rawName, statusText, matchIndex, matchEnd) {
      var name = cleanRemarkName(rawName);
      var reason = departureReasonFromStatusText(statusText);
      if (!name || !reason || !personIdentityKey(name)) return;
      // Clause = up to the next semicolon (dates contain full stops, so
      // '.' is not a safe clause boundary here).
      var clauseEnd = text.indexOf(';', matchIndex);
      if (clauseEnd === -1) clauseEnd = Math.min(text.length, matchIndex + 220);
      var clause = text.slice(matchIndex, clauseEnd);
      var after = text.slice(matchEnd, clauseEnd);
      // "retirement leave" / a withdrawn resignation is not a departure.
      if (/^\s+leave\b/i.test(after)) return;
      if (/\b(withdrawn|cancelled|canceled|rescinded)\b/i.test(after.slice(0, 60))) return;
      var key = personIdentityKey(name) + '|' + reason;
      if (seen[key]) return;
      seen[key] = 1;
      var date = extractRemarkDepartureDate(after, clause);
      mentions.push({
        title: normaliseTitle(title),
        name: stripTitlePrefix(name),
        reason: reason,
        date: date,
        dateStated: !!date
      });
    }
    var patterns = [
      // "vice/replacing/in place of/succeeding Ms X who resigned",
      // "vice Mr Y (retired on 1.4.2027)", "to replace Ms Z on her
      // retirement", "vice Ms X, transferred out", "vice Ms X whose
      // resignation takes effect on ...", "vice Ms X's retirement".
      new RegExp('\\b(?:vice|replacing|replace|in\\s+place\\s+of|succeeding|succeed)\\s+' +
        REMARK_TITLE + '\\s+' + REMARK_NAME +
        "(?:['\\u2019]s\\s+|\\s*,?\\s*(?:who\\s+|that\\s+|\\(\\s*|whose\\s+|" +
        '(?:on|upon|following|after|consequent\\s+upon|due\\s+to)\\s+(?:her|his|their)\\s+)?' +
        '(?:has\\s+|have\\s+|had\\s+|will\\s+|is\\s+to\\s+|is\\s+|was\\s+|to\\s+|be\\s+)?)' +
        REMARK_STATUS + '\\b', 'gi'),
      // "consequent upon / following / on the resignation of Ms X"
      new RegExp('\\b(?:the\\s+)?(resignation|retirement|transfer[- ]out)\\s+of\\s+' +
        REMARK_TITLE + '\\s+' + REMARK_NAME, 'gi')
    ];
    patterns.forEach(function(re, pi) {
      var m;
      while ((m = re.exec(text)) !== null) {
        if (pi === 0) addMention(m[1], m[2], m[3], m.index, m.index + m[0].length);
        else addMention(m[2], m[3], m[1], m.index, m.index + m[0].length);
        if (m[0].length === 0) re.lastIndex++;
      }
    });
    return mentions;
  }

  // ---- post identity (punctuation/space-insensitive) ----------------------
  // Notices spell the same post inconsistently: ASO(A1) vs ASO(A)1,
  // ASO(P&IA) vs ASO(P&I)A, dept 'Plan D' vs 'PlanD'. Identity is the
  // alphanumeric+&/+ uppercase of title and dept (& / + are meaningful:
  // SO(SD) and SO(S&D) are different posts), separator kept so
  // title/dept boundary shifts cannot collide (ASO(A1)/X vs ASO(A)/1X).
  // Accented Latin and CJK characters are kept (they are letters, not
  // punctuation; stripping them would merge distinct Chinese titles).
  // Mirrors person identity: stored movement strings are never rewritten,
  // display spelling is resolved separately (postDisplaySpellings).
  // Keep in sync with data-model.js / validation-engine.js /
  // as-of-date-engine.js / google_app_script.txt postIdentityPart.
  function postIdentityPart(value) {
    return str(value).toUpperCase()
      .replace(/[^A-Z0-9&/+\u00C0-\u024F\u4E00-\u9FFF]+/g, '');
  }
  function postIdentityKeyOf(post, dept) {
    var title = postIdentityPart(post);
    if (!title) return '';
    return title + '||' + postIdentityPart(dept);
  }
  // Identity of a stored "Title||Dept" key string (any spelling).
  function postIdentityKey(key) {
    var parts = str(key).split('||');
    return postIdentityKeyOf(parts[0], parts.slice(1).join('||'));
  }
  function samePostIdentity(a, b) {
    var ka = postIdentityKey(a), kb = postIdentityKey(b);
    return !!ka && ka === kb;
  }
  function postKeyOf(post, dept) {
    return postIdentityKeyOf(post, dept);
  }
  function dateDiffDays(a, b) {
    var ia = normaliseDate(a), ib = normaliseDate(b);
    var ta = Date.parse(ia + 'T00:00:00Z'), tb = Date.parse(ib + 'T00:00:00Z');
    if (isNaN(ta) || isNaN(tb)) return Infinity;
    return Math.abs(ta - tb) / 86400000;
  }
  // Is this candidate departure already recorded? Same colleague + reason
  // and (same PN, or close date at the same/blank post, or same post
  // within a year with no intervening posting — i.e. no rejoin between).
  function isDuplicateDepartureRecord(candidate, records) {
    var candKey = personIdentityKey(candidate.name);
    var candPn = str(candidate.posting_notice).trim().toUpperCase().replace(/\s+/g, '');
    var candPost = postKeyOf(candidate.from_post, candidate.from_dept);
    var list = records || [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i] || {};
      if (!isDepartureRecord(r)) continue;
      if (personIdentityKey(r.name) !== candKey) continue;
      if (departureInfo(r).departureReason !== candidate.departureReason) continue;
      var pn = str(r.posting_notice).trim().toUpperCase().replace(/\s+/g, '');
      if (candPn && pn && candPn === pn) return true;
      var diff = dateDiffDays(candidate.date, r.date);
      var rPost = postKeyOf(r.from_post, r.from_dept);
      var samePost = !!candPost && candPost === rPost;
      if (diff <= 62 && (samePost || !candPost || !rPost)) return true;
      if (samePost && diff <= 366) {
        var lo = normaliseDate(candidate.date) < normaliseDate(r.date)
          ? normaliseDate(candidate.date) : normaliseDate(r.date);
        var hi = lo === normaliseDate(candidate.date)
          ? normaliseDate(r.date) : normaliseDate(candidate.date);
        var rejoined = list.some(function(x) {
          return x && !isDepartureRecord(x) &&
            personIdentityKey(x.name) === candKey &&
            normaliseDate(x.date) > lo && normaliseDate(x.date) < hi;
        });
        if (!rejoined) return true;
      }
    }
    return false;
  }

  // Augment extracted AI rows with synthesised Departure records for
  // predecessors named only in a successor's remark. The successor row is
  // returned unchanged. No synthesis when the predecessor already has a
  // line in this batch (their own movement/departure is captured there —
  // this is what keeps acting swaps safe) or when an equivalent departure
  // already exists in existingRecords (re-extracting the same notice).
  function synthesizeRemarkDepartures(rows, existingRecords) {
    var input = (rows || []).slice();
    var batchIdentities = {};
    input.forEach(function(r) {
      var k = personIdentityKey(r && r.name);
      if (k) batchIdentities[k] = 1;
    });
    var known = (existingRecords || []).slice();
    var out = [];
    input.forEach(function(row) {
      out.push(row);
      if (!row || isDepartureRecord(row)) return;
      if (!str(row.to_post).trim()) return; // successor must fill a post
      parseRemarkDepartureMentions(row.remark).forEach(function(men) {
        if (batchIdentities[personIdentityKey(men.name)]) return;
        var pn = str(row.posting_notice).trim();
        var date = men.date || str(row.date).trim();
        var candidate = {
          title: men.title,
          name: men.name,
          from_post: str(row.to_post).trim(),
          from_dept: str(row.to_dept).trim(),
          to_post: '',
          to_dept: '',
          movementType: 'Departure',
          departureReason: men.reason,
          date: date,
          posting_notice: pn,
          remark: 'Extracted from remarks of PN ' + (pn || '(unknown)') +
            (men.dateStated
              ? ': "' + str(row.remark).trim() + '"'
              : '; departure date not stated, assumed successor effective date. ' +
                'Original remark: "' + str(row.remark).trim() + '"')
        };
        if (isDuplicateDepartureRecord(candidate, known) ||
            isDuplicateDepartureRecord(candidate, out)) return;
        out.push(candidate);
        known.push(candidate);
      });
    });
    return out;
  }

  function samePersonName(a, b) {
    var ka = personIdentityKey(a), kb = personIdentityKey(b);
    return !!ka && ka === kb;
  }

  function normaliseDate(v) {
    var s = str(v).trim();
    // An instant (old GAS serialising a Date cell as UTC) must convert
    // to the Hong Kong calendar date, never take the UTC prefix —
    // that prefix is one day early for HKT-midnight cells.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
      var parsed = new Date(s);
      if (!isNaN(parsed)) {
        try {
          return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Hong_Kong',
            year: 'numeric', month: '2-digit', day: '2-digit'
          }).format(parsed);
        } catch (e) { /* fall through to prefix */ }
      }
    }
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
    var dep = departureInfo(r);
    var isDep = dep.movementType === 'Departure';
    var remarkType = str(r.remarkType || r.parsedRemarkType || r.remark_type || '');
    var validationIssues = normaliseIssues(r.validationIssues);
    return {
      id: str(r._movementId || r.movementId || r.id || ''),
      // Canonical snapshot name is the bare name: a notice saying 'Ms X'
      // vs 'Miss X' is the same colleague and must not diff/conflict.
      name: stripTitlePrefix(r.name),
      // Title travels with the movement so the Sheet Name cell can carry
      // 'Mr KONG Tsun-yip' like legacy rows (manual input previously
      // stored bare Name + Colleagues Title only, so the title looked
      // unregistered in Movements). Identity stays bare-name.
      title: normaliseTitle(r.title) || extractTitle(r.name),
      from_post: str(r.from_post),
      from_dept: str(r.from_dept),
      // A departure has no destination: legacy fake post/dept values
      // ('Resignation' as To Post) canonicalise away here.
      to_post: isDep ? '' : str(r.to_post),
      to_dept: isDep ? '' : str(r.to_dept),
      movementType: dep.movementType,
      departureReason: dep.departureReason,
      // Presence of the property in the source means the server snapshot
      // carried the MovementType column (new GAS); absent = old GAS, do
      // not patch MovementType/DepartureReason (batch would be rejected).
      departureSupported: r.movementType !== undefined || r.MovementType !== undefined,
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
      toPostId: isDep ? '' : str(r.toPostId || ''),
      toDeptId: isDep ? '' : str(r.toDeptId || ''),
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
    'to_dept', 'movementType', 'departureReason', 'date', 'posting_notice',
    'remark', 'supersededFlag', 'cancelledFlag'];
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
      var bareMetaKeys = bareKeys.filter(function(k) {
        return (s.colleaguesMeta || {})[k];
      });
      var metaKeys = keys.filter(function(k) {
        return (s.colleaguesMeta || {})[k];
      });
      // A nickname/notes-only bare key must not flip the display
      // spelling (AU YEUNG -> AU-YEUNG) vs the base snapshot: that
      // reads as delete+create in buildOps. Meta keys decide display.
      var display = bareMetaKeys.length ? bareMetaKeys[0].trim()
        : metaKeys.length ? stripTitlePrefix(metaKeys[0])
        : bareKeys.length ? bareKeys[0].trim()
        : stripTitlePrefix(keys[0]);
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
    // Plain-head orphan entries (nickname/notes/photo keyed 'CHAN
    // Kit-fung' with no Colleagues meta) beside a suffix colleague
    // ('CHAN Kit-fung, Dennis'): leftovers from the brief 4a build,
    // which stripped the suffix into the Nickname map and persisted
    // it. Since 4b the suffix is identity, so the plain entry is a
    // derived orphan — merge it into the suffix colleague (the one
    // whose suffix equals the nickname value, else the only suffix
    // variant) instead of letting it block every save as
    // 'person without ID' (2026-12-17, ~37 names). A plain entry
    // WITH meta is a real plain-name colleague: never merged.
    // Plain-head nickname equal to a suffix colleague's suffix is the
    // same 4a derived leftover even when a plain-name row also exists:
    // drop it so it never patches the Nickname column (Puk: suffix
    // distinguishes in the Name, nothing to do with Nickname field).
    var plainNickHints = {};
    Object.keys(out.nicknames).forEach(function(name) {
      if (extractNicknameSuffix(name)) return;
      var nick = str(out.nicknames[name]);
      if (!nick) return;
      var derived = Object.keys(out.colleaguesMeta).some(function(k) {
        return extractNicknameSuffix(k) &&
          personIdentityKey(stripNicknameSuffix(k)) ===
            personIdentityKey(name) &&
          extractNicknameSuffix(k).toLowerCase() === nick.toLowerCase();
      });
      if (derived) {
        // Keep as orphan-merge hint (which suffix variant a plain-head
        // photo belongs to) even though it never patches Nickname.
        plainNickHints[name] = nick;
        delete out.nicknames[name];
      }
    });
    var orphanNames = {};
    ['nicknames', 'notes', 'images'].forEach(function(cat) {
      Object.keys(out[cat]).forEach(function(n) { orphanNames[n] = 1; });
    });
    Object.keys(orphanNames).forEach(function(name) {
      if (out.colleaguesMeta[name]) return;
      if (extractNicknameSuffix(name)) return;
      var suffixNames = Object.keys(out.colleaguesMeta).filter(function(k) {
        return extractNicknameSuffix(k) &&
          personIdentityKey(stripNicknameSuffix(k)) ===
            personIdentityKey(name);
      });
      if (!suffixNames.length) return;
      var nick = str(out.nicknames[name] || plainNickHints[name]);
      var target = suffixNames.filter(function(k) {
        return nick && extractNicknameSuffix(k).toLowerCase() ===
          nick.toLowerCase();
      })[0] || (suffixNames.length === 1 ? suffixNames[0] : '');
      if (!target) return; // ambiguous (Athena/Karen): leave for buildOps
      if (nick && !out.nicknames[target] &&
          extractNicknameSuffix(target).toLowerCase() !== nick.toLowerCase()) {
        out.nicknames[target] = nick;
      }
      if (out.notes[name] && !out.notes[target]) {
        out.notes[target] = out.notes[name];
      }
      if (out.images[name] && !out.images[target]) {
        out.images[target] = out.images[name];
      }
      delete out.nicknames[name];
      delete out.notes[name];
      delete out.images[name];
    });
    return out;
  }

  // Canonical snapshot shape used for fingerprint, base storage and diff.
  // options.imagePresenceOnly: collapse photos to presence without hashing
  // bodies (content fingerprint/diff only need presence; hashing every
  // base64 body per check was a measurable freeze with many photos).
  function normaliseDismissals(map) {
    var out = {};
    Object.keys(map || {}).sort().forEach(function(key) {
      var v = map[key];
      if (!v) return;
      var entry = (typeof v === 'object') ? v : {};
      var parts = String(key).split('|');
      var movementId = str(entry.movementId || parts[0] || '');
      var ruleId = str(entry.ruleId || parts[1] || '');
      var fingerprint = str(entry.fingerprint || parts.slice(2).join('|') || '');
      if (!movementId || !ruleId || !fingerprint) return;
      out[movementId + '|' + ruleId + '|' + fingerprint] = {
        movementId: movementId, ruleId: ruleId, fingerprint: fingerprint,
        version: parseInt(entry.version, 10) || 0
      };
    });
    return out;
  }

  // ---- post retitle links -------------------------------------------------
  // A post renamed over time keeps its original title strings on every
  // movement; the link map { "OldTitle||Dept": {retitledToKey:
  // "NewTitle||Dept", effectiveDate, version} } is the only place the
  // rename is recorded. Canonical resolution follows the chain
  // (old -> ... -> current title); movements are never rewritten.
  // Matching is by post identity (punctuation/space-insensitive), so a
  // link stored under one spelling resolves movements stated under any
  // spelling variant, and a punctuation-only "rename" (ASO(A1) ->
  // ASO(A)1) needs no link at all: it is already the same post and such
  // links are dropped here (a stored one in the Sheet is ignored, never
  // an error). A genuine rename (ASO(Judiciary) -> ASO(Jud)) still
  // needs the explicit link.
  function normalisePostKey(key) {
    var parts = str(key).split('||');
    var title = str(parts[0]).trim();
    if (!title) return '';
    var dept = parts.slice(1).join('||').trim();
    return title + '||' + dept;
  }
  function normalisePostRetitleLinks(map) {
    var out = {};
    var seenIdentity = {};
    Object.keys(map || {}).sort().forEach(function(key) {
      var oldKey = normalisePostKey(key);
      var entry = map[key];
      if (!oldKey || !entry) return;
      var rawNew = (typeof entry === 'object')
        ? (entry.retitledToKey || entry.toKey || entry.newKey || '')
        : entry;
      var newKey = normalisePostKey(rawNew);
      if (!newKey || newKey === oldKey) return;
      // Punctuation/space-only difference: same post, no link needed.
      if (postIdentityKey(oldKey) === postIdentityKey(newKey)) return;
      // Two spelling variants of one old post linking onwards: first
      // (sorted-key) entry wins, deterministically.
      var idk = postIdentityKey(oldKey);
      if (seenIdentity[idk]) return;
      seenIdentity[idk] = 1;
      var eff = (typeof entry === 'object') ? str(entry.effectiveDate).trim() : '';
      var m = eff.match(/^(\d{4}-\d{2}-\d{2})/);
      eff = m ? m[1] : '';
      out[oldKey] = {
        retitledToKey: newKey,
        effectiveDate: eff,
        version: (typeof entry === 'object')
          ? (parseInt(entry.version, 10) || 0) : 0
      };
    });
    return out;
  }
  // {identity(oldKey): {oldKey, entry}} for identity-based chain walks.
  function postRetitleByIdentity(links) {
    var norm = normalisePostRetitleLinks(links);
    var byId = {};
    Object.keys(norm).forEach(function(oldKey) {
      byId[postIdentityKey(oldKey)] = { oldKey: oldKey, entry: norm[oldKey] };
    });
    return { norm: norm, byId: byId };
  }
  // Chain from key to its canonical (current) title, cycle-safe: a
  // corrupt cycle stops before revisiting an identity, so the last
  // element is still a deterministic canonical display key. The first
  // element is the key as passed (its own spelling); later elements are
  // the stored link targets.
  function postRetitleChain(key, links) {
    var maps = postRetitleByIdentity(links);
    var start = normalisePostKey(key) || str(key);
    var chain = [start];
    var seen = {};
    seen[postIdentityKey(start)] = 1;
    var cur = start;
    while (true) {
      var hit = maps.byId[postIdentityKey(cur)];
      if (!hit || !hit.entry.retitledToKey) break;
      var next = hit.entry.retitledToKey;
      if (seen[postIdentityKey(next)]) break;
      chain.push(next);
      seen[postIdentityKey(next)] = 1;
      cur = next;
    }
    return chain;
  }
  // Canonical display key: the chain-end spelling as stored in the
  // link target, or the key's own spelling when unlinked. Two
  // punctuation variants of an unlinked post keep their own spellings
  // here; equality/grouping must use canonicalPostIdentity instead.
  function canonicalPostKey(key, links) {
    var chain = postRetitleChain(key, links);
    return chain[chain.length - 1];
  }
  // The one identity a post key belongs to, across punctuation
  // variants and retitle links. This is the grouping/comparison key.
  function canonicalPostIdentity(key, links) {
    return postIdentityKey(canonicalPostKey(key, links));
  }
  function samePostKey(a, b, links) {
    var ka = canonicalPostIdentity(a, links);
    return !!ka && ka === canonicalPostIdentity(b, links);
  }
  // Every stored key resolving to the same canonical post (all old
  // titles in every branch feeding it), plus key's own chain. Spelling
  // variants found only on movements are not enumerable here; callers
  // matching stored maps should compare canonicalPostIdentity instead
  // of enumerating aliases.
  function postRetitleAliases(key, links) {
    var maps = postRetitleByIdentity(links);
    var chain = postRetitleChain(key, maps.norm);
    var canonicalId = postIdentityKey(chain[chain.length - 1]);
    var out = chain.slice();
    var seen = {};
    out.forEach(function(k) { seen[k] = 1; });
    var extra = [];
    Object.keys(maps.norm).forEach(function(k) {
      if (!seen[k] && canonicalPostIdentity(k, maps.norm) === canonicalId) {
        extra.push(k); seen[k] = 1;
      }
      var target = maps.norm[k].retitledToKey;
      if (!seen[target] &&
          canonicalPostIdentity(target, maps.norm) === canonicalId) {
        extra.push(target); seen[target] = 1;
      }
    });
    extra.sort().forEach(function(k) { out.push(k); });
    return out;
  }
  function validatePostRetitleLink(links, oldKey, newKey) {
    var maps = postRetitleByIdentity(links);
    var oldK = normalisePostKey(oldKey);
    var newK = normalisePostKey(newKey);
    if (!oldK || !newK) {
      return { ok: false, error: '請選擇舊崗位及新崗位 (old and new post are required).' };
    }
    if (postIdentityKey(oldK) === postIdentityKey(newK)) {
      // Punctuation/space-only difference (or exact self): already the
      // same post, merged automatically. No link is created; this is
      // a no-op, not a cycle/self-link error.
      return { ok: true, samePost: true,
        message: '兩者只是標點／空格寫法不同，已自動視為同一崗位，無需連結。' +
          ' (Punctuation/space-only difference: already the same post, no link needed.)' };
    }
    var existingHit = maps.byId[postIdentityKey(oldK)];
    var existing = existingHit ? existingHit.entry : null;
    if (existing &&
        postIdentityKey(existing.retitledToKey) !== postIdentityKey(newK)) {
      return { ok: false, error: oldK.split('||')[0] + ' 已連結至 ' +
        existing.retitledToKey.split('||')[0] +
        '，請先解除該連結 (already linked; unlink it first).' };
    }
    if (existing) return { ok: true };
    var newChain = postRetitleChain(newK, maps.norm);
    var cycle = newChain.some(function(k) {
      return postIdentityKey(k) === postIdentityKey(oldK);
    });
    if (cycle) {
      return { ok: false, error: '此連結會造成循環 (would create a cycle): ' +
        newChain.map(function(k) {
          return k.split('||')[0];
        }).join(' → ') + ' → ' + newK.split('||')[0] };
    }
    return { ok: true };
  }

  // Display spelling per canonical post identity, from movement
  // mentions: the spelling of the most recent mention (by effective
  // date); ties broken by majority mention count, then spelling order
  // for determinism. For a retitled post only mentions stated under
  // the canonical (new) identity compete, so the current title shows
  // even when the latest movement still uses the old title; with no
  // such mention the link target spelling is used. Returns
  // {canonicalIdentity: "Title||Dept"}.
  function postDisplaySpellings(records, links) {
    var norm = normalisePostRetitleLinks(links);
    var groups = {}; // canonicalId -> {spelling: {count, latest}}
    var canonicalDisplay = {}; // canonicalId -> chain-end display key
    (records || []).forEach(function(r) {
      if (!r) return;
      var date = normaliseDate(r.dateISO || r.date);
      var isDep = departureInfo(r).movementType === 'Departure';
      var mentions = [[r.from_post, r.from_dept]];
      if (!isDep) mentions.push([r.to_post, r.to_dept]);
      mentions.forEach(function(pair) {
        var title = str(pair[0]).trim();
        var dept = str(pair[1]).trim();
        if (!title || !dept) return;
        var key = title + '||' + dept;
        var canonId = canonicalPostIdentity(key, norm);
        if (!canonId) return;
        if (!canonicalDisplay[canonId]) {
          canonicalDisplay[canonId] = canonicalPostKey(key, norm);
        }
        // Old-title mentions of a retitled post do not compete for
        // the display spelling.
        if (postIdentityKey(key) !== canonId) return;
        if (!groups[canonId]) groups[canonId] = {};
        var g = groups[canonId][key] ||
          (groups[canonId][key] = { count: 0, latest: '' });
        g.count++;
        if (date > g.latest) g.latest = date;
      });
    });
    var out = {};
    Object.keys(canonicalDisplay).forEach(function(canonId) {
      var spellings = groups[canonId] || {};
      var keys = Object.keys(spellings);
      if (!keys.length) {
        out[canonId] = canonicalDisplay[canonId];
        return;
      }
      keys.sort(function(a, b) {
        var ga = spellings[a], gb = spellings[b];
        if (ga.latest !== gb.latest) return ga.latest < gb.latest ? 1 : -1;
        if (ga.count !== gb.count) return gb.count - ga.count;
        return a < b ? -1 : 1;
      });
      out[canonId] = keys[0];
    });
    return out;
  }

  // Merge post-keyed maps (roleNotes / overrides / postsMeta) whose
  // keys are punctuation/space spelling variants of one post into one
  // entry per identity, keyed by the display spelling. Retitle
  // old/new titles are different identities and are NOT merged here
  // (existing behaviour: each title keeps its own Posts row; lookups
  // resolve across the link). Nothing is deleted server-side by this
  // merge alone: variant Posts rows are converged by buildOps, which
  // emits the shared-field patch to every variant row.
  // Precedence mirrors canonicalPersonMaps: the display-spelling key
  // first, then a row carrying a Post ID, higher Version, key order.
  // Role note: first non-empty by that ranking. Obsolete: an explicit
  // 'active' override (written by the restore action) wins over a
  // stale variant 'deleted'; otherwise 'deleted' on any variant wins,
  // so a mark stored under the minority spelling still applies.
  function canonicalPostMaps(s, displayMap) {
    s = s || {};
    var cats = ['roleNotes', 'overrides', 'postsMeta'];
    var groups = {}; // identity -> [keys]
    cats.forEach(function(cat) {
      Object.keys(s[cat] || {}).forEach(function(key) {
        var idk = postIdentityKey(key);
        if (!idk) return;
        if (!groups[idk]) groups[idk] = [];
        if (groups[idk].indexOf(key) === -1) groups[idk].push(key);
      });
    });
    var out = { roleNotes: {}, overrides: {}, postsMeta: {} };
    Object.keys(groups).forEach(function(idk) {
      var keys = groups[idk].slice().sort();
      var metaOf = function(k) { return (s.postsMeta || {})[k] || {}; };
      var displayKey = (displayMap && displayMap[idk]) || '';
      var ranked = keys.slice().sort(function(a, b) {
        var da = a === displayKey ? 0 : 1, db = b === displayKey ? 0 : 1;
        if (da !== db) return da - db;
        var ma = metaOf(a), mb = metaOf(b);
        var pa = ma.postId ? 0 : 1, pb = mb.postId ? 0 : 1;
        if (pa !== pb) return pa - pb;
        var vv = (parseInt(mb.version, 10) || 0) -
          (parseInt(ma.version, 10) || 0);
        if (vv) return vv;
        return a < b ? -1 : 1;
      });
      var winnerKey = displayKey || ranked[0];
      // postsMeta: winner identity/version, fill blanks from variants.
      var meta = {};
      ranked.forEach(function(k) {
        var m = metaOf(k);
        Object.keys(m).forEach(function(f) {
          if (f === 'variantPostIds') return;
          if (meta[f] === undefined || meta[f] === '' || meta[f] === null) {
            meta[f] = m[f];
          }
        });
      });
      var winnerMeta = metaOf(ranked[0]);
      if (winnerMeta.postId !== undefined) meta.postId = winnerMeta.postId;
      if (winnerMeta.version !== undefined) meta.version = winnerMeta.version;
      // Every variant Posts row, so buildOps can converge shared
      // fields (status / role note / rank) on all of them; without
      // this a stale variant row would resurrect an obsolete mark or
      // an old role note on the next sync. Internal only: stripped
      // from content fingerprints.
      var variants = [];
      var seenPostId = {};
      ranked.forEach(function(k) {
        var m = metaOf(k);
        (Array.isArray(m.variantPostIds) ? m.variantPostIds : [])
          .forEach(function(v) {
            if (v && v.postId && !seenPostId[str(v.postId)]) {
              seenPostId[str(v.postId)] = 1;
              variants.push({ postId: str(v.postId),
                version: parseInt(v.version, 10) || 0, key: v.key || k });
            }
          });
        if (m.postId && !seenPostId[str(m.postId)]) {
          seenPostId[str(m.postId)] = 1;
          variants.push({ postId: str(m.postId),
            version: parseInt(m.version, 10) || 0, key: k });
        }
      });
      if (variants.length > 1) meta.variantPostIds = variants;
      // Obsolete / restore resolution across variants.
      var override = '';
      var hasDeleted = false;
      ranked.forEach(function(k) {
        var v = (s.overrides || {})[k];
        if (v === 'active') override = 'active';
        else if (v === 'deleted') hasDeleted = true;
        else if (v && !override) override = v;
      });
      if (override !== 'active' && hasDeleted) override = 'deleted';
      if (override) out.overrides[winnerKey] = override;
      var statusDeleted = override === 'deleted' ||
        (override !== 'active' && keys.some(function(k) {
          return str(metaOf(k).status) === 'deleted';
        }));
      if (statusDeleted) meta.status = 'deleted';
      else if (override === 'active') meta.status = 'active';
      if (Object.keys(meta).length) out.postsMeta[winnerKey] = meta;
      for (var i = 0; i < ranked.length; i++) {
        var note = (s.roleNotes || {})[ranked[i]];
        if (note !== undefined && note !== '' && note !== null) {
          out.roleNotes[winnerKey] = note;
          break;
        }
      }
    });
    return out;
  }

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
    // A ', Nickname' suffix stays in the name/identity (Athena vs
    // Karen); it is NOT copied into the Nickname field.
    // Post-keyed maps merge punctuation/space spelling variants into
    // one entry under the display spelling (most recent mention).
    var postMaps = canonicalPostMaps(s,
      postDisplaySpellings(records, s.postRetitleLinks));
    // Acting-tag overrides are keyed by movementId or by post key;
    // post keys normalise to identity so an override stored under one
    // spelling applies under every spelling.
    var actingOverrides = {};
    Object.keys(s.actingTagOverrides || {}).forEach(function(k) {
      var nk = k.indexOf('||') >= 0 ? (postIdentityKey(k) || k) : k;
      if (s.actingTagOverrides[k]) actingOverrides[nk] = s.actingTagOverrides[k];
    });
    return {
      records: records,
      nicknames: cleanMap(personMaps.nicknames),
      notes: cleanMap(personMaps.notes),
      images: cleanMap(personMaps.images),
      roleNotes: cleanMap(postMaps.roleNotes),
      overrides: cleanMap(postMaps.overrides),
      supersessionLinks: cleanMetaMap(s.supersessionLinks),
      movementSupersessionLinks: cleanMetaMap(s.movementSupersessionLinks),
      adminOverrides: cleanMap(s.adminOverrides),
      validationDismissals: normaliseDismissals(s.validationDismissals),
      validationDismissalsSupported: s.validationDismissalsSupported === true,
      postRetitleLinks: normalisePostRetitleLinks(s.postRetitleLinks),
      postRetitleSupported: s.postRetitleSupported === true,
      actingTagOverrides: cleanMap(actingOverrides),
      colleaguesMeta: cleanMetaMap(personMaps.colleaguesMeta),
      postsMeta: cleanMetaMap(postMaps.postsMeta),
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
  var CONTENT_STRIP_RECORD = ['version', 'title', 'validationStatus',
    'validationIssues', 'noticeStatus', 'noticeSupersededBy',
    'departureSupported'];
  var CONTENT_STRIP_META = {
    colleaguesMeta: ['version', 'imageVersion', 'imageFileId',
                     'imageThumbFileId', 'imageHash',
                     // Derived from the title prefix (Miss vs Ms): identity
                     // noise, never a content difference.
                     'inferredRank', 'titleDerived'],
    postsMeta: ['version', 'holder', 'since', 'variantPostIds'],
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
    delete snap.validationDismissalsSupported;
    Object.keys(snap.validationDismissals || {}).forEach(function(k) {
      delete snap.validationDismissals[k].version;
    });
    delete snap.postRetitleSupported;
    Object.keys(snap.postRetitleLinks || {}).forEach(function(k) {
      delete snap.postRetitleLinks[k].version;
    });
    // Post display spelling is identity noise for content purposes:
    // the same note/obsolete/meta stored under ASO(A1) vs ASO(A)1 (or
    // a display-spelling flip after a newer mention) is not a content
    // difference. Rekey post maps and retitle links by identity.
    ['roleNotes', 'overrides', 'postsMeta'].forEach(function(cat) {
      var rekeyed = {};
      Object.keys(snap[cat] || {}).forEach(function(k) {
        rekeyed[postIdentityKey(k) || k] = snap[cat][k];
      });
      snap[cat] = rekeyed;
    });
    var rekeyedLinks = {};
    Object.keys(snap.postRetitleLinks || {}).forEach(function(k) {
      var link = snap.postRetitleLinks[k];
      rekeyedLinks[postIdentityKey(k) || k] = {
        retitledToKey: postIdentityKey(link.retitledToKey),
        effectiveDate: link.effectiveDate || ''
      };
    });
    snap.postRetitleLinks = rekeyedLinks;
    return snap;
  }

  function fingerprintSnapshot(snapshot) {
    return 'v3:' + hashText(stableStringify(contentSnapshot(snapshot)));
  }

  var METADATA_CATEGORIES = [
    'nicknames', 'notes', 'images', 'roleNotes', 'overrides',
    'supersessionLinks', 'movementSupersessionLinks',
    'adminOverrides', 'actingTagOverrides', 'validationDismissals',
    'postRetitleLinks',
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
    ['movementType', 'MovementType'], ['departureReason', 'DepartureReason'],
    ['reviewStatus', 'Review Status'], ['validationStatus', 'Validation Status'],
    ['validationIssues', 'Validation Issues']
  ];
  function movementPatch(baseRec, localRec, departureSupported) {
    var patch = {}, baseValues = {}, localValues = {};
    MOVEMENT_FIELDS.forEach(function(pair) {
      if (pair[0] === 'name') {
        // Sheet Name carries title + bare name ('Mr KONG Tsun-yip'),
        // consistent with legacy rows; identity remains bare-name.
        var bName = baseRec ? composeDisplayName(baseRec.title, baseRec.name) : '';
        var lName = localRec ? composeDisplayName(localRec.title, localRec.name) : '';
        // Miss->Ms on an existing row is identity noise (Colleagues Title
        // carries latest title); only patch Name when the bare name
        // changed, the row is new, or the Sheet Name has no title yet
        // and local knows one (manual-input registration).
        var namePatchNeeded = !baseRec ||
          stripTitlePrefix(baseRec.name) !== stripTitlePrefix(localRec.name) ||
          (!baseRec.title && !!localRec.title);
        if (namePatchNeeded && bName !== lName) {
          patch.Name = lName; baseValues.Name = bName; localValues.Name = lName;
        }
        return;
      }
      // Derived state (validation result, remark parsing) is computed
      // from other fields: patching it version-bumps the row and a
      // validation-engine change re-emits hundreds of ops in one save
      // (405-op wave 2026-12-17), invalidating every other session's
      // base versions. Never patch derived fields on an existing row;
      // a create still carries them once.
      if (baseRec && (pair[0] === 'validationStatus' ||
          pair[0] === 'validationIssues' || pair[0] === 'remarkType')) return;
      // Old GAS has no MovementType/DepartureReason columns and would
      // reject the whole batch: suppress until support is proven (base
      // snapshot carried the column, or caller flag). The departure
      // still saves its cleared To Post/Dept; type/reason sync after
      // the GAS deploy + re-sync, like Title before it.
      if (!departureSupported &&
          (pair[1] === 'MovementType' || pair[1] === 'DepartureReason')) return;
      var b = baseRec ? baseRec[pair[0]] : '';
      var l = localRec ? localRec[pair[0]] : '';
      if (!baseRec || String(b) !== String(l)) {
        patch[pair[1]] = pair[0] === 'date' ? normaliseDate(l) : l;
        baseValues[pair[1]] = b; localValues[pair[1]] = l;
      }
    });
    [['supersededFlag', 'Superseded'], ['cancelledFlag', 'Cancelled'], ['actingFlag', 'Acting Flag']]
      .forEach(function(pair) {
        if (baseRec && pair[0] === 'actingFlag') return; // derived, see above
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
        : (snap.overrides || {})[key] === 'active' ? 'active'
        : (meta ? str(meta.status) || 'active' : 'active'),
      roleNote: str((snap.roleNotes || {})[key]),
      variantPostIds: (meta && Array.isArray(meta.variantPostIds))
        ? meta.variantPostIds : [],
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
    Object.keys(snap.validationDismissals || {}).forEach(function(key) {
      var d = snap.validationDismissals[key] || {};
      if (!d.movementId || !d.ruleId || !d.fingerprint) return;
      var toId = d.ruleId + ':' + d.fingerprint;
      edges['validation-dismissal|' + d.movementId + '|' + toId] =
        { kind: 'validation-dismissal', fromId: d.movementId, toId: toId,
          version: parseInt(d.version, 10) || 0 };
    });
    Object.keys(snap.postRetitleLinks || {}).forEach(function(oldKey) {
      var link = snap.postRetitleLinks[oldKey] || {};
      if (!link.retitledToKey) return;
      edges['post-retitle|' + encodeURIComponent(oldKey) + '|' +
            encodeURIComponent(link.retitledToKey)] =
        { kind: 'post-retitle', fromId: oldKey, toId: link.retitledToKey,
          effectiveDate: link.effectiveDate || '',
          version: parseInt(link.version, 10) || 0 };
    });
    return edges;
  }
  // Version tokens are concurrency state, not content: a snapshot
  // rebuilt from local UI state routinely carries version 0 for
  // untouched entities (meta not loaded after reload/revision
  // shortcut). Folding that over the base erased every version, so
  // the next edit to any untouched record went out baseVersion 0
  // and conflicted already-exists (2026-12-17). Preserve old tokens
  // wherever the new snapshot has none.
  function preserveSnapshotVersions(newSnapshot, oldSnapshot) {
    var next = normaliseSnapshot(newSnapshot);
    if (!oldSnapshot) return next;
    var old = normaliseSnapshot(oldSnapshot);
    var oldRec = {};
    old.records.forEach(function(r) { if (r.id) oldRec[r.id] = r; });
    next.records.forEach(function(r) {
      if (r.id && !r.version && oldRec[r.id]) r.version = oldRec[r.id].version || 0;
    });
    [['colleaguesMeta', 'personId'], ['postsMeta', 'postId'],
     ['noticesMeta', 'noticeId']].forEach(function(pair) {
      var cat = pair[0], idField = pair[1];
      var oldById = {}, oldByKey = old[cat] || {};
      Object.keys(oldByKey).forEach(function(k) {
        var m = oldByKey[k];
        if (m && m[idField]) oldById[String(m[idField])] = m;
      });
      Object.keys(next[cat] || {}).forEach(function(k) {
        var m = next[cat][k];
        if (!m) return;
        var om = (m[idField] && oldById[String(m[idField])]) || oldByKey[k];
        // Same key, different ID: the old snapshot's ID is the server
        // row; the new one is a locally derived hash (PersonStore).
        // Adopt the server ID — transferring only its version token
        // to the derived ID made buildOps send a photo patch with
        // baseVersion>0 and no Name to an entity GAS does not know:
        // 'person-name-required' conflict, cloud blank (YIP Lai-shan
        // oypt6x vs q87tq4, 2026-12-23).
        if (cat === 'colleaguesMeta' && om && om[idField] &&
            m[idField] && String(m[idField]) !== String(om[idField])) {
          m[idField] = om[idField];
          if (!m.imageHash && om.imageHash) m.imageHash = om.imageHash;
          if (!m.imageFileId && om.imageFileId) m.imageFileId = om.imageFileId;
        }
        if (m.version) return;
        if (om && om.version &&
            (!m[idField] || !om[idField] ||
             String(m[idField]) === String(om[idField]))) {
          m.version = om.version;
        }
        if (cat === 'colleaguesMeta' && om && !m.imageVersion && om.imageVersion) {
          m.imageVersion = om.imageVersion;
        }
        if (cat === 'postsMeta' && om && Array.isArray(m.variantPostIds)) {
          var oldVar = {};
          (om.variantPostIds || []).forEach(function(v) {
            if (v && v.postId) oldVar[String(v.postId)] = v.version || 0;
          });
          m.variantPostIds.forEach(function(v) {
            if (v && !v.version && oldVar[String(v.postId)]) {
              v.version = oldVar[String(v.postId)];
            }
          });
        }
      });
    });
    return next;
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
    var departureSupported = options.departureFieldSupported === true ||
      base.records.some(function(r) { return r.departureSupported; });
    var baseMov = byId(base.records), localMov = byId(local.records);
    function movLabel(r) {
      return r.name + (r.date ? ' ' + r.date : '') +
        (r.posting_notice ? ' PN ' + r.posting_notice : '');
    }
    var pairKeys = [
      function(r) { return [r.name, r.date, r.posting_notice].join('\0'); },
      function(r) { return [r.name, r.posting_notice,
        postIdentityKeyOf(r.to_post, r.to_dept)].join('\0'); },
      function(r) { return [r.name, r.date,
        postIdentityKeyOf(r.to_post, r.to_dept)].join('\0'); }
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
      var diff = movementPatch(e.base, e.local, departureSupported);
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
      var created = movementPatch(null, l, departureSupported);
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
        var created = movementPatch(null, l, departureSupported);
        push({ entityType: 'movement', entityId: id, kind: 'upsert',
               // Local record may carry the server version even when
               // the base snapshot lost the entity: sending it lets
               // GAS apply as an update instead of already-exists.
               baseVersion: l.version || 0, patch: created.patch, label: label,
               baseValues: {}, localValues: created.localValues });
      } else {
        var diff = movementPatch(b, l, departureSupported);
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

    // Persons (nickname/notes/contact/rank/photo), grouped by
    // identity: base/local display spellings may differ (hyphen
    // variant) for one colleague — never a delete+create pair.
    var personGroups = {};
    [['base', base], ['local', local]].forEach(function(pair) {
      ['nicknames', 'notes', 'images', 'colleaguesMeta'].forEach(function(cat) {
        Object.keys(pair[1][cat] || {}).forEach(function(k) {
          var idk = personIdentityKey(k) || k;
          if (!personGroups[idk]) personGroups[idk] = {};
          personGroups[idk][pair[0] + 'Name'] = k;
        });
      });
    });
    Object.keys(personGroups).sort().forEach(function(groupKey) {
      var group = personGroups[groupKey];
      var name = group.localName || group.baseName;
      var b = group.baseName ? personView(base, group.baseName) : null;
      var l = group.localName ? personView(local, group.localName) : null;
      if (!b && !l) return;
      // Existing server row identity wins: a locally re-derived ID (bare
      // name hash) must never create a duplicate Colleagues row for a
      // colleague who already exists under a title variant.
      var entityId = (b && b.personId) || (l && l.personId) || '';
      if (!entityId) {
        if (stableStringify(b) === stableStringify(l)) return;
        // Id-less derived orphan (stale nickname/notes/photo map entry
        // for someone with no Colleagues row and no movement): never
        // block a save. A person who DOES appear in movements gets a
        // deterministic create ID (GAS identity-exists guard stops a
        // duplicate if a row exists under another ID).
        var idk = personIdentityKey(name);
        var inRecords = [base, local].some(function(snap) {
          return (snap.records || []).some(function(r) {
            return personIdentityKey(r.name) === idk;
          });
        });
        if (!inRecords) return;
        entityId = 'per-' + hashText(idk);
      }
      if (b && !l) {
        // Absence locally is NOT a delete: identity/key mismatches
        // (nickname-suffix split, variant spelling) made live
        // colleagues vanish from the local snapshot and a save
        // tombstoned 13 still-referenced persons (2026-12-17).
        // There is no UI delete for colleagues; never emit one.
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
      var photoChanged = (b ? b.imageMarker : '') !== l.imageMarker;
      if (photoChanged && /^imghash:/.test(l.imageMarker)) {
        // Local marker is the server hash itself (Drive photo adopted from
        // canonical/changes feed): nothing to upload, base just folds over.
        photoChanged = false;
      }
      // Marker-format noise is not a photo edit: base carries the server
      // imghash/Drive identity while local carries an img: body marker
      // (or vice versa) for the SAME photo — the two marker forms can
      // never string-match. Suffix colleagues hit this en masse after
      // 4a/4b: bodies cached under the plain head ('CHAN Kit-fung')
      // orphan-merged into the suffix identity ('CHAN Kit-fung, Dennis')
      // as a bare marker with no body under that key, so every save
      // reported 'photo body unavailable' x40 and saved nothing
      // (2026-12-17). Only an explicitly dirty photo (new upload/delete
      // this session, options.photoDirtyNames) is a real change; an
      // unchanged photo never emits an op, body available or not.
      var photoDirty = !!(options.photoDirtyNames &&
        (options.photoDirtyNames[name] ||
         Object.keys(options.photoDirtyNames).some(function(k) {
           if (!options.photoDirtyNames[k]) return false;
           if (samePersonName(k, name)) return true;
           // Upload keyed by plain head ('MAK Ka-fai') for the sole
           // suffix colleague ('MAK Ka-fai, Angus'): the dirty flag
           // must still count, or the non-dirty suppression below
           // silently drops the photo and save reports synced with
           // zero ops (2026-12-23). Ambiguous plain head (Athena/
           // Karen) matches only when the plain nickname names it.
           if (!extractNicknameSuffix(name) || extractNicknameSuffix(k)) {
             return false;
           }
           if (personIdentityKey(stripNicknameSuffix(name)) !==
               personIdentityKey(k)) return false;
           var suffixGroups = Object.keys(personGroups).filter(function(gk) {
             var g = personGroups[gk];
             var gn = g.localName || g.baseName || '';
             return extractNicknameSuffix(gn) &&
               personIdentityKey(stripNicknameSuffix(gn)) ===
                 personIdentityKey(k);
           });
           if (suffixGroups.length === 1) return true;
           var plainNick = str(((localSnapshot || {}).nicknames || {})[k] ||
             ((baseSnapshot || {}).nicknames || {})[k]);
           return !!plainNick &&
             extractNicknameSuffix(name).toLowerCase() ===
               plainNick.toLowerCase();
         })));
      var baseHasPhoto = !!((b && b.imageMarker) ||
        (l && (l.imageHash || l.imageFileId)) ||
        (b && (b.imageHash || b.imageFileId)));
      if (photoChanged && options.photoDirtyNames && !photoDirty) {
        // Includes the deletion-shaped case (base imghash marker,
        // local marker absent because meta/body was not loaded this
        // session): a non-dirty disappearance is never a photo
        // delete. Only removePersonImage/Excel import mark dirty.
        // Saves on 2026-12-23 deleted 27 then 8 colleagues' photos
        // this way after a single upload.
        photoChanged = false;
      }
      if (photoChanged) {
        var body = options.imageBodies ? options.imageBodies[name] : undefined;
        if (body === undefined && options.imageBodies) {
          // Caller may key bodies by a title variant, or by the plain
          // head left over from the 4a suffix-strip ('CHAN Kit-fung'
          // body for 'CHAN Kit-fung, Dennis'): remap by identity.
          var bodyKeys = Object.keys(options.imageBodies);
          for (var bk = 0; bk < bodyKeys.length; bk++) {
            if (samePersonName(bodyKeys[bk], name) ||
                (extractNicknameSuffix(name) &&
                 !extractNicknameSuffix(bodyKeys[bk]) &&
                 personIdentityKey(stripNicknameSuffix(name)) ===
                   personIdentityKey(bodyKeys[bk]))) {
              body = options.imageBodies[bodyKeys[bk]];
              break;
            }
          }
        }
        if (body !== undefined && /^img:\d+:[0-9a-z]+$/.test(str(body))) {
          body = undefined; // marker string, not a body
        }
        if (body === undefined && l.imageMarker && baseHasPhoto && !photoDirty) {
          // No body to upload and the server already holds this photo:
          // marker noise, not an edit. Never block the save.
        } else if (body === undefined && l.imageMarker) {
          // Only a genuine (dirty) upload can reach here; held local,
          // unrelated ops still partial-save in the caller.
          unsupported.push('photo body unavailable: ' + name);
          unsupportedDetails.push({ kind: 'photo', name: name });
        } else {
          diff.patch.imageData = body || '';
          diff.baseValues.imageData = b && b.imageMarker ? '(photo)' : '';
          diff.localValues.imageData = l.imageMarker ? '(photo)' : '';
        }
      }
      if (Object.keys(diff.patch).length) {
        // A base meta with version 0 is a local-only PersonStore
        // entry, not proof a Colleagues row exists: without Name in
        // the patch GAS created blank-name rows carrying only the
        // photo (2026-12-23, 10 such rows). Name a possible create
        // (only when a real patch exists, so a suppressed Title-only
        // diff on old GAS stays suppressed).
        if ((!b || !b.personId || !b.version ||
             (diff.patch.imageData &&
              !(b.imageMarker || b.imageHash || b.imageFileId))) &&
            !diff.patch.Name) {
          // Photo patch with no base photo identity: the entity ID
          // may be a derived hash GAS has never seen. Name lets GAS
          // identity-merge into the real Colleagues row instead of
          // rejecting a blank-name create.
          diff.patch.Name = name;
          diff.baseValues.Name = name;
          diff.localValues.Name = diff.patch.Name;
        }
        push({ entityType: 'person', entityId: entityId, kind: 'upsert',
               baseVersion: b ? (b.version || 0) : 0,
               baseImageVersion: b ? (b.imageVersion || 0) : 0,
               patch: diff.patch, label: name,
               baseValues: diff.baseValues, localValues: diff.localValues });
      }
    });

    // Posts (role note / status / rank). Grouped by post identity:
    // base and local may key the same post under different spelling
    // variants (or the display spelling flipped after a newer
    // mention); that is one post, never a delete + create pair, and a
    // punctuation-only title/department difference never patches the
    // Posts sheet. A genuine shared-field change (status / role note
    // / rank) is emitted to EVERY variant Posts row (ordinary post
    // upserts by Post ID, so old GAS accepts them unchanged), or a
    // stale variant row would resurrect the old value on next sync.
    var postGroups = {}; // identity -> {baseKey, localKey}
    [['base', base], ['local', local]].forEach(function(pair) {
      var snap = pair[1];
      ['roleNotes', 'overrides', 'postsMeta'].forEach(function(cat) {
        Object.keys(snap[cat] || {}).forEach(function(k) {
          var idk = postIdentityKey(k) || k;
          if (!postGroups[idk]) postGroups[idk] = {};
          postGroups[idk][pair[0] + 'Key'] = k;
        });
      });
    });
    Object.keys(postGroups).sort().forEach(function(idk) {
      var group = postGroups[idk];
      var key = group.localKey || group.baseKey;
      var b = group.baseKey ? postView(base, group.baseKey) : null;
      var l = group.localKey ? postView(local, group.localKey) : null;
      if (!b && !l) return;
      // Every variant row known on either side, winner first.
      var variantRows = [];
      var seenRow = {};
      var baseRowVersion = {};
      if (b) {
        ((b.variantPostIds && b.variantPostIds.length) ? b.variantPostIds
          : (b.postId ? [{ postId: b.postId, version: b.version }] : []))
          .forEach(function(row) {
            if (row.postId) {
              baseRowVersion[str(row.postId)] =
                parseInt(row.version, 10) || 0;
            }
          });
      }
      [l, b].forEach(function(view) {
        if (!view) return;
        var rows = (view.variantPostIds && view.variantPostIds.length)
          ? view.variantPostIds
          : (view.postId ? [{ postId: view.postId, version: view.version }] : []);
        rows.forEach(function(row) {
          if (row.postId && !seenRow[str(row.postId)]) {
            seenRow[str(row.postId)] = 1;
            variantRows.push({ postId: str(row.postId),
              // baseVersion is the base snapshot's row version.
              version: baseRowVersion[str(row.postId)] !== undefined
                ? baseRowVersion[str(row.postId)]
                : (parseInt(row.version, 10) || 0) });
          }
        });
      });
      if (!variantRows.length) {
        if (stableStringify(b) !== stableStringify(l)) {
          unsupported.push('post without ID: ' + key);
          unsupportedDetails.push({ kind: 'post', key: key });
        }
        return;
      }
      if (b && !l) {
        // Absence != delete (see person above): 27 posts were
        // tombstoned by one derived-churn save. Obsolete is a
        // status patch, never an absence delete.
        return;
      }
      var diff = metaPatch(
        [['title', 'Post Title'], ['department', 'Department'],
         ['rankGroup', 'Rank Group'], ['status', 'Status'], ['roleNote', 'Role Note']],
        b, l);
      // Punctuation/space-only title or department change: identity
      // noise, never a Posts-sheet rewrite.
      if (b && postIdentityPart(b.title) === postIdentityPart(l.title)) {
        delete diff.patch['Post Title'];
        delete diff.baseValues['Post Title'];
        delete diff.localValues['Post Title'];
      }
      if (b && postIdentityPart(b.department) ===
          postIdentityPart(l.department)) {
        delete diff.patch.Department;
        delete diff.baseValues.Department;
        delete diff.localValues.Department;
      }
      if (!b) {
        // New post row: title/department must travel with the create.
        diff.patch['Post Title'] = l.title;
        diff.localValues['Post Title'] = l.title;
        diff.patch.Department = l.department;
        diff.localValues.Department = l.department;
      }
      if (Object.keys(diff.patch).length) {
        variantRows.forEach(function(row, rowIndex) {
          // Variant rows converge on shared fields only; their own
          // title/department spelling is left as stored.
          var patch = diff.patch;
          var baseValues = diff.baseValues;
          var localValues = diff.localValues;
          if (rowIndex > 0) {
            patch = {}; baseValues = {}; localValues = {};
            ['Rank Group', 'Status', 'Role Note'].forEach(function(f) {
              if (diff.patch[f] !== undefined) {
                patch[f] = diff.patch[f];
                baseValues[f] = diff.baseValues[f];
                localValues[f] = diff.localValues[f];
              }
            });
            if (!Object.keys(patch).length) return;
          }
          push({ entityType: 'post', entityId: row.postId, kind: 'upsert',
                 baseVersion: row.version || 0, patch: patch,
                 label: key, baseValues: baseValues,
                 localValues: localValues });
        });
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
        if (stableStringify(b) !== stableStringify(l)) {
          unsupported.push('notice without ID: ' + pn);
          unsupportedDetails.push({ kind: 'notice', key: pn });
        }
        return;
      }
      if (b && !l) return; // absence != delete (see person above)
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
    // A post-retitle edge stored under one spelling and held locally
    // under a variant is the same edge: no delete+upsert churn. An
    // effective-date change upserts through the BASE (stored)
    // spellings so old GAS finds the existing Links row.
    Object.keys(localEdges).forEach(function(localKey) {
      var l = localEdges[localKey];
      if (!l || l.kind !== 'post-retitle' || baseEdges[localKey]) return;
      var baseKey = Object.keys(baseEdges).find(function(k) {
        var b = baseEdges[k];
        return b && b.kind === 'post-retitle' &&
          samePostIdentity(b.fromId, l.fromId) &&
          samePostIdentity(b.toId, l.toId);
      });
      if (!baseKey) return;
      if ((baseEdges[baseKey].effectiveDate || '') ===
          (l.effectiveDate || '')) {
        delete baseEdges[baseKey];
        delete localEdges[localKey];
      } else {
        localEdges[baseKey] = Object.assign({}, baseEdges[baseKey],
          { effectiveDate: l.effectiveDate || '' });
        delete localEdges[localKey];
      }
    });
    var edgeKeys = {};
    Object.keys(baseEdges).forEach(function(k) { edgeKeys[k] = 1; });
    Object.keys(localEdges).forEach(function(k) { edgeKeys[k] = 1; });
    var dismissalsSupported = options.dismissalsSupported === true ||
      base.validationDismissalsSupported === true;
    var postRetitleSupported = options.postRetitleSupported === true ||
      base.postRetitleSupported === true;
    Object.keys(edgeKeys).sort().forEach(function(key) {
      var b = baseEdges[key], l = localEdges[key];
      // Same edge on both sides is normally no op — except a post-retitle
      // link whose only change is its effective date.
      if (b && l && !(l.kind === 'post-retitle' &&
          (b.effectiveDate || '') !== (l.effectiveDate || ''))) return;
      var edge = l || b;
      // Old GAS does not return dismissals in canonical metadata; sending
      // them would store rows the next sync cannot read back (and a
      // restore could tombstone them). Keep them local until GAS 3.11.
      if (edge.kind === 'validation-dismissal' && !dismissalsSupported) return;
      // Same old-GAS compat for post-retitle links: keep them local
      // until the server proves support (canonical field / change feed).
      if (edge.kind === 'post-retitle' && !postRetitleSupported) return;
      var patch = {};
      if (l) {
        patch = { Kind: edge.kind, FromId: edge.fromId, ToId: edge.toId };
        if (edge.kind === 'post-retitle') {
          patch.EffectiveDate = edge.effectiveDate || '';
        }
      }
      var baseValues = b ? { ToId: b.toId } : {};
      var localValues = l ? { ToId: l.toId } : {};
      if (edge.kind === 'post-retitle') {
        if (b) baseValues.EffectiveDate = b.effectiveDate || '';
        if (l) localValues.EffectiveDate = l.effectiveDate || '';
      }
      push({ entityType: 'link', entityId: key, kind: l ? 'upsert' : 'delete',
             baseVersion: b ? (parseInt(b.version, 10) || 0) : 0,
             patch: patch,
             label: key, baseValues: baseValues,
             localValues: localValues });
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
          var meta = snap.postsMeta[key] || {};
          var ids = [str(meta.postId)].concat(
            (Array.isArray(meta.variantPostIds) ? meta.variantPostIds : [])
              .map(function(v) { return str(v && v.postId); }));
          if (ids.indexOf(str(op.entityId)) >= 0) keys[key] = 1;
        });
      });
      // Same identity under another spelling in target must not
      // survive as a duplicate post entry.
      Object.keys(keys).forEach(function(key) {
        Object.keys(target.postsMeta || {}).forEach(function(tk) {
          if (postIdentityKey(tk) === postIdentityKey(key)) keys[tk] = 1;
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
      if (kind === 'post-retitle') {
        // entityId parts are encodeURIComponent'd (keys contain '||').
        var oldKey = fromId, newKey = toId;
        try { oldKey = decodeURIComponent(fromId || ''); } catch (e) {}
        try { newKey = decodeURIComponent(toId || ''); } catch (e) {}
        var sourceKey = Object.keys(source.postRetitleLinks).filter(
          function(k) {
            return postIdentityKey(k) === postIdentityKey(oldKey);
          })[0];
        Object.keys(target.postRetitleLinks).forEach(function(k) {
          if (postIdentityKey(k) === postIdentityKey(oldKey)) {
            delete target.postRetitleLinks[k];
          }
        });
        if (sourceKey) {
          target.postRetitleLinks[sourceKey] =
            source.postRetitleLinks[sourceKey];
        }
        if (source.postRetitleSupported) target.postRetitleSupported = true;
        return normaliseSnapshot(target);
      }
      if (kind === 'validation-dismissal') {
        var dKey = fromId + '|' + String(toId).replace(':', '|');
        if (source.validationDismissals[dKey]) {
          target.validationDismissals[dKey] = source.validationDismissals[dKey];
        } else {
          delete target.validationDismissals[dKey];
        }
        return normaliseSnapshot(target);
      }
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
        // A patch turning the movement into a departure (or a legacy
        // fake-post value arriving via the feed) clears the destination.
        var depAfter = departureInfo(rec);
        rec.movementType = depAfter.movementType;
        rec.departureReason = depAfter.departureReason;
        if (depAfter.movementType === 'Departure') {
          rec.to_post = ''; rec.to_dept = ''; rec.toPostId = ''; rec.toDeptId = '';
        }
        if (patch.MovementType !== undefined) rec.departureSupported = true;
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
        var variantRow = null;
        Object.keys(snap.postsMeta).forEach(function(k) {
          var meta = snap.postsMeta[k] || {};
          if (str(meta.postId) === str(op.entityId)) key = k;
          (Array.isArray(meta.variantPostIds) ? meta.variantPostIds : [])
            .forEach(function(v) {
              if (v && str(v.postId) === str(op.entityId)) {
                key = k; variantRow = v;
              }
            });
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
        if (variantRow && str(pmeta.postId) !== str(op.entityId)) {
          // Variant-row op: stamp that row's version only, never the
          // winner row's (it is the delta base for the winner).
          variantRow.version =
            parseInt(op.newVersion, 10) || variantRow.version || 0;
        } else {
          pmeta.version = parseInt(op.newVersion, 10) || pmeta.version || 0;
        }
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
        var edgeParts = String(edgeKey).split('|');
        if (edgeParts[0] === 'post-retitle' || patch.Kind === 'post-retitle') {
          // Patch FromId/ToId/EffectiveDate win; entityId (encoded keys)
          // is the fallback, e.g. a bare delete tombstone.
          var dec = function(v) {
            try { return decodeURIComponent(v || ''); } catch (e) { return v || ''; }
          };
          var prOld = str(patch.FromId || dec(edgeParts[1]));
          var prNew = str(patch.ToId || dec(edgeParts[2]));
          snap.postRetitleSupported = true;
          // Stored under any spelling variant: match by identity.
          var dropLinkIdentity = function(oldKey) {
            var idk = postIdentityKey(oldKey);
            Object.keys(snap.postRetitleLinks).forEach(function(k) {
              if (postIdentityKey(k) === idk) {
                delete snap.postRetitleLinks[k];
              }
            });
          };
          if (op.kind === 'delete') {
            if (prOld) dropLinkIdentity(prOld);
            var entOld = dec(edgeParts[1]);
            if (entOld && entOld !== prOld) dropLinkIdentity(entOld);
          } else if (prOld && prNew) {
            var prev = {};
            Object.keys(snap.postRetitleLinks).forEach(function(k) {
              if (postIdentityKey(k) === postIdentityKey(prOld)) {
                prev = snap.postRetitleLinks[k];
              }
            });
            dropLinkIdentity(prOld);
            snap.postRetitleLinks[prOld] = {
              retitledToKey: prNew,
              effectiveDate: patch.EffectiveDate !== undefined
                ? str(patch.EffectiveDate) : (prev.effectiveDate || ''),
              version: parseInt(op.newVersion, 10) || prev.version || 0
            };
          }
          return;
        }
        var src = normaliseSnapshot({});
        if (op.kind !== 'delete') {
          var parts = String(edgeKey).split('|');
          if (parts[0] === 'notice') src.supersessionLinks[parts[1]] = { supersededByNoticeId: parts[2] };
          else if (parts[0] === 'validation-dismissal') {
            var dParts = String(parts[2] || '').split(':');
            src.validationDismissals[parts[1] + '|' + (dParts[0] || '') + '|' + dParts.slice(1).join(':')] = {
              movementId: parts[1], ruleId: dParts[0] || '',
              fingerprint: dParts.slice(1).join(':'),
              version: parseInt(op.newVersion, 10) || 0
            };
            src.validationDismissalsSupported = true;
          }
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

  // ---- workbook-busy retry -------------------------------------------------
  // GAS serialises writes with a script lock; a save that cannot get it
  // within waitLock(30000) returns LOCK_TIMEOUT ('Workbook is busy').
  // The holder is usually the 5-minute readable-sheet trigger, another
  // device/tab saving, or a photo batch — all transient. Retrying the
  // SAME payload (same batchId/operationId) is safe: GAS dedupes a
  // batch that already landed, so a retry can never double-apply or
  // double-bump the revision.
  var BUSY_RETRY_DELAYS_MS = [2000, 5000, 10000];

  function isWorkbookBusyResult(result) {
    if (!result || result.success !== false) return false;
    var text = str(result.code) + ' ' + str(result.message || result.error);
    return /LOCK_TIMEOUT|Workbook is busy/i.test(text);
  }

  function busyExhaustedMessage(actionLabel) {
    return '工作表忙碌（可能有其他裝置正在儲存，或背景觸發器正在更新工作表），' +
      '已自動重試 ' + BUSY_RETRY_DELAYS_MS.length + ' 次仍未能' +
      (actionLabel || '完成') + '。資料未被寫入，改動仍保留在本機，' +
      '請稍等一會再按一次；如持續失敗，請檢查 Apps Script 執行記錄有否長時間執行。';
  }

  // attempt(i) must return a Promise of the parsed GAS result. Busy
  // results are retried after each delay in options.delays (default
  // BUSY_RETRY_DELAYS_MS); options.onRetry(retryNumber, delayMs) fires
  // before each wait so the UI can show 等候中. Non-busy results and
  // thrown errors pass straight through. Resolves with the final result
  // (still busy when retries are exhausted — caller decides wording).
  function retryOnBusy(attempt, options) {
    options = options || {};
    var delays = options.delays || BUSY_RETRY_DELAYS_MS;
    var sleep = options.sleep || function(ms) {
      return new Promise(function(resolve) { setTimeout(resolve, ms); });
    };
    function run(i) {
      return Promise.resolve().then(function() { return attempt(i); })
        .then(function(result) {
          if (isWorkbookBusyResult(result) && i < delays.length) {
            if (options.onRetry) options.onRetry(i + 1, delays[i]);
            return sleep(delays[i]).then(function() { return run(i + 1); });
          }
          return result;
        });
    }
    return run(0);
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


  // Baseline content-hash state for sync shortcuts. 'match' is the ONLY
  // state that may trust the revision early-return / changes feed /
  // same-revision local retention. A pre-hash baseline (stored empty,
  // e.g. created before the date-fix release) is 'unknown' and must force
  // one full canonical sync — otherwise stale local data (shifted dates,
  // old titles) survives forever behind a matching revision number.
  // Stored old-format hash vs new GAS content hash = 'drift' (full sync).
  // Remote hash missing (very old GAS) = 'unavailable' (full sync).
  function syncHashState(storedHash, remoteHash) {
    var stored = String(storedHash || '');
    var remote = String(remoteHash || '');
    if (!stored) return 'unknown';
    if (!remote) return 'unavailable';
    return stored === remote ? 'match' : 'drift';
  }

  // ---- 現任 avatar grid: rank parsing + dept/rank filters (pure) ----
  // Rank = leading letters of the post title, exact-prefix matched
  // longest-first so SSO/CSO/PSO never collapse into SO, and a bare
  // C only counts when it stands alone (C, C(GLD), C1) — CSD is 其他.
  var CURRENT_RANKS = ['C', 'PSO', 'CSO', 'SSO', 'SO', 'ASO'];
  var CURRENT_RANK_OTHER = '其他';
  function postRankOf(postTitle) {
    var t = String(postTitle || '').trim().toUpperCase();
    var m = t.match(/^(PSO|CSO|SSO|ASO|SO|C)(?=$|[\s(\d\-\/])/);
    return m ? m[1] : CURRENT_RANK_OTHER;
  }
  // Department identity for grouping/filtering: the same
  // punctuation/space-insensitive identity as post identity, so
  // 'Govt Lab'/'GovtLab' and 'GLD-HD'/'GLD - HD' are ONE department
  // section / filter option, while & / + stay significant
  // (C&SD is not CSD). Display spelling = most frequent spelling
  // among the rows, ties by most recent row date, then spelling
  // order. Returns [{identity, dept, count}] sorted A→Z, blank last.
  function deptDisplaySpellings(rows) {
    var byIdentity = {};
    (rows || []).forEach(function(r) {
      var dept = String((r && r.to_dept) || '').trim();
      var identity = postIdentityPart(dept);
      var entry = byIdentity[identity] ||
        (byIdentity[identity] = { identity: identity, count: 0, spellings: {} });
      entry.count++;
      var sp = entry.spellings[dept] ||
        (entry.spellings[dept] = { count: 0, latest: '' });
      sp.count++;
      var date = normaliseDate(r && (r.dateISO || r.date));
      if (date > sp.latest) sp.latest = date;
    });
    return Object.keys(byIdentity).map(function(identity) {
      var entry = byIdentity[identity];
      var dept = Object.keys(entry.spellings).sort(function(a, b) {
        var sa = entry.spellings[a], sb = entry.spellings[b];
        if (sa.count !== sb.count) return sb.count - sa.count;
        if (sa.latest !== sb.latest) return sa.latest < sb.latest ? 1 : -1;
        return a.localeCompare(b, 'en');
      })[0] || '';
      return { identity: identity, dept: dept, count: entry.count };
    }).sort(function(a, b) {
      if (!a.identity) return 1;
      if (!b.identity) return -1;
      return a.dept.localeCompare(b.dept, 'en');
    });
  }
  // rows: current-register rows ({to_post, to_dept, ...}).
  // filters: {depts: [..], ranks: [..]} — empty array = no restriction;
  // dept AND rank combine (AND), matching the search box behaviour.
  // Dept values match by identity, so a persisted filter spelling
  // ('GovtLab') still matches rows displayed as 'Govt Lab'; a single
  // '' dept value matches blank-department rows only.
  function filterCurrentRows(rows, filters) {
    var depts = (filters && filters.depts) || [];
    var ranks = (filters && filters.ranks) || [];
    if (!depts.length && !ranks.length) return (rows || []).slice();
    var deptIds = depts.map(function(d) { return postIdentityPart(d); });
    return (rows || []).filter(function(r) {
      if (deptIds.length &&
          deptIds.indexOf(postIdentityPart(r.to_dept)) < 0) return false;
      if (ranks.length && ranks.indexOf(postRankOf(r.to_post)) < 0) return false;
      return true;
    });
  }
  // Group rows by department identity for the avatar grid:
  // departments A→Z by display spelling (blank last), tiles
  // seniority-first (C → ASO → 其他), then post, then holder name;
  // vacant/obsolete sink within their rank.
  function groupCurrentRowsByDept(rows) {
    var rankOrder = {};
    CURRENT_RANKS.forEach(function(r, i) { rankOrder[r] = i; });
    rankOrder[CURRENT_RANK_OTHER] = CURRENT_RANKS.length;
    var byIdentity = {};
    (rows || []).forEach(function(r) {
      var identity = postIdentityPart(r.to_dept);
      if (!byIdentity[identity]) byIdentity[identity] = [];
      byIdentity[identity].push(r);
    });
    return deptDisplaySpellings(rows).map(function(info) {
      var dept = info.dept;
      var tiles = byIdentity[info.identity].slice().sort(function(a, b) {
        var ra = rankOrder[postRankOf(a.to_post)];
        var rb = rankOrder[postRankOf(b.to_post)];
        if (ra !== rb) return ra - rb;
        var pa = String(a.to_post || ''), pb = String(b.to_post || '');
        if (pa !== pb) return pa.localeCompare(pb, 'en');
        var va = (a.isVacant || a.isDeleted) ? 1 : 0;
        var vb = (b.isVacant || b.isDeleted) ? 1 : 0;
        if (va !== vb) return va - vb;
        return String(a.name || '').localeCompare(String(b.name || ''), 'en');
      });
      return { dept: dept, rows: tiles };
    });
  }

  // ---- Drive photo fetch queue (pure) -------------------------------------
  // Bounds concurrent mode=image fetches: the avatar grid holds ~460
  // tiles and every Drive-photo holder used to fire a GAS fetch on
  // render. run(fn, priority) executes fn when a slot frees; lower
  // priority runs first (0 = explicitly opened detail photo,
  // 1 = viewport-visible thumb), FIFO within a priority so visible
  // tiles load in scroll order. Rejections propagate to the caller
  // and still release the slot.
  function createPhotoFetchQueue(limit) {
    var max = Math.max(1, parseInt(limit, 10) || 1);
    var active = 0;
    var waiting = [];
    var seq = 0;
    function pump() {
      while (active < max && waiting.length) {
        waiting.sort(function(a, b) {
          return (a.priority - b.priority) || (a.seq - b.seq);
        });
        var job = waiting.shift();
        active++;
        var result;
        try { result = job.fn(); } catch (err) { result = Promise.reject(err); }
        Promise.resolve(result).then(
          function(value) { active--; job.resolve(value); pump(); },
          function(err) { active--; job.reject(err); pump(); });
      }
    }
    return {
      run: function(fn, priority) {
        return new Promise(function(resolve, reject) {
          waiting.push({ fn: fn, priority: priority || 0, seq: seq++,
                         resolve: resolve, reject: reject });
          pump();
        });
      },
      activeCount: function() { return active; },
      queuedCount: function() { return waiting.length; }
    };
  }

  // Error/toast summary for unsupported diffs: count + first few,
  // never a 37-name wall (2026-12-17).
  function summariseUnsupported(list) {
    var items = (list || []).map(str).filter(Boolean);
    if (items.length <= 3) return items.join('；');
    return items.slice(0, 3).join('；') + '；等共 ' + items.length + ' 項';
  }

  // Partial save: unsupported person/post/notice/photo entries stay
  // at base values in the new base, so they are not marked saved and
  // a later sync cannot silently overwrite the held local edit.
  function restoreUnsupportedIntoBase(newBase, baseSnapshot, details) {
    var base = normaliseSnapshot(baseSnapshot);
    var out = normaliseSnapshot(newBase);
    (details || []).forEach(function(d) {
      if (!d) return;
      var cats = null, key = '';
      if (d.kind === 'person') {
        cats = ['nicknames', 'notes', 'images', 'colleaguesMeta'];
        key = d.name;
      } else if (d.kind === 'photo') {
        cats = ['images']; key = d.name;
      } else if (d.kind === 'post') {
        cats = ['roleNotes', 'overrides', 'postsMeta']; key = d.key;
      } else if (d.kind === 'notice') {
        cats = ['noticesMeta']; key = d.key;
      }
      if (!cats || !key) return;
      cats.forEach(function(cat) {
        if (base[cat] && base[cat][key] !== undefined) {
          out[cat][key] = base[cat][key];
        } else {
          delete out[cat][key];
        }
      });
    });
    return out;
  }

  var api = {
    summariseUnsupported: summariseUnsupported,
    restoreUnsupportedIntoBase: restoreUnsupportedIntoBase,
    stripTitlePrefix: stripTitlePrefix,
    barePersonName: barePersonName,
    extractNicknameSuffix: extractNicknameSuffix,
    preserveSnapshotVersions: preserveSnapshotVersions,
    stripNicknameSuffix: stripNicknameSuffix,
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
    DEPARTURE_REASONS: DEPARTURE_REASONS,
    departureReasonFromValue: departureReasonFromValue,
    normaliseDepartureReason: normaliseDepartureReason,
    departureInfo: departureInfo,
    formatHistoryCopyLine: formatHistoryCopyLine,
    formatHistoryCopyText: formatHistoryCopyText,
    isDepartureRecord: isDepartureRecord,
    parseRemarkDepartureMentions: parseRemarkDepartureMentions,
    isDuplicateDepartureRecord: isDuplicateDepartureRecord,
    synthesizeRemarkDepartures: synthesizeRemarkDepartures,
    postIdentityPart: postIdentityPart,
    postIdentityKeyOf: postIdentityKeyOf,
    postIdentityKey: postIdentityKey,
    samePostIdentity: samePostIdentity,
    normalisePostKey: normalisePostKey,
    normalisePostRetitleLinks: normalisePostRetitleLinks,
    canonicalPostKey: canonicalPostKey,
    canonicalPostIdentity: canonicalPostIdentity,
    samePostKey: samePostKey,
    postRetitleChain: postRetitleChain,
    postRetitleAliases: postRetitleAliases,
    validatePostRetitleLink: validatePostRetitleLink,
    postDisplaySpellings: postDisplaySpellings,
    canonicalPostMaps: canonicalPostMaps,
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
    BUSY_RETRY_DELAYS_MS: BUSY_RETRY_DELAYS_MS,
    isWorkbookBusyResult: isWorkbookBusyResult,
    busyExhaustedMessage: busyExhaustedMessage,
    retryOnBusy: retryOnBusy,
    syncHashState: syncHashState,
    CURRENT_RANKS: CURRENT_RANKS,
    CURRENT_RANK_OTHER: CURRENT_RANK_OTHER,
    postRankOf: postRankOf,
    deptDisplaySpellings: deptDisplaySpellings,
    filterCurrentRows: filterCurrentRows,
    groupCurrentRowsByDept: groupCurrentRowsByDept,
    createPhotoFetchQueue: createPhotoFetchQueue,
    METADATA_CATEGORIES: METADATA_CATEGORIES
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.PostgldSync = api;
  }
})(typeof window !== 'undefined' ? window : this);
