// Step 1b frontend tests: sync-utils pure logic + source-level safety
// assertions for app.js (full DOM loading of app.js is not attempted).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const sync = require('./sync-utils.js');

function rec(overrides) {
  return Object.assign({
    _movementId: 'm1', name: 'Mr CHAN Tai-man', from_post: 'ASO(A)', from_dept: 'Dept A',
    to_post: 'SO(B)', to_dept: 'Dept B', date: '01.02.2027', remark: 'Transfer',
    posting_notice: '4/2027'
  }, overrides || {});
}

test('fingerprint covers previously-omitted fields', () => {
  const base = { records: [rec()] };
  const fp = sync.fingerprintSnapshot(base);
  const variants = [
    { records: [rec({ _movementId: 'm2' })] },
    { records: [rec({ actingFlag: true })] },
    { records: [rec({ remarkType: 'acting' })] },
    { records: [rec({ reviewStatus: 'flagged' })] },
    { records: [rec({ sourceType: 'pdf-ai' })] },
    { records: [rec({ personId: 'p1', toPostId: 't1', noticeId: 'n1' })] },
    { records: [rec()], colleaguesMeta: { 'Mr CHAN Tai-man': { contactUrl: 'https://x', inferredRank: 'Mr', imageFilename: 'a.jpg' } } },
    { records: [rec()], postsMeta: { 'SO(B)||Dept B': { rankGroup: 'SO', status: 'deleted' } } },
    { records: [rec()], noticesMeta: { '4/2027': { status: 'superseded', supersededBy: 'n9' } } },
    { records: [rec()], adminOverrides: { 0: true } },
    { records: [rec()], actingTagOverrides: { m1: true } }
  ];
  for (const v of variants) {
    assert.notStrictEqual(sync.fingerprintSnapshot(v), fp, JSON.stringify(v));
  }
});

test('fingerprint excludes photo bodies (marker only) and is order-stable', () => {
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(200000);
  const snap = { records: [rec()], images: { 'Mr CHAN Tai-man': big } };
  const normalised = sync.normaliseSnapshot(snap);
  assert.match(normalised.images['CHAN Tai-man'], /^img:\d+:[0-9a-z]+$/);
  assert.ok(!JSON.stringify(normalised).includes('AAAA'));
  assert.strictEqual(
    sync.fingerprintSnapshot(snap),
    sync.fingerprintSnapshot({ images: { 'Mr CHAN Tai-man': big }, records: [rec()] })
  );
  // Step 3 content-only fingerprint: photo presence matters, body identity
  // does not (a local body and the server imghash marker for the same Drive
  // photo cannot string-match; replaced photos surface as per-op conflicts).
  assert.strictEqual(
    sync.fingerprintSnapshot(snap),
    sync.fingerprintSnapshot({ records: [rec()], images: { 'Mr CHAN Tai-man': big + 'B' } })
  );
  assert.strictEqual(
    sync.fingerprintSnapshot(snap),
    sync.fingerprintSnapshot({ records: [rec()], images: { 'Mr CHAN Tai-man': 'imghash:SERVERHASH' } })
  );
  assert.notStrictEqual(
    sync.fingerprintSnapshot(snap),
    sync.fingerprintSnapshot({ records: [rec()] })
  );
  // Empty metadata values do not change the fingerprint.
  assert.strictEqual(
    sync.fingerprintSnapshot({ records: [rec()], nicknames: { X: '' } }),
    sync.fingerprintSnapshot({ records: [rec()] })
  );
});

test('local ISO date / array issues match remote DMY date / JSON issues', () => {
  const local = { records: [rec({ dateISO: '2027-02-01', date: '01.02.2027', validationIssues: [] })] };
  const remote = { records: [rec({ date: '01.02.2027', validationIssues: '[]' })] };
  assert.strictEqual(sync.fingerprintSnapshot(local), sync.fingerprintSnapshot(remote));
});

test('diff counts only-local / only-cloud / changed / metadata', () => {
  const local = {
    records: [rec(), rec({ _movementId: 'm2', remark: 'local edit' }), rec({ _movementId: 'm3', name: 'Miss LEE' })],
    nicknames: { 'Mr CHAN Tai-man': '阿Man' },
    images: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,AAAA' }
  };
  const cloud = {
    records: [rec(), rec({ _movementId: 'm2', remark: 'cloud edit' }), rec({ _movementId: 'm4', name: 'Mr WONG' })],
    nicknames: { 'Mr CHAN Tai-man': 'Man哥' },
    roleNotes: { 'SO(B)||Dept B': 'note' }
  };
  const base = { records: [rec(), rec({ _movementId: 'm2' })] };
  const diff = sync.diffSnapshots(local, cloud, base);
  assert.strictEqual(diff.localCount, 3);
  assert.strictEqual(diff.cloudCount, 3);
  assert.strictEqual(diff.onlyLocal, 1);
  assert.strictEqual(diff.onlyCloud, 1);
  assert.strictEqual(diff.changed, 1);
  assert.strictEqual(diff.metadata.nicknames, 1);
  assert.strictEqual(diff.metadata.images, 1);
  assert.strictEqual(diff.metadata.roleNotes, 1);
  assert.strictEqual(diff.metadataTotal, 3);
  assert.ok(diff.localChangedSinceBase > 0);
  assert.ok(diff.cloudChangedSinceBase > 0);
});

test('diff with duplicate cores pairs exact matches first', () => {
  const a = rec({ _movementId: '', remark: 'same' });
  const b = rec({ _movementId: '', remark: 'different' });
  const diff = sync.diffSnapshots({ records: [a, b] }, { records: [a] });
  assert.strictEqual(diff.onlyLocal, 1);
  assert.strictEqual(diff.changed, 0);
  assert.strictEqual(diff.onlyCloud, 0);
});

test('app.js save path is tab-bound, delta-only, never auto-overwrites (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(!app.includes('_prepareLocalConflictOverwrite'), 'auto-overwrite helper removed');
  assert.ok(!app.includes("action: 'syncWorkbook'"), 'Step 3: frontend never sends v2 save');
  assert.ok(!app.includes('forceSnapshot'), 'Step 3: no snapshot-save route in Save');
  const doSave = app.slice(app.indexOf('async function doSaveToSheets'),
    app.indexOf('// Refresh _lastRemoteMeta'));
  assert.ok(doSave.includes('_tryDeltaSave'), 'normal save is delta only');
  assert.ok(!doSave.includes('_buildCanonicalSyncSheets'), 'Save never builds a snapshot payload');
  const delta = app.slice(app.indexOf('async function _tryDeltaSave'),
    app.indexOf('// Normal save (Step 3)'));
  assert.ok(delta.includes("action: 'applyOps'"), 'delta action');
  assert.ok(delta.includes('baseRevision: _tabBaseRevision'), 'payload uses tab-bound revision');
  assert.ok(!delta.includes("localStorage.getItem('sys_sync_revision')"), 'save never re-reads shared revision');
  assert.ok(delta.includes('saveFailureMessage'), 'old-GAS/v2-retired errors are clear, not fallback');
  assert.ok(!delta.includes('return false'), 'delta save never signals a snapshot fallback');
  const restore = app.slice(app.indexOf('async function _restoreLocalSnapshotToCloud'),
    app.indexOf('function setGdriveStatus'));
  assert.ok(restore.includes("action: 'restoreSnapshot'"), 'restore action');
  assert.ok(restore.includes("confirm: 'RESTORE'"), 'restore confirm phrase sent');
  assert.ok(restore.includes('baseRevision: _tabBaseRevision'), 'restore uses tab-bound revision');
  assert.ok(restore.includes('operationId: operationId'), 'restore operationId sent');
  assert.ok(restore.includes("result.code === 'MASS_DELETE_BLOCKED'"), 'restore mass-delete handled');
  assert.ok(restore.includes('allowMassDelete: true'), 'mass-delete retry only after confirm');
  assert.ok(!/REVISION_CONFLICT[\s\S]{0,1200}_restoreLocalSnapshotToCloud\(\{ allowMassDelete/.test(restore),
    'no conflict auto-retry as overwrite');
  const resolve = app.slice(app.indexOf('function resolveSyncConflict'), app.indexOf('function _buildCanonicalSyncSheets'));
  assert.ok(resolve.includes('window.confirm'), 'explicit destructive confirm');
  assert.ok(resolve.includes('restoreConfirmationOk'), 'conflict restore requires type-RESTORE');
  assert.ok(app.includes("new BroadcastChannel('postgld-sync')"), 'cross-tab channel');
  assert.ok(app.includes("_pendingOperationId('restore:' + _syncFingerprint())"),
    'restore operationId persisted per attempt');
});

test('canonical seed dedup semantics preserved with Map index', () => {
  const ctx = {
    console, Date, Math, JSON, String, Number, Array, Object, Set, Map,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {}
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remark-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8'), ctx);
  const sample = [];
  for (let i = 0; i < 500; i++) {
    sample.push({
      name: 'Person ' + (i % 100), from_post: 'ASO(' + (i % 20) + ')', from_dept: 'Dept ' + (i % 5),
      to_post: 'SO(' + (i % 20) + ')', to_dept: 'Dept ' + (i % 5),
      date: '01.02.2027', remark: 'Transfer', posting_notice: (i % 20 + 1) + '/2027'
    });
  }
  // Exact duplicate core of the first record with a different remark:
  sample.push(Object.assign({}, sample[0], { remark: 'Updated remark' }));
  const started = Date.now();
  vm.runInContext('seedCanonicalFromFlat(' + JSON.stringify(sample) + ')', ctx);
  const elapsed = Date.now() - started;
  const count = vm.runInContext('MovementStore.length', ctx);
  assert.ok(count < sample.length, 'duplicate core deduped: ' + count + ' < ' + sample.length);
  const ids = vm.runInContext('MovementStore.map(function(m){return m.movementId;})', ctx);
  assert.strictEqual(new Set(ids).size, ids.length, 'movement IDs unique');
  assert.ok(elapsed < 1500, 'seed fast enough: ' + elapsed + 'ms');
});

// ---- Step 2b diff -> ops ----------------------------------------------------
test('buildOps: single remark edit is one small field-level op', () => {
  const base = { records: [rec({ version: 3 })] };
  const local = { records: [rec({ version: 3, remark: 'Edited' })] };
  const built = sync.buildOps(base, local, { idGen: () => 'op-1' });
  assert.deepStrictEqual(built.unsupported, []);
  assert.strictEqual(built.ops.length, 1);
  assert.strictEqual(built.ops[0].entityType, 'movement');
  assert.strictEqual(built.ops[0].baseVersion, 3);
  assert.deepStrictEqual(built.ops[0].patch, { 'Raw Remark': 'Edited' });
  const payloadBytes = Buffer.byteLength(JSON.stringify({ ops: built.ops }), 'utf8');
  assert.ok(payloadBytes < 2000, 'single-op payload <2KB: ' + payloadBytes);
});

test('buildOps: create/delete/person photo/post/notice/link ops', () => {
  const base = {
    records: [rec({ version: 1 }), rec({ _movementId: 'm2', name: 'Miss LEE', version: 2 })],
    nicknames: { 'Mr CHAN Tai-man': 'Man' },
    images: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,AAAA' },
    colleaguesMeta: { 'Mr CHAN Tai-man': { personId: 'p1', version: 4, imageVersion: 1 } },
    roleNotes: { 'SO(B)||Dept B': 'old note' },
    postsMeta: { 'SO(B)||Dept B': { postId: 'post1', version: 2, status: 'active' } },
    noticesMeta: { '4/2027': { noticeId: 'n1', version: 1, status: 'valid' } },
    supersessionLinks: { n0: { supersededByNoticeId: 'n1' } }
  };
  const local = {
    records: [rec({ version: 1 }), rec({ _movementId: 'm3', name: 'Mr WONG' })],
    nicknames: { 'Mr CHAN Tai-man': 'Ah Man' },
    images: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,BBBB' },
    colleaguesMeta: { 'Mr CHAN Tai-man': { personId: 'p1', version: 4, imageVersion: 1 } },
    roleNotes: { 'SO(B)||Dept B': 'new note' },
    postsMeta: { 'SO(B)||Dept B': { postId: 'post1', version: 2, status: 'active' } },
    noticesMeta: { '4/2027': { noticeId: 'n1', version: 1, status: 'superseded', supersededBy: 'n2' } },
    supersessionLinks: {}
  };
  let n = 0;
  const built = sync.buildOps(base, local, {
    idGen: () => 'op-' + (++n),
    imageBodies: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,BBBB' }
  });
  assert.deepStrictEqual(built.unsupported, []);
  const byType = {};
  built.ops.forEach((op) => { (byType[op.entityType] = byType[op.entityType] || []).push(op); });
  assert.strictEqual(byType.movement.length, 2, 'one create + one delete');
  assert.strictEqual(byType.movement.find((o) => o.entityId === 'm3').baseVersion, 0);
  assert.strictEqual(byType.movement.find((o) => o.entityId === 'm2').kind, 'delete');
  assert.strictEqual(byType.person[0].patch.Nickname, 'Ah Man');
  assert.strictEqual(byType.person[0].patch.imageData, 'data:image/jpeg;base64,BBBB');
  assert.strictEqual(byType.person[0].baseVersion, 4);
  assert.deepStrictEqual(byType.post[0].patch, { 'Role Note': 'new note' });
  assert.strictEqual(byType.notice[0].patch.Status, 'superseded');
  assert.strictEqual(byType.link[0].kind, 'delete');
  // No diff -> no ops.
  assert.deepStrictEqual(sync.buildOps(base, base).ops, []);
});

test('applyChangeOps + snapshotWithEntityFrom round-trip', () => {
  const base = { records: [rec({ version: 1 })] };
  const feed = sync.applyChangeOps(base, [
    { entityType: 'movement', entityId: 'm1', kind: 'upsert', newVersion: 2, patch: { 'Raw Remark': 'Cloud' } }
  ]);
  assert.strictEqual(feed.needsFullSync, false);
  assert.strictEqual(feed.snapshot.records[0].remark, 'Cloud');
  assert.strictEqual(feed.snapshot.records[0].version, 2);
  const photoFeed = sync.applyChangeOps(base, [
    { entityType: 'person', entityId: 'p1', kind: 'upsert', newVersion: 2, patch: { imageChanged: true } }
  ]);
  assert.strictEqual(photoFeed.needsFullSync, true, 'photo change needs full sync pre-2c');
  const merged = sync.snapshotWithEntityFrom(
    { records: [rec({ remark: 'local' })] }, feed.snapshot,
    { entityType: 'movement', entityId: 'm1' });
  assert.strictEqual(merged.records[0].remark, 'Cloud');
});

// ---- validation misalignment regression --------------------------------------
function loadValidationEngine() {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, RegExp, Map, Set };
  vm.createContext(ctx);
  // data-model provides effectiveDateToKey used by valParseDateKey.
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remark-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'validation-engine.js'), 'utf8'), ctx);
  return ctx;
}

test('validation lookup never returns another record\u2019s issues after replace/reorder', () => {
  const ctx = loadValidationEngine();
  const retirement = { _movementId: 'mv-ret', name: 'Mr CHAN Tai-man', from_post: 'SO', from_dept: 'HKO',
    to_post: 'Retirement', to_dept: '', date: '30.03.2022', remark: 'Retirement', posting_notice: '2/2022' };
  const noPn = { _movementId: 'mv-nopn', name: 'Miss LEE', from_post: 'ASO', from_dept: 'HAD',
    to_post: 'SO', to_dept: 'LR', date: '05.06.2019', remark: '', posting_notice: '' };
  const before = [noPn, retirement];
  const result = ctx.validateAllRecords(before);
  assert.ok(result.results[0].issues.some((i) => i.message === 'Missing PN No.'));
  const lookup = ctx.buildValidationLookup(before, result.results);
  // Sync-apply replaces records: new objects, reversed order, same length.
  const after = [Object.assign({}, retirement), Object.assign({}, noPn)];
  const vRet = ctx.lookupValidation(lookup, after[0]);
  assert.ok(!vRet.issues.some((i) => i.message === 'Missing PN No.'),
    'PN-present record must not show Missing PN after reorder');
  const vNoPn = ctx.lookupValidation(lookup, after[1]);
  assert.ok(vNoPn.issues.some((i) => i.message === 'Missing PN No.'));
  // Unknown record gets empty result, never a neighbour\u2019s.
  const stranger = { _movementId: 'mv-x', name: 'Mr WONG', date: '01.01.2020', posting_notice: '1/2020', to_post: 'SO', to_dept: 'HKO' };
  assert.strictEqual(ctx.lookupValidation(lookup, stranger).issues.length, 0);
});

test('C07 overlapping-tenure message names the record\u2019s own post and people', () => {
  const ctx = loadValidationEngine();
  const prior = { _movementId: 'a', name: 'Miss PAU Man-oi', from_post: 'ASO', from_dept: 'WSD',
    to_post: 'ASO', to_dept: 'HAD', date: '01.01.2018', remark: '', posting_notice: '1/2018' };
  const current = { _movementId: 'b', name: 'Ms NAM Sze-wai', from_post: 'SO', from_dept: 'LR',
    to_post: 'ASO', to_dept: 'HAD', date: '05.06.2019', remark: '', posting_notice: '9/2019' };
  const other = { _movementId: 'c', name: 'Mr CHAN', from_post: 'SO', from_dept: 'LR',
    to_post: 'SO', to_dept: 'HKO', date: '05.06.2019', remark: '', posting_notice: '9/2019' };
  const result = ctx.validateAllRecords([prior, current, other]);
  const c07 = result.results[1].issues.find((i) => i.ruleId === 'C07' && /overlapping/.test(i.message));
  assert.ok(c07, 'C07 attached to the incoming record');
  assert.ok(c07.message.includes('Miss PAU Man-oi') && c07.message.includes('Ms NAM Sze-wai') &&
    c07.message.includes('"ASO" (HAD)'), c07.message);
  assert.ok(!result.results[2].issues.some((i) => /PAU|NAM/.test(i.message)),
    'unrelated SO/HKO row carries no PAU/NAM message');
});

// ---- superseded records must not create cross-record errors -----------------
test('superseded same-day movement: neither row gets C02/C03 (screenshot case)', () => {
  const ctx = loadValidationEngine();
  const survivor = { _movementId: 'mv14', name: 'Mr WONG Kam-yiu', from_post: 'CSO(PStores)', from_dept: 'HKPF',
    to_post: 'CSO(SV-1)', to_dept: 'GLD', date: '18.08.2020', remark: '', posting_notice: '14/2020' };
  const superseded = { _movementId: 'mv13', name: 'Mr WONG Kam-yiu', from_post: 'CSO(PStores)', from_dept: 'HKPF',
    to_post: 'CSO(SV-2)', to_dept: 'GLD', date: '18.08.2020', remark: '', posting_notice: '13/2020',
    supersededFlag: true, noticeStatus: 'superseded' };
  // Another active holder into SV-2 same day (the C03 the screenshot showed).
  const otherHolder = { _movementId: 'mvX', name: 'Ms OTHER', from_post: 'ASO', from_dept: 'WSD',
    to_post: 'CSO(SV-2)', to_dept: 'GLD', date: '18.08.2020', remark: '', posting_notice: '15/2020' };
  const result = ctx.validateAllRecords([survivor, superseded, otherHolder]);
  for (const r of result.results) {
    assert.ok(!r.issues.some((i) => i.ruleId === 'C02'), 'no C02: ' + JSON.stringify(r.issues));
    assert.ok(!r.issues.some((i) => i.ruleId === 'C03'), 'no C03: ' + JSON.stringify(r.issues));
  }
  assert.strictEqual(result.results[0].severity, 'ok');
  assert.strictEqual(result.results[1].severity, 'ok', 'superseded row shows no conflict ERROR');
  // noticeStatus alone (no flag) also counts as inactive.
  const byStatus = Object.assign({}, superseded, { supersededFlag: false });
  const r2 = ctx.validateAllRecords([survivor, byStatus]);
  assert.ok(!r2.results[0].issues.some((i) => i.ruleId === 'C02'));
  assert.ok(!r2.results[1].issues.some((i) => i.ruleId === 'C02'));
});

test('genuine active same-day / multi-holder conflicts still error', () => {
  const ctx = loadValidationEngine();
  const a = { _movementId: 'a1', name: 'Mr WONG Kam-yiu', from_post: 'CSO(PStores)', from_dept: 'HKPF',
    to_post: 'CSO(SV-1)', to_dept: 'GLD', date: '18.08.2020', remark: '', posting_notice: '14/2020' };
  const b = { _movementId: 'b1', name: 'Mr WONG Kam-yiu', from_post: 'CSO(PStores)', from_dept: 'HKPF',
    to_post: 'CSO(SV-2)', to_dept: 'GLD', date: '18.08.2020', remark: '', posting_notice: '13/2020' };
  const c = { _movementId: 'c1', name: 'Ms OTHER', from_post: 'ASO', from_dept: 'WSD',
    to_post: 'CSO(SV-2)', to_dept: 'GLD', date: '18.08.2020', remark: '', posting_notice: '15/2020' };
  const result = ctx.validateAllRecords([a, b, c]);
  assert.ok(result.results[0].issues.some((i) => i.ruleId === 'C02' && i.severity === 'error'));
  assert.ok(result.results[1].issues.some((i) => i.ruleId === 'C02' && i.severity === 'error'));
  assert.ok(result.results[1].issues.some((i) => i.ruleId === 'C03' && i.severity === 'error'));
  assert.ok(result.results[2].issues.some((i) => i.ruleId === 'C03' && i.severity === 'error'));
  // Duplicate of a superseded record is not C01; duplicate of active is.
  const dupSuperseded = Object.assign({}, a, { _movementId: 'd1', supersededFlag: true });
  const r2 = ctx.validateAllRecords([a, dupSuperseded]);
  assert.ok(!r2.results[0].issues.some((i) => i.ruleId === 'C01'));
  const dupActive = Object.assign({}, a, { _movementId: 'd2' });
  const r3 = ctx.validateAllRecords([a, dupActive]);
  assert.ok(r3.results[1].issues.some((i) => i.ruleId === 'C01' && i.severity === 'error'));
});

test('app.js validation lookup is identity-keyed and stale-guarded (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(!app.includes('_validationByIndex'), 'index-based lookup removed');
  assert.ok(app.includes('_ensureFreshValidation'), 'stale cache revalidates before lookup');
  assert.ok(app.includes('lookupValidation(_validationLookup, rec)'));
  assert.ok(app.includes("action: 'applyOps'"), 'delta save path present');
  assert.ok(app.includes('mode\', \'revision\''), 'revision pre-check present');
});

// ---- Step 2c Drive photos ---------------------------------------------------
test('photo cache key / needsPhotoFetch / thumb plan (pure)', () => {
  assert.strictEqual(sync.photoCacheKey('p1', 3), 'p1@3');
  assert.strictEqual(sync.photoCacheKey('p1', undefined), 'p1@0');
  assert.strictEqual(sync.photoCacheKey('p1', '2'), 'p1@2');
  const meta = { personId: 'p1', imageFileId: 'f1', imageHash: 'H1', imageVersion: 2 };
  assert.strictEqual(sync.needsPhotoFetch(meta, null, 'thumb'), true, 'cache miss');
  assert.strictEqual(sync.needsPhotoFetch({}, null, 'thumb'), false, 'no Drive photo');
  assert.strictEqual(sync.needsPhotoFetch(null, null, 'thumb'), false);
  const cached = { hash: 'H1', imageVersion: 2, thumb: 'data:t', full: '' };
  assert.strictEqual(sync.needsPhotoFetch(meta, cached, 'thumb'), false, 'thumb hit');
  assert.strictEqual(sync.needsPhotoFetch(meta, cached, 'full'), true, 'full missing');
  assert.strictEqual(sync.needsPhotoFetch(meta, { ...cached, full: 'data:f' }, 'full'), false);
  assert.strictEqual(sync.needsPhotoFetch(meta, { ...cached, hash: 'H0' }, 'thumb'), true, 'hash mismatch');
  assert.strictEqual(sync.needsPhotoFetch(meta, { ...cached, imageVersion: 1 }, 'thumb'), true, 'version mismatch');
  // Hash-only meta (no fileId yet) still fetches; version 0 does not force.
  assert.strictEqual(sync.needsPhotoFetch({ imageHash: 'H1' }, { hash: 'H1', thumb: 'x' }, 'thumb'), false);
  assert.deepStrictEqual(sync.planThumb(400, 200, 160),
    { generate: true, scale: 0.4, width: 160, height: 80 });
  assert.strictEqual(sync.planThumb(100, 50, 160).generate, false, 'never upscale');
  assert.deepStrictEqual(
    (({ width, height }) => ({ width, height }))(sync.planThumb(100, 50, 160)),
    { width: 100, height: 50 });
});

test('server-hash marker survives normalise/fingerprint; body hash match', () => {
  const marker = sync.serverPhotoMarker('abc123==');
  assert.strictEqual(marker, 'imghash:abc123==');
  assert.strictEqual(sync.imageMarker(marker), marker, 'marker passthrough');
  assert.ok(sync.isServerPhotoMarker(marker));
  assert.ok(!sync.isServerPhotoMarker('data:image/jpeg;base64,AAAA'));
  const snap = {
    images: { 'Mr CHAN Tai-man': marker },
    colleaguesMeta: { 'Mr CHAN Tai-man': { personId: 'p1', imageHash: 'abc123==', imageFileId: 'f1', imageVersion: 1 } }
  };
  assert.strictEqual(sync.normaliseSnapshot(snap).images['CHAN Tai-man'], marker);
  assert.strictEqual(sync.fingerprintSnapshot(snap), sync.fingerprintSnapshot(JSON.parse(JSON.stringify(snap))));
  const body = 'data:image/jpeg;base64,AAAA';
  assert.ok(sync.bodyMatchesImageHash(body, sync.imageMarker(body)));
  assert.ok(!sync.bodyMatchesImageHash(body, 'sha256-digest'));
  assert.ok(!sync.bodyMatchesImageHash('', sync.imageMarker(body)));
});

test('buildOps: adopted Drive photo never re-sends; edit/delete still ops', () => {
  const meta = { personId: 'p1', version: 4, imageVersion: 2, imageHash: 'H1', imageFileId: 'f1' };
  const base = { images: { 'Mr CHAN Tai-man': 'imghash:H1' }, colleaguesMeta: { 'Mr CHAN Tai-man': meta } };
  // Cloud photo adopted via feed/canonical (marker changed, no body held).
  const adopted = { images: { 'Mr CHAN Tai-man': 'imghash:H2' },
    colleaguesMeta: { 'Mr CHAN Tai-man': { ...meta, imageHash: 'H2', imageVersion: 3 } } };
  assert.deepStrictEqual(sync.buildOps(base, adopted, { imageBodies: {} }).ops, []);
  assert.deepStrictEqual(sync.buildOps(base, base, { imageBodies: {} }).ops, []);
  // Local edit (real body) over a Drive photo -> legacy imageData op.
  const edited = { images: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,BBBB' },
    colleaguesMeta: { 'Mr CHAN Tai-man': meta } };
  const editOps = sync.buildOps(base, edited,
    { imageBodies: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,BBBB' } }).ops;
  assert.strictEqual(editOps.length, 1);
  assert.strictEqual(editOps[0].patch.imageData, 'data:image/jpeg;base64,BBBB');
  assert.strictEqual(editOps[0].baseImageVersion, 2);
  // Local deletion of a Drive photo -> imageData:'' op.
  const deleted = { colleaguesMeta: { 'Mr CHAN Tai-man': meta } };
  const delOps = sync.buildOps(base, deleted, { imageBodies: {} }).ops;
  assert.strictEqual(delOps.length, 1);
  assert.strictEqual(delOps[0].patch.imageData, '');
});

test('applyChangeOps: imageChanged with identity folds in, no full sync', () => {
  const base = {
    images: { 'Mr CHAN Tai-man': 'imghash:H1' },
    colleaguesMeta: { 'Mr CHAN Tai-man': { personId: 'p1', version: 4, imageVersion: 1, imageHash: 'H1', imageFileId: 'f1' } }
  };
  const feed = sync.applyChangeOps(base, [
    { entityType: 'person', entityId: 'p1', kind: 'upsert', newVersion: 5,
      patch: { imageChanged: true, imageHash: 'H2', imageFileId: 'f2', imageVersion: 2 } }
  ]);
  assert.strictEqual(feed.needsFullSync, false);
  assert.strictEqual(feed.snapshot.images['CHAN Tai-man'], 'imghash:H2');
  assert.strictEqual(feed.snapshot.colleaguesMeta['CHAN Tai-man'].imageHash, 'H2');
  assert.strictEqual(feed.snapshot.colleaguesMeta['CHAN Tai-man'].imageVersion, 2);
  assert.deepStrictEqual(feed.photoInvalidations,
    [{ personId: 'p1', imageVersion: 2, imageHash: 'H2', imageFileId: 'f2', deleted: false }]);
  // Deletion via explicit empty hash.
  const delFeed = sync.applyChangeOps(feed.snapshot, [
    { entityType: 'person', entityId: 'p1', kind: 'upsert', newVersion: 6,
      patch: { imageChanged: true, imageHash: '', imageVersion: 3 } }
  ]);
  assert.strictEqual(delFeed.needsFullSync, false);
  assert.strictEqual(delFeed.snapshot.images['CHAN Tai-man'], undefined);
  assert.strictEqual(delFeed.snapshot.colleaguesMeta['CHAN Tai-man'].imageHash, undefined);
  // Bare imageChanged (pre-2c feed) still needs full sync + invalidation.
  const bare = sync.applyChangeOps(base, [
    { entityType: 'person', entityId: 'p1', kind: 'upsert', newVersion: 5, patch: { imageChanged: true } }
  ]);
  assert.strictEqual(bare.needsFullSync, true);
  assert.strictEqual(bare.photoInvalidations.length, 1);
});

test('photoInvalidationsFromOps: dedupe last-wins, deletes, ignores others', () => {
  const inv = sync.photoInvalidationsFromOps([
    { entityType: 'movement', entityId: 'm1', kind: 'upsert', patch: { imageChanged: true } },
    { entityType: 'person', entityId: 'p1', kind: 'upsert', patch: { Nickname: 'x' } },
    { entityType: 'person', entityId: 'p1', kind: 'upsert', patch: { imageChanged: true, imageVersion: 2, imageHash: 'H2' } },
    { entityType: 'person', entityId: 'p1', kind: 'upsert', patch: { imageChanged: true, imageVersion: 3, imageHash: 'H3' } },
    { entityType: 'person', entityId: 'p2', kind: 'delete', patch: {} },
    { entityType: 'person', entityId: 'p3', kind: 'upsert', patch: { imageData: '(redacted)' } }
  ]);
  assert.strictEqual(inv.length, 3);
  assert.strictEqual(inv.find((i) => i.personId === 'p1').imageHash, 'H3');
  assert.strictEqual(inv.find((i) => i.personId === 'p2').deleted, true);
  assert.ok(inv.find((i) => i.personId === 'p3'));
});

test('app.js/index 2c wiring (source assertions)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const bootstrap = fs.readFileSync(path.join(__dirname, 'login-bootstrap.js'), 'utf8');
  assert.ok(app.includes("indexedDB.open('postgld-sync', 2)"), 'IDB v2');
  assert.ok(app.includes("createObjectStore('photos')"), 'photos store added');
  assert.ok(app.includes("createObjectStore('kv')"), 'kv store preserved on upgrade');
  assert.ok(app.includes("action: 'imageUpload'") && app.includes("action: 'imageDelete'"));
  assert.ok(app.includes("action: 'migratePhotos', limit: 20"));
  assert.ok(app.includes('IMAGE_VERSION_CONFLICT'), 'photo conflict handled');
  assert.ok(app.includes('_isUnknownActionResult'), 'old-GAS fallback');
  assert.ok(app.includes('data-person-id'), 'lazy placeholder identity');
  assert.ok(app.includes('_mergeRemoteImages'), 'canonical GET never wipes bodies');
  assert.ok(app.includes("searchParams.set('mode', 'image')"), 'lazy image GET');
  assert.ok(app.includes('sys_pending_photo_op'), 'photo batchId persisted');
  assert.ok(index.includes('id="migratePhotosBtn"') && index.includes('遷移相片到 Drive'));
  assert.ok(bootstrap.includes("'4n-20261223'"), 'cache-bust departure');
  assert.ok(index.includes('login-bootstrap.js?v=4n-20261223'));
});

test('applyChangeOps: kind=image op does not corrupt entity Version', () => {
  const base = {
    images: { 'Mr CHAN Tai-man': 'imghash:H1' },
    colleaguesMeta: { 'Mr CHAN Tai-man': { personId: 'p1', version: 7, imageVersion: 1, imageHash: 'H1', imageFileId: 'f1' } }
  };
  const feed = sync.applyChangeOps(base, [
    { entityType: 'person', entityId: 'p1', kind: 'image', newVersion: 2,
      patch: { imageChanged: true, imageHash: 'H2', imageVersion: 2 } }
  ]);
  assert.strictEqual(feed.needsFullSync, false);
  assert.strictEqual(feed.snapshot.colleaguesMeta['CHAN Tai-man'].version, 7);
  assert.strictEqual(feed.snapshot.colleaguesMeta['CHAN Tai-man'].imageVersion, 2);
  assert.strictEqual(feed.snapshot.images['CHAN Tai-man'], 'imghash:H2');
});

// ---- Step 3: false-conflict banner regression + restore planning ----------
// Screenshot case: cloud #17 (1083 records), local 1083, tab based on #17,
// yet "changed 1083, metadata 1215". Cause: version tokens + derived/meta
// fields in fingerprint/diff, with local meta stale/zero (reload, snapshot
// save, photo migration) vs cloud Version=1 + Drive photo identity.
test('Step 3 content-only diff: stale local meta vs cloud meta = no conflict', () => {
  const cloud = {
    records: [rec({ version: 1, validationStatus: 'error', validationIssues: '["C01"]',
      noticeStatus: 'valid', noticeSupersededBy: '' })],
    images: { 'Mr CHAN Tai-man': 'imghash:SERVERHASH' },
    colleaguesMeta: { 'Mr CHAN Tai-man': { personId: 'p1', version: 3, imageVersion: 2,
      imageFileId: 'file-1', imageThumbFileId: 'file-2', imageHash: 'SERVERHASH' } },
    postsMeta: { 'SO(B)||Dept B': { postId: 'post1', version: 1, rankGroup: 'OTHER',
      status: 'active', holder: 'Mr CHAN Tai-man', since: '01.02.2027' } },
    noticesMeta: { '4/2027': { noticeId: 'n1', version: 1, status: 'valid' } }
  };
  // Local snapshot as built after reload/migration: meta zeroed, photo body
  // held locally, derived fields absent.
  const local = {
    records: [rec({ version: 0 })],
    images: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,LOCALBODY' },
    colleaguesMeta: { 'Mr CHAN Tai-man': { personId: 'p1', version: 0, imageVersion: 0 } },
    postsMeta: { 'SO(B)||Dept B': { postId: 'post1', version: 0, rankGroup: 'OTHER', status: 'active' } },
    noticesMeta: { '4/2027': { noticeId: 'n1', version: 0, status: 'valid' } }
  };
  const diff = sync.diffSnapshots(local, cloud, cloud);
  assert.strictEqual(diff.onlyLocal, 0);
  assert.strictEqual(diff.onlyCloud, 0);
  assert.strictEqual(diff.changed, 0, 'version/derived tokens are not changes');
  assert.strictEqual(diff.metadataTotal, 0, 'Drive identity/meta tokens are not metadata diffs');
  assert.strictEqual(diff.localChangedSinceBase, 0);
  assert.strictEqual(sync.fingerprintSnapshot(local), sync.fingerprintSnapshot(cloud),
    'idempotent round-trip: re-check after sync/adopt/migration yields zero diff');
  assert.match(sync.fingerprintSnapshot(local), /^v3:/);
  // Versions survive in the stored/base snapshot for buildOps baseVersion.
  assert.strictEqual(sync.normaliseSnapshot(cloud).records[0].version, 1);
  assert.strictEqual(sync.normaliseSnapshot(cloud).colleaguesMeta['CHAN Tai-man'].imageVersion, 2);

  // Genuine content edits still diff/conflict.
  const edited = JSON.parse(JSON.stringify(local));
  edited.records[0].remark = 'genuine local edit';
  assert.strictEqual(sync.diffSnapshots(edited, cloud).changed, 1);
  assert.notStrictEqual(sync.fingerprintSnapshot(edited), sync.fingerprintSnapshot(cloud));
  const metaEdited = JSON.parse(JSON.stringify(local));
  metaEdited.colleaguesMeta['Mr CHAN Tai-man'].contactUrl = 'https://example.invalid';
  assert.strictEqual(sync.diffSnapshots(metaEdited, cloud).metadata.colleaguesMeta, 1);
  const photoDeleted = JSON.parse(JSON.stringify(local));
  delete photoDeleted.images['Mr CHAN Tai-man'];
  assert.strictEqual(sync.diffSnapshots(photoDeleted, cloud).metadata.images, 1,
    'photo presence still compared');
});

test('Step 3 restore planning: confirm phrase, diff counts, mass-delete mirror', () => {
  assert.strictEqual(sync.restoreConfirmationOk('RESTORE'), true);
  assert.strictEqual(sync.restoreConfirmationOk(' RESTORE '), true);
  assert.strictEqual(sync.restoreConfirmationOk('restore'), false);
  assert.strictEqual(sync.restoreConfirmationOk(''), false);
  assert.strictEqual(sync.restoreConfirmationOk(null), false);

  assert.strictEqual(sync.massDeleteBlocked(20, 5), true);
  assert.strictEqual(sync.massDeleteBlocked(20, 16), false);
  assert.strictEqual(sync.massDeleteBlocked(3, 0), true, 'wipe to zero blocked');
  assert.strictEqual(sync.massDeleteBlocked(0, 0), false);

  const cloudRecords = Array.from({ length: 20 }, (_, i) =>
    rec({ _movementId: 'm' + i, name: 'Person ' + i }));
  const plan = sync.planRestore(
    { records: [rec()] },
    { records: cloudRecords },
    { records: cloudRecords });
  assert.strictEqual(plan.localCounts.Movements, 1);
  assert.strictEqual(plan.cloudCounts.Movements, 20);
  assert.strictEqual(plan.requiresMassDelete, true);
  assert.strictEqual(plan.drops.find((d) => d.sheet === 'Movements').blocked, true);
  assert.strictEqual(plan.diff.onlyCloud, 19);
  assert.strictEqual(plan.diff.changed, 1);

  const safePlan = sync.planRestore({ records: cloudRecords }, { records: cloudRecords });
  assert.strictEqual(safePlan.requiresMassDelete, false);
  assert.strictEqual(safePlan.diff.changed, 0);
});

test('Step 3 save failure wording: v2 retired / old GAS / restore confirm', () => {
  assert.match(sync.saveFailureMessage({ code: 'V2_SAVE_RETIRED' }), /V2_SAVE_RETIRED/);
  assert.match(sync.saveFailureMessage({ error: '不支援的操作: applyOps' }), /applyOps/);
  assert.match(sync.saveFailureMessage({ code: 'RESTORE_CONFIRM_REQUIRED' }), /RESTORE/);
  assert.strictEqual(sync.saveFailureMessage({ code: 'MASS_DELETE_BLOCKED' }), '');
  assert.strictEqual(sync.saveFailureMessage(null), '');
});

test('app.js/index Step 3 restore wiring + no-banner gate (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.ok(index.includes('id="restoreSnapshotBtn"'), 'settings restore button');
  assert.ok(index.includes('restoreSnapshotFromLocal()'), 'restore entry point');
  assert.ok(index.includes('以本機版本還原雲端（管理員）'), 'conflict panel restore label');
  assert.ok(app.includes('async function restoreSnapshotFromLocal'), 'restore UI flow');
  assert.ok(app.includes('planRestore'), 'diff counts shown before restore');
  assert.ok(app.includes("searchParams.set('mode', 'snapshot')"), 'cloud fetched for diff/fresh revision');
  assert.ok(app.includes('Number(data.revision) === Number(_tabBaseRevision)'),
    'equal-revision gate: cloud unmoved = local edits, no banner');
  assert.ok(app.includes('_refreshRemoteMetaFromSnapshot(newBase)'),
    'meta refreshed after delta save');
  assert.ok(app.includes("baseline.indexOf('v3:')"), 'content fingerprint baseline');
});

// ---- edit-freeze perf regressions -----------------------------------------
test('seedCanonicalFromFlat validates once in batch, not per movement', () => {
  const sample = [];
  for (let i = 0; i < 300; i++) {
    sample.push({
      _movementId: 'm' + i, name: 'Mr PERSON' + (i % 100) + ' Surname',
      from_post: 'SO(A' + (i % 20) + ')', from_dept: 'Dept A',
      to_post: 'CSO(B' + (i % 20) + ')', to_dept: 'Dept B',
      date: '01.02.2027', remark: 'Transfer', posting_notice: (i % 20 + 1) + '/2027'
    });
  }
  const ctx = {
    console, Date, Math, JSON, String, Number, Array, Object, Set, Map,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {},
    records: sample
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remark-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'validation-engine.js'), 'utf8'), ctx);
  // Count full validations during a seed with the global `records` present
  // (real app conditions; previously 1 per movement = 1083 full passes).
  vm.runInContext(`
    var __validateCalls = 0;
    var __origValidateAll = validateAllRecords;
    validateAllRecords = function() { __validateCalls++; return __origValidateAll.apply(null, arguments); };
    seedCanonicalFromFlat(records);
  `, ctx);
  assert.strictEqual(vm.runInContext('__validateCalls', ctx), 1,
    'exactly one batch validation per seed');
  assert.ok(vm.runInContext('MovementStore.length', ctx) > 0);
  assert.ok(vm.runInContext(
    'MovementStore.every(function(m){ return typeof m.validationStatus === "string"; })', ctx),
    'batch validation still stamps movement statuses');
});

test('syncCanonicalStores honours skipMetadataPersist; images persist once', () => {
  const writes = [];
  const ctx = {
    console, Date, Math, JSON, String, Number, Array, Object, Set, Map,
    localStorage: { getItem: () => null, setItem: (k) => writes.push(k) },
    personNicknames: {}, personNotes: {},
    personImages: { 'Mr CHAN Tai-man': 'data:image/jpeg;base64,' + 'A'.repeat(5000) },
    roleNotes: {}, records: [rec()]
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remark-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'validation-engine.js'), 'utf8'), ctx);
  vm.runInContext('syncCanonicalStores(records, { skipMetadataPersist: true })', ctx);
  assert.strictEqual(writes.filter((k) => k === 'sys_person_images_pro').length, 0,
    'movement edit does not re-persist photo bodies');
  vm.runInContext('syncCanonicalStores(records); syncCanonicalStores(records);', ctx);
  assert.strictEqual(writes.filter((k) => k === 'sys_person_images_pro').length, 1,
    'unchanged images persisted once, signature-guarded after');
});

test('content fingerprint does not hash photo bodies (presence only)', () => {
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(200000);
  const snap = { records: [rec()], images: { 'Mr CHAN Tai-man': big } };
  assert.strictEqual(sync.contentSnapshot(snap).images['CHAN Tai-man'], 'photo');
  assert.strictEqual(sync.normaliseSnapshot(snap, { imagePresenceOnly: true })
    .images['CHAN Tai-man'], 'photo');
  // Default normalise (base snapshot / buildOps) still carries identity.
  assert.match(sync.normaliseSnapshot(snap).images['CHAN Tai-man'], /^img:\d+:/);
});

test('app.js edit path: coalesced idle sync, render-safe validation (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('function _scheduleCanonicalSync'), 'coalesced canonical sync');
  assert.ok(app.includes('_scheduleCanonicalSync(skipMetadataPersist)'),
    'saveAndSync defers heavy work');
  const byIndex = app.slice(app.indexOf('function getValidationForRecordByIndex'),
    app.indexOf('function renderValidationBadge'));
  assert.ok(!byIndex.includes('_ensureFreshValidation'),
    'render never revalidates synchronously');
  assert.ok(byIndex.includes('runBackgroundValidation'),
    'stale validation refreshes in background');
  assert.ok(app.includes('function _renderVisibleTab'), 'visible-tab-only renders');
  assert.ok(app.includes('_insertHtmlChunked(tbody, tableParts, curToken)'),
    'current table DOM insertion chunked');
});

test('buildOps: empty-PN / default-only notice generates no op (screenshot)', () => {
  // Screenshot: base noticesMeta lacks the entry, local derived
  // status=valid/reviewStatus=unreviewed, PN empty -> false conflict.
  const local = { noticesMeta: {
    '': { noticeId: 'n-empty', status: 'valid', reviewStatus: 'unreviewed', version: 0 },
    '10/2026': { noticeId: 'n1', status: 'valid', reviewStatus: 'unreviewed', version: 0 }
  } };
  const built = sync.buildOps({}, local, { idGen: () => 'op-x' });
  assert.deepStrictEqual(built.ops, [], 'no notice op for defaults/empty PN');
  assert.deepStrictEqual(built.unsupported, []);
  // Base blank fields vs local defaults: also no op.
  const base2 = { noticesMeta: { '10/2026': { noticeId: 'n1', status: '', reviewStatus: '', version: 3 } } };
  assert.deepStrictEqual(sync.buildOps(base2, local).ops, []);
  // Genuine change still emits.
  const local3 = { noticesMeta: { '10/2026': { noticeId: 'n1', status: 'superseded', reviewStatus: 'unreviewed', supersededBy: 'n2', version: 3 } } };
  const built3 = sync.buildOps(base2, local3, { idGen: () => 'op-y' });
  assert.strictEqual(built3.ops.length, 1);
  assert.strictEqual(built3.ops[0].patch.Status, 'superseded');
  assert.strictEqual(built3.ops[0].patch['Superseded By'], 'n2');
  // Panel belt-and-braces filter exists in app.js.
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('_isIdenticalOpConflict'), 'identical conflicts filtered');
});

// ---- colleague title-insensitive identity (Miss/Ms CHAN Wai-man) ------------
test('stripTitlePrefix/personIdentityKey: titles ignored, real names intact', () => {
  const cases = [
    ['Miss CHAN Wai-man', 'CHAN Wai-man'], ['Ms CHAN Wai-man', 'CHAN Wai-man'],
    ['Ms. CHAN Wai-man', 'CHAN Wai-man'], ['MRS CHAN Wai-man', 'CHAN Wai-man'],
    ['Mr. CHAN Tai-man', 'CHAN Tai-man'], ['dr CHAN Tai-man', 'CHAN Tai-man'],
    ['Dr. CHAN Tai-man', 'CHAN Tai-man'], ['(Ms) CHAN Wai-man', 'CHAN Wai-man'],
    ['CHAN Wai-man, Miss', 'CHAN Wai-man'], ['CHAN Wai-man (Ms)', 'CHAN Wai-man'],
    ['CHAN Wai-man', 'CHAN Wai-man'], ['Mistry', 'Mistry'],
    ['Miss', 'Miss'], ['Ms', 'Ms'], ['Dr', 'Dr'], ['', ''],
    ['Missy CHAN', 'Missy CHAN'], ['Msc CHAN', 'Msc CHAN']
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(sync.stripTitlePrefix(input), expected, input);
  }
  assert.strictEqual(sync.personIdentityKey('Miss CHAN Wai-man'),
    sync.personIdentityKey('ms. chan wai man'));
  assert.ok(sync.samePersonName('Miss CHAN Wai-man', 'Ms CHAN Wai-man'));
  assert.ok(!sync.samePersonName('Miss CHAN Wai-man', 'Ms CHAN Wai-ling'));
  assert.ok(!sync.samePersonName('', ''));
});

test('snapshot merge: Miss/Ms variant rows become one colleague, nothing lost', () => {
  const snap = {
    records: [
      rec({ _movementId: 'a', name: 'Miss CHAN Wai-man', posting_notice: '8/2025' }),
      rec({ _movementId: 'b', name: 'Ms CHAN Wai-man', posting_notice: '9/2025' })
    ],
    nicknames: { 'Miss CHAN Wai-man': '', 'Ms CHAN Wai-man': 'Ah Man' },
    notes: { 'Miss CHAN Wai-man': 'note from Miss row' },
    images: { 'Miss CHAN Wai-man': 'imghash:DRIVEHASH' },
    colleaguesMeta: {
      'Miss CHAN Wai-man': { personId: 'p-miss', version: 3, imageVersion: 2,
        imageHash: 'DRIVEHASH', imageFileId: 'f1', inferredRank: 'Miss' },
      'Ms CHAN Wai-man': { personId: 'p-ms', version: 5, imageVersion: 0, inferredRank: 'Ms' }
    }
  };
  const n = sync.normaliseSnapshot(snap);
  assert.deepStrictEqual(n.records.map((r) => r.name), ['CHAN Wai-man', 'CHAN Wai-man']);
  assert.deepStrictEqual(Object.keys(n.colleaguesMeta), ['CHAN Wai-man']);
  // Drive-photo row is canonical: its Person ID/version/photo win…
  assert.strictEqual(n.colleaguesMeta['CHAN Wai-man'].personId, 'p-miss');
  assert.strictEqual(n.colleaguesMeta['CHAN Wai-man'].version, 3);
  assert.strictEqual(n.images['CHAN Wai-man'], 'imghash:DRIVEHASH');
  // …while nickname/notes fall back to whichever variant has them.
  assert.strictEqual(n.nicknames['CHAN Wai-man'], 'Ah Man');
  assert.strictEqual(n.notes['CHAN Wai-man'], 'note from Miss row');
  // Miss-titled snapshot and Ms-titled snapshot fingerprint identically.
  const asMs = JSON.parse(JSON.stringify(snap));
  asMs.records[0].name = 'Ms CHAN Wai-man';
  assert.strictEqual(sync.fingerprintSnapshot(snap), sync.fingerprintSnapshot(asMs));
  assert.strictEqual(sync.diffSnapshots(snap, asMs).changed, 0);
});

test('buildOps: nickname edit targets existing Person ID, no duplicate person', () => {
  const base = {
    records: [rec({ name: 'Miss CHAN Wai-man', personId: 'p-miss', version: 2 })],
    nicknames: { 'Miss CHAN Wai-man': 'Old' },
    colleaguesMeta: { 'Miss CHAN Wai-man': { personId: 'p-miss', version: 3 } }
  };
  const local = {
    records: [rec({ name: 'Ms CHAN Wai-man', personId: 'local-hash', version: 2 })],
    nicknames: { 'CHAN Wai-man': 'New' },
    colleaguesMeta: { 'CHAN Wai-man': { personId: 'local-hash', version: 0 } }
  };
  const built = sync.buildOps(base, local, { idGen: () => 'op-x' });
  const personOps = built.ops.filter((o) => o.entityType === 'person');
  assert.strictEqual(personOps.length, 1, JSON.stringify(built.ops));
  assert.strictEqual(personOps[0].entityId, 'p-miss', 'existing server ID retained');
  assert.strictEqual(personOps[0].baseVersion, 3);
  assert.strictEqual(personOps[0].patch.Nickname, 'New');
  assert.ok(!('Name' in personOps[0].patch) || personOps[0].patch.Name === 'CHAN Wai-man');
  // Title change alone is not a movement reassignment: no Person ID patch.
  assert.ok(!built.ops.some((o) => o.entityType === 'movement'),
    'no movement op for Miss->Ms: ' + JSON.stringify(built.ops));
});

test('PersonStore grouping: Miss + Ms movements share one person/history', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, Set, Map,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: { 'Ms CHAN Wai-man': 'Ah Man' },
    personNotes: {}, personImages: { 'Miss CHAN Wai-man': 'data:image/png;base64,ABC' },
    roleNotes: {} };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remark-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8'), ctx);
  const rows = [
    { name: 'Miss CHAN Wai-man', from_post: 'ASO', from_dept: 'HAD', to_post: 'SO', to_dept: 'LR', date: '01.02.2021', remark: '', posting_notice: '5/2021' },
    { name: 'Ms CHAN Wai-man', from_post: 'SO', from_dept: 'LR', to_post: 'SSO', to_dept: 'HAD', date: '01.03.2025', remark: '', posting_notice: '8/2025' }
  ];
  vm.runInContext('seedCanonicalFromFlat(' + JSON.stringify(rows) + ')', ctx);
  const people = vm.runInContext('Object.values(PersonStore)', ctx);
  assert.strictEqual(people.length, 1, 'one colleague');
  assert.strictEqual(people[0].name, 'CHAN Wai-man');
  assert.strictEqual(people[0].nickname, 'Ah Man', 'nickname from Ms variant');
  assert.strictEqual(people[0].image, 'data:image/png;base64,ABC', 'photo from Miss variant');
  const history = vm.runInContext("findMovementsByPersonName('Ms CHAN Wai-man').length", ctx);
  assert.strictEqual(history, 2, 'history grouped across titles');
});

test('validation: Miss vs Ms same person (C02 same-day, C03 holder)', () => {
  const ctx = loadValidationEngine();
  const a = { _movementId: 'a', name: 'Miss CHAN Wai-man', from_post: 'ASO', from_dept: 'HAD',
    to_post: 'SO', to_dept: 'LR', date: '01.02.2025', remark: '', posting_notice: '1/2025' };
  const b = { _movementId: 'b', name: 'Ms CHAN Wai-man', from_post: 'SO', from_dept: 'LR',
    to_post: 'SSO', to_dept: 'HAD', date: '01.02.2025', remark: '', posting_notice: '2/2025' };
  const result = ctx.validateAllRecords([a, b]);
  const c02 = result.results.flatMap((r) => r.issues).filter((i) => i.ruleId === 'C02');
  assert.ok(c02.length >= 1, 'same-day duplicate detected across titles');
  // Same holder re-posted to same post under another title is not C03.
  const c = { _movementId: 'c', name: 'Miss CHAN Wai-man', from_post: 'ASO', from_dept: 'HAD',
    to_post: 'SO', to_dept: 'LR', date: '01.01.2024', remark: '', posting_notice: '1/2024' };
  const d = { _movementId: 'd', name: 'Ms CHAN Wai-man', from_post: 'SO', from_dept: 'LR',
    to_post: 'SO', to_dept: 'LR', date: '01.06.2024', remark: '', posting_notice: '6/2024' };
  const r2 = ctx.validateAllRecords([c, d]);
  assert.ok(!r2.results.flatMap((r) => r.issues).some((i) => i.ruleId === 'C03'),
    'same person is not a multi-holder conflict');
});

test('title split/extract/compose cases', () => {
  assert.deepStrictEqual(sync.splitTitleName('Miss CHAN Wai-man'), { title: 'Miss', name: 'CHAN Wai-man' });
  assert.deepStrictEqual(sync.splitTitleName('Ms. CHAN Wai-man'), { title: 'Ms', name: 'CHAN Wai-man' });
  assert.deepStrictEqual(sync.splitTitleName('CHAN Wai-man, (Miss)'), { title: 'Miss', name: 'CHAN Wai-man' });
  assert.deepStrictEqual(sync.splitTitleName('CHAN Wai-man'), { title: '', name: 'CHAN Wai-man' });
  assert.strictEqual(sync.extractTitle('Missy CHAN'), '', 'title must be its own token');
  assert.strictEqual(sync.extractTitle('Miss'), '');
  assert.strictEqual(sync.normaliseTitle('ms.'), 'Ms');
  assert.strictEqual(sync.normaliseTitle('(Dr)'), 'Dr');
  assert.strictEqual(sync.composeDisplayName('Miss', 'CHAN Wai-man'), 'Miss CHAN Wai-man');
  assert.strictEqual(sync.composeDisplayName('', 'CHAN Wai-man'), 'CHAN Wai-man');
  assert.strictEqual(sync.composeDisplayName('Ms', 'Miss CHAN Wai-man'), 'Ms CHAN Wai-man',
    'explicit title wins over embedded variant');
});

test('title: explicit title is content, derived title never false-diffs', () => {
  const snapT = (meta) => ({ records: [], colleaguesMeta: meta });
  const base = snapT( { 'Miss CHAN Wai-man': { personId: 'p1', nickname: 'Ah Man' } });
  const local = snapT({ 'CHAN Wai-man': { personId: 'p1', nickname: 'Ah Man' } });
  assert.strictEqual(sync.diffSnapshots(local, base).metadataTotal, 0,
    'derived Miss vs bare local is not a change');
  const titled = snapT({ 'CHAN Wai-man': { personId: 'p1', nickname: 'Ah Man', title: 'Ms' } });
  assert.ok(sync.diffSnapshots(titled, base).metadataTotal >= 1, 'explicit title change is content');
  assert.notStrictEqual(sync.fingerprintSnapshot(base), sync.fingerprintSnapshot(titled));
});

test('buildOps: title patch flows when supported, suppressed on old GAS', () => {
  const snapT = (meta) => ({ records: [], colleaguesMeta: meta });
  const base = snapT( { 'CHAN Wai-man': { personId: 'p1', nickname: '', title: 'Miss' } });
  const local = snapT({ 'CHAN Wai-man': { personId: 'p1', nickname: '', title: 'Ms' } });
  const built = sync.buildOps(base, local, {});
  assert.strictEqual(built.ops.length, 1, JSON.stringify(built.ops));
  assert.strictEqual(built.ops[0].patch.Title, 'Ms');
  assert.strictEqual(built.ops[0].entityId, 'p1', 'identity unchanged by title');
  // Old GAS: base has no Title column, local explicit title must not be
  // sent (unknown field would reject the whole batch).
  const oldBase = snapT({ 'CHAN Wai-man': { personId: 'p1', nickname: '' } });
  const suppressed = sync.buildOps(oldBase, local, {});
  assert.strictEqual(suppressed.ops.length, 0, JSON.stringify(suppressed.ops));
  const forced = sync.buildOps(oldBase, local, { titleFieldSupported: true });
  assert.strictEqual(forced.ops.length, 1);
  assert.strictEqual(forced.ops[0].patch.Title, 'Ms');
  // New colleague carries title on create only when supported.
  const created = sync.buildOps(snapT({}), local, { titleFieldSupported: true });
  assert.strictEqual(created.ops[0].patch.Title, 'Ms');
  assert.strictEqual(created.ops[0].patch.Name, 'CHAN Wai-man');
  const createdOld = sync.buildOps(snapT({}), local, {});
  assert.strictEqual(createdOld.ops[0].patch.Title, undefined);
});

test('applyChangeOps folds Title patch into colleaguesMeta', () => {
  const snapT = (meta) => ({ records: [], colleaguesMeta: meta });
  const base = snapT( { 'CHAN Wai-man': { personId: 'p1', nickname: '', title: 'Miss' } });
  const next = sync.applyChangeOps(base, [
    { entityType: 'person', entityId: 'p1', kind: 'upsert', newVersion: 2, patch: { Title: 'ms' } }
  ]);
  assert.strictEqual(next.snapshot.colleaguesMeta['CHAN Wai-man'].title, 'Ms');
});

test('AI extraction parser splits title/name (mock response, source contract)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('Title (稱謂) and Name are SEPARATE fields'), 'prompt asks for separate fields');
  assert.ok(app.includes('title: item.title'), 'parser carries title field');
  assert.ok(app.includes('const aiSplit = splitPersonName(newRec.name'), 'parser defensively splits combined name');
  // Mock AI rows through the same split the parser uses:
  const rows = [
    { title: 'Miss', name: 'CHAN Wai-man' },
    { title: '', name: 'Ms CHAN Wai-man' },
    { title: '', name: 'CHU Tik-lun' }
  ];
  const parsed = rows.map((r) => {
    const split = sync.splitTitleName(r.name);
    return { title: sync.normaliseTitle(r.title) || split.title || 'Mr', name: split.name };
  });
  assert.deepStrictEqual(parsed, [
    { title: 'Miss', name: 'CHAN Wai-man' },
    { title: 'Ms', name: 'CHAN Wai-man' },
    { title: 'Mr', name: 'CHU Tik-lun' }
  ]);
});

test('data-model: latest movement title wins, explicit force wins', () => {
  const ctx = {
    console, Date, Math, JSON, String, Number, Array, Object, Set, Map,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {},
    roleNotes: {}, postOverrides: {}, adminOverrides: {}
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remark-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8'), ctx);
  const rows = [
    { name: 'Miss CHAN Wai-man', from_post: 'ASO', from_dept: 'HAD', to_post: 'SO', to_dept: 'LR', date: '01.02.2021', remark: '', posting_notice: '5/2021' },
    { name: 'Ms CHAN Wai-man', from_post: 'SO', from_dept: 'LR', to_post: 'SSO', to_dept: 'HAD', date: '01.03.2025', remark: '', posting_notice: '8/2025' }
  ];
  vm.runInContext('seedCanonicalFromFlat(' + JSON.stringify(rows) + ')', ctx);
  const people = vm.runInContext('Object.values(PersonStore)', ctx);
  assert.strictEqual(people.length, 1);
  assert.strictEqual(people[0].title, 'Ms', 'latest movement title wins');
  assert.strictEqual(vm.runInContext("composeDisplayName(Object.values(PersonStore)[0].title, 'CHAN Wai-man')", ctx),
    'Ms CHAN Wai-man');
});

test('buildOps: id-less server row + derived/title diffs never block unrelated save (screenshot)', () => {
  // Base from Sheet: blank Movement ID, title-variant name, blank derived IDs.
  const base = { records: [
    rec({ _movementId: '', name: 'Miss CHAN Wai-man', posting_notice: '8/2025' }),
    rec({ _movementId: 'm9', name: 'Mr WONG Tai-man', posting_notice: '9/2025' })
  ] };
  // Local: bare name, enriched derived IDs/validation/defaults, plus an
  // unrelated genuine edit to the ID-keyed record.
  const local = { records: [
    rec({ _movementId: '', name: 'CHAN Wai-man', posting_notice: '8/2025',
          personId: 'p-hash', fromPostId: 'fp', toPostId: 'tp', noticeId: 'n8',
          validationStatus: 'warning', validationIssues: 'x',
          reviewStatus: 'unreviewed', sourceType: 'import', remarkType: 'general' }),
    rec({ _movementId: 'm9', name: 'WONG Tai-man', posting_notice: '9/2025', remark: 'edited' })
  ] };
  const built = sync.buildOps(base, local, { idGen: () => 'op-1' });
  assert.deepStrictEqual(built.unsupported, []);
  assert.strictEqual(built.ops.length, 1);
  assert.strictEqual(built.ops[0].entityId, 'm9');
  assert.strictEqual(built.ops[0].patch['Raw Remark'], 'edited');
  // Diff/banner likewise sees only the genuine edit.
  const diff = sync.diffSnapshots(local, base);
  assert.strictEqual(diff.onlyLocal + diff.onlyCloud, 0);
});

test('buildOps: genuine edit/delete of id-less server row is precise, unrelated ops still built', () => {
  const base = { records: [
    rec({ _movementId: '', name: 'Miss CHAN Wai-man', posting_notice: '8/2025' }),
    rec({ _movementId: 'm9', name: 'Mr WONG Tai-man', posting_notice: '9/2025' })
  ] };
  const edited = { records: [
    rec({ _movementId: '', name: 'CHAN Wai-man', posting_notice: '8/2025', to_post: 'SSO(C)' }),
    rec({ _movementId: 'm9', name: 'WONG Tai-man', posting_notice: '9/2025', remark: 'edited' })
  ] };
  const built = sync.buildOps(base, edited, { idGen: () => 'op-1' });
  assert.strictEqual(built.ops.length, 1, 'unrelated op still built for partial save');
  assert.strictEqual(built.ops[0].entityId, 'm9');
  assert.strictEqual(built.unsupported.length, 1);
  assert.match(built.unsupported[0], /1 筆雲端紀錄未有 Movement ID、已被修改/);
  assert.match(built.unsupported[0], /CHAN Wai-man/);
  assert.strictEqual(built.unsupportedDetails[0].kind, 'idless-movement-edit');
  assert.strictEqual(built.unsupportedDetails[0].baseRecords[0].to_post, 'SO(B)');

  const deleted = { records: [rec({ _movementId: 'm9', name: 'WONG Tai-man', posting_notice: '9/2025' })] };
  const builtDel = sync.buildOps(base, deleted, { idGen: () => 'op-1' });
  assert.deepStrictEqual(builtDel.ops, []);
  assert.match(builtDel.unsupported[0], /未有 Movement ID、已被刪除/);
  assert.strictEqual(builtDel.unsupportedDetails[0].kind, 'idless-movement-delete');
});

test('buildOps: id-less local creation gets deterministic ID create op; lost-ID edit patches server ID', () => {
  const created = sync.buildOps({ records: [] },
    { records: [rec({ _movementId: '', name: 'Miss NEW Person' })] }, { idGen: () => 'op-1' });
  assert.deepStrictEqual(created.unsupported, []);
  assert.strictEqual(created.ops.length, 1);
  assert.match(created.ops[0].entityId, /^mov-/);
  assert.strictEqual(created.idAssignments.length, 1);
  assert.strictEqual(created.idAssignments[0].entityId, created.ops[0].entityId);
  // Deterministic across retries.
  const again = sync.buildOps({ records: [] },
    { records: [rec({ _movementId: '', name: 'NEW Person' })] }, { idGen: () => 'op-2' });
  assert.strictEqual(again.ops[0].entityId, created.ops[0].entityId);

  // Local ID lost but server row has one: edit patches that ID, no duplicate.
  const base = { records: [rec({ _movementId: 'm1', version: 3 })] };
  const local = { records: [rec({ _movementId: '', remark: 'changed' })] };
  const built = sync.buildOps(base, local, { idGen: () => 'op-1' });
  assert.deepStrictEqual(built.unsupported, []);
  assert.strictEqual(built.ops.length, 1);
  assert.strictEqual(built.ops[0].entityId, 'm1');
  assert.strictEqual(built.ops[0].baseVersion, 3);
  // Untouched twin cancels entirely.
  const twin = sync.buildOps(base, { records: [rec({ _movementId: '' })] }, {});
  assert.deepStrictEqual(twin.ops, []);
  assert.deepStrictEqual(twin.unsupported, []);
});

test('local creation assigns stable _movementId; app partial-save contract', () => {
  const audit = fs.readFileSync(path.join(__dirname, 'audit-trail.js'), 'utf8');
  assert.ok(audit.includes('rec._movementId = (typeof crypto'), 'ensureRecordMeta assigns _movementId');
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('var id = r._movementId || \'\';'), 'local snapshot never borrows canonical hash ID');
  assert.ok(app.includes('partialIdlessNote'), 'partial save path present');
  assert.ok(app.includes('_bareName(record.name'), 'canonical resolution by bare name');
});

test('busy retry: succeeds after LOCK_TIMEOUTs, same payload/batchId resent', async () => {
  const busy = { success: false, code: 'LOCK_TIMEOUT', message: 'Workbook is busy; retry the request.' };
  assert.strictEqual(sync.isWorkbookBusyResult(busy), true);
  assert.strictEqual(sync.isWorkbookBusyResult({ success: true }), false);
  assert.strictEqual(sync.isWorkbookBusyResult({ success: false, code: 'REVISION_CONFLICT' }), false);
  assert.deepStrictEqual(sync.BUSY_RETRY_DELAYS_MS, [2000, 5000, 10000]);

  const payload = { action: 'applyOps', batchId: 'batch-xyz', ops: [] };
  const seenBodies = [];
  const sleeps = [];
  const retries = [];
  let calls = 0;
  const result = await sync.retryOnBusy(() => {
    calls++;
    seenBodies.push(JSON.stringify(payload));
    return Promise.resolve(calls < 3 ? busy : { success: true, revision: 22 });
  }, {
    sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    onRetry: (n, ms) => retries.push([n, ms])
  });
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.revision, 22);
  assert.strictEqual(calls, 3, 'two busy responses then success');
  assert.deepStrictEqual(sleeps, [2000, 5000], 'backoff 2s then 5s');
  assert.deepStrictEqual(retries, [[1, 2000], [2, 5000]], 'UI notified before each wait');
  assert.ok(seenBodies.every((b) => b === seenBodies[0]),
    'identical payload (same batchId) resent: GAS dedupes, no double-apply');
});

test('busy retry: exhaustion returns busy after 3 retries; non-busy never retries', async () => {
  const busy = { success: false, code: 'LOCK_TIMEOUT', message: 'Workbook is busy; retry the request.' };
  let calls = 0;
  const sleeps = [];
  const result = await sync.retryOnBusy(() => {
    calls++;
    return Promise.resolve(busy);
  }, { sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
  assert.strictEqual(calls, 4, 'initial attempt + 3 retries');
  assert.deepStrictEqual(sleeps, [2000, 5000, 10000]);
  assert.strictEqual(sync.isWorkbookBusyResult(result), true, 'still busy: caller shows clear message');
  assert.match(sync.busyExhaustedMessage('儲存'), /已自動重試 3 次/);
  assert.match(sync.busyExhaustedMessage('儲存'), /改動仍保留在本機/);

  let okCalls = 0;
  const ok = await sync.retryOnBusy(() => {
    okCalls++;
    return Promise.resolve({ success: false, code: 'REVISION_CONFLICT' });
  }, { sleep: () => Promise.resolve() });
  assert.strictEqual(okCalls, 1, 'non-busy failure is not retried');
  assert.strictEqual(ok.code, 'REVISION_CONFLICT');
});

test('app.js busy handling: save + sync auto-retry with waiting status (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('function _postAppsScriptJson'), 'shared busy-retry POST helper');
  assert.ok(app.includes("await _postAppsScriptJson(url, payloadObj, '儲存')"),
    'delta save retries busy with same payloadObj/batchId');
  assert.ok(app.includes('PostgldSync.retryOnBusy(attemptFetch'),
    'sync GET retries busy');
  assert.ok(app.includes('工作表忙碌，等候中'), 'waiting status shown during retry');
  assert.ok(app.includes('busyExhaustedMessage'), 'clear message after retries exhausted');
  const saveFetch = app.slice(app.indexOf('async function _tryDeltaSave'),
    app.indexOf('// Normal save (Step 3)'));
  assert.ok(!saveFetch.includes('fetch(url'), 'delta save has no un-retried direct fetch');
});


// ---- Departure movement type ------------------------------------------------

test('departure: legacy fake-post rows recognised + canonicalised', () => {
  const r = sync.normaliseRecord(rec({ to_post: 'Resignation', to_dept: 'Resignation' }));
  assert.strictEqual(r.movementType, 'Departure');
  assert.strictEqual(r.departureReason, 'Resignation');
  assert.strictEqual(r.to_post, '');
  assert.strictEqual(r.to_dept, '');
  assert.strictEqual(sync.departureInfo({ to_post: 'retirement' }).departureReason, 'Retirement');
  assert.strictEqual(sync.departureInfo({ to_post: 'Transfer out' }).departureReason, 'Transfer-out');
  assert.strictEqual(sync.departureInfo({ to_post: 'SO(1)' }).movementType, 'Posting');
  assert.strictEqual(sync.isDepartureRecord({ movementType: 'Departure', departureReason: 'Resignation' }), true);
});

test('departure: delta ops carry type/reason when supported, suppressed on old GAS', () => {
  const base = { records: [rec({ _version: 3, movementType: 'Posting', departureSupported: true })] };
  const local = { records: [rec({ _version: 3, movementType: 'Departure', departureReason: 'Retirement', to_post: '', to_dept: '' })] };
  const built = sync.buildOps(base, local);
  const op = built.ops.find((o) => o.entityType === 'movement');
  assert.ok(op, JSON.stringify(built));
  assert.strictEqual(op.patch.MovementType, 'Departure');
  assert.strictEqual(op.patch.DepartureReason, 'Retirement');
  assert.strictEqual(op.patch['To Post'], '');

  const oldBase = { records: [rec({ _version: 3 })] }; // no departureSupported
  const oldBuilt = sync.buildOps(oldBase, local);
  const oldOp = oldBuilt.ops.find((o) => o.entityType === 'movement');
  assert.ok(oldOp);
  assert.strictEqual(oldOp.patch.MovementType, undefined, 'suppressed until GAS support proven');
  assert.strictEqual(oldOp.patch['To Post'], '', 'destination clearing still saves');
});

test('departure: validation — many departures no C03, tenure ends, successor ok, D03 duplicate', () => {
  const ctx = loadValidationEngine();
  const dep = (id, name, from, date, reason) => ({
    _movementId: id, name, from_post: from, from_dept: 'Dept A',
    to_post: 'Resignation', to_dept: 'Resignation', date,
    posting_notice: '1/2027', remark: reason || 'Resignation'
  });
  // 20 legacy departures same date: no post-holder conflicts at all.
  const many = [];
  for (let i = 0; i < 20; i++) many.push(dep('d' + i, 'Person ' + i, 'SO(' + i + ')', '01.04.2027'));
  const rMany = ctx.validateAllRecords(many).results;
  many.forEach((m, i) => {
    const codes = (rMany[i].issues || []).map((x) => x.ruleId);
    assert.ok(!codes.includes('C03') && !codes.includes('C01') && !codes.includes('C02'),
      'departure ' + i + ' codes ' + codes);
  });
  // Tenure: holder departs 01.04, successor joins same post same day.
  const holder = { _movementId: 'h1', name: 'CHAN A', from_post: '', from_dept: '',
    to_post: 'SO(1)', to_dept: 'Dept A', date: '01.01.2026', posting_notice: '1/2026', remark: '' };
  const depart = dep('h2', 'CHAN A', 'SO(1)', '01.04.2027', 'Retirement');
  depart.to_post = ''; depart.to_dept = '';
  depart.movementType = 'Departure'; depart.departureReason = 'Retirement';
  const successor = { _movementId: 'h3', name: 'WONG B', from_post: 'ASO(9)', from_dept: 'Dept B',
    to_post: 'SO(1)', to_dept: 'Dept A', date: '01.04.2027', posting_notice: '2/2027', remark: '' };
  const rTenure = ctx.validateAllRecords([holder, depart, successor]).results;
  [0, 1, 2].forEach((i) => {
    const codes = (rTenure[i].issues || []).map((x) => x.ruleId);
    assert.ok(!codes.includes('C07') && !codes.includes('C03'), 'tenure row ' + i + ' ' + codes);
  });
  // Duplicate departure without intervening posting -> D03; posting after
  // departure reactivates and clears it.
  const dep2 = Object.assign({}, depart, { _movementId: 'h4', date: '01.05.2027' });
  const rDup = ctx.validateAllRecords([holder, depart, dep2]).results;
  assert.ok((rDup[2].issues || []).some((x) => x.ruleId === 'D03'), 'D03 on second departure');
  const rejoin = { _movementId: 'h5', name: 'CHAN A', from_post: '', from_dept: '',
    to_post: 'SO(2)', to_dept: 'Dept A', date: '01.06.2027', posting_notice: '3/2027', remark: '' };
  const dep3 = Object.assign({}, depart, { _movementId: 'h6', date: '01.07.2027', from_post: 'SO(2)' });
  const rRe = ctx.validateAllRecords([holder, depart, rejoin, dep3]).results;
  assert.ok(!(rRe[3].issues || []).some((x) => x.ruleId === 'D03'), 'posting after departure ok');
  // Departure with no from-post: D01 warning, no R04/R05.
  const noFrom = Object.assign({}, depart, { _movementId: 'h7', from_post: '', from_dept: '' });
  const rNo = ctx.validateAllRecords([noFrom]).results;
  const codesNo = (rNo[0].issues || []).map((x) => x.ruleId);
  assert.ok(codesNo.includes('D01') && !codesNo.includes('R04') && !codesNo.includes('R05'), codesNo);
});

test('departure: latest lander leaving vacates, successor then holds', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, RegExp, Map, Set,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {}, records: [] };
  vm.createContext(ctx);
  ['remark-parser.js', 'data-model.js', 'validation-engine.js', 'as-of-date-engine.js'].forEach((f) =>
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx));
  const flat = [
    { _movementId: 'a1', name: 'CHAN A', from_post: '', from_dept: '', to_post: 'SO(1)', to_dept: 'Dept A', date: '01.01.2026', posting_notice: '1/2026', remark: '' },
    { _movementId: 'a2', name: 'CHAN A', from_post: 'SO(1)', from_dept: 'Dept A', to_post: 'Retirement', to_dept: 'Retirement', date: '01.04.2027', posting_notice: '2/2027', remark: 'Retirement' },
    { _movementId: 'a3', name: 'WONG B', from_post: '', from_dept: '', to_post: 'SO(1)', to_dept: 'Dept A', date: '01.05.2027', posting_notice: '3/2027', remark: '' }
  ];
  ctx.seedCanonicalFromFlat(flat);
  const snapAfter = ctx.getOccupancySnapshot('20270402');
  const rowsAfter = ctx.occupancyToRows(snapAfter, 'to_post', 'asc');
  const so1After = rowsAfter.find((r) => r.to_post === 'SO(1)');
  assert.ok(so1After && so1After.isVacant && !so1After.name,
    'departure vacates latest lander (現任 rule): ' + JSON.stringify(so1After));
  assert.ok(!rowsAfter.some((r) => r.to_post === 'Retirement'), 'no fake Retirement post');
  const snapLater = ctx.getOccupancySnapshot('20270601');
  const so1Later = ctx.occupancyToRows(snapLater, 'to_post', 'asc').find((r) => r.to_post === 'SO(1)');
  assert.ok(so1Later && /WONG/.test(so1Later.name), 'successor holds SO(1)');
  const person = Object.values(ctx.PersonStore).find((p) => /CHAN/.test(p.displayName || p.name || ''));
  if (person && ctx.getPersonDepartureStatus) {
    const st = ctx.getPersonDepartureStatus(person.personId || person.id);
    assert.ok(st && st.departed && st.reason === 'Retirement', JSON.stringify(st));
  }
});

test('departure: AI/Excel/UI wiring (source assertions)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.ok(app.includes('NEVER put Resignation/Retirement in to_post'), 'AI prompt departure rule');
  assert.ok(app.includes("'紀錄類型 (Movement Type)'"), 'Excel type column');
  assert.ok(app.includes("'離職原因 (Departure Reason)'"), 'Excel reason column');
  assert.ok(app.includes('_syncDepartureForm'), 'form toggle');
  assert.ok(app.includes('_departureBadge'), 'badge');
  assert.ok(index.includes('id="editMovementType"') && index.includes('id="manualMovementType"'));
  assert.ok(index.includes('退休 Retirement') && index.includes('調出 Transfer-out'));
});

// Remark-only departures: the departed colleague has no line of their
// own in the notice; name + status appear only in the successor's
// Remarks. All names below are fictional.
test('departure: remark-only resignation with stated date synthesised', () => {
  const successor = {
    title: 'Mr', name: 'TAM Ka-ho', from_post: 'ASO(2)', from_dept: 'GLD',
    to_post: 'SO(1)', to_dept: 'GLD', date: '04.01.2027',
    posting_notice: '9/2027', movementType: 'Posting', departureReason: '',
    remark: 'Vice Ms WONG Ka-yan, Karen who resigned with effect from 31.3.2027'
  };
  const out = sync.synthesizeRemarkDepartures([successor], []);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(out[0], successor, 'successor row unchanged');
  const dep = out[1];
  assert.strictEqual(dep.title, 'Ms');
  assert.strictEqual(dep.name, 'WONG Ka-yan, Karen', 'nickname suffix preserved in name');
  assert.strictEqual(dep.movementType, 'Departure');
  assert.strictEqual(dep.departureReason, 'Resignation');
  assert.strictEqual(dep.from_post, 'SO(1)', 'from = successor To post');
  assert.strictEqual(dep.from_dept, 'GLD');
  assert.strictEqual(dep.to_post, '');
  assert.strictEqual(dep.date, '31.03.2027', 'stated departure date used');
  assert.strictEqual(dep.posting_notice, '9/2027');
  assert.match(dep.remark, /Extracted from remarks of PN 9\/2027/);
  assert.ok(!/assumed/.test(dep.remark), 'no date assumption when stated');
});

test('departure: remark-only retirement without date assumes successor date', () => {
  const successor = {
    title: 'Miss', name: 'HO Mei-ling', from_post: 'ASO(3)', from_dept: 'GLD',
    to_post: 'SO(2)', to_dept: 'HKPF', date: '04.01.2027',
    posting_notice: '10/2027', movementType: 'Posting', departureReason: '',
    remark: 'To replace Mr CHAN Tai-man on his retirement'
  };
  const out = sync.synthesizeRemarkDepartures([successor], []);
  assert.strictEqual(out.length, 2);
  const dep = out[1];
  assert.strictEqual(dep.title, 'Mr');
  assert.strictEqual(dep.name, 'CHAN Tai-man');
  assert.strictEqual(dep.departureReason, 'Retirement');
  assert.strictEqual(dep.from_post, 'SO(2)');
  assert.strictEqual(dep.from_dept, 'HKPF');
  assert.strictEqual(dep.date, '04.01.2027', 'successor effective date assumed');
  assert.match(dep.remark, /departure date not stated, assumed successor effective date/);
  // Month-name stated date parses too.
  const dated = sync.parseRemarkDepartureMentions(
    'To replace Mrs LAM Suk-yee, who will retire on 1 April 2027');
  assert.deepStrictEqual(dated, [{ title: 'Mrs', name: 'LAM Suk-yee',
    reason: 'Retirement', date: '01.04.2027', dateStated: true }]);
});

test('departure: vice-only and cease-acting swap create no departure', () => {
  const line = (name, from, to, remark) => ({
    title: 'Ms', name, from_post: from, from_dept: 'GLD', to_post: to,
    to_dept: 'HKPF', date: '04.01.2027', posting_notice: '9/2027',
    movementType: 'Posting', departureReason: '', remark
  });
  // Acting swap: each line is "vice" the other, no departure status.
  const swap = [
    line('HO Mei-ling, Alice', 'PSO(P1)', 'CSO(T&SYS)',
      'To cease acting as PSO vice Ms WONG Ka-yan, Karen'),
    line('WONG Ka-yan, Karen', 'CSO(T&SYS)', 'PSO(P1)',
      'To act as PSO vice Ms HO Mei-ling, Alice')
  ];
  assert.strictEqual(sync.synthesizeRemarkDepartures(swap, []).length, 2);
  // Bare vice / leave / negated status: no departure either.
  ['Vice Ms WONG Ka-yan, Karen',
   'To act vice Ms WONG Ka-yan during her leave',
   'Vice Ms WONG Ka-yan who is on retirement leave',
   'Vice Ms WONG Ka-yan who has not resigned',
   'Vice Ms WONG Ka-yan whose resignation was withdrawn'
  ].forEach((remark) => {
    assert.deepStrictEqual(sync.parseRemarkDepartureMentions(remark), [], remark);
  });
});

test('departure: transfer-out remark variants', () => {
  const cases = [
    ['vice Dr NG Chi-keung (transferred out on 15.5.2027)', 'NG Chi-keung', '15.05.2027'],
    ['Vice Mr CHAN Tai-man following his transfer out', 'CHAN Tai-man', ''],
    ['Consequent upon the transfer-out of Miss YIP Wing-sze', 'YIP Wing-sze', '']
  ];
  cases.forEach(([remark, name, date]) => {
    const mentions = sync.parseRemarkDepartureMentions(remark);
    assert.strictEqual(mentions.length, 1, remark);
    assert.strictEqual(mentions[0].name, name, remark);
    assert.strictEqual(mentions[0].reason, 'Transfer-out', remark);
    assert.strictEqual(mentions[0].date, date, remark);
  });
});

test('departure: AI-emitted departure not doubled; re-extract deduped', () => {
  const successor = {
    title: 'Mr', name: 'TAM Ka-ho', from_post: 'ASO(2)', from_dept: 'GLD',
    to_post: 'SO(1)', to_dept: 'GLD', date: '04.01.2027',
    posting_notice: '9/2027', movementType: 'Posting', departureReason: '',
    remark: 'Vice Ms WONG Ka-yan, Karen who resigned with effect from 31.3.2027'
  };
  const aiDeparture = {
    title: 'Ms', name: 'WONG Ka-yan, Karen', from_post: 'SO(1)', from_dept: 'GLD',
    to_post: '', to_dept: '', date: '31.03.2027', posting_notice: '9/2027',
    movementType: 'Departure', departureReason: 'Resignation',
    remark: 'Extracted from remarks of PN 9/2027.'
  };
  // AI already emitted it: batch stays at 2 rows.
  assert.strictEqual(
    sync.synthesizeRemarkDepartures([successor, aiDeparture], []).length, 2);
  // Re-extracting the same notice against existing records: no new row.
  assert.strictEqual(
    sync.synthesizeRemarkDepartures([successor], [aiDeparture]).length, 1);
  // Existing departure under a different PN but same post + close date
  // (e.g. manually entered) also dedupes.
  const manual = Object.assign({}, aiDeparture,
    { posting_notice: '', date: '01.04.2027', remark: 'Resignation' });
  assert.strictEqual(
    sync.synthesizeRemarkDepartures([successor], [manual]).length, 1);
  // Predecessor with their own posting line in the batch: no synthesis.
  const ownLine = {
    title: 'Ms', name: 'WONG Ka-yan, Karen', from_post: 'SO(1)', from_dept: 'GLD',
    to_post: 'SO(9)', to_dept: 'HAD', date: '04.01.2027',
    posting_notice: '9/2027', movementType: 'Posting', departureReason: '',
    remark: 'Transfer'
  };
  assert.strictEqual(
    sync.synthesizeRemarkDepartures([successor, ownLine], []).length, 2);
});

test('departure: AI prompt + import wiring for remark-only departures (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('Remark-only departures'), 'prompt rule present');
  assert.ok(app.includes('NO line of their own'), 'prompt explains notice format');
  assert.ok(app.includes('assumed successor effective date'), 'prompt date assumption');
  assert.ok(app.includes('synthesizeRemarkDepartures(normalizedRows, records)'),
    'deterministic synthesis wired into import, deduped vs existing records');
  assert.ok(app.includes('_findAiImportIndex(normalized)'),
    'departure-aware upsert match');
});

test('date-fix: _remoteDate converts UTC instants to Hong Kong date (source + behaviour)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const start = app.indexOf('function _remoteDate(value)');
  assert.ok(start >= 0);
  const src = app.slice(start, app.indexOf('\n}\n', start) + 3);
  const ctx = {
    formatEffectiveDate: (v) => {
      const s = String(v);
      const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (iso) return iso[3] + '.' + iso[2] + '.' + iso[1];
      const dmy = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
      if (dmy) return dmy[1].padStart(2, '0') + '.' + dmy[2].padStart(2, '0') + '.' + dmy[3];
      return s;
    }
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  // 1 Apr 2027 00:00 HKT as serialised by older GAS.
  assert.strictEqual(ctx._remoteDate('2027-03-31T16:00:00.000Z'), '01.04.2027');
  assert.strictEqual(ctx._remoteDate('2027-04-01'), '01.04.2027', 'date-only unchanged');
  assert.strictEqual(ctx._remoteDate('1.4.2027'), '01.04.2027', 'text cell canonicalised padded');
  assert.strictEqual(ctx._remoteDate('18.04.2023'), '18.04.2023', 'canonical text unchanged');
  assert.ok(app.includes('sys_base_snapshot_hash'), 'drift hash stored');
  assert.ok(app.includes('_hashDrift'), 'revision shortcut gated on hash');
  assert.ok(app.includes('_manualSheetDrift'), 'same-revision retention gated on hash');
});

test('date-text 3t: format variants never patch Effective Date; instant normalises HKT; Excel serial', () => {
  // Base from Sheet text, local from ISO/dateISO: same calendar date.
  const base = { records: [rec({ date: '18.04.2023', version: 2 })] };
  const localSame = { records: [rec({ date: '18.04.2023', dateISO: '2023-04-18', version: 2 })] };
  assert.deepStrictEqual(sync.buildOps(base, localSame).ops, [],
    'dd.MM.yyyy vs ISO same date is not a change');
  const localRemark = { records: [rec({ date: '2023-04-18', remark: 'Edited', version: 2 })] };
  const built = sync.buildOps(base, localRemark);
  assert.strictEqual(built.ops.length, 1);
  assert.ok(!('Effective Date' in built.ops[0].patch),
    'unrelated edit must not patch the date: ' + JSON.stringify(built.ops[0].patch));
  // Instant from old GAS (HKT midnight) normalises to the HKT date.
  const snap = sync.normaliseSnapshot(
    { records: [rec({ date: '2023-04-17T16:00:00.000Z' })] });
  assert.strictEqual(snap.records[0].date, '2023-04-18');
  // Excel serial -> calendar date, timezone-free (extract helper).
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const start = app.indexOf('function _excelDateText(value)');
  assert.ok(start >= 0, '_excelDateText present');
  const src = app.slice(start, app.indexOf('\n}\n', start) + 3);
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  // Serial for 18 Apr 2023 (days since 1899-12-30).
  const serial = Math.round((Date.UTC(2023, 3, 18) - Date.UTC(1899, 11, 30)) / 86400000);
  assert.strictEqual(ctx._excelDateText(serial), '18.04.2023');
  assert.strictEqual(ctx._excelDateText('18.4.2023'), '18.4.2023', 'text passes through');
  assert.ok(app.includes("_excelDateText(item['生效日期']"), 'Excel import uses serial conversion');
});

test('force-resync: pre-hash baseline cannot shortcut sync (still-shifted recovery)', () => {
  // Hash-state truth table.
  assert.strictEqual(sync.syncHashState('', 'abc'), 'unknown', 'pre-3j baseline, no stored hash');
  assert.strictEqual(sync.syncHashState(null, 'abc'), 'unknown');
  assert.strictEqual(sync.syncHashState('old-format-hash', 'new-content-hash'), 'drift',
    'old GAS hash format vs 3.9 content hash');
  assert.strictEqual(sync.syncHashState('abc', ''), 'unavailable', 'old GAS without hash');
  assert.strictEqual(sync.syncHashState('abc', 'abc'), 'match');

  // Decision mirror of app.js gates: shortcut/retention only on match.
  const decide = (stored, remote, localDirty, sameSnapshot, forceFull) => {
    const state = sync.syncHashState(stored, remote);
    if (!forceFull && state === 'match') return 'revision-shortcut';
    // full canonical downloaded:
    if (!localDirty || sameSnapshot) return 'adopt-cloud';
    if (state === 'match' && !forceFull) return 'retain-local';
    return 'conflict-panel';
  };
  // Puk case: same revision, shifted local dates, clean vs baseline
  // (fingerprint was baselined on shifted data) -> full sync adopts Sheet.
  assert.strictEqual(decide('', 'sheet-hash', false, false, false), 'adopt-cloud');
  // Shifted local counts as dirty -> panel with counts, edits retained,
  // never silent same-revision retention.
  assert.strictEqual(decide('', 'sheet-hash', true, false, false), 'conflict-panel');
  // Old-format stored hash after GAS 3.9 deploy -> drift -> panel/adopt.
  assert.strictEqual(decide('old-format', 'new-hash', true, false, false), 'conflict-panel');
  assert.strictEqual(decide('old-format', 'new-hash', false, false, false), 'adopt-cloud');
  // Verified match keeps fast paths for genuine unsaved edits.
  assert.strictEqual(decide('h', 'h', true, false, false), 'revision-shortcut');
  // Manual 立即同步 (forceFull) always verifies: dirty -> panel even on match.
  assert.strictEqual(decide('h', 'h', true, false, true), 'conflict-panel');
  assert.strictEqual(decide('h', 'h', false, false, true), 'adopt-cloud');

  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.ok(app.includes("autoSyncFromGdrive(link, { forceFull: true })"),
    'manual sync forces full verification');
  assert.ok(app.includes('!_forceFullSync && _tabRevisionKnown'),
    'force sync skips revision pre-check');
  assert.ok(app.includes("syncHashState(_storedHash,"),
    'revision shortcut gated on hash match, unknown forces full sync');
  assert.ok(app.includes("syncHashState(_storedHash2, data.snapshotHash) !== 'match'"),
    'same-revision retention gated on hash match');
  assert.ok(app.includes("choice === 'keep'"), 'keep-local resolution preserves edits');
  assert.ok(html.includes("resolveSyncConflict('keep')"), 'keep-local button in panel');
});

test('force-resync: one-time 3k recovery sync regardless of hash state', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes("localStorage.getItem('sys_recovery_sync_3k')"),
    'upgrade forces one full canonical verification');
  assert.ok(app.includes('|| _recoverySync'), 'recovery joins forceFull gate');
  // Flag set only after canonical processed (adopt + panel), not on fetch
  // failure, so recovery retries until it actually verifies.
  assert.strictEqual(app.split("localStorage.setItem('sys_recovery_sync_3k', '1')").length - 1, 3,
    'flag set on adopt, panel and force-download paths only');
});


test('3l diagnostics + force download cloud wiring', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const idx = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const boot = fs.readFileSync(path.join(__dirname, 'login-bootstrap.js'), 'utf8');
  assert.ok(boot.includes("'4n-20261223'") && idx.includes('login-bootstrap.js?v=4n-20261223'));
  assert.ok(boot.includes('window.__postgldAssetVersion = ASSET_VERSION'));
  assert.ok(idx.includes('id="syncDiagStatus"') && idx.includes('forceDownloadCloud()'));
  assert.ok(app.includes('async function forceDownloadCloud()'));
  assert.ok(app.includes("url.searchParams.set('mode', 'canonical')"));
  assert.ok(app.includes('_recordSyncDiag(\'force-download\', \'adopted\''));
  assert.ok(app.includes("'conflict-panel'") && app.includes("'no-download'"));
  assert.ok(app.includes('sys_recovery_sync_3k'));
});

test('3m records-reconcile settings wiring: dry-run gates apply, force sync after', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const idx = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.ok(idx.includes('id="compareRecordsBtn"') && idx.includes('比對 Records 日期'));
  assert.ok(idx.includes('id="applyRecordsDatesBtn"') && idx.includes('disabled'),
    'apply starts disabled until dry-run');
  assert.ok(idx.includes('id="recordsReconcileStatus"'));
  assert.ok(app.includes('async function compareRecordsDates()'));
  assert.ok(app.includes("action: 'compareRecords'"));
  assert.ok(app.includes('async function applyRecordsDates()'));
  assert.ok(app.includes("confirm: 'APPLY_RECORDS_DATES'"));
  assert.ok(app.includes('_recordsCompareResult.matchedDifferingDate'),
    'apply gated on dry-run result');
  assert.ok(app.includes('將修正 ') && app.includes('含糊配對'),
    'confirm dialog states count and ambiguous exclusion');
  assert.ok(app.includes('autoSyncFromGdrive(url, { forceFull: true })'),
    'force sync after apply');
  assert.ok(app.includes('deltaDistribution'), 'delta distribution rendered');
});

test('dismissal: keyed by movementId+rule+fingerprint, survives reorder, material change reappears', () => {
  const ctx = loadValidationEngine();
  const prior = { _movementId: 'p1', name: 'Miss AAA May', from_post: 'New appointee', from_dept: '',
    to_post: 'ASO(E1)', to_dept: 'GLD', date: '01.01.2024', remark: '', posting_notice: '1/2024' };
  const succ = { _movementId: 's1', name: 'Mr BBB Ken', from_post: 'New appointee', from_dept: '',
    to_post: 'ASO(E1)', to_dept: 'GLD', date: '02.01.2025', remark: '', posting_notice: '14/2024' };
  const first = ctx.validateAllRecords([prior, succ]);
  const issue = first.results[1].issues.find((i) => i.ruleId === 'C07');
  assert.ok(issue && issue.dismissalKey.startsWith('s1|C07|'), JSON.stringify(first.results[1]));
  assert.strictEqual(first.results[1].severity, 'error');
  const dismissals = { [issue.dismissalKey]: { movementId: 's1', ruleId: 'C07',
    fingerprint: issue.dismissalKey.split('|')[2] } };
  // Reordered array (sync adopt) — index-keyed override would miss/mispoint.
  const reordered = ctx.validateAllRecords([succ, prior], { dismissals });
  assert.strictEqual(reordered.results[0].severity, 'ok', 'dismissed after reorder');
  assert.ok(reordered.results[0].issues.find((i) => i.ruleId === 'C07').dismissed);
  assert.strictEqual(reordered.errorsBlocking, 0);
  // Material change: different prior holder -> different fingerprint -> reappears.
  const prior2 = Object.assign({}, prior, { _movementId: 'p2', name: 'Miss CCC Ann' });
  const changed = ctx.validateAllRecords([prior2, succ], { dismissals });
  assert.strictEqual(changed.results[1].severity, 'error', 'new counterpart reappears');
});

test('C07: immediate prior only; departure ends tenure; successor before departure is genuine', () => {
  const ctx = loadValidationEngine();
  const mk = (id, name, from, to, date, pn, extra) => Object.assign({
    _movementId: id, name, from_post: from, from_dept: from ? 'GLD' : '',
    to_post: to, to_dept: to ? 'GLD' : '', date, remark: '', posting_notice: pn }, extra || {});
  // A (no departure recorded) -> B -> B departs -> C: C must not error on A.
  const rows = [
    mk('a', 'AAA May', '', 'ASO(E1)', '01.01.2020', '1/2020'),
    mk('b', 'BBB Ken', '', 'ASO(E1)', '01.01.2022', '1/2022'),
    mk('bd', 'BBB Ken', 'ASO(E1)', '', '01.06.2024', '2/2024',
      { movementType: 'Departure', departureReason: 'Transfer-out' }),
    mk('c', 'CCC Ann', '', 'ASO(E1)', '01.01.2025', '1/2025')
  ];
  const r = ctx.validateAllRecords(rows);
  assert.ok(!r.results[3].issues.some((i) => i.ruleId === 'C07'),
    'immediate prior departed: ' + JSON.stringify(r.results[3].issues));
  // Successor starts BEFORE prior departure date: genuine overlap.
  const rows2 = [
    mk('a', 'AAA May', '', 'ASO(E1)', '01.01.2024', '1/2024'),
    mk('ad', 'AAA May', 'ASO(E1)', '', '04.03.2026', '1/2026',
      { movementType: 'Departure', departureReason: 'Transfer-out' }),
    mk('c', 'CCC Ann', '', 'ASO(E1)', '02.01.2025', '14/2024')
  ];
  const r2 = ctx.validateAllRecords(rows2);
  assert.ok(r2.results[2].issues.some((i) => i.ruleId === 'C07'),
    'successor before departure still errors');
  // Same-day successor after departure: clean.
  const rows3 = [
    mk('a', 'AAA May', '', 'ASO(E1)', '01.01.2024', '1/2024'),
    mk('ad', 'AAA May', 'ASO(E1)', '', '02.01.2025', '1/2025',
      { movementType: 'Departure', departureReason: 'Resignation' }),
    mk('c', 'CCC Ann', '', 'ASO(E1)', '02.01.2025', '14/2024')
  ];
  const r3 = ctx.validateAllRecords(rows3);
  assert.ok(!r3.results[2].issues.some((i) => i.ruleId === 'C07'), 'same-day successor clean');
});

test('dismissal delta: link op when supported, suppressed on old GAS, un-ignore deletes, feed folds', () => {
  const key = 's1|C07|abc123';
  const entry = { movementId: 's1', ruleId: 'C07', fingerprint: 'abc123', version: 0 };
  const base = { records: [rec()], validationDismissalsSupported: true };
  const local = { records: [rec()], validationDismissalsSupported: true,
    validationDismissals: { [key]: entry } };
  const built = sync.buildOps(base, local, { idGen: () => 'op-d' });
  const linkOps = built.ops.filter((o) => o.entityType === 'link');
  assert.strictEqual(linkOps.length, 1, JSON.stringify(built.ops));
  assert.strictEqual(linkOps[0].entityId, 'validation-dismissal|s1|C07:abc123');
  assert.deepStrictEqual(linkOps[0].patch,
    { Kind: 'validation-dismissal', FromId: 's1', ToId: 'C07:abc123' });
  // Old GAS: no dismissal ops (kept local until 3.11 deploy).
  const oldBuilt = sync.buildOps({ records: [rec()] },
    { records: [rec()], validationDismissals: { [key]: entry } },
    { idGen: () => 'op-d' });
  assert.ok(!oldBuilt.ops.some((o) => o.entityType === 'link'), 'suppressed on old GAS');
  // Un-ignore: delete op with base version.
  const base2 = { records: [rec()], validationDismissalsSupported: true,
    validationDismissals: { [key]: Object.assign({}, entry, { version: 2 }) } };
  const local2 = { records: [rec()], validationDismissalsSupported: true };
  const del = sync.buildOps(base2, local2, { idGen: () => 'op-d' })
    .ops.filter((o) => o.entityType === 'link');
  assert.strictEqual(del.length, 1);
  assert.strictEqual(del[0].kind, 'delete');
  assert.strictEqual(del[0].baseVersion, 2);
  // Change feed folds dismissal upsert + delete.
  const folded = sync.applyChangeOps(base, [
    { entityType: 'link', entityId: 'validation-dismissal|s1|C07:abc123',
      kind: 'upsert', newVersion: 1, patch: {} }]);
  assert.ok(folded.snapshot.validationDismissals[key], 'feed upsert folded');
  const folded2 = sync.applyChangeOps(folded.snapshot, [
    { entityType: 'link', entityId: 'validation-dismissal|s1|C07:abc123',
      kind: 'delete', newVersion: 2, patch: {} }]);
  assert.ok(!folded2.snapshot.validationDismissals[key], 'feed delete folded');
});

test('manual title: Movements Name registers title+bare name; variant change does not churn', () => {
  // New manual record: create op Name carries title.
  const created = sync.buildOps({ records: [] },
    { records: [rec({ _movementId: 'new1', name: 'KONG Tsun-yip', title: 'Mr' })] },
    { idGen: () => 'op-t' });
  const createOp = created.ops.find((o) => o.entityType === 'movement');
  assert.strictEqual(createOp.patch.Name, 'Mr KONG Tsun-yip');
  // Existing bare-Name row + known title: Name patch registers it.
  const base = { records: [rec({ _movementId: 'm9', name: 'KONG Tsun-yip', version: 1 })] };
  const local = { records: [rec({ _movementId: 'm9', name: 'KONG Tsun-yip', title: 'Mr', version: 1 })] };
  const built = sync.buildOps(base, local, { idGen: () => 'op-t' });
  const movOp = built.ops.find((o) => o.entityType === 'movement');
  assert.ok(movOp && movOp.patch.Name === 'Mr KONG Tsun-yip', JSON.stringify(built.ops));
  // Miss -> Ms on existing titled row: no movement Name churn.
  const base2 = { records: [rec({ _movementId: 'm9', name: 'Miss CHAN Wai-man', version: 1 })] };
  const local2 = { records: [rec({ _movementId: 'm9', name: 'CHAN Wai-man', title: 'Ms', version: 1 })] };
  const built2 = sync.buildOps(base2, local2, { idGen: () => 'op-t' });
  assert.ok(!built2.ops.some((o) => o.entityType === 'movement'),
    'variant title change is not a movement op: ' + JSON.stringify(built2.ops));
});

test('app wiring: keyed dismissals, legacy index migration, per-issue ignore (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('sys_validation_dismissals_pro'));
  assert.ok(app.includes('dismissals: _validationDismissals'));
  assert.ok(app.includes('_mergeRemoteDismissals'));
  assert.ok(app.includes('legacy index-keyed overrides -> keyed dismissals'));
  assert.ok(app.includes('_issueQuickIgnore(\\\'') || app.includes('_issueQuickIgnore('));
  assert.ok(!/_adminOverrides\[String\(r\.index\)\] = true/.test(app),
    'no new index-keyed overrides');
  assert.ok(app.includes("title: _normaliseTitle(r.title) || _personTitle(r.name)"),
    'snapshot record carries title for Name registration');
});

test('C07: notice-level superseded-by link does not erase tenure chain', () => {
  const ctx = loadValidationEngine();
  const mk = (id, name, fp, fd, tp, td, date, pn, extra) => Object.assign({
    _movementId: id, name, from_post: fp, from_dept: fd, to_post: tp, to_dept: td,
    date, remark: '', posting_notice: pn }, extra || {});
  // A in 2021; A out + B in same day 2023 (PN 5/2023 carries a notice-level
  // superseded-by link); B out + C in same day 2026. No C07 anywhere.
  const rows = [
    mk('a-in', 'Mr AAA One', 'New appointee', '', 'ASO(T)2', 'FSD', '14.10.2021', '9/2021'),
    mk('a-out', 'Mr AAA One', 'ASO(T)2', 'FSD', 'ASO(P)A', 'EMSD', '25.09.2023', '5/2023',
      { noticeStatus: 'valid', noticeSupersededBy: 'notice-x' }),
    mk('b-in', 'Mr BBB Two', 'ASO(Admin)', 'C&ED', 'ASO(T)2', 'FSD', '25.09.2023', '5/2023',
      { noticeStatus: 'valid', noticeSupersededBy: 'notice-x' }),
    mk('b-out', 'Mr BBB Two', 'ASO(T)2', 'FSD', 'ASO(AM)GS', 'HKPO', '14.09.2026', '6/2026'),
    mk('c-in', 'Mr CCC Three', 'ASO(HD)', 'GLD', 'ASO(T)2', 'FSD', '14.09.2026', '6/2026')
  ];
  const r = ctx.validateAllRecords(rows);
  r.results.forEach((res, i) => assert.ok(
    !res.issues.some((x) => x.ruleId === 'C07' && /overlapping/.test(x.message)),
    rows[i]._movementId + ' ' + JSON.stringify(res.issues)));
  // Genuine whole-notice supersession (status superseded) still inactive:
  // B-in superseded-status + A-out superseded-status => C errors naming A.
  const rows2 = rows.map((row) => row.posting_notice === '5/2023'
    ? Object.assign({}, row, { noticeStatus: 'superseded' }) : row);
  const r2 = ctx.validateAllRecords(rows2);
  assert.ok(r2.results[4].issues.some((x) => x.ruleId === 'C07' && /AAA One/.test(x.message)),
    'status-superseded chain still errors: ' + JSON.stringify(r2.results[4].issues));
});

test('C07: no-pay leave to another post ends tenure; same-post no-pay leave does not', () => {
  const ctx = loadValidationEngine();
  const mk = (id, name, fp, fd, tp, td, date, pn, remark) => ({
    _movementId: id, name, from_post: fp, from_dept: fd, to_post: tp, to_dept: td,
    date, remark: remark || '', posting_notice: pn });
  const c07 = (r, i) => r.results[i].issues.filter(
    (x) => x.ruleId === 'C07' && /overlapping/.test(x.message));
  // Reported chain (fictionalised): A in 2017 (no out recorded), B in 2022,
  // B out on no-pay leave to a DIFFERENT post/dept + C in same day 2025.
  // Only B-in errors (naming A, genuine data gap); C-in must be clean.
  const rows = [
    mk('a-in', 'Mr AAA One', 'New appointee', '', 'ASO(SV-IA)', 'GLD', '10.11.2017', '11/2017'),
    mk('b-in', 'Mr BBB Two', 'ASO(Proc1)', 'C&ED', 'ASO(SV-IA)', 'GLD', '22.08.2022', '6/2022', 'To fill a vacant post'),
    mk('b-out', 'Mr BBB Two', 'ASO(SV-IA)', 'GLD', 'SO(CAC)', 'ICAC', '16.06.2025', '8/2025', 'On no pay leave to ICAC'),
    mk('c-in', 'Ms CCC Three', 'ASO', 'CEDD', 'ASO(SV-IA)', 'GLD', '16.06.2025', '8/2025', 'Vice Mr BBB Two')
  ];
  const r = ctx.validateAllRecords(rows);
  assert.ok(c07(r, 1).some((x) => /AAA One/.test(x.message)),
    'genuine gap still errors on B-in: ' + JSON.stringify(r.results[1].issues));
  assert.strictEqual(c07(r, 3).length, 0,
    'same-day successor after no-pay-leave-out is clean: ' + JSON.stringify(r.results[3].issues));
  // No-pay leave staying in the same post does NOT end tenure.
  const rows2 = [
    mk('a-in', 'Mr AAA One', '', '', 'ASO(SV-IA)', 'GLD', '01.01.2020', '1/2020'),
    mk('a-npl', 'Mr AAA One', 'ASO(SV-IA)', 'GLD', 'ASO(SV-IA)', 'GLD', '01.06.2021', '2/2021', 'On no pay leave from 1.6.2021.'),
    mk('b-in', 'Mr BBB Two', '', '', 'ASO(SV-IA)', 'GLD', '01.07.2021', '3/2021')
  ];
  assert.ok(c07(ctx.validateAllRecords(rows2), 2).length > 0,
    'same-post no-pay leave still overlaps');
  // Successor BEFORE the no-pay-leave-out date: genuine overlap.
  const rows3 = [
    mk('b-in', 'Mr BBB Two', '', '', 'ASO(SV-IA)', 'GLD', '22.08.2022', '6/2022'),
    mk('b-out', 'Mr BBB Two', 'ASO(SV-IA)', 'GLD', 'SO(CAC)', 'ICAC', '16.06.2025', '8/2025', 'On no pay leave to ICAC'),
    mk('c-in', 'Ms CCC Three', '', '', 'ASO(SV-IA)', 'GLD', '01.06.2025', '7/2025')
  ];
  assert.ok(c07(ctx.validateAllRecords(rows3), 2).length > 0,
    'successor before no-pay-leave-out still errors');
});

test('C02/C03: acting and no-appointment rows are not substantive holders', () => {
  const ctx = loadValidationEngine();
  const mk = (id, name, fp, tp, remark) => ({
    _movementId: id, name, from_post: fp, from_dept: 'GLD', to_post: tp, to_dept: 'GLD',
    date: '01.02.2027', remark: remark || '', posting_notice: '1/2027' });
  const codes = (r, i) => r.results[i].issues.map((x) => x.ruleId);
  // Cease-acting + same-day substantive successor: no multi-holder error.
  let r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', 'ASO(X)', 'ASO(X)', 'To cease acting as ASO(X)'),
    mk('b', 'Ms BBB Two', 'ASO(Y)', 'ASO(X)', 'Vice Mr AAA One')]);
  assert.ok(!codes(r, 0).includes('C03') && !codes(r, 1).includes('C03'),
    'cease-acting + successor: ' + JSON.stringify(r.results.map((x) => x.issues)));
  // Acting holder alongside the substantive holder: normal, no C03.
  r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', 'ASO(Y)', 'ASO(X)', 'To act as ASO(X)'),
    mk('b', 'Ms BBB Two', 'ASO(Z)', 'ASO(X)', '')]);
  assert.ok(!codes(r, 0).includes('C03') && !codes(r, 1).includes('C03'),
    'acting + substantive: ' + JSON.stringify(r.results.map((x) => x.issues)));
  // Same person: substantive post + acting appointment same day, no C02.
  r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', 'ASO(Z)', 'SO(Y)', ''),
    mk('b', 'Mr AAA One', 'SO(Y)', 'ASO(X)', 'To act as ASO(X)')]);
  assert.ok(!codes(r, 0).includes('C02') && !codes(r, 1).includes('C02'),
    'substantive + acting same person: ' + JSON.stringify(r.results.map((x) => x.issues)));
  // Same person: cease-acting + substantive elsewhere same day, no C02.
  r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', 'ASO(X)', 'ASO(X)', 'To cease acting as ASO(X)'),
    mk('b', 'Mr AAA One', 'ASO(X)', 'SO(Y)', '')]);
  assert.ok(!codes(r, 0).includes('C02') && !codes(r, 1).includes('C02'),
    'cease-acting + substantive same person: ' + JSON.stringify(r.results.map((x) => x.issues)));
  // Genuine conflicts still error: two substantive holders, and one
  // person with two substantive posts, same day.
  r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', 'ASO(Y)', 'ASO(X)', ''),
    mk('b', 'Ms BBB Two', 'ASO(Z)', 'ASO(X)', ''),
    mk('c', 'Mr AAA One', 'ASO(Y)', 'SO(W)', '')]);
  assert.ok(codes(r, 0).includes('C03') && codes(r, 1).includes('C03'),
    'two substantive holders still C03');
  assert.ok(codes(r, 0).includes('C02') && codes(r, 2).includes('C02'),
    'two substantive posts still C02');
});

test('post retitle: chain, cycle guard, aliases, delta ops + old-GAS suppression', () => {
  const links = {
    'ASO(Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD', effectiveDate: '2024-04-01' },
    'ASO(Jud)||JUD': { retitledToKey: 'ASO(J)||JUD' }
  };
  assert.strictEqual(sync.canonicalPostKey('ASO(Judiciary)||JUD', links), 'ASO(J)||JUD');
  assert.deepStrictEqual(sync.postRetitleChain('ASO(Judiciary)||JUD', links),
    ['ASO(Judiciary)||JUD', 'ASO(Jud)||JUD', 'ASO(J)||JUD']);
  assert.ok(sync.postRetitleAliases('ASO(J)||JUD', links).includes('ASO(Judiciary)||JUD'),
    'search aliases reach back through the chain');
  assert.strictEqual(sync.validatePostRetitleLink(links, 'ASO(J)||JUD', 'ASO(Judiciary)||JUD').ok, false, 'cycle rejected');
  const self = sync.validatePostRetitleLink(links, 'ASO(J)||JUD', 'ASO(J)||JUD');
  assert.strictEqual(self.ok, true); assert.strictEqual(self.samePost, true, 'exact self = same post, no link');
  const punct = sync.validatePostRetitleLink({}, 'ASO(A1)||GLD', 'ASO(A)1||GLD');
  assert.strictEqual(punct.ok, true); assert.strictEqual(punct.samePost, true, 'punctuation-only = same post, no link needed');
  assert.strictEqual(sync.validatePostRetitleLink(links, 'ASO(Judiciary)||JUD', 'ASO(X)||JUD').ok, false, 'already linked elsewhere');
  assert.strictEqual(sync.validatePostRetitleLink({}, 'ASO(Judiciary)||JUD', 'ASO(Jud)||JUD').ok, true, 'genuine rename still linkable');
  // Delta op emitted only when server support proven.
  const base = { records: [], postRetitleLinks: {}, postRetitleSupported: true };
  const local = { records: [], postRetitleLinks: { 'ASO(Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD', effectiveDate: '2025-01-01' } }, postRetitleSupported: true };
  const ops = sync.buildOps(base, local).ops.filter((o) => o.entityType === 'link');
  assert.strictEqual(ops.length, 1);
  assert.strictEqual(ops[0].patch.Kind, 'post-retitle');
  assert.strictEqual(ops[0].patch.EffectiveDate, '2025-01-01');
  const oldGas = sync.buildOps({ records: [], postRetitleLinks: {} }, local).ops
    .filter((o) => o.entityType === 'link');
  assert.strictEqual(oldGas.length, 0, 'suppressed until GAS 3.12 proven');
  // Unlink = delete op; change-feed apply restores/removes.
  const del = sync.buildOps(local, base).ops.filter((o) => o.entityType === 'link');
  assert.strictEqual(del.length, 1); assert.strictEqual(del[0].kind, 'delete');
  const applied = sync.applyChangeOps(base, [{ entityType: 'link', kind: 'upsert',
    entityId: ops[0].entityId, patch: ops[0].patch, newVersion: 1 }]).snapshot;
  assert.strictEqual(applied.postRetitleLinks['ASO(Judiciary)||JUD'].retitledToKey, 'ASO(Jud)||JUD');
  assert.strictEqual(applied.postRetitleSupported, true);
});

test('post retitle: tenure continuity across titles in validation', () => {
  const ctx = loadValidationEngine();
  const links = { 'ASO(Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD' } };
  const mk = (id, name, fp, fd, tp, td, date, pn) => ({ _movementId: id, name,
    from_post: fp, from_dept: fd, to_post: tp, to_dept: td, date, remark: '', posting_notice: pn });
  const c07 = (r, i) => r.results[i].issues.filter((x) => x.ruleId === 'C07');
  // Holder in under old title, out under old, successor in under new: clean.
  let r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'ASO(Judiciary)', 'JUD', '01.01.2022', '1/2022'),
    mk('a-out', 'Mr AAA One', 'ASO(Judiciary)', 'JUD', 'SO(X)', 'GLD', '01.04.2024', '2/2024'),
    mk('b-in', 'Ms BBB Two', '', '', 'ASO(Jud)', 'JUD', '01.04.2024', '2/2024')
  ], { postRetitleLinks: links });
  assert.strictEqual(c07(r, 2).length, 0, 'successor into new title clean: ' + JSON.stringify(r.results[2].issues));
  // Never out: successor into new title still errors naming prior holder.
  r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'ASO(Judiciary)', 'JUD', '01.01.2022', '1/2022'),
    mk('b-in', 'Ms BBB Two', '', '', 'ASO(Jud)', 'JUD', '01.04.2024', '2/2024')
  ], { postRetitleLinks: links });
  assert.ok(c07(r, 1).length > 0 && /AAA/.test(c07(r, 1)[0].message), 'genuine overlap across titles errors');
  // Without the link, old/new are distinct posts (no error either way here,
  // and same title different dept stays distinct when linked elsewhere).
  r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'ASO(Judiciary)', 'JUD', '01.01.2022', '1/2022'),
    mk('b-in', 'Ms BBB Two', '', '', 'ASO(Jud)', 'OTHER', '01.04.2024', '2/2024')
  ], { postRetitleLinks: links });
  assert.strictEqual(c07(r, 1).length, 0, 'same title different dept distinct');
  // & is meaningful: SO(SD) holder never out does not block SO(S&D)
  // successor, but does block an SO(SD) successor.
  r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'SO(SD)', 'GLD', '01.01.2022', '1/2022'),
    mk('b-in', 'Ms BBB Two', '', '', 'SO(S&D)', 'GLD', '01.04.2024', '2/2024')
  ]);
  assert.strictEqual(c07(r, 1).length, 0, 'SO(S&D) is a different post from SO(SD)');
  r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'SO(SD)', 'GLD', '01.01.2022', '1/2022'),
    mk('b-in', 'Ms BBB Two', '', '', 'SO(SD)', 'GLD', '01.04.2024', '2/2024')
  ]);
  assert.ok(c07(r, 1).length > 0, 'same SO(SD) overlap still errors');
});

test('post identity: punctuation/space variants merge, boundaries and dept stay distinct', () => {
  assert.strictEqual(sync.postIdentityKey('ASO(A1)||GLD'), 'ASOA1||GLD');
  assert.ok(sync.samePostIdentity('ASO(A1)||GLD', 'ASO(A)1||GLD'));
  assert.ok(!sync.samePostIdentity('SO(S&D)||GLD', 'SO(SD)||GLD'),
    '& is meaningful: SO(SD) and SO(S&D) are different posts');
  assert.ok(sync.samePostIdentity('ASO(P&IA)||GLD', 'ASO(P&I)A||GLD'),
    'parenthesis placement around & still merges');
  assert.ok(!sync.samePostIdentity('SO(LF/D)||GLD', 'SO(LFD)||GLD'),
    '/ is meaningful');
  assert.ok(sync.samePostIdentity('ASO(PM-2)||GLD', 'ASO(PM)2||GLD'),
    'hyphen is formatting only');
  assert.ok(!sync.samePostIdentity('SO||C&SD', 'SO||CSD'),
    '& in department is meaningful too');
  assert.ok(sync.samePostIdentity('SO||Plan D', 'SO||PlanD'));
  assert.ok(!sync.samePostIdentity('ASO(A1)||X', 'ASO(A)||1X'),
    'title/department boundary cannot collide');
  assert.ok(!sync.samePostIdentity('ASO(A1)||GLD', 'ASO(A1)||OTHER'),
    'same title in another department is another post');
  assert.ok(!sync.samePostIdentity('ASO(Judiciary)||JUD', 'ASO(Jud)||JUD'),
    'genuine rename is not punctuation-only');
  const links = { 'ASO(Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD' } };
  assert.ok(sync.samePostKey('ASO(Judiciary)||JUD', 'ASO(Jud)||JUD', links),
    'genuine rename merges only through the retitle link');
  assert.ok(sync.samePostKey('ASO(Judiciary)||JUD', 'ASO (Jud)||JUD', links),
    'link stored under one spelling resolves variants');
  // A stored punctuation-only link is ignored, not an error.
  assert.deepStrictEqual(sync.normalisePostRetitleLinks({
    'ASO(A1)||GLD': { retitledToKey: 'ASO(A)1||GLD' } }), {});
});

test('post identity: display spelling most recent, majority tie, retitle canonical', () => {
  const mk = (id, post, dept, date) => ({ _movementId: id, name: 'AAA One',
    from_post: '', from_dept: '', to_post: post, to_dept: dept, date,
    posting_notice: '1/2024', remark: '' });
  let display = sync.postDisplaySpellings([
    mk('a', 'ASO(A1)', 'GLD', '01.01.2022'),
    mk('b', 'ASO(A)1', 'GLD', '01.01.2024')]);
  assert.strictEqual(display['ASOA1||GLD'], 'ASO(A)1||GLD', 'most recent wins');
  display = sync.postDisplaySpellings([
    mk('a', 'ASO(A1)', 'GLD', '01.01.2024'),
    mk('b', 'ASO(A1)', 'GLD', '01.01.2024'),
    mk('c', 'ASO(A)1', 'GLD', '01.01.2024')]);
  assert.strictEqual(display['ASOA1||GLD'], 'ASO(A1)||GLD', 'majority breaks date tie');
  display = sync.postDisplaySpellings([
    mk('a', 'ASO(Jud)', 'JUD', '01.01.2024'),
    mk('b', 'ASO(Judiciary)', 'JUD', '01.01.2025')],
    { 'ASO(Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD' } });
  assert.strictEqual(display['ASOJUD||JUD'], 'ASO(Jud)||JUD',
    'latest old-title mention does not resurrect the old display title');
});

test('post identity: snapshot maps merge variants; obsolete and role note survive', () => {
  const records = [
    { _movementId: 'a', name: 'AAA One', from_post: '', from_dept: '',
      to_post: 'ASO(A1)', to_dept: 'GLD', date: '01.01.2022',
      posting_notice: '1/2022', remark: '' },
    { _movementId: 'b', name: 'BBB Two', from_post: 'ASO(A1)', from_dept: 'GLD',
      to_post: 'SO(X)', to_dept: 'GLD', date: '01.01.2024',
      posting_notice: '1/2024', remark: '' },
    { _movementId: 'c', name: 'CCC Three', from_post: '', from_dept: '',
      to_post: 'ASO(A)1', to_dept: 'GLD', date: '01.01.2025',
      posting_notice: '1/2025', remark: '' }];
  const snap = sync.normaliseSnapshot({ records,
    roleNotes: { 'ASO(A1)||GLD': 'kept note' },
    overrides: { 'ASO(A1)||GLD': 'deleted' },
    postsMeta: {
      'ASO(A1)||GLD': { postId: 'p-old', version: 2, status: 'deleted' },
      'ASO(A)1||GLD': { postId: 'p-new', version: 3, status: 'active' } } });
  assert.deepStrictEqual(snap.roleNotes, { 'ASO(A)1||GLD': 'kept note' });
  assert.deepStrictEqual(snap.overrides, { 'ASO(A)1||GLD': 'deleted' },
    'obsolete mark on minority spelling applies to the merged post');
  assert.deepStrictEqual(Object.keys(snap.postsMeta), ['ASO(A)1||GLD']);
  assert.strictEqual(snap.postsMeta['ASO(A)1||GLD'].variantPostIds.length, 2);
  const restored = sync.normaliseSnapshot({ records,
    overrides: { 'ASO(A1)||GLD': 'deleted', 'ASO(A)1||GLD': 'active' },
    postsMeta: {
      'ASO(A1)||GLD': { postId: 'p-old', version: 2, status: 'deleted' },
      'ASO(A)1||GLD': { postId: 'p-new', version: 3, status: 'active' } } });
  assert.deepStrictEqual(restored.overrides, { 'ASO(A)1||GLD': 'active' },
    'explicit restore wins over stale variant deleted');
  assert.strictEqual(restored.postsMeta['ASO(A)1||GLD'].status, 'active');
  // Display-spelling flip / variant row list is not a content change.
  assert.strictEqual(
    sync.fingerprintSnapshot({ records: [],
      postsMeta: { 'ASO(A1)||GLD': { postId: 'p1', version: 2, status: 'active' } },
      roleNotes: { 'ASO(A1)||GLD': 'note' } }),
    sync.fingerprintSnapshot({ records: [],
      postsMeta: { 'ASO(A)1||GLD': { postId: 'p1', version: 9, status: 'active',
        variantPostIds: [{ postId: 'p1', version: 9 }, { postId: 'p2', version: 1 }] } },
      roleNotes: { 'ASO(A)1||GLD': 'note' } }));
});

test('post identity: buildOps converges variant rows with ordinary old-GAS post ops', () => {
  const base = { records: [],
    roleNotes: { 'ASO(A1)||GLD': 'old note' },
    postsMeta: {
      'ASO(A1)||GLD': { postId: 'p1', version: 2, status: 'active' },
      'ASO(A)1||GLD': { postId: 'p2', version: 5, status: 'active' } } };
  // Spelling flip alone: no delete+create, no title/department patch.
  const flipped = { records: [],
    roleNotes: { 'ASO(A)1||GLD': 'old note' },
    postsMeta: { 'ASO(A)1||GLD': { postId: 'p2', version: 5, status: 'active',
      variantPostIds: [{ postId: 'p2', version: 5 }, { postId: 'p1', version: 2 }] } } };
  assert.deepStrictEqual(
    sync.buildOps(base, flipped).ops.filter((o) => o.entityType === 'post'), []);
  // Genuine shared-field change reaches every variant row, by its own
  // baseVersion, as plain post upserts (GAS 3.11/3.12 compatible).
  const changed = { records: [],
    roleNotes: { 'ASO(A)1||GLD': 'new note' },
    overrides: { 'ASO(A)1||GLD': 'deleted' },
    postsMeta: { 'ASO(A)1||GLD': { postId: 'p2', version: 5, status: 'deleted',
      variantPostIds: [{ postId: 'p2', version: 5 }, { postId: 'p1', version: 2 }] } } };
  const ops = sync.buildOps(base, changed).ops.filter((o) => o.entityType === 'post');
  assert.deepStrictEqual(ops.map((o) => o.entityId).sort(), ['p1', 'p2']);
  assert.deepStrictEqual(Object.fromEntries(ops.map((o) => [o.entityId, o.baseVersion])),
    { p1: 2, p2: 5 });
  ops.forEach((o) => {
    assert.strictEqual(o.kind, 'upsert');
    assert.strictEqual(o.patch.Status, 'deleted');
    assert.strictEqual(o.patch['Role Note'], 'new note');
    assert.ok(!('Post Title' in o.patch) && !('Department' in o.patch),
      'variant spelling itself is never rewritten');
  });
  // Restore converges both rows back to active.
  const restored = { records: [],
    roleNotes: { 'ASO(A)1||GLD': 'old note' },
    overrides: { 'ASO(A)1||GLD': 'active' },
    postsMeta: { 'ASO(A)1||GLD': { postId: 'p2', version: 5, status: 'active',
      variantPostIds: [{ postId: 'p2', version: 5 }, { postId: 'p1', version: 2 }] } } };
  const restoreOps = sync.buildOps(changed, restored).ops
    .filter((o) => o.entityType === 'post');
  assert.deepStrictEqual(restoreOps.map((o) => o.entityId).sort(), ['p1', 'p2']);
  restoreOps.forEach((o) => assert.strictEqual(o.patch.Status, 'active'));
});

test('post identity: validation continuity across spellings, genuine conflicts remain', () => {
  const ctx = loadValidationEngine();
  const mk = (id, name, fp, fd, tp, td, date, pn) => ({ _movementId: id, name,
    from_post: fp, from_dept: fd, to_post: tp, to_dept: td, date,
    remark: '', posting_notice: pn });
  const codes = (r, i) => r.results[i].issues.map((x) => x.ruleId);
  // In under one spelling, out under the other, successor clean.
  let r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'ASO(A1)', 'GLD', '01.01.2022', '1/2022'),
    mk('a-out', 'Mr AAA One', 'ASO(A)1', 'GLD', 'SO(X)', 'GLD', '01.04.2024', '2/2024'),
    mk('b-in', 'Ms BBB Two', '', '', 'ASO(A1)', 'GLD', '01.04.2024', '2/2024')]);
  assert.ok(!codes(r, 2).includes('C07'), 'successor clean: ' + JSON.stringify(r.results[2].issues));
  // Genuine two substantive holders across spellings still C03.
  r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', '', '', 'ASO(A1)', 'GLD', '01.04.2024', '2/2024'),
    mk('b', 'Ms BBB Two', '', '', 'ASO(A)1', 'GLD', '01.04.2024', '2/2024')]);
  assert.ok(codes(r, 0).includes('C03') && codes(r, 1).includes('C03'),
    'two holders across spellings still C03');
  // Same person to spelling variants same day is one post, not C02;
  // to a genuinely different post still C02.
  r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', '', '', 'ASO(A1)', 'GLD', '01.04.2024', '2/2024'),
    mk('b', 'Mr AAA One', '', '', 'ASO(A)1', 'GLD', '01.04.2024', '2/2024')]);
  assert.ok(!codes(r, 0).includes('C02') && !codes(r, 1).includes('C02'),
    'same person, spelling variants: no C02');
  r = ctx.validateAllRecords([
    mk('a', 'Mr AAA One', '', '', 'ASO(A1)', 'GLD', '01.04.2024', '2/2024'),
    mk('b', 'Mr AAA One', '', '', 'SO(X)', 'GLD', '01.04.2024', '2/2024')]);
  assert.ok(codes(r, 0).includes('C02') && codes(r, 1).includes('C02'),
    'same person, two real posts: C02 remains');
  // Department spacing variants merge for tenure.
  r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'SO', 'PlanD', '01.01.2022', '1/2022'),
    mk('a-out', 'Mr AAA One', 'SO', 'Plan D', 'SO(X)', 'GLD', '01.04.2024', '2/2024'),
    mk('b-in', 'Ms BBB Two', '', '', 'SO', 'PlanD', '01.04.2024', '2/2024')]);
  assert.ok(!codes(r, 2).includes('C07'), 'dept spacing successor clean');
  // Judiciary/Jud distinct without a link.
  r = ctx.validateAllRecords([
    mk('a-in', 'Mr AAA One', '', '', 'ASO(Judiciary)', 'JUD', '01.01.2022', '1/2022'),
    mk('b-in', 'Ms BBB Two', '', '', 'ASO(Jud)', 'JUD', '01.04.2024', '2/2024')]);
  assert.ok(!codes(r, 1).includes('C07'), 'genuine rename distinct without link');
});

test('post identity: occupancy one entry, display spelling, timeline originals, obsolete', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, RegExp, Map, Set,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {},
    roleNotes: { 'ASO(A1)||GLD': 'kept note' },
    postOverrides: { 'ASO(A1)||GLD': 'deleted' }, records: [] };
  vm.createContext(ctx);
  ['remark-parser.js', 'data-model.js', 'validation-engine.js', 'as-of-date-engine.js']
    .forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx));
  ctx.seedCanonicalFromFlat([
    { _movementId: 'a1', name: 'AAA One', from_post: '', from_dept: '',
      to_post: 'ASO(A1)', to_dept: 'GLD', date: '01.01.2022', posting_notice: '1/2022', remark: '' },
    { _movementId: 'a2', name: 'AAA One', from_post: 'ASO(A)1', from_dept: 'GLD',
      to_post: 'SO(X)', to_dept: 'GLD', date: '01.04.2024', posting_notice: '2/2024', remark: '' },
    { _movementId: 'b1', name: 'BBB Two', from_post: '', from_dept: '',
      to_post: 'ASO(A)1', to_dept: 'GLD', date: '01.04.2024', posting_notice: '2/2024', remark: '' },
    { _movementId: 'c1', name: 'CCC Three', from_post: '', from_dept: '',
      to_post: 'SO', to_dept: 'PlanD', date: '01.01.2023', posting_notice: '3/2023', remark: '' },
    { _movementId: 'c2', name: 'CCC Three', from_post: 'SO', from_dept: 'Plan D',
      to_post: 'SO(Y)', to_dept: 'GLD', date: '01.04.2024', posting_notice: '2/2024', remark: '' },
    { _movementId: 'd1', name: 'DDD Four', from_post: '', from_dept: '',
      to_post: 'SO', to_dept: 'Plan D', date: '01.04.2024', posting_notice: '2/2024', remark: '' }]);
  const rows = ctx.occupancyToRows(ctx.getOccupancySnapshot('20240501'), 'to_post', 'asc');
  const aso = rows.filter((r) => /^ASO/.test(r.to_post));
  assert.strictEqual(aso.length, 1, 'one merged current entry: ' + JSON.stringify(aso));
  assert.strictEqual(aso[0].to_post, 'ASO(A)1', 'most recent spelling displayed');
  assert.ok(/BBB/.test(aso[0].name), 'successor holds merged post');
  const todayRows = ctx.occupancyToRows(ctx.getCurrentOccupancy(), 'to_post', 'asc')
    .filter((r) => /^ASO/.test(r.to_post));
  assert.strictEqual(todayRows.length, 1);
  assert.strictEqual(todayRows[0].isDeleted, true,
    'obsolete mark keyed by old spelling still applies');
  const plan = rows.filter((r) => r.to_post === 'SO' && /Plan/.test(r.to_dept));
  assert.strictEqual(plan.length, 1, 'department spacing variants one entry');
  assert.ok(/DDD/.test(plan[0].name));
  const early = ctx.occupancyToRows(ctx.getOccupancySnapshot('20230101'), 'to_post', 'asc')
    .filter((r) => /^ASO/.test(r.to_post));
  assert.strictEqual(early.length, 1);
  assert.strictEqual(early[0].to_post, 'ASO(A1)',
    'as-of display does not leak future spelling');
  assert.ok(/AAA/.test(early[0].name));
  const timeline = ctx.getPostTimeline('ASO(A1)||GLD');
  assert.strictEqual(timeline.length, 3, 'timeline asked under either spelling');
  assert.ok(timeline.some((t) => t.toPost === 'ASO(A1)'));
  assert.ok(timeline.some((t) => t.fromPost === 'ASO(A)1'),
    'timeline rows keep original movement spelling');
  const noted = Object.values(ctx.PostStore)
    .filter((p) => /^ASO\(A/.test(p.title || ''));
  assert.ok(noted.some((p) => p.roleNote === 'kept note'),
    'role note keyed by old spelling still applies');
});

test('post identity: search and Excel Posts wiring (source assertions)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('function _searchMatches'), 'identity-insensitive search helper');
  assert.ok(app.includes('_searchIdentityText'), 'search query normalised like identity');
  assert.ok(app.includes('canonicalPostMaps'), 'remote Posts rows merged by identity');
  assert.ok(app.includes('_canonicalPostIdentity(k)'),
    'Excel Posts export dedupes by canonical identity');
  assert.ok(app.includes('samePost: true') || app.includes('samePost'),
    'retitle same-post no-op handled in UI');
});

test('post timeline: landing only across retitle chain, leaving excluded', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const start = app.indexOf('function _getMemoHistoryRows()');
  const block = app.slice(start, app.indexOf('// Identity-keyed validation lookup', start));
  assert.ok(block.includes("historyTarget.type === 'role'"), 'role filter present');
  assert.ok(block.includes('getRoleKey(r.to_post, r.to_dept)'),
    'landing (to-post) matched through retitle canonicalisation');
  assert.ok(!block.includes('r.from_post'),
    'leaving entries (from-post = this post, incl. Departure) not shown');
  assert.ok(block.includes("historyTarget.type === 'name'"),
    'person timeline filter unchanged');
  // Fictionalised chain: landing under old/new alias canonicalises to the
  // same post; a leaving row's destination does not.
  const links = { 'ASO(Oldtown)||JUD': { retitledToKey: 'ASO(Old)||JUD' } };
  const target = sync.canonicalPostKey('ASO(Old)||JUD', links);
  assert.strictEqual(sync.canonicalPostKey('ASO(Oldtown)||JUD', links), target,
    'landing under old title shows');
  assert.strictEqual(sync.canonicalPostKey('ASO(Old)||JUD', links), target,
    'landing under new title shows');
  assert.notStrictEqual(sync.canonicalPostKey('SO(Elsewhere)||GLD', links), target,
    'leaving to another post does not show');
});

test('post identity: retitle edge variant spelling is no churn; id-less variant pairs', () => {
  const base = { records: [], postRetitleSupported: true,
    postRetitleLinks: { 'ASO(Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD', effectiveDate: '2024-04-01', version: 2 } } };
  const local = { records: [], postRetitleSupported: true,
    postRetitleLinks: { 'ASO (Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD', effectiveDate: '2024-04-01' } } };
  assert.deepStrictEqual(
    sync.buildOps(base, local).ops.filter((o) => o.entityType === 'link'), [],
    'same retitle edge under variant spelling emits no delete+upsert');
  const dated = { records: [], postRetitleSupported: true,
    postRetitleLinks: { 'ASO (Judiciary)||JUD': { retitledToKey: 'ASO(Jud)||JUD', effectiveDate: '2024-05-01' } } };
  const dateOps = sync.buildOps(base, dated).ops.filter((o) => o.entityType === 'link');
  assert.strictEqual(dateOps.length, 1);
  assert.strictEqual(dateOps[0].patch.FromId, 'ASO(Judiciary)||JUD',
    'date change upserts through stored spellings for old GAS');
  assert.strictEqual(dateOps[0].patch.EffectiveDate, '2024-05-01');
  // Id-less movement edited to a spelling variant pairs with the base
  // row (precise unsupported) instead of becoming a duplicate create.
  const baseRec = { _movementId: '', name: 'AAA One', from_post: '',
    from_dept: '', to_post: 'ASO(A1)', to_dept: 'GLD', date: '01.01.2024',
    posting_notice: '1/2024', remark: 'original' };
  const localRec = Object.assign({}, baseRec,
    { to_post: 'ASO(A)1', remark: 'edited' });
  const built = sync.buildOps({ records: [baseRec] }, { records: [localRec] });
  assert.ok(!built.ops.some((o) => o.entityType === 'movement' && o.kind === 'upsert'),
    'no duplicate movement create: ' + JSON.stringify(built.ops));
  assert.ok(built.unsupportedDetails.some((d) => d.kind === 'idless-movement-edit'));
});


test('obsolete tag: dept cards grey + pill, listings tagged, current already', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  // Helper uses the same _isPostObsolete source as the focus badge
  // (spelling-variant / retitle-alias aware).
  assert.ok(app.includes('function _obsoleteTagHtml(key)'));
  assert.ok(app.includes("if (!key || key === '||' || !_isPostObsolete(key)) return '';"));
  assert.ok(app.includes('已撤銷 (Obsolete)</span>'));
  // Dept rows carry the flag; card greys out, holder still shown.
  assert.ok(app.includes('clone.isObsolete = _isPostObsolete(cParts.title'));
  assert.ok(app.includes("drObsolete ? 'bg-slate-50 border-slate-200' : dr.isVacant ? 'bg-amber-50 border-amber-200' : 'bg-emerald-50 border-emerald-100'"), 'dept card states');
  assert.ok(app.includes('_obsoleteTagHtml(dr.to_post'));
  assert.ok(app.includes('現職人員：'), 'holder info still shown on obsolete card');
  // Database (desktop+mobile) and history route post cells tagged.
  assert.strictEqual((app.match(/_obsoleteTagHtml\(getRoleKey\(r\.from_post/g) || []).length, 2);
  assert.strictEqual((app.match(/_obsoleteTagHtml\(getRoleKey\(r\.to_post/g) || []).length, 2);
  assert.ok(app.includes('_obsoleteTagHtml(getRoleKey(r2.from_post'));
  assert.ok(app.includes('_obsoleteTagHtml(getRoleKey(r2.to_post'));
  // Current register already flags obsolete in the name column.
  assert.ok(app.includes('r.isDeleted') && app.includes('rc.isDeleted'));
});

// ---- 現任 avatar grid: rank parsing + dept/rank filters (3w) ----
test('postRankOf: exact-prefix ranks, SO never swallows SSO/CSO/PSO', () => {
  assert.strictEqual(sync.postRankOf('ASO(Dental)1'), 'ASO');
  assert.strictEqual(sync.postRankOf('ASO(A)1'), 'ASO');
  assert.strictEqual(sync.postRankOf('SO(S&D)'), 'SO');
  assert.strictEqual(sync.postRankOf('SO(PRU)'), 'SO');
  assert.strictEqual(sync.postRankOf('SSO(SD)'), 'SSO');
  assert.strictEqual(sync.postRankOf('CSO(PA)'), 'CSO');
  assert.strictEqual(sync.postRankOf('PSO'), 'PSO');
  assert.strictEqual(sync.postRankOf('PSO(A)'), 'PSO');
  assert.strictEqual(sync.postRankOf('C'), 'C');
  assert.strictEqual(sync.postRankOf('C(GLD)'), 'C');
  assert.strictEqual(sync.postRankOf('aso(dental)2'), 'ASO');
  assert.strictEqual(sync.postRankOf('ASO-A1'), 'ASO');
  // Not ranks: leading letters run into a longer word.
  assert.strictEqual(sync.postRankOf('CSD'), '其他');
  assert.strictEqual(sync.postRankOf('SOA'), '其他');
  assert.strictEqual(sync.postRankOf('Director'), '其他');
  assert.strictEqual(sync.postRankOf(''), '其他');
  assert.strictEqual(sync.postRankOf(null), '其他');
});

test('filterCurrentRows: dept AND rank combine, empty = unrestricted', () => {
  const rows = [
    { name: 'A', to_post: 'ASO(Dental)', to_dept: 'DH' },
    { name: 'B', to_post: 'SO(SD)', to_dept: 'DH' },
    { name: 'C', to_post: 'SSO(SD)', to_dept: 'GLD' },
    { name: 'D', to_post: 'ASO(E1)', to_dept: 'GLD' },
    { name: '', to_post: 'CSO(PA)', to_dept: 'GLD', isVacant: true }
  ];
  assert.strictEqual(sync.filterCurrentRows(rows, {}).length, 5);
  assert.strictEqual(sync.filterCurrentRows(rows, { depts: [], ranks: [] }).length, 5);
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { depts: ['DH'] }).map(r => r.name), ['A', 'B']);
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { ranks: ['ASO'] }).map(r => r.name), ['A', 'D']);
  // SO filter must not pull in the SSO row.
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { ranks: ['SO'] }).map(r => r.name), ['B']);
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { ranks: ['SO', 'SSO', 'CSO'] }).map(r => r.name),
    ['B', 'C', '']);
  // AND across dept + rank; vacant rows stay filterable.
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { depts: ['GLD'], ranks: ['ASO'] }).map(r => r.name), ['D']);
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { depts: ['GLD'], ranks: ['CSO'] }).map(r => r.to_post),
    ['CSO(PA)']);
  assert.strictEqual(
    sync.filterCurrentRows(rows, { depts: ['DH'], ranks: ['CSO'] }).length, 0);
});

test('groupCurrentRowsByDept: dept A-Z, seniority-first tiles, blank dept last', () => {
  const rows = [
    { name: 'Zed', to_post: 'ASO(B)', to_dept: 'GLD' },
    { name: 'Ann', to_post: 'CSO(PA)', to_dept: 'GLD' },
    { name: 'Bob', to_post: 'SO(SD)', to_dept: 'DH' },
    { name: '', to_post: 'ASO(Dental)', to_dept: 'DH', isVacant: true },
    { name: 'Cat', to_post: 'ASO(Dental)1', to_dept: 'DH' },
    { name: 'Dan', to_post: 'SO(X)', to_dept: '' }
  ];
  const groups = sync.groupCurrentRowsByDept(rows);
  assert.deepStrictEqual(groups.map(g => g.dept), ['DH', 'GLD', '']);
  assert.deepStrictEqual(groups[0].rows.map(r => r.to_post),
    ['SO(SD)', 'ASO(Dental)', 'ASO(Dental)1']);
  assert.deepStrictEqual(groups[1].rows.map(r => r.to_post), ['CSO(PA)', 'ASO(B)']);
});

// ---- 現任 avatar tile: nickname pill replaces initials pill (3x) ----
test('avatar tile: nickname pill beside avatar, no initials, no name-line duplicate', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
  // Nickname comes from the same personNicknames source as elsewhere,
  // trimmed; empty nickname renders no pill at all.
  assert.ok(app.includes("_personMapGet(personNicknames, r.name)"));
  assert.ok(app.includes('function _tileAvatarHtml(name, nickname)'));
  assert.ok(app.includes("if (!nick) return avatar;"));
  assert.ok(app.includes('class="tile-nick-pill"'));
  // Initials pill is gone from the generic avatar.
  assert.ok(!app.includes('escapeHtml(initials)'));
  // Nickname not repeated in the tile name line.
  assert.ok(!app.includes('class="tile-nick"'));
  assert.ok(app.includes('avatar = _tileAvatarHtml(r.name, nick);'));
  // Long nicknames truncate instead of stretching the tile.
  assert.match(css, /\.tile-nick-pill \{[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.tile-nick-pill \{[^}]*white-space: nowrap/);
});

// ---- avatar grid audit (3y): dept identity + lazy/capped photos ----
test('dept identity: spelling variants merge, & stays significant, blank last', () => {
  const rows = [
    { name: 'A', to_post: 'SO(X)', to_dept: 'GovtLab', date: '01.01.2026' },
    { name: 'B', to_post: 'ASO(Y)', to_dept: 'Govt Lab', date: '02.01.2026' },
    { name: 'C', to_post: 'ASO(Z)', to_dept: 'Govt Lab', date: '01.06.2025' },
    { name: 'D', to_post: 'SO(P)', to_dept: 'GLD - HD', date: '03.01.2026' },
    { name: 'E', to_post: 'SO(Q)', to_dept: 'GLD-HD', date: '01.01.2026' },
    { name: 'F', to_post: 'SO(R)', to_dept: 'GLD-HD', date: '01.02.2026' },
    { name: 'G', to_post: 'SO(S)', to_dept: 'C&SD' },
    { name: 'H', to_post: 'SO(T)', to_dept: 'CSD' },
    { name: 'I', to_post: 'SO(U)', to_dept: '' }
  ];
  const infos = sync.deptDisplaySpellings(rows);
  assert.deepStrictEqual(infos.map(i => i.dept),
    ['C&SD', 'CSD', 'GLD-HD', 'Govt Lab', '']);
  assert.strictEqual(infos.find(i => i.dept === 'Govt Lab').count, 3);
  const groups = sync.groupCurrentRowsByDept(rows);
  assert.deepStrictEqual(groups.map(g => g.dept),
    ['C&SD', 'CSD', 'GLD-HD', 'Govt Lab', '']);
  assert.strictEqual(groups.find(g => g.dept === 'Govt Lab').rows.length, 3);
  // Persisted variant spelling still filters the merged department.
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { depts: ['GovtLab'] }).map(r => r.name),
    ['A', 'B', 'C']);
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { depts: ['Plan D'] }).length, 0);
  // & distinction: C&SD filter must not pull in CSD.
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { depts: ['C&SD'] }).map(r => r.name), ['G']);
  // Single '' dept value = blank-department rows only.
  assert.deepStrictEqual(
    sync.filterCurrentRows(rows, { depts: [''] }).map(r => r.name), ['I']);
});

test('photo fetch queue: concurrency cap, priority, rejection releases slot', async () => {
  const queue = sync.createPhotoFetchQueue(2);
  const started = [];
  const gates = {};
  const job = (id, priority) => queue.run(() => {
    started.push(id);
    return new Promise((resolve, reject) => { gates[id] = { resolve, reject }; });
  }, priority);
  const p1 = job('a', 1), p2 = job('b', 1), p3 = job('c', 1), pFull = job('full', 0);
  assert.deepStrictEqual(started, ['a', 'b']);
  assert.strictEqual(queue.activeCount(), 2);
  assert.strictEqual(queue.queuedCount(), 2);
  gates.a.resolve('A');
  assert.strictEqual(await p1, 'A');
  // Detail (priority 0) jumps ahead of the queued thumb.
  assert.deepStrictEqual(started, ['a', 'b', 'full']);
  gates.b.reject(new Error('boom'));
  await assert.rejects(p2, /boom/);
  assert.deepStrictEqual(started, ['a', 'b', 'full', 'c']);
  gates.full.resolve('F'); gates.c.resolve('C');
  assert.strictEqual(await pFull, 'F');
  assert.strictEqual(await p3, 'C');
  assert.strictEqual(queue.activeCount(), 0);
});

test('avatar photos: viewport-lazy observer + capped queue, no upfront fetch', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  // Placeholder rendering no longer fires a fetch per tile.
  assert.ok(!app.includes("setTimeout(function() { _ensurePersonPhoto(name, 'thumb'); }"));
  assert.ok(app.includes('_schedulePhotoScan();'));
  assert.ok(app.includes('new IntersectionObserver'));
  assert.ok(app.includes("rootMargin: '200px'"));
  // Detached placeholders pruned; sync invalidation rescans lazily.
  assert.ok(app.includes('if (!el.isConnected)'));
  assert.ok(app.includes('_rescanPendingPhotos();'));
  // Chunked inserts (grid/list/cards) observe each new slice.
  assert.ok((app.match(/_scanPendingPhotos\(\);/g) || []).length >= 3);
  // Network fetch capped at 6 via the pure queue; cache hits bypass it.
  assert.ok(app.includes('PostgldSync.createPhotoFetchQueue(6)'));
  assert.ok(app.includes('_photoFetchQueue.run(fetchPhoto, priority)'));
  // Blank-dept filter sentinel + identity option merge in filter bar.
  assert.ok(app.includes("var _CURRENT_DEPT_BLANK = '__blank_dept__';"));
  assert.ok(app.includes('PostgldSync.deptDisplaySpellings(rankOnly)'));
});

test('retitled/redeployed: incumbent holds destination, not vacant (PSO(Audit) case)', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, RegExp, Map, Set,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {}, records: [] };
  vm.createContext(ctx);
  ['remark-parser.js', 'data-model.js', 'validation-engine.js', 'as-of-date-engine.js']
    .forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx));
  ctx.seedCanonicalFromFlat([
    { _movementId: 'r1', name: 'Ms AAA One', from_post: '', from_dept: '',
      to_post: 'PSO(Old)', to_dept: 'GLD', date: '01.01.2024', posting_notice: '1/2024', remark: '' },
    { _movementId: 'r2', name: 'Ms AAA One', from_post: 'PSO(Old)', from_dept: 'GLD',
      to_post: 'PSO(New)', to_dept: 'GLD', date: '01.10.2025', posting_notice: '14/2025', remark: 'Post retitled' },
    { _movementId: 'r3', name: 'Mr BBB Two', from_post: 'SO(Old)', from_dept: 'GLD',
      to_post: 'SO(New)', to_dept: 'GLD', date: '01.10.2025', posting_notice: '14/2025',
      remark: 'To continue acting as SO and post retitled' },
    { _movementId: 'r4', name: 'Ms CCC Three', from_post: 'ASO(Old)', from_dept: 'GLD',
      to_post: 'ASO(New)', to_dept: 'GLD', date: '01.10.2025', posting_notice: '14/2025',
      remark: 'To fill a new post redeployed from another section' }]);
  const rows = ctx.occupancyToRows(ctx.getOccupancySnapshot('20251201'), 'to_post', 'asc');
  const pso = rows.find((r) => r.to_post === 'PSO(New)');
  assert.ok(pso && !pso.isVacant && /AAA/.test(pso.name),
    'retitled incumbent holds new title: ' + JSON.stringify(pso));
  const so = rows.find((r) => r.to_post === 'SO(New)');
  assert.ok(so && !so.isVacant && /BBB/.test(so.name) && so.isActing,
    'continue-acting retitle = acting holder: ' + JSON.stringify(so));
  const aso = rows.find((r) => r.to_post === 'ASO(New)');
  assert.ok(aso && !aso.isVacant && /CCC/.test(aso.name),
    'redeployed incumbent holds destination: ' + JSON.stringify(aso));
  // Validation kind mirrors occupancy.
  assert.strictEqual(ctx._validationAppointmentKind({ remark: 'Post retitled' }), 'substantive');
  assert.strictEqual(ctx._validationAppointmentKind(
    { remark: 'To continue acting as SO and post retitled' }), 'acting');
});

test('cease-acting: destination is substantive post taken up (SO(PS2) case)', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, RegExp, Map, Set,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {}, records: [] };
  vm.createContext(ctx);
  ['remark-parser.js', 'data-model.js', 'validation-engine.js', 'as-of-date-engine.js']
    .forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx));
  ctx.seedCanonicalFromFlat([
    { _movementId: 'c1', name: 'Mr BBB Two', from_post: 'ASO(H)', from_dept: 'GLD',
      to_post: 'SO(PS2)', to_dept: 'HKPF', date: '07.04.2021', posting_notice: '1/2021',
      remark: 'To act as SO vice Mr CCC Three' },
    { _movementId: 'c2', name: 'Mr AAA One', from_post: 'SSO', from_dept: 'ImmD',
      to_post: 'SO(PS2)', to_dept: 'HKPF', date: '01.04.2026', posting_notice: '2/2026',
      remark: 'To cease acting as SO vice Mr BBB Two' },
    { _movementId: 'c3', name: 'Mr BBB Two', from_post: 'SO(PS2)', from_dept: 'HKPF',
      to_post: 'SO(SD)', to_dept: 'GLD', date: '01.04.2026', posting_notice: '2/2026',
      remark: 'On attachment to the Printing Division' }]);
  const rows = ctx.occupancyToRows(ctx.getOccupancySnapshot('20261201'), 'to_post', 'asc');
  const ps2 = rows.find((r) => r.to_post === 'SO(PS2)');
  assert.ok(ps2 && !ps2.isVacant && /AAA/.test(ps2.name),
    'cease-acting incumbent holds destination: ' + JSON.stringify(ps2));
  assert.strictEqual(ctx._validationAppointmentKind(
    { remark: 'To cease acting as SSO vice Mr BBB Two',
      from_post: 'SSO', from_dept: 'ImmD', to_post: 'SO(PS2)', to_dept: 'HKPF' }),
    'substantive');
  assert.strictEqual(ctx._validationAppointmentKind(
    { remark: 'To cease acting as ASO(X)',
      from_post: 'ASO(X)', from_dept: 'GLD', to_post: 'ASO(X)', to_dept: 'GLD' }),
    'none', 'same-post cease-acting only ends acting');
});

test('latest landing 現任: holder leaving vacates, successor/as-of/tie', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, RegExp, Map, Set,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {}, records: [] };
  vm.createContext(ctx);
  ['remark-parser.js', 'data-model.js', 'validation-engine.js', 'as-of-date-engine.js'].forEach((f) =>
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx));
  ctx.seedCanonicalFromFlat([
    { _movementId: 'l1', name: 'Mr AAA One', from_post: '', from_dept: '',
      to_post: 'SO(1)', to_dept: 'GLD', date: '01.01.2024', posting_notice: '1/2024', remark: '' },
    // AAA leaves to SO(2) (landing there too), no successor into SO(1).
    { _movementId: 'l2', name: 'Mr AAA One', from_post: 'SO(1)', from_dept: 'GLD',
      to_post: 'SO(2)', to_dept: 'GLD', date: '01.06.2024', posting_notice: '2/2024', remark: '' },
    // BBB lands SO(1) later, then departs; still holder until successor.
    { _movementId: 'l3', name: 'Ms BBB Two', from_post: '', from_dept: '',
      to_post: 'SO(1)', to_dept: 'GLD', date: '01.01.2025', posting_notice: '1/2025', remark: '' },
    { _movementId: 'l4', name: 'Ms BBB Two', from_post: 'SO(1)', from_dept: 'GLD',
      to_post: '', to_dept: '', date: '01.06.2025', posting_notice: '2/2025',
      remark: 'Resignation', movementType: 'Departure', departureReason: 'Resignation' },
    // Same-day tie into SO(3): higher PN wins.
    { _movementId: 'l5', name: 'Mr CCC Three', from_post: '', from_dept: '',
      to_post: 'SO(3)', to_dept: 'GLD', date: '01.03.2025', posting_notice: '2/2025', remark: '' },
    { _movementId: 'l6', name: 'Ms DDD Four', from_post: '', from_dept: '',
      to_post: 'SO(3)', to_dept: 'GLD', date: '01.03.2025', posting_notice: '10/2025', remark: '' },
    // Future landing elsewhere + future departure never vacate as-of:
    // FFF lands SO(4) 2023, future PSO landing 2027 (CSO(T&SYS) shape).
    { _movementId: 'l8', name: 'Ms FFF Six', from_post: '', from_dept: '',
      to_post: 'SO(4)', to_dept: 'HKPF', date: '03.01.2023', posting_notice: '11/2022', remark: '' },
    { _movementId: 'l9', name: 'Ms FFF Six', from_post: 'SO(4)', from_dept: 'HKPF',
      to_post: 'PSO(1)', to_dept: 'GLD', date: '04.01.2027', posting_notice: '1/2027', remark: '' },
    // From-only post: vacant.
    { _movementId: 'l7', name: 'Mr EEE Five', from_post: 'SO(9)', from_dept: 'GLD',
      to_post: 'SO(2)', to_dept: 'GLD', date: '01.02.2025', posting_notice: '3/2025', remark: '' }]);
  const rowsAt = (d) => ctx.occupancyToRows(ctx.getOccupancySnapshot(d), 'to_post', 'asc');
  // AAA landed SO(1) then left to SO(2), no successor yet: vacant,
  // no fallback (Anny SSO(SD) shape).
  let so1 = rowsAt('20241201').find((r) => r.to_post === 'SO(1)');
  assert.ok(so1 && so1.isVacant && !so1.name,
    'latest lander left = vacant: ' + JSON.stringify(so1));
  // Before AAA left, AAA held SO(1).
  so1 = rowsAt('20240301').find((r) => r.to_post === 'SO(1)');
  assert.ok(so1 && /AAA/.test(so1.name) && !so1.isVacant,
    'holder before leaving: ' + JSON.stringify(so1));
  // AAA is latest lander of SO(2) at that date too, until EEE lands
  // there in 2025.
  let so2 = rowsAt('20241201').find((r) => r.to_post === 'SO(2)');
  assert.ok(so2 && /AAA/.test(so2.name), 'same person, second post');
  // After BBB departure: SO(1) vacant again (departure vacates).
  so1 = rowsAt('20251201').find((r) => r.to_post === 'SO(1)');
  assert.ok(so1 && so1.isVacant && !so1.name,
    'departed latest lander vacates: ' + JSON.stringify(so1));
  so2 = rowsAt('20251201').find((r) => r.to_post === 'SO(2)');
  assert.ok(so2 && /EEE/.test(so2.name), 'successor latest landing wins');
  const so3 = rowsAt('20251201').find((r) => r.to_post === 'SO(3)');
  assert.ok(so3 && /DDD/.test(so3.name), 'same-day tie: higher PN wins');
  const so9 = rowsAt('20251201').find((r) => r.to_post === 'SO(9)');
  assert.ok(so9 && so9.isVacant && !so9.name, 'from-only vacant');
  const so4 = rowsAt('20261217').find((r) => r.to_post === 'SO(4)');
  assert.ok(so4 && /FFF/.test(so4.name) && !so4.isVacant,
    'future landing elsewhere does not vacate as-of holder: ' + JSON.stringify(so4));
  const pso1 = rowsAt('20261217').find((r) => r.to_post === 'PSO(1)');
  assert.ok(!pso1 || pso1.isVacant, 'future landing not holder yet');
  // Before any landing into SO(1): no occupied entry.
  const early = rowsAt('20231201').find((r) => r.to_post === 'SO(1)');
  assert.ok(!early || early.isVacant, 'no landing yet = vacant/absent');
});

test('latest landing 現任: leaving semantics (successor/no-pay/cease/acting)', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object, RegExp, Map, Set,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {}, records: [] };
  vm.createContext(ctx);
  ['remark-parser.js', 'data-model.js', 'validation-engine.js', 'as-of-date-engine.js'].forEach((f) =>
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx));
  const rec = (id, name, fp, fd, tp, td, date, pn, remark, extra) =>
    Object.assign({ _movementId: id, name, from_post: fp, from_dept: fd,
      to_post: tp, to_dept: td, date, posting_notice: pn, remark: remark || '' }, extra || {});
  ctx.seedCanonicalFromFlat([
    // Same-day successor: AAA leaves SO(1), BBB lands SO(1) same day/PN.
    rec('s1', 'Mr AAA One', '', '', 'SO(1)', 'GLD', '01.01.2024', '1/2024'),
    rec('s2', 'Mr AAA One', 'SO(1)', 'GLD', 'SO(2)', 'GLD', '01.06.2024', '2/2024'),
    rec('s3', 'Ms BBB Two', '', '', 'SO(1)', 'GLD', '01.06.2024', '2/2024'),
    // Earlier lander leaving after successor landed: no vacate.
    rec('s4', 'Mr CCC Three', '', '', 'SO(3)', 'GLD', '01.01.2024', '1/2024'),
    rec('s5', 'Ms DDD Four', '', '', 'SO(3)', 'GLD', '01.01.2025', '1/2025'),
    rec('s6', 'Mr CCC Three', 'SO(3)', 'GLD', 'SO(4)', 'GLD', '01.06.2025', '2/2025'),
    // No-pay leave same post: stays. No-pay to different post: vacates.
    rec('s7', 'Ms EEE Five', '', '', 'SO(5)', 'GLD', '01.01.2024', '1/2024'),
    rec('s8', 'Ms EEE Five', 'SO(5)', 'GLD', 'SO(5)', 'GLD', '01.06.2024', '2/2024',
      'On no pay leave'),
    rec('s9', 'Mr FFF Six', '', '', 'SO(6)', 'GLD', '01.01.2024', '1/2024'),
    rec('s10', 'Mr FFF Six', 'SO(6)', 'GLD', 'SO(7)', 'ICAC', '01.06.2024', '2/2024',
      'On no pay leave to ICAC'),
    // Acting elsewhere stated from substantive post: leaves it.
    rec('s11', 'Ms GGG Seven', '', '', 'SO(8)', 'GLD', '01.01.2024', '1/2024'),
    rec('s12', 'Ms GGG Seven', 'SO(8)', 'GLD', 'PSO(1)', 'GLD', '01.06.2024', '2/2024',
      'To act as PSO vice Mr AAA One'),
    // Cease-acting same post: acting holder vacates, substantive stays.
    rec('s13', 'Mr HHH Eight', '', '', 'SO(9)', 'GLD', '01.01.2024', '1/2024',
      'To act as SO vice Ms BBB Two'),
    rec('s14', 'Mr HHH Eight', 'SO(9)', 'GLD', 'SO(9)', 'GLD', '01.06.2024', '2/2024',
      'To cease acting as SO(9)'),
    rec('s15', 'Ms III Nine', '', '', 'SO(10)', 'GLD', '01.01.2024', '1/2024'),
    rec('s16', 'Ms III Nine', 'SO(10)', 'GLD', 'SO(10)', 'GLD', '01.06.2024', '2/2024',
      'To cease acting as SO(10)'),
    // Transfer-out vacates.
    rec('s17', 'Mr JJJ Ten', '', '', 'SO(11)', 'GLD', '01.01.2024', '1/2024'),
    rec('s18', 'Mr JJJ Ten', 'SO(11)', 'GLD', 'SO(12)', 'FSD', '01.06.2024', '2/2024',
      'Transfer out to FSD')]);
  const rows = ctx.occupancyToRows(ctx.getOccupancySnapshot('20241201'), 'to_post', 'asc');
  const by = (post) => rows.find((r) => r.to_post === post);
  assert.ok(by('SO(1)') && /BBB/.test(by('SO(1)').name) && !by('SO(1)').isVacant,
    'same-day successor occupied: ' + JSON.stringify(by('SO(1)')));
  const rows25 = ctx.occupancyToRows(ctx.getOccupancySnapshot('20251201'), 'to_post', 'asc');
  const so3 = rows25.find((r) => r.to_post === 'SO(3)');
  assert.ok(so3 && /DDD/.test(so3.name) && !so3.isVacant,
    'earlier lander leaving does not vacate successor: ' + JSON.stringify(so3));
  assert.ok(by('SO(5)') && /EEE/.test(by('SO(5)').name), 'no-pay same post stays');
  assert.ok(by('SO(6)') && by('SO(6)').isVacant, 'no-pay to different post vacates');
  assert.ok(by('SO(8)') && by('SO(8)').isVacant, 'acting elsewhere from post leaves');
  assert.ok(by('PSO(1)') && /GGG/.test(by('PSO(1)').name) && by('PSO(1)').isActing,
    'acting destination held');
  assert.ok(by('SO(9)') && by('SO(9)').isVacant, 'cease-acting same post vacates acting holder');
  assert.ok(by('SO(10)') && /III/.test(by('SO(10)').name),
    'cease-acting same post keeps substantive holder');
  assert.ok(by('SO(11)') && by('SO(11)').isVacant, 'transfer-out vacates');
});

test('name suffix 4b: , Nickname is part of name identity (Athena/Karen, FAN)', () => {
  assert.strictEqual(sync.stripTitlePrefix('Miss CHAN Hoi-ting, Athena'), 'CHAN Hoi-ting, Athena');
  assert.notStrictEqual(sync.personIdentityKey('Miss CHAN Hoi-ting, Athena'),
    sync.personIdentityKey('Miss CHAN Hoi-ting, Karen'));
  assert.strictEqual(sync.personIdentityKey('Miss CHAN Hoi-ting, Athena'),
    sync.personIdentityKey('Ms CHAN Hoi-ting, Athena'), 'title still stripped');
  assert.strictEqual(sync.stripTitlePrefix('CHAN, Wai-man'), 'CHAN, Wai-man',
    'surname-first form untouched');
  assert.strictEqual(sync.composeDisplayName('Miss', 'CHAN Hoi-ting, Athena'),
    'Miss CHAN Hoi-ting, Athena');
  // Edit sticks: renaming a movement to add the suffix patches Name once.
  const base = { records: [{ _movementId: 'c1', name: 'Miss CHAN Hoi-ting', title: 'Miss',
    from_post: 'ASO(B1)', from_dept: 'GLD', to_post: 'ASO(P-Stores1B)', to_dept: 'HKPF',
    date: '16.06.2025', posting_notice: '8/2025', remark: '', version: 2 }] };
  const local = { records: [Object.assign({}, base.records[0],
    { name: 'CHAN Hoi-ting, Athena' })] };
  const built = sync.buildOps(base, local, {});
  assert.strictEqual(built.ops.length, 1, JSON.stringify(built.ops));
  assert.deepStrictEqual(built.ops[0].patch, { Name: 'Miss CHAN Hoi-ting, Athena' });
  // FAN: suffix preserved consistently local/cloud -> save twice, no ops.
  const fan = { records: [{ _movementId: 'f1', name: 'Miss FAN Sau-lai, Sarah', title: 'Miss',
    from_post: 'ASO(A)', from_dept: 'GLD', to_post: 'SO(B)', to_dept: 'GLD',
    date: '03.09.2026', posting_notice: '6/2026', remark: 'amended', version: 3 }] };
  assert.deepStrictEqual(sync.buildOps(fan, fan, {}).ops, []);
  const norm = sync.normaliseSnapshot(fan);
  assert.strictEqual(norm.records[0].name, 'FAN Sau-lai, Sarah');
  assert.strictEqual(norm.nicknames['FAN Sau-lai'], undefined,
    'suffix not copied into Nickname field');
  // Colleagues: Athena and Karen stay two entries with distinct IDs.
  const maps = sync.canonicalPersonMaps({ colleaguesMeta: {
    'Miss CHAN Hoi-ting, Athena': { personId: 'pAthena', version: 1 },
    'Miss CHAN Hoi-ting, Karen': { personId: 'pKaren', version: 1 },
    'Ms CHAN Hoi-ting, Athena': { personId: 'pAthena2', version: 1 } } });
  assert.deepStrictEqual(Object.keys(maps.colleaguesMeta).sort(),
    ['CHAN Hoi-ting, Athena', 'CHAN Hoi-ting, Karen']);
});

test('name suffix 4b: Athena/Karen same-day movements do not merge in validation', () => {
  const ctx = loadValidationEngine();
  const athena = { _movementId: 'ath', name: 'Miss CHAN Hoi-ting, Athena',
    from_post: 'ASO(B1)', from_dept: 'GLD', to_post: 'ASO(P-Stores1B)', to_dept: 'HKPF',
    date: '16.06.2025', remark: '', posting_notice: '8/2025' };
  const karen = { _movementId: 'kar', name: 'Miss CHAN Hoi-ting, Karen',
    from_post: 'ASO(P-Stores1B)', from_dept: 'HKPF', to_post: 'ASO', to_dept: 'GFS',
    date: '16.06.2025', remark: '', posting_notice: '8/2025' };
  const result = ctx.validateAllRecords([athena, karen]);
  for (const r of result.results) {
    assert.ok(!r.issues.some((i) => ['C01','C02'].includes(i.ruleId)),
      'no merged-person error: ' + JSON.stringify(r.issues));
  }
});

test('conflict 4a: derived validation/remark fields never patch existing rows', () => {
  const base = { records: [rec({ version: 3, validationStatus: 'error',
    validationIssues: '["C07"]', remarkType: 'vice' })] };
  const local = { records: [rec({ version: 3, validationStatus: 'ok',
    validationIssues: '', remarkType: 'transfer', actingFlag: true })] };
  assert.deepStrictEqual(sync.buildOps(base, local, {}).ops, [],
    'validation-engine change must not mass-emit ops');
});

test('conflict 4a: absence locally never deletes person/post/notice', () => {
  const base = { records: [rec()],
    colleaguesMeta: { 'CHAN Tai-man': { personId: 'p1', version: 2 } },
    postsMeta: { 'SO(B)||Dept B': { postId: 't1', version: 2, title: 'SO(B)', department: 'Dept B' } },
    noticesMeta: { '4/2027': { noticeId: 'n1', version: 2, status: 'valid' } } };
  const local = { records: [rec()] };
  const ops = sync.buildOps(base, local, {}).ops;
  assert.deepStrictEqual(ops.filter((o) => o.kind === 'delete'), [],
    JSON.stringify(ops));
});

test('conflict 4a: fold preserves version tokens; amend B after saving A', () => {
  const base = { records: [rec({ _movementId: 'a', version: 5 }),
                           rec({ _movementId: 'b', version: 7 })],
    colleaguesMeta: { 'CHAN Tai-man': { personId: 'p1', version: 4 } } };
  // Local snapshot rebuilt from UI state: versions lost (0).
  const local = { records: [rec({ _movementId: 'a', version: 0, remark: 'edited A' }),
                            rec({ _movementId: 'b', version: 0 })],
    colleaguesMeta: { 'CHAN Tai-man': { personId: 'p1', version: 0 } } };
  const folded = sync.preserveSnapshotVersions(local, base);
  assert.strictEqual(folded.records.find((r) => r.id === 'a').version, 5);
  assert.strictEqual(folded.records.find((r) => r.id === 'b').version, 7);
  assert.strictEqual(folded.colleaguesMeta['CHAN Tai-man'].version, 4);
  // Next amend of B diffs against folded base with its real version.
  const local2 = { records: [rec({ _movementId: 'a', version: 6, remark: 'edited A' }),
                             rec({ _movementId: 'b', version: 7, remark: 'edited B' })] };
  const ops = sync.buildOps(folded, local2, {}).ops;
  assert.strictEqual(ops.length, 1, JSON.stringify(ops));
  assert.strictEqual(ops[0].entityId, 'b');
  assert.strictEqual(ops[0].baseVersion, 7);
});

test('4c: plain-head nickname leftovers beside suffix colleagues never block save', () => {
  // 2026-12-17: 4a stripped ', Dennis' into the nickname map keyed by
  // plain head and persisted it; 4b suffix identity orphaned ~37 such
  // entries and every save threw 'person without ID: ...'.
  const meta = {
    'CHAN Kit-fung, Dennis': { personId: 'p-den', version: 1, title: 'Mr' },
    'TANG Shuk-man, Ruby': { personId: 'p-ruby', version: 1, title: 'Miss' },
    'CHAN Hoi-ting, Athena': { personId: 'p-ath', version: 1, title: 'Miss' },
    'CHAN Hoi-ting, Karen': { personId: 'p-kar', version: 1, title: 'Miss' }
  };
  const base = { records: [rec({ name: 'Miss CHAN Hoi-ting, Athena' })],
    colleaguesMeta: meta, nicknames: {}, notes: {}, images: {} };
  const local = { records: [rec({ name: 'Miss CHAN Hoi-ting, Athena',
      remark: 'edited' })],
    colleaguesMeta: meta,
    nicknames: { 'CHAN Kit-fung': 'Dennis', 'TANG Shuk-man': 'Ruby',
                 'CHAN Hoi-ting': 'Athena' },
    notes: {}, images: {} };
  const built = sync.buildOps(base, local, {});
  assert.deepStrictEqual(built.unsupported, [], JSON.stringify(built));
  assert.strictEqual(built.ops.length, 1, JSON.stringify(built.ops));
  assert.strictEqual(built.ops[0].entityType, 'movement');
  assert.strictEqual(built.ops[0].patch['Raw Remark'], 'edited');
  // Suffix is not copied into the Nickname field either.
  assert.ok(!built.ops.some((o) => o.patch && o.patch.Nickname));
});

test('4c: id-less orphan suppressed; record person gets deterministic create', () => {
  const base = { records: [rec()], colleaguesMeta: {}, nicknames: {} };
  const local = { records: [rec({ remark: 'edited' })], colleaguesMeta: {},
    nicknames: { 'GHOST Person': 'Ghosty', 'CHAN Tai-man': 'Tai' } };
  const built = sync.buildOps(base, local, {});
  assert.deepStrictEqual(built.unsupported, [], JSON.stringify(built));
  const personOps = built.ops.filter((o) => o.entityType === 'person');
  assert.strictEqual(personOps.length, 1, JSON.stringify(built.ops));
  assert.match(personOps[0].entityId, /^per-/);
  assert.strictEqual(personOps[0].patch.Name, 'CHAN Tai-man');
  assert.strictEqual(personOps[0].patch.Nickname, 'Tai');
  assert.ok(built.ops.some((o) => o.entityType === 'movement'));
});

test('4c: unsupported summary counts, restore keeps held entries at base', () => {
  const many = Array.from({ length: 37 }, (_, i) => 'person without ID: N' + i);
  const summary = sync.summariseUnsupported(many);
  assert.match(summary, /等共 37 項/);
  assert.ok(summary.length < 120, summary);
  const base = { records: [], nicknames: { 'CHAN Tai-man': 'Old' },
    notes: {}, images: {}, colleaguesMeta: {} };
  const newBase = { records: [], nicknames: { 'CHAN Tai-man': 'New' },
    notes: {}, images: {}, colleaguesMeta: {} };
  const restored = sync.restoreUnsupportedIntoBase(newBase, base,
    [{ kind: 'person', name: 'CHAN Tai-man' }]);
  assert.strictEqual(restored.nicknames['CHAN Tai-man'], 'Old');
});

test('4d: canonical rebuild drops occupancy cache (no ghost holder)', () => {
  const ctx = { console, Date, Math, JSON, String, Number, Array, Object,
    RegExp, Map, Set,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {}, personNotes: {}, personImages: {},
    roleNotes: {}, postOverrides: {}, records: [] };
  vm.createContext(ctx);
  ['remark-parser.js', 'data-model.js', 'validation-engine.js',
   'as-of-date-engine.js']
    .forEach((f) => vm.runInContext(
      fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx));
  const landing = { _movementId: 'g1', name: 'Mr CHAN Tai-man',
    from_post: 'ASO(P&I)SD', from_dept: 'GLD', to_post: 'SO(Admin)',
    to_dept: 'GLD', date: '01.03.2018', posting_notice: '1/2018',
    remark: '' };
  ctx.records = [landing];
  vm.runInContext('syncCanonicalStores(records, {skipMetadataPersist:true})', ctx);
  let rows = ctx.occupancyToRows(ctx.getCurrentOccupancy(), 'to_post', 'asc');
  assert.ok(rows.some((r) => r.to_post === 'SO(Admin)' &&
    /Tai-man/.test(r.name)), 'holder shows while movement alive');
  // Delete flow: record spliced, caches invalidated, a render runs
  // BEFORE the idle canonical rebuild (stale MovementStore), then the
  // rebuild lands. The ghost must not survive the rebuild.
  ctx.records = [];
  vm.runInContext('invalidateOccupancyCache()', ctx);
  rows = ctx.occupancyToRows(ctx.getCurrentOccupancy(), 'to_post', 'asc');
  vm.runInContext('syncCanonicalStores(records, {skipMetadataPersist:true})', ctx);
  rows = ctx.occupancyToRows(ctx.getCurrentOccupancy(), 'to_post', 'asc');
  assert.ok(!rows.some((r) => r.to_post === 'SO(Admin)'),
    'no SO(Admin) tile after its only movement is deleted: ' +
    JSON.stringify(rows.filter((r) => /Admin/.test(r.to_post))));
  assert.ok(!rows.some((r) => /Tai-man/.test(r.name || '')),
    'deleted holder nowhere in 現任');
});

test('4d: holder derives from occupancy only; delete rebuilds first (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(!app.includes('(rm3.holder'), 'no Posts-sheet holder fallback');
  assert.ok(!app.includes('rm3.since'), 'no Posts-sheet since fallback');
  const del = app.slice(app.indexOf('function deleteRecord'),
    app.indexOf('function openEditModalByName'));
  assert.ok(del.indexOf('syncCanonicalStores') > -1 &&
    del.indexOf('syncCanonicalStores') < del.indexOf('_renderVisibleTab'),
    'delete rebuilds canonical stores before rendering');
  const dm = fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8');
  const sync = dm.slice(dm.indexOf('function syncCanonicalStores'));
  assert.ok(sync.includes('invalidateOccupancyCache'),
    'canonical rebuild invalidates occupancy cache');
});

test('4f: 40 marker-only suffix photos + movement edit save clean', () => {
  // 2026-12-17: base imghash vs local img: marker for same Drive photo,
  // body cached under plain head only. Was 'photo body unavailable' x40,
  // nothing saved. Unchanged photos must never emit ops/unsupported.
  const base = { records: [rec()], images: {}, colleaguesMeta: {} };
  const local = { records: [rec({ remark: 'Edited' })], images: {}, colleaguesMeta: {} };
  for (let i = 0; i < 40; i++) {
    const name = 'CHAN Kit-' + i + ', Nick' + i;
    const meta = { personId: 'p' + i, version: 2, imageVersion: 1,
      imageHash: 'H' + i, imageFileId: 'f' + i };
    base.images[name] = 'imghash:H' + i;
    base.colleaguesMeta[name] = meta;
    local.images[name] = 'img:12345:abc' + i;
    local.colleaguesMeta[name] = meta;
  }
  const built = sync.buildOps(base, local,
    { imageBodies: {}, photoDirtyNames: {} });
  assert.deepStrictEqual(built.unsupported, []);
  assert.strictEqual(built.ops.length, 1, 'only the movement edit');
  assert.strictEqual(built.ops[0].entityType, 'movement');
  // Same without dirty info: body unavailable + server photo = noise.
  const built2 = sync.buildOps(base, local, { imageBodies: {} });
  assert.deepStrictEqual(built2.unsupported, []);
  assert.strictEqual(built2.ops.length, 1);
});

test('4f: dirty photo upload remaps plain-head body; delete still ops', () => {
  const meta = { personId: 'p1', version: 2, imageVersion: 1,
    imageHash: 'H1', imageFileId: 'f1' };
  const base = { images: { 'CHAN Kit-fung, Dennis': 'imghash:H1' },
    colleaguesMeta: { 'CHAN Kit-fung, Dennis': meta } };
  const body = 'data:image/jpeg;base64,NEWBODY';
  const local = { images: { 'CHAN Kit-fung, Dennis': body },
    colleaguesMeta: { 'CHAN Kit-fung, Dennis': meta } };
  const built = sync.buildOps(base, local, {
    imageBodies: { 'CHAN Kit-fung': body },
    photoDirtyNames: { 'CHAN Kit-fung, Dennis': true } });
  assert.deepStrictEqual(built.unsupported, []);
  assert.strictEqual(built.ops.length, 1);
  assert.strictEqual(built.ops[0].patch.imageData, body);
  // Dirty but body truly gone: unsupported photo only (partial-saveable).
  const gone = sync.buildOps(base, local, {
    imageBodies: {}, photoDirtyNames: { 'CHAN Kit-fung, Dennis': true } });
  assert.strictEqual(gone.unsupported.length, 1);
  assert.strictEqual(gone.unsupportedDetails[0].kind, 'photo');
  // Genuine delete with dirty flag still emits imageData:''.
  const del = sync.buildOps(base,
    { colleaguesMeta: { 'CHAN Kit-fung, Dennis': meta } },
    { imageBodies: {}, photoDirtyNames: { 'CHAN Kit-fung, Dennis': true } });
  assert.strictEqual(del.ops.length, 1);
  assert.strictEqual(del.ops[0].patch.imageData, '');
});

test('4k: history copy colleague format — exact, tabs preserved', () => {
  const rows = [
    { name: 'CHAN Hoi-ching', from_post: 'ASO(CM)', from_dept: 'LCSD',
      to_post: 'ASO', to_dept: 'PlanD', date: '02.09.2025',
      posting_notice: '9/2025' },
    { name: 'CHAN Hoi-ching', from_post: 'ASO(SI)', from_dept: 'GLD',
      to_post: 'ASO(CM)', to_dept: 'LCSD', date: '13.07.2022',
      posting_notice: '7/2022' },
    { name: 'CHAN Hoi-ching', from_post: 'New appointee', from_dept: '',
      to_post: 'ASO(SI)', to_dept: 'GLD', date: '28.09.2020',
      posting_notice: '5/2020' }
  ];
  const text = sync.formatHistoryCopyText(rows, {
    focusType: 'name', focusLabel: 'Miss CHAN Hoi-ching',
    nameOf: r => 'Miss ' + r.name });
  assert.strictEqual(text, [
    'Colleague:',
    'Miss CHAN Hoi-ching',
    '--------------------------------------------------',
    '02.09.2025\tASO(CM) (LCSD)\t→\tASO (PlanD)',
    '13.07.2022\tASO(SI) (GLD)\t→\tASO(CM) (LCSD)',
    '28.09.2020\tNew appointee\t→\tASO(SI) (GLD)'
  ].join('\n'));
  assert.ok(!text.includes('9/2025'), 'no PN in copy text');
});

test('4k: history copy post format — exact, blank from keeps dash', () => {
  const rows = [
    { name: 'CHAN Yee-man', from_post: 'ASO(P&IB)', from_dept: 'GLD',
      to_post: 'ASO(CM)', to_dept: 'LCSD', date: '02.09.2025' },
    { name: 'CHAN Hoi-ching', from_post: 'ASO(SI)', from_dept: 'GLD',
      to_post: 'ASO(CM)', to_dept: 'LCSD', date: '13.07.2022' },
    { name: 'PUK Yui-san', from_post: 'ASO(Q)', from_dept: 'FSD',
      to_post: 'ASO(CM)', to_dept: 'LCSD', date: '23.05.2019' },
    { name: 'LAW Chi-yin', from_post: '', from_dept: '',
      to_post: 'ASO(CM)', to_dept: 'LCSD', date: '17.12.2012' },
    { name: 'YEUNG Garrick', from_post: '', from_dept: '',
      to_post: 'ASO(CM)', to_dept: 'LCSD', date: '18.10.2012' }
  ];
  const titles = { 'CHAN Yee-man': 'Miss', 'CHAN Hoi-ching': 'Miss',
    'PUK Yui-san': 'Mr', 'LAW Chi-yin': 'Ms', 'YEUNG Garrick': 'Mr' };
  const text = sync.formatHistoryCopyText(rows, {
    focusType: 'role', focusLabel: 'ASO(CM) (LCSD)',
    nameOf: r => titles[r.name] + ' ' + r.name });
  assert.strictEqual(text, [
    'Post:',
    'ASO(CM) (LCSD)',
    '--------------------------------------------------',
    '02.09.2025\tMiss CHAN Yee-man — ASO(P&IB) (GLD)',
    '13.07.2022\tMiss CHAN Hoi-ching — ASO(SI) (GLD)',
    '23.05.2019\tMr PUK Yui-san — ASO(Q) (FSD)',
    '17.12.2012\tMs LAW Chi-yin —',
    '18.10.2012\tMr YEUNG Garrick —'
  ].join('\n'));
});

test('4k: history copy — departure destination, PN fallback, empty', () => {
  // Colleague focus: departure reason is the destination cell.
  assert.strictEqual(sync.formatHistoryCopyText([{
    name: 'Mr CHAN Tai-man', from_post: 'SO(Admin)', from_dept: 'GLD',
    to_post: '', to_dept: '', movementType: 'Departure',
    departureReason: 'Retirement', date: '01.04.2026' }],
    { focusType: 'name', focusLabel: 'Mr CHAN Tai-man' }), [
    'Colleague:', 'Mr CHAN Tai-man',
    '--------------------------------------------------',
    '01.04.2026\tSO(Admin) (GLD)\t→\t退休 Retirement'
  ].join('\n'));
  // Legacy fake-post departure row.
  assert.strictEqual(sync.formatHistoryCopyLine({
    name: 'Ms LAM Bik-kei, Peggie', from_post: 'ASO(2)', from_dept: 'RTHK',
    to_post: 'Resignation', to_dept: '', date: '02.05.2023' },
    { focusType: 'name' }),
    '02.05.2023\tASO(2) (RTHK)\t→\t辭職 Resignation');
  // PN focus: header plus previous generic lines.
  assert.strictEqual(sync.formatHistoryCopyText([{
    name: 'Miss HO Yan', from_post: '', from_dept: '',
    to_post: 'ASO(E1)', to_dept: 'GLD', date: '01.12.2025',
    posting_notice: '9/2025' }],
    { focusType: 'pn', focusLabel: '9/2025' }), [
    'Posting Notice:', '9/2025',
    '--------------------------------------------------',
    'Miss HO Yan — ASO(E1) (GLD) — 01.12.2025'
  ].join('\n'));
  assert.strictEqual(sync.formatHistoryCopyText([]), '');
  assert.strictEqual(sync.formatHistoryCopyText(null), '');
});

test('4k: history copy button wiring', () => {
  const fs = require('fs');
  const index = fs.readFileSync(__dirname + '/index.html', 'utf8');
  const app = fs.readFileSync(__dirname + '/app.js', 'utf8');
  assert.ok(index.includes('id="historyCopyBtn"'));
  assert.ok(index.includes('onclick="copyHistoryMovements()"'));
  assert.ok(index.includes('whitespace-nowrap'));
  assert.ok(app.includes('_setHistoryCopyRows(filtered)'),
    'copies exactly the displayed rows');
  assert.ok(app.includes('_setHistoryCopyRows([])'),
    'department cards disable copy');
  assert.ok(app.includes('navigator.clipboard.writeText'));
  assert.ok(app.includes("document.execCommand('copy')"));
  assert.ok(app.includes('已複製 '));
  assert.ok(app.includes('focusType: historyTarget.type'),
    'copy format follows the current focus');
  assert.ok(app.includes('_postDisplayLabel('),
    'post header uses the current display title');
});


test('4l: photo upload then save — no false conflict ops', () => {
  const meta = { personId: 'p1', version: 3, imageVersion: 5,
    imageHash: 'OLD', imageFileId: 'f1', title: 'Mr' };
  const base = { images: { 'CHAN Tai-man': 'imghash:OLD' },
    colleaguesMeta: { 'CHAN Tai-man': meta } };
  // Immediate imageUpload landed + folded: save is a no-op.
  const folded = { images: { 'CHAN Tai-man': 'imghash:NEW' },
    colleaguesMeta: { 'CHAN Tai-man': { ...meta, imageVersion: 6,
      imageHash: 'NEW', imageFileId: 'f2' } } };
  assert.deepStrictEqual(sync.buildOps(base, folded,
    { imageBodies: {}, photoDirtyNames: {} }).ops, []);
  // New photo for existing colleague, folded: also no-op.
  const baseNoPhoto = { colleaguesMeta: { 'CHAN Tai-man':
    { personId: 'p1', version: 1, imageVersion: 0, title: 'Mr' } } };
  const newPhoto = { images: { 'CHAN Tai-man': 'imghash:NEW' },
    colleaguesMeta: { 'CHAN Tai-man': { personId: 'p1', version: 1,
      imageVersion: 1, imageHash: 'NEW', imageFileId: 'f2', title: 'Mr' } } };
  assert.deepStrictEqual(sync.buildOps(baseNoPhoto, newPhoto,
    { imageBodies: {}, photoDirtyNames: {} }).ops, []);
  // Replace via save (dirty): one op carrying baseImageVersion.
  const body = 'data:image/jpeg;base64,REPLACEMENT';
  const dirty = { images: { 'CHAN Tai-man': body },
    colleaguesMeta: { 'CHAN Tai-man': meta } };
  const built = sync.buildOps(base, dirty, {
    imageBodies: { 'CHAN Tai-man': body },
    photoDirtyNames: { 'CHAN Tai-man': true } });
  assert.strictEqual(built.ops.length, 1);
  assert.strictEqual(built.ops[0].baseVersion, 3);
  assert.strictEqual(built.ops[0].baseImageVersion, 5);
  assert.strictEqual(built.ops[0].patch.imageData, body);
  // Explicit delete (dirty) still ops; non-dirty disappearance never
  // deletes (2026-12-23 mass photo deletions on save after upload).
  const gone = { colleaguesMeta: { 'CHAN Tai-man': meta } };
  const del = sync.buildOps(base, gone, { imageBodies: {},
    photoDirtyNames: { 'CHAN Tai-man': true } });
  assert.strictEqual(del.ops.length, 1);
  assert.strictEqual(del.ops[0].patch.imageData, '');
  assert.deepStrictEqual(sync.buildOps(base, gone,
    { imageBodies: {}, photoDirtyNames: {} }).ops, [],
    'meta/body not loaded this session is not a delete');
  // Local-only meta (version 0, derived ID): create patch carries
  // Name, never a blank-name photo row.
  const localOnlyBase = { colleaguesMeta: { 'CHAN Tai-man':
    { personId: 'hashid', version: 0, imageVersion: 0, title: 'Mr' } } };
  const localOnly = { images: { 'CHAN Tai-man': body },
    colleaguesMeta: { 'CHAN Tai-man':
      { personId: 'hashid', version: 0, imageVersion: 0, title: 'Mr' } } };
  const created = sync.buildOps(localOnlyBase, localOnly, {
    imageBodies: { 'CHAN Tai-man': body },
    photoDirtyNames: { 'CHAN Tai-man': true } });
  assert.strictEqual(created.ops.length, 1);
  assert.strictEqual(created.ops[0].patch.Name, 'CHAN Tai-man');
  assert.strictEqual(created.ops[0].patch.imageData, body);
  // Wiring: save waits for in-flight upload; rebase uses server ID.
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('await Promise.allSettled(Array.from(_pendingPhotoOps))'));
  assert.ok(app.includes("rebased.baseImageVersion"));
  assert.ok(app.includes("conflict.serverEntity['Person ID']"));
});

test('4m: plain-head dirty photo for sole suffix colleague ops to server row', () => {
  // MAK Ka-fai, Angus (2026-12-23): upload keyed plain head, identity
  // is suffix name. Was zero ops, save said synced, photo gone.
  const body = 'data:image/jpeg;base64,' + 'A'.repeat(200);
  const base = {
    records: [rec({ name: 'Mr MAK Ka-fai, Angus' })],
    colleaguesMeta: { 'MAK Ka-fai, Angus':
      { personId: 'i7qfgw', version: 1, imageVersion: 0, title: 'Mr' } },
    nicknames: { 'MAK Ka-fai': 'Angus' }, images: {}, notes: {} };
  const local = JSON.parse(JSON.stringify(base));
  local.images = { 'MAK Ka-fai': body };
  const built = sync.buildOps(base, local, {
    photoDirtyNames: { 'MAK Ka-fai': true },
    imageBodies: { 'MAK Ka-fai': body } });
  assert.deepStrictEqual(built.unsupported, []);
  assert.strictEqual(built.ops.length, 1, JSON.stringify(built.ops));
  assert.strictEqual(built.ops[0].entityId, 'i7qfgw');
  assert.strictEqual(built.ops[0].baseVersion, 1);
  assert.strictEqual(built.ops[0].patch.imageData, body);
  // Ambiguous plain head (Athena/Karen): nickname hint picks one only.
  const ambBase = {
    colleaguesMeta: {
      'CHAN Hoi-ting, Athena': { personId: 'pa', version: 1, imageVersion: 0 },
      'CHAN Hoi-ting, Karen': { personId: 'pk', version: 1, imageVersion: 0 } },
    nicknames: { 'CHAN Hoi-ting': 'Karen' }, images: {}, notes: {} };
  const ambLocal = JSON.parse(JSON.stringify(ambBase));
  ambLocal.images = { 'CHAN Hoi-ting': body };
  const amb = sync.buildOps(ambBase, ambLocal, {
    photoDirtyNames: { 'CHAN Hoi-ting': true },
    imageBodies: { 'CHAN Hoi-ting': body } });
  assert.strictEqual(amb.ops.length, 1, JSON.stringify(amb.ops));
  assert.strictEqual(amb.ops[0].entityId, 'pk');
  // Wiring: plain-head meta resolution + plain body display fallback.
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes('Plain-head lookup'));
  assert.ok(app.includes('Body uploaded under the plain head'));
});


test('4n: YIP derived ID never borrows server version; photo op carries Name', () => {
  // YIP Lai-shan 2026-12-23: local meta carried derived PersonStore
  // ID oypt6x, preserveSnapshotVersions transferred q87tq4's version
  // token to it, buildOps sent imageData-only baseVersion>0, GAS
  // 'person-name-required', cloud blank, rebase resend never worked.
  const body = 'data:image/jpeg;base64,' + 'B'.repeat(200);
  const old = { colleaguesMeta: { 'YIP Lai-shan':
    { personId: 'q87tq4', version: 4, imageVersion: 6,
      imageHash: 'HASH', imageFileId: 'f1', title: 'Ms' } },
    images: { 'YIP Lai-shan': 'imghash:HASH' } };
  const local = { colleaguesMeta: { 'YIP Lai-shan':
    { personId: 'oypt6x', version: 0, imageVersion: 0, title: 'Ms' } },
    images: { 'YIP Lai-shan': body } };
  const folded = sync.preserveSnapshotVersions(local, old);
  assert.strictEqual(folded.colleaguesMeta['YIP Lai-shan'].personId, 'q87tq4',
    'server ID adopted, not version borrowed by derived ID');
  assert.strictEqual(folded.colleaguesMeta['YIP Lai-shan'].version, 4);
  assert.strictEqual(folded.colleaguesMeta['YIP Lai-shan'].imageVersion, 6);
  // Even with a polluted base (derived ID + borrowed version, no
  // photo identity), the photo op carries Name for identity merge.
  const pollutedBase = { colleaguesMeta: { 'YIP Lai-shan':
    { personId: 'oypt6x', version: 4, imageVersion: 6, title: 'Ms' } },
    images: {} };
  const built = sync.buildOps(pollutedBase, local, {
    photoDirtyNames: { 'YIP Lai-shan': true },
    imageBodies: { 'YIP Lai-shan': body } });
  assert.strictEqual(built.ops.length, 1, JSON.stringify(built.ops));
  assert.strictEqual(built.ops[0].patch.Name, 'YIP Lai-shan');
  assert.strictEqual(built.ops[0].patch.imageData, body);
  assert.strictEqual(built.ops[0].localValues.imageData, '(photo)');
  // Rebase wiring: unknown entity gets Name, identity-exists retries
  // onto server row, buttons disable + visible reason on failure.
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(app.includes("rebased.patch.Name = _bareName(op.label || '')"));
  assert.ok(app.includes('Identity merge found the real row'));
  assert.ok(app.includes("btn.textContent = '處理中…'"));
  assert.ok(app.includes('保留本機失敗（'));
});
