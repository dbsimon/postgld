'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sandbox = {
  console,
  Date,
  Set,
  localStorage: { getItem() { return null; }, setItem() {} },
  personNicknames: {}, personNotes: {}, personImages: {}, roleNotes: {}, records: []
};
vm.createContext(sandbox);
for (const file of ['remark-parser.js', 'data-model.js', 'validation-engine.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), sandbox, { filename: file });
}

function row(name, date, pn, extra = {}) {
  return {
    name,
    from_post: '',
    from_dept: '',
    to_post: 'Control Officer',
    to_dept: 'Records Unit',
    date,
    posting_notice: pn,
    remark: '',
    ...extra
  };
}

function ruleIssues(records) {
  sandbox.records = records;
  const result = sandbox.validateAllRecords(records);
  return result.results.flatMap(item => item.issues.map(issue => issue.ruleId));
}

test('different substantive holders with no departure are a blocking overlap', () => {
  const issues = ruleIssues([
    row('First Holder', '01.01.2020', '1/2020'),
    row('Second Holder', '01.01.2022', '2/2022')
  ]);
  assert.ok(issues.includes('C07'));
});

test('an effective departure before the next appointment resolves overlap', () => {
  const issues = ruleIssues([
    row('First Holder', '01.01.2020', '1/2020'),
    row('First Holder', '01.06.2021', '2/2021', {
      from_post: 'Control Officer', from_dept: 'Records Unit',
      to_post: 'Other Officer', to_dept: 'Other Unit',
      remark: 'Transferred to another department.'
    }),
    row('Second Holder', '01.07.2021', '3/2021')
  ]);
  assert.ok(!issues.includes('C07'));
});

test('no-pay leave is not treated as the prior holder leaving', () => {
  const issues = ruleIssues([
    row('First Holder', '01.01.2020', '1/2020'),
    row('First Holder', '01.06.2021', '2/2021', {
      from_post: 'Control Officer', from_dept: 'Records Unit',
      to_post: 'Control Officer', to_dept: 'Records Unit',
      remark: 'On no pay leave from 1.6.2021.'
    }),
    row('Second Holder', '01.07.2021', '3/2021')
  ]);
  assert.ok(issues.includes('C07'));
});

test('cancelled prior appointment does not create a tenure conflict', () => {
  const issues = ruleIssues([
    row('Withdrawn Candidate', '01.01.2020', '1/2020', { cancelledFlag: true }),
    row('Confirmed Holder', '01.01.2021', '2/2021')
  ]);
  assert.ok(!issues.includes('C07'));
});
