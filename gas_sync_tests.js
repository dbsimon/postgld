'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { test } = require('node:test');

function createMockGasEnv() {
  const sheets = {};

  function makeSheet(name) {
    let grid = []; // 0-indexed rows of arrays
    let filterObj = null;
    let cfRules = [];
    let frozenRows = 0;

    function ensureSize(r, c) {
      while (grid.length < r) grid.push([]);
      for (let i = 0; i < r; i++) {
        while (grid[i].length < c) grid[i].push('');
      }
    }

    const counts = { setValues: 0, appendRow: 0, setColumnWidth: 0, hideColumns: 0 };
    const sheet = {
      _counts: counts,
      getName: () => name,
      getLastRow: () => {
        for (let r = grid.length - 1; r >= 0; r--) {
          if (grid[r].some((v) => v !== '' && v !== null && v !== undefined)) return r + 1;
        }
        return 0;
      },
      getLastColumn: () => {
        let max = 0;
        for (let r = 0; r < grid.length; r++) {
          for (let c = grid[r].length - 1; c >= 0; c--) {
            if (grid[r][c] !== '' && grid[r][c] !== null && grid[r][c] !== undefined) {
              if (c + 1 > max) max = c + 1;
              break;
            }
          }
        }
        return max;
      },
      getMaxRows: () => Math.max(grid.length, 10),
      getFrozenRows: () => frozenRows,
      setFrozenRows: (n) => { frozenRows = n; },
      setColumnWidth: () => { counts.setColumnWidth++; return sheet; },
      getColumnWidth: () => 120,
      autoResizeColumn: () => sheet,
      hideColumns: () => { counts.hideColumns++; return sheet; },
      insertRowAfter: (r) => { grid.splice(r, 0, []); },
      clear: () => { grid = []; filterObj = null; cfRules = []; },
      getFilter: () => filterObj,
      clearConditionalFormatRules: () => { cfRules = []; },
      setConditionalFormatRules: (rules) => { cfRules = rules; },
      appendRow: (row) => {
        counts.appendRow++;
        const nextRow = sheet.getLastRow();
        ensureSize(nextRow + 1, row.length);
        grid[nextRow] = row.slice();
      },
      getDataRange: () => sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), Math.max(sheet.getLastColumn(), 1)),
      getRange: (row, col, numRows = 1, numCols = 1) => {
        const range = {
          getValues: () => {
            const out = [];
            for (let r = 0; r < numRows; r++) {
              const rowArr = [];
              const srcRow = grid[row - 1 + r] || [];
              for (let c = 0; c < numCols; c++) {
                const v = srcRow[col - 1 + c];
                rowArr.push(v === undefined ? '' : v);
              }
              out.push(rowArr);
            }
            return out;
          },
          setValues: (vals) => {
            counts.setValues++;
            ensureSize(row - 1 + numRows, col - 1 + numCols);
            for (let r = 0; r < numRows; r++) {
              for (let c = 0; c < numCols; c++) {
                grid[row - 1 + r][col - 1 + c] = vals[r] && vals[r][c] !== undefined ? vals[r][c] : '';
              }
            }
            return range;
          },
          setValue: (val) => {
            ensureSize(row, col);
            grid[row - 1][col - 1] = val;
            return range;
          },
          clear: () => {
            for (let r = 0; r < numRows; r++) {
              if (!grid[row - 1 + r]) continue;
              for (let c = 0; c < numCols; c++) grid[row - 1 + r][col - 1 + c] = '';
            }
            return range;
          },
          clearContent: () => range.clear(),
          setNumberFormat: () => range,
          setFontWeight: () => range,
          setFontSize: () => range,
          setFontStyle: () => range,
          setFontColor: () => range,
          setBackground: () => range,
          setBackgrounds: () => range,
          setBorder: () => range,
          createFilter: () => {
            filterObj = { remove: () => { filterObj = null; } };
            return filterObj;
          }
        };
        return range;
      }
    };
    return sheet;
  }

  const ss = {
    getId: () => 'mock-ss-id',
    getName: () => 'Mock Posting Manager',
    getUrl: () => 'https://docs.google.com/spreadsheets/d/mock',
    getSheets: () => Object.values(sheets),
    getSheetByName: (name) => sheets[name] || null,
    insertSheet: (name) => {
      sheets[name] = makeSheet(name);
      return sheets[name];
    }
  };

  const scriptProperties = {};
  const projectTriggers = [];
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    String,
    Number,
    Array,
    Object,
    RegExp,
    Error,
    isNaN,
    isFinite,
    parseInt,
    parseFloat,
    Logger: { log: () => {} },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (k in scriptProperties ? scriptProperties[k] : null),
        setProperty: (k, v) => { scriptProperties[k] = String(v); },
        deleteProperty: (k) => { delete scriptProperties[k]; }
      })
    },
    ScriptApp: {
      getProjectTriggers: () => projectTriggers.slice(),
      deleteTrigger: (t) => {
        const i = projectTriggers.indexOf(t);
        if (i !== -1) projectTriggers.splice(i, 1);
      },
      newTrigger: (handler) => {
        const builder = {
          timeBased: () => builder,
          everyMinutes: () => builder,
          create: () => {
            const trigger = { getHandlerFunction: () => handler };
            projectTriggers.push(trigger);
            return trigger;
          }
        };
        return builder;
      }
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {},
        tryLock: () => true,
        releaseLock: () => {}
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({
        _text: txt,
        setMimeType: function() { return this; },
        getContent: function() { return this._text; }
      })
    },
    SpreadsheetApp: {
      BorderStyle: { SOLID: 'SOLID' },
      getActiveSpreadsheet: () => ss,
      newConditionalFormatRule: () => {
        const b = {
          whenFormulaSatisfied: () => b,
          setBackground: () => b,
          setRanges: () => b,
          build: () => ({})
        };
        return b;
      }
    }
  };

  const gasCode = fs.readFileSync(path.join(__dirname, 'google_app_script.txt'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(gasCode, sandbox, { filename: 'google_app_script.txt' });
  return { sandbox, ss, scriptProperties, projectTriggers };
}

test('GAS doPost syncWorkbook saves canonical Movements, Notices, Colleagues, and Posts without header duplication or data loss', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();

  // Initial GET to seed Config and get revision 0
  const getRes0 = JSON.parse(sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } }).getContent());
  assert.strictEqual(getRes0.revision, 0);
  assert.strictEqual(getRes0.Config, undefined, 'canonical GET must not include Config');
  assert.strictEqual(getRes0.CurrentView, undefined, 'canonical GET must not include readable sheets');

  const payload = {
    pwd: 'XXXX',
    schemaVersion: 2,
    action: 'syncWorkbook',
    baseRevision: 0,
    sheets: {
      Movements: [
        ['Movement ID','Name','From Post','From Dept','To Post','To Dept','Effective Date','PN No.','Remark Type','Remark Flags','Raw Remark','Person ID','From Post ID','From Dept ID','To Post ID','To Dept ID','Notice ID','Source Type','Review Status','Validation Status','Validation Issues','Superseded','Cancelled','Acting Flag','Created At','Updated At'],
        ['m1','CHAN Tai-man','ASO(1)','Div A','EO(2)','Div B','2026-12-01','10/2026','general','[]','Normal posting','p1','fp1','fd1','tp2','td2','n1','manual','unreviewed','ok','[]','FALSE','FALSE','FALSE','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z']
      ],
      Notices: [
        ['Notice ID','PN No.','Serial','Issued Month','Issued Year','Status','Review Status','Source File','Movement Count','Superseded By','Created At','Updated At'],
        ['n1','10/2026','0010/2026',12,2026,'valid','unreviewed','',1,'','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z']
      ],
      Colleagues: [
        ['Person ID','Name','Nickname','Inferred Rank','Notes','Contact URL','Image Filename','Image Data 1','Image Data 2','Image Data 3','Image Data 4','Image Data 5','Image Data 6','Image Data 7','Image Data 8','Created At','Updated At'],
        ['p1','CHAN Tai-man','Tai','EO','Very reliable colleague','','','data:image/png;base64,ABC','','','','','','','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z']
      ],
      Posts: [
        ['Post ID','Post Title','Department','Rank Group','Status','Role Note','Current Holder','Current Since','Created At','Updated At'],
        ['tp2','EO(2)','Div B','OTHER','active','Key procurement post','CHAN Tai-man','01.12.2026','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z']
      ]
    },
    auditEvents: [{ id: 'evt_1', eventId: 'evt_1', timestamp: '2026-12-01T00:00:00Z', action: 'CREATE', entityType: 'movement', entityId: 'm1', summary: 'Created m1' }]
  };

  const postRes = JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(payload) } }).getContent());
  assert.strictEqual(postRes.success, true);
  assert.strictEqual(postRes.revision, 1);
  assert.deepStrictEqual(postRes.acceptedEventIds, ['evt_1']);

  // Verify no duplicate header in row 2 of Movements and Effective Date is a Date object
  const movData = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(movData.length, 2);
  assert.strictEqual(movData[1][0], 'm1');
  assert.ok(movData[1][6] instanceof Date);

  // Verify Colleagues notes and image chunk 1 preserved
  const colData = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(colData.length, 2);
  assert.strictEqual(colData[1][4], 'Very reliable colleague');
  assert.strictEqual(colData[1][7], 'data:image/png;base64,ABC');

  // Verify Posts title and role note preserved
  const postData = ss.getSheetByName('Posts').getDataRange().getValues();
  assert.strictEqual(postData.length, 2);
  assert.strictEqual(postData[1][1], 'EO(2)');
  assert.strictEqual(postData[1][5], 'Key procurement post');

  // Step 1a: POST defers readable regeneration (dirty flag, no Current View yet)
  assert.strictEqual(postRes.readablesDirty, true);
  assert.strictEqual(scriptProperties.READABLES_DIRTY, '1');
  assert.strictEqual(ss.getSheetByName('Current View'), null);
  assert.strictEqual(sandbox.regenerateReadableSheetsIfDirty(), true);
  assert.strictEqual(scriptProperties.READABLES_DIRTY, undefined);

  // Verify Current View readable sheet populated after regeneration
  const curView = ss.getSheetByName('Current View').getDataRange().getValues();
  assert.strictEqual(curView.length, 2);
  assert.strictEqual(curView[1][0], 'EO(2)');
  assert.strictEqual(curView[1][2], 'CHAN Tai-man');
  assert.strictEqual(curView[1][3], 'Tai');

  // Verify stale baseRevision returns REVISION_CONFLICT
  const conflictRes = JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(payload) } }).getContent());
  assert.strictEqual(conflictRes.success, false);
  assert.strictEqual(conflictRes.code, 'REVISION_CONFLICT');
  assert.strictEqual(conflictRes.currentRevision, 1);
});

test('GAS doPost overwrite supports legacy Records/Colleagues/Posts format', () => {
  const { sandbox, ss } = createMockGasEnv();
  sandbox.doGet({ parameter: { pwd: 'XXXX' } });

  const legacyPayload = {
    pwd: 'XXXX',
    schemaVersion: 2,
    action: 'overwrite',
    baseRevision: 0,
    sheets: {
      Records: [
        ['姓名 (Name)','原職 (From Post)','原部門 (From Dept)','原崗位備註','現職 (To Post)','現部門 (To Dept)','現崗位備註','生效日期','備註 (Remark)','PN No.'],
        ['WONG Siu-ming','ASO(1)','Div A','','SO(1)','Div C','','15.12.2026','Routine posting','12/2026']
      ],
      Colleagues: [
        ['姓名 (Name)','暱稱 (Nickname)','人物備註','人物相片檔名','人物相片資料_1'],
        ['WONG Siu-ming','Ming','Legacy note','','img123']
      ],
      Posts: [
        ['職位 (Post)','部門 (Department)','狀態 (Status)','現任 (Holder)','崗位備註 (Remark)'],
        ['SO(1)','Div C','active','WONG Siu-ming','Legacy post note']
      ]
    }
  };

  const res = JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(legacyPayload) } }).getContent());
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.revision, 1);

  const colData = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(colData[1][4], 'Legacy note');
  assert.strictEqual(colData[1][7], 'img123');
});


// ---- Step 1a guardrails ---------------------------------------------------

const MOV_HEADERS = ['Movement ID','Name','From Post','From Dept','To Post','To Dept','Effective Date','PN No.','Remark Type','Remark Flags','Raw Remark','Person ID','From Post ID','From Dept ID','To Post ID','To Dept ID','Notice ID','Source Type','Review Status','Validation Status','Validation Issues','Superseded','Cancelled','Acting Flag','Created At','Updated At'];
function movementRow(i) {
  return ['m' + i, 'Person ' + i, 'ASO(1)', 'Div A', 'EO(2)', 'Div B', '2026-12-01', (i + 1) + '/2026',
    'general', '[]', 'Posting', 'p' + i, 'fp', 'fd', 'tp', 'td', 'n' + i, 'manual', 'unreviewed',
    'ok', '[]', 'FALSE', 'FALSE', 'FALSE', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'];
}
function movementsPayload(count, baseRevision, extra) {
  const rows = [MOV_HEADERS.slice()];
  for (let i = 0; i < count; i++) rows.push(movementRow(i));
  return Object.assign({
    pwd: 'XXXX', schemaVersion: 2, action: 'syncWorkbook',
    baseRevision, sheets: { Movements: rows }
  }, extra || {});
}
function post(sandbox, payload) {
  return JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(payload) } }).getContent());
}
function seedMovements(sandbox, count) {
  sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } });
  const res = post(sandbox, movementsPayload(count, 0));
  assert.strictEqual(res.success, true, JSON.stringify(res));
  return res.revision;
}

test('Step 1a mass-delete guard blocks large drop, allowMassDelete passes', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 20);

  const blocked = post(sandbox, movementsPayload(5, rev));
  assert.strictEqual(blocked.success, false);
  assert.strictEqual(blocked.code, 'MASS_DELETE_BLOCKED');
  assert.strictEqual(blocked.sheet, 'Movements');
  assert.strictEqual(blocked.existingRows, 20);
  assert.strictEqual(blocked.incomingRows, 5);
  assert.strictEqual(ss.getSheetByName('Movements').getLastRow(), 21, 'data unchanged after block');

  const allowed = post(sandbox, movementsPayload(5, rev, { allowMassDelete: true }));
  assert.strictEqual(allowed.success, true);
  assert.strictEqual(ss.getSheetByName('Movements').getLastRow(), 6);
});

test('Step 1a empty/header-only wipe of non-empty sheet is blocked', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 3);
  const blocked = post(sandbox, movementsPayload(0, rev));
  assert.strictEqual(blocked.success, false);
  assert.strictEqual(blocked.code, 'MASS_DELETE_BLOCKED');
  assert.strictEqual(ss.getSheetByName('Movements').getLastRow(), 4);
});

test('Step 1a Config sheet write is rejected', () => {
  const { sandbox } = createMockGasEnv();
  sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } });
  const res = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 2, action: 'syncWorkbook', baseRevision: 0,
    sheets: { Config: [['Key', 'Value', 'Description', 'Updated At'], ['APP_PASSWORD', 'hacked', '', '']] }
  });
  assert.strictEqual(res.success, false);
  assert.match(res.error, /Config/);
});

test('Step 1a duplicate IDs and header mismatch are rejected before writing', () => {
  const { sandbox, ss } = createMockGasEnv();
  sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } });
  const dup = movementsPayload(2, 0);
  dup.sheets.Movements[2][0] = dup.sheets.Movements[1][0];
  const dupRes = post(sandbox, dup);
  assert.strictEqual(dupRes.success, false);
  assert.match(dupRes.error, /重複 ID/);
  assert.strictEqual(ss.getSheetByName('Movements').getLastRow(), 1, 'header only, nothing written');

  const badHeader = movementsPayload(1, 0);
  badHeader.sheets.Movements[0][1] = 'Wrong Header';
  const hdrRes = post(sandbox, badHeader);
  assert.strictEqual(hdrRes.success, false);
  assert.match(hdrRes.error, /標題不符/);
});

test('Step 1a operationId duplicate returns stored result without rewriting', () => {
  const { sandbox, ss } = createMockGasEnv();
  sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } });
  const payload = movementsPayload(2, 0, {
    operationId: 'op-test-1',
    auditEvents: [{ id: 'evt_op_1', action: 'CREATE', entityType: 'movement', entityId: 'm0', summary: 'x' }]
  });
  const first = post(sandbox, payload);
  assert.strictEqual(first.success, true);
  assert.strictEqual(first.revision, 1);
  const auditRowsAfterFirst = ss.getSheetByName('Audit Log').getLastRow();
  const movSetValuesAfterFirst = ss.getSheetByName('Movements')._counts.setValues;

  // Same payload again: baseRevision 0 is now stale, but operationId dedupes.
  const second = post(sandbox, payload);
  assert.strictEqual(second.success, true);
  assert.strictEqual(second.duplicate, true);
  assert.strictEqual(second.revision, 1);
  assert.deepStrictEqual(second.acceptedEventIds, ['evt_op_1']);
  assert.strictEqual(ss.getSheetByName('Audit Log').getLastRow(), auditRowsAfterFirst);
  assert.strictEqual(ss.getSheetByName('Movements')._counts.setValues, movSetValuesAfterFirst);
});

test('Step 1a unchanged sheet is skipped on re-save; no routine formatting', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 4);
  const mov = ss.getSheetByName('Movements');
  const setValuesBefore = mov._counts.setValues;
  const widthsBefore = mov._counts.setColumnWidth;

  const res = post(sandbox, movementsPayload(4, rev));
  assert.strictEqual(res.success, true);
  assert.deepStrictEqual(res.skippedSheets, ['Movements']);
  assert.strictEqual(mov._counts.setValues, setValuesBefore, 'no rewrite of unchanged sheet');
  assert.strictEqual(mov._counts.setColumnWidth, widthsBefore, 'no width formatting on save');
  assert.strictEqual(widthsBefore, 0, 'formatting never ran on save path');
});

test('Step 1a full GET regenerates dirty readables; setup installs trigger', () => {
  const { sandbox, ss, scriptProperties, projectTriggers } = createMockGasEnv();
  seedMovements(sandbox, 2);
  assert.strictEqual(scriptProperties.READABLES_DIRTY, '1');
  const full = JSON.parse(sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'full' } }).getContent());
  assert.ok(Array.isArray(full.CurrentView));
  assert.strictEqual(scriptProperties.READABLES_DIRTY, undefined, 'dirty cleared after full GET regen');

  sandbox.setup();
  assert.strictEqual(projectTriggers.length, 1);
  assert.strictEqual(projectTriggers[0].getHandlerFunction(), 'regenerateReadableSheetsIfDirty');
  sandbox.setup();
  assert.strictEqual(projectTriggers.length, 1, 'trigger install is idempotent');
  assert.ok(ss.getSheetByName('Movements')._counts.setColumnWidth > 0, 'setup applies formatting');
});

test('seedCanonicalFromFlat handles 2000 records quickly without O(N^2) slowdown', () => {
  const ctx = {
    console,
    Date,
    Math,
    JSON,
    String,
    Number,
    Array,
    Object,
    Set,
    Map,
    localStorage: { getItem: () => null, setItem: () => {} },
    personNicknames: {},
    personNotes: {},
    personImages: {},
    roleNotes: {},
    postOverrides: {},
    adminOverrides: {}
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'remark-parser.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'data-model.js'), 'utf8'), ctx);

  const sample = [];
  for (let i = 0; i < 2000; i++) {
    sample.push({
      name: 'Person ' + (i % 400),
      from_post: 'ASO(' + (i % 50) + ')',
      from_dept: 'Dept ' + (i % 10),
      to_post: 'EO(' + ((i + 1) % 50) + ')',
      to_dept: 'Dept ' + ((i + 1) % 10),
      date: '01.' + String((i % 12) + 1).padStart(2, '0') + '.2026',
      remark: 'Routine posting',
      posting_notice: (i + 1) + '/2026'
    });
  }

  const t0 = Date.now();
  ctx.seedCanonicalFromFlat(sample);
  const elapsedMs = Date.now() - t0;
  assert.strictEqual(ctx.MovementStore.length, 2000);
  assert.ok(elapsedMs < 1500, `Expected <1500ms for 2000 records, got ${elapsedMs}ms`);
});