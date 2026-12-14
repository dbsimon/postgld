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
    { records: [rec({ validationStatus: 'warning', validationIssues: 'x' })] },
    { records: [rec({ sourceType: 'pdf-ai' })] },
    { records: [rec({ noticeStatus: 'superseded', noticeSupersededBy: 'n9' })] },
    { records: [rec({ personId: 'p1', toPostId: 't1', noticeId: 'n1' })] },
    { records: [rec()], colleaguesMeta: { 'Mr CHAN Tai-man': { contactUrl: 'https://x', inferredRank: 'Mr', imageFilename: 'a.jpg' } } },
    { records: [rec()], postsMeta: { 'SO(B)||Dept B': { rankGroup: 'SO', holder: 'Mr CHAN Tai-man', since: '01.02.2027' } } },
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
  assert.match(normalised.images['Mr CHAN Tai-man'], /^img:\d+:[0-9a-z]+$/);
  assert.ok(!JSON.stringify(normalised).includes('AAAA'));
  assert.strictEqual(
    sync.fingerprintSnapshot(snap),
    sync.fingerprintSnapshot({ images: { 'Mr CHAN Tai-man': big }, records: [rec()] })
  );
  assert.notStrictEqual(
    sync.fingerprintSnapshot(snap),
    sync.fingerprintSnapshot({ records: [rec()], images: { 'Mr CHAN Tai-man': big + 'B' } })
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

test('app.js save path is tab-bound and never auto-overwrites (source assertions)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(!app.includes('_prepareLocalConflictOverwrite'), 'auto-overwrite helper removed');
  const doSave = app.slice(app.indexOf('async function doSaveToSheets'), app.indexOf('function setGdriveStatus'));
  assert.ok(doSave.includes('baseRevision: _tabBaseRevision'), 'payload uses tab-bound revision');
  assert.ok(!doSave.includes("localStorage.getItem('sys_sync_revision')"), 'save never re-reads shared revision');
  assert.ok(doSave.includes('operationId: operationId'), 'operationId sent');
  assert.ok(doSave.includes("result.code === 'MASS_DELETE_BLOCKED'"), 'mass-delete handled');
  assert.ok(doSave.includes('allowMassDelete: true'), 'mass-delete retry only after confirm');
  assert.ok(!/REVISION_CONFLICT[\s\S]{0,1200}doSaveToSheets\(true/.test(doSave), 'no conflict auto-retry');
  const resolve = app.slice(app.indexOf('function resolveSyncConflict'), app.indexOf('function _buildCanonicalSyncSheets'));
  assert.ok(resolve.includes('window.confirm'), 'explicit destructive confirm');
  assert.ok(app.includes("new BroadcastChannel('postgld-sync')"), 'cross-tab channel');
  assert.ok(app.includes('_pendingOperationId(_syncFingerprint())'), 'operationId persisted per attempt');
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

test('app.js validation lookup is identity-keyed and stale-guarded (source)', () => {
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok(!app.includes('_validationByIndex'), 'index-based lookup removed');
  assert.ok(app.includes('_ensureFreshValidation'), 'stale cache revalidates before lookup');
  assert.ok(app.includes('lookupValidation(_validationLookup, rec)'));
  assert.ok(app.includes("action: 'applyOps'"), 'delta save path present');
  assert.ok(app.includes('mode\', \'revision\''), 'revision pre-check present');
});
