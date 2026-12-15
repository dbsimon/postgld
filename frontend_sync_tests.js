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
  assert.ok(bootstrap.includes("'3f-20261215'"), 'cache-bust step3c perf');
  assert.ok(index.includes('login-bootstrap.js?v=3f-20261215'));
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
