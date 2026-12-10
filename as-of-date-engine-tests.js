'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoDir = __dirname;
const sandbox = {
  console,
  Date,
  Set,
  localStorage: {
    getItem() { return null; },
    setItem() {}
  },
  personNicknames: {},
  personNotes: {},
  personImages: {},
  roleNotes: {},
  records: []
};
vm.createContext(sandbox);

for (const file of ['remark-parser.js', 'data-model.js', 'as-of-date-engine.js']) {
  vm.runInContext(
    fs.readFileSync(path.join(repoDir, file), 'utf8'),
    sandbox,
    { filename: file }
  );
}

function posting({
  name,
  fromPost = '',
  fromDept = '',
  toPost = '',
  toDept = '',
  date,
  notice,
  remark = ''
}) {
  const result = sandbox.createMovement({
    name,
    from_post: fromPost,
    from_dept: fromDept,
    to_post: toPost,
    to_dept: toDept,
    date,
    posting_notice: notice,
    remark
  }, 'test');
  sandbox.invalidateOccupancyCache();
  return result;
}

function holder(post, dept) {
  return sandbox.getCurrentHolder(post, dept);
}

test('no-pay leave itself preserves the substantive holder', () => {
  posting({
    name: 'Leave Holder', toPost: 'Leave Role', toDept: 'Leave Unit',
    date: '01.01.2020', notice: '1/2020'
  });
  posting({
    name: 'Leave Holder', fromPost: 'Leave Role', fromDept: 'Leave Unit',
    toPost: 'Leave Role', toDept: 'Leave Unit', date: '01.06.2022',
    notice: '2/2022', remark: 'On no pay leave from 1.6.2022.'
  });

  const current = holder('Leave Role', 'Leave Unit');
  assert.ok(current);
  assert.equal(current.person.name, 'Leave Holder');
  assert.equal(current.movement.effectiveDateKey, '20200101');
  assert.equal(sandbox.getOccupancySnapshot('20220601')['Leave Role||Leave Unit'].isVacant, false);
});

test('a no-pay leave movement with a distinct destination redeploys the holder', () => {
  posting({
    name: 'Redeployed Holder', toPost: 'Original Leave Role', toDept: 'Original Unit',
    date: '01.01.2020', notice: '41/2020'
  });
  posting({
    name: 'Redeployed Holder', fromPost: 'Original Leave Role', fromDept: 'Original Unit',
    toPost: 'Redeployed Leave Role', toDept: 'Redeployed Unit', date: '01.06.2022',
    notice: '42/2022', remark: 'No pay leave appointment to another substantive post.'
  });

  const snapshot = sandbox.getOccupancySnapshot('20220601');
  assert.equal(snapshot['Original Leave Role||Original Unit'].isVacant, true);
  assert.equal(snapshot['Redeployed Leave Role||Redeployed Unit'].substantiveHolder.name, 'Redeployed Holder');
});

test('attachment holds its destination from its effective date until changed', () => {
  posting({
    name: 'Attached Colleague', toPost: 'Home Assignment', toDept: 'Home Unit',
    date: '01.01.2020', notice: '3/2020'
  });
  const attachment = posting({
    name: 'Attached Colleague', fromPost: 'Home Assignment', fromDept: 'Home Unit',
    toPost: 'Host Assignment', toDept: 'Host Unit', date: '01.04.2021',
    notice: '4/2021', remark: 'On attachment to the Host Unit.'
  });

  let current = holder('Host Assignment', 'Host Unit');
  assert.ok(current);
  assert.equal(current.person.name, 'Attached Colleague');
  assert.equal(current.movement.movementId, attachment.movementId);
  let entry = sandbox.getOccupancySnapshot('20210401')['Host Assignment||Host Unit'];
  assert.equal(entry.substantiveHolder.onAttachment, true);
  assert.equal(entry.heldSince, '01.04.2021');

  posting({
    name: 'Replacement Colleague', fromPost: 'Host Assignment', fromDept: 'Host Unit',
    toPost: 'Host Assignment', toDept: 'Host Unit', date: '01.09.2023',
    notice: '5/2023'
  });
  current = holder('Host Assignment', 'Host Unit');
  assert.equal(current.person.name, 'Replacement Colleague');
  entry = sandbox.getOccupancySnapshot('20230901')['Host Assignment||Host Unit'];
  assert.equal(entry.substantiveHolder.onAttachment, false);
});

test('cancelled and superseded movements do not replace an active holder', () => {
  posting({
    name: 'Original Holder', toPost: 'Status Role', toDept: 'Status Unit',
    date: '01.01.2020', notice: '6/2020'
  });
  const cancelled = posting({
    name: 'Cancelled Candidate', fromPost: 'Status Role', fromDept: 'Status Unit',
    toPost: 'Status Role', toDept: 'Status Unit', date: '01.01.2022',
    notice: '7/2022', remark: 'Cancelled — position abolished.'
  });
  const superseded = posting({
    name: 'Superseded Candidate', fromPost: 'Status Role', fromDept: 'Status Unit',
    toPost: 'Status Role', toDept: 'Status Unit', date: '01.01.2023',
    notice: '8/2023', remark: 'Superseded by PN 9/2023.'
  });

  assert.equal(cancelled.cancelledFlag, true);
  assert.equal(superseded.supersededFlag, true);
  const current = holder('Status Role', 'Status Unit');
  assert.ok(current);
  assert.equal(current.person.name, 'Original Holder');
});

test('departures and overlapping reassignments resolve to the actual current holder', () => {
  posting({
    name: 'First Role Holder', toPost: 'Overlap Role', toDept: 'Overlap Unit',
    date: '01.01.2020', notice: '10/2020'
  });
  posting({
    name: 'Second Role Holder', fromPost: 'Overlap Role', fromDept: 'Overlap Unit',
    toPost: 'Overlap Role', toDept: 'Overlap Unit', date: '01.01.2021',
    notice: '11/2021'
  });
  posting({
    name: 'First Role Holder', fromPost: 'Overlap Role', fromDept: 'Overlap Unit',
    date: '01.01.2022', notice: '12/2022', remark: 'Transfer out to another department.'
  });

  let current = holder('Overlap Role', 'Overlap Unit');
  assert.ok(current);
  assert.equal(current.person.name, 'Second Role Holder');

  posting({
    name: 'Departing Holder', toPost: 'Departure Role', toDept: 'Departure Unit',
    date: '01.01.2020', notice: '13/2020'
  });
  posting({
    name: 'Departing Holder', fromPost: 'Departure Role', fromDept: 'Departure Unit',
    date: '01.01.2021', notice: '14/2021', remark: 'Transferred out.'
  });
  current = holder('Departure Role', 'Departure Unit');
  assert.equal(current, null);
});

test('department IDs distinguish movement identities and same-role holders', () => {
  const east = posting({
    name: 'Department Split Person', toPost: 'Shared Title', toDept: 'East Unit',
    date: '01.01.2024', notice: '20/2024'
  });
  const west = posting({
    name: 'Department Split Person', toPost: 'Shared Title', toDept: 'West Unit',
    date: '01.01.2024', notice: '20/2024'
  });

  assert.notEqual(east.movementId, west.movementId);

  const fromEast = posting({
    name: 'Source Department Person', fromPost: 'Prior Role', fromDept: 'Source East',
    toPost: 'Destination Role', toDept: 'Destination Unit', date: '01.01.2025',
    notice: '23/2025'
  });
  const fromWest = posting({
    name: 'Source Department Person', fromPost: 'Prior Role', fromDept: 'Source West',
    toPost: 'Destination Role', toDept: 'Destination Unit', date: '01.01.2025',
    notice: '23/2025'
  });
  assert.notEqual(fromEast.movementId, fromWest.movementId);

  posting({
    name: 'East Department Holder', toPost: 'Department Lookup Role', toDept: 'East Unit',
    date: '01.01.2025', notice: '21/2025'
  });
  posting({
    name: 'West Department Holder', toPost: 'Department Lookup Role', toDept: 'West Unit',
    date: '01.01.2025', notice: '22/2025'
  });
  assert.equal(holder('Department Lookup Role', 'East Unit').person.name, 'East Department Holder');
  assert.equal(holder('Department Lookup Role', 'West Unit').person.name, 'West Department Holder');
});

test('logical duplicates preserve legacy IDs, while hash collisions never overwrite core fields', () => {
  const original = posting({
    name: 'Duplicate Person', toPost: 'Duplicate Role', toDept: 'Duplicate Unit',
    date: '01.01.2025', notice: '30/2025'
  });
  const preservedId = 'legacy-movement-id';
  original.movementId = preservedId;
  const beforeDuplicateCount = sandbox.MovementStore.length;
  const duplicate = posting({
    name: 'Duplicate Person', toPost: 'Duplicate Role', toDept: 'Duplicate Unit',
    date: '01.01.2025', notice: '30/2025', remark: 'Updated metadata'
  });
  assert.equal(duplicate, original);
  assert.equal(duplicate.movementId, preservedId);
  assert.equal(sandbox.MovementStore.length, beforeDuplicateCount);

  const unrelated = posting({
    name: 'Collision Owner', toPost: 'Collision Role', toDept: 'Collision Unit',
    date: '01.01.2024', notice: '31/2024'
  });
  const candidate = {
    name: 'Collision Candidate', toPost: 'Collision Role', toDept: 'Collision Unit',
    date: '01.01.2025', notice: '32/2025'
  };
  const person = sandbox.createPerson(candidate.name, {});
  const toPost = sandbox.createPost(candidate.toPost);
  const toDept = sandbox.createDept(candidate.toDept);
  const notice = sandbox.createNotice(candidate.notice, '');
  const dateKey = '20250101';
  const seed = JSON.stringify([
    person.personId, '', '', toPost.postId, toDept.deptId, dateKey, notice.noticeId
  ]);
  const collidingId = sandbox.hashId(seed);
  unrelated.movementId = collidingId;
  const coreBefore = {
    personId: unrelated.personId,
    fromPostId: unrelated.fromPostId,
    fromDeptId: unrelated.fromDeptId,
    toPostId: unrelated.toPostId,
    toDeptId: unrelated.toDeptId,
    effectiveDateKey: unrelated.effectiveDateKey,
    noticeId: unrelated.noticeId
  };

  const created = posting({ ...candidate, remark: 'Distinct logical record' });
  assert.notEqual(created, unrelated);
  assert.notEqual(created.movementId, collidingId);
  assert.equal(new Set(sandbox.MovementStore.map(m => m.movementId)).size, sandbox.MovementStore.length);
  assert.deepEqual({
    personId: unrelated.personId,
    fromPostId: unrelated.fromPostId,
    fromDeptId: unrelated.fromDeptId,
    toPostId: unrelated.toPostId,
    toDeptId: unrelated.toDeptId,
    effectiveDateKey: unrelated.effectiveDateKey,
    noticeId: unrelated.noticeId
  }, coreBefore);
});
