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
// ---- Step 2a schema v3 -----------------------------------------------------

const COL_HEADERS = ['Person ID','Name','Nickname','Inferred Rank','Notes','Contact URL','Image Filename','Image Data 1','Image Data 2','Image Data 3','Image Data 4','Image Data 5','Image Data 6','Image Data 7','Image Data 8','Created At','Updated At'];
function colleagueRow(id, name, img) {
  return [id, name, '', 'EO', '', '', '', img || '', '', '', '', '', '', '', '',
    '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'];
}
function fullV2Payload(baseRevision, extra) {
  return Object.assign({
    pwd: 'XXXX', schemaVersion: 2, action: 'syncWorkbook', baseRevision,
    sheets: {
      Movements: [MOV_HEADERS.slice(), movementRow(0)],
      Colleagues: [COL_HEADERS.slice(), colleagueRow('p1', 'CHAN Tai-man', 'data:image/png;base64,ABC')]
    },
    supersessionLinks: { n1: { supersededByNoticeId: 'n2', supersedesNoticeIds: [] } },
    movementSupersessionLinks: { m0: { supersededByMovementId: 'm9' } }
  }, extra || {});
}
function get(sandbox, params) {
  return JSON.parse(sandbox.doGet({ parameter: Object.assign({ pwd: 'XXXX' }, params) }).getContent());
}

test('Step 2a migration: v3 columns, Version backfill, Links, SyncOps, idempotent', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const res = post(sandbox, fullV2Payload(0));
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.schemaVersion, 3);
  assert.strictEqual(res.deprecated, true);

  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.deepStrictEqual(mov[0].slice(26), ['Version', 'UpdatedBy', 'DeletedAt', 'LastOpId']);
  assert.strictEqual(mov[1][26], 1, 'Version backfilled to 1');

  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.deepStrictEqual(col[0].slice(17),
    ['Version', 'UpdatedBy', 'DeletedAt', 'LastOpId', 'ImageFileId', 'ImageThumbFileId', 'ImageHash', 'ImageVersion']);
  assert.strictEqual(col[1][17], 1);
  assert.ok(col[1][23], 'ImageHash computed for existing photo');
  assert.strictEqual(col[1][24], 1, 'ImageVersion 1 when photo present');
  assert.strictEqual(col[1][7], 'data:image/png;base64,ABC', 'photo body untouched by migration');

  const links = ss.getSheetByName('Links').getDataRange().getValues();
  assert.strictEqual(links.length, 3, 'header + notice edge + movement edge');
  const kinds = links.slice(1).map((r) => r[1] + '|' + r[2] + '|' + r[3]).sort();
  assert.deepStrictEqual(kinds, ['movement|m0|m9', 'notice|n1|n2']);

  const ops = ss.getSheetByName('SyncOps').getDataRange().getValues();
  assert.strictEqual(ops.length, 2, 'one coarse snapshot op for the v2 save');
  assert.strictEqual(ops[1][0], 1, 'RevisionAfter');
  assert.strictEqual(ops[1][5], 'snapshot');

  assert.strictEqual(scriptProperties.WORKBOOK_REVISION, '1');
  assert.strictEqual(scriptProperties.SCHEMA_V3_MIGRATED, '1');
  assert.strictEqual(sandbox.getConfigValue('SCHEMA_VERSION'), '3');
  assert.ok(sandbox.getConfigValue('SUPERSESSION_LINKS').includes('n2'), 'Config maps kept');

  // Idempotent: a hand-bumped Version survives re-running migration/setup.
  ss.getSheetByName('Movements').getRange(2, 27).setValue(7);
  sandbox.migrateToSchemaV3_();
  sandbox.migrateToSchemaV3_();
  const mov2 = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov2[1][26], 7, 'existing Version never overwritten');
  assert.strictEqual(ss.getSheetByName('Links').getLastRow(), 3, 'no duplicate links');
});

test('Step 2a v2 save preserves v3 tail by ID; new rows default Version=1', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const first = post(sandbox, fullV2Payload(0));
  assert.strictEqual(first.success, true);

  // Simulate Step 2b-era metadata on the surviving rows.
  ss.getSheetByName('Movements').getRange(2, 27, 1, 4).setValues([[7, 'actor-x', '', 'op-7']]);
  ss.getSheetByName('Colleagues').getRange(2, 18, 1, 4).setValues([[3, 'actor-y', '', 'op-3']]);

  const payload = fullV2Payload(first.revision);
  payload.sheets.Movements[1][10] = 'Edited remark';
  payload.sheets.Colleagues.push(colleagueRow('p2', 'WONG Siu-ming', ''));
  const second = post(sandbox, payload);
  assert.strictEqual(second.success, true, JSON.stringify(second));

  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov[1][10], 'Edited remark');
  assert.deepStrictEqual(mov[1].slice(26), [7, 'actor-x', '', 'op-7'], 'v3 tail preserved');

  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col[1][17], 3, 'colleague Version preserved');
  assert.strictEqual(col[2][0], 'p2');
  assert.strictEqual(col[2][17], 1, 'new colleague Version defaults to 1');
  assert.strictEqual(col[2][24], 0, 'new colleague without photo ImageVersion 0');
});

test('Step 2a GET modes: revision, snapshot without photos, changes feed', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const first = post(sandbox, fullV2Payload(0));
  const second = post(sandbox, fullV2Payload(first.revision, { operationId: 'op-2a-2' }));
  assert.strictEqual(second.revision, 2);

  const rev = get(sandbox, { mode: 'revision' });
  assert.strictEqual(rev.success, true);
  assert.strictEqual(rev.schemaVersion, 3);
  assert.strictEqual(rev.revision, 2);
  assert.deepStrictEqual(rev.counts, { movements: 1, notices: 0, colleagues: 1, posts: 0, links: 2 });
  assert.ok(rev.snapshotHash);

  // Script Properties win over a hand-edited Config mirror.
  sandbox.setConfigValue('WORKBOOK_REVISION', '999');
  assert.strictEqual(get(sandbox, { mode: 'revision' }).revision, 2);

  const snap = get(sandbox, { mode: 'snapshot' });
  assert.strictEqual(snap.success, true);
  assert.strictEqual(snap.revision, 2);
  assert.strictEqual(snap.Config, undefined);
  assert.strictEqual(snap.CurrentView, undefined);
  assert.ok(!JSON.stringify(snap).includes('base64,ABC'), 'snapshot carries no photo bodies');
  assert.strictEqual(snap.Colleagues[0][23], 'ImageHash');
  assert.ok(snap.Colleagues[1][23], 'ImageHash present in snapshot');
  assert.strictEqual(snap.Movements[0][26], 'Version');
  assert.strictEqual(snap.Links.length, 3);

  const changes = get(sandbox, { mode: 'changes', since: '0' });
  assert.strictEqual(changes.success, true);
  assert.strictEqual(changes.ops.length, 2);
  assert.deepStrictEqual(changes.ops.map((o) => o.revisionAfter), [1, 2]);
  assert.strictEqual(changes.ops[1].opId, 'op-2a-2');
  assert.strictEqual(changes.ops[0].kind, 'snapshot');

  const none = get(sandbox, { mode: 'changes', since: '2' });
  assert.deepStrictEqual(none.ops, []);
  const ahead = get(sandbox, { mode: 'changes', since: '5' });
  assert.strictEqual(ahead.code, 'RESYNC_REQUIRED');
  const invalid = get(sandbox, { mode: 'changes', since: 'abc' });
  assert.strictEqual(invalid.code, 'INVALID_SINCE');

  // Feed archived away: since=0 can no longer be covered.
  const opsSheet = ss.getSheetByName('SyncOps');
  opsSheet.getRange(2, 1, opsSheet.getLastRow() - 1, 12).clearContent();
  const stale = get(sandbox, { mode: 'changes', since: '0' });
  assert.strictEqual(stale.success, false);
  assert.strictEqual(stale.code, 'RESYNC_REQUIRED');
});

test('Step 2a Links migration from Config maps tombstones removed edges', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  sandbox.setConfigValue('SUPERSESSION_LINKS',
    JSON.stringify({ n5: { supersededByNoticeId: 'n6', supersedesNoticeIds: [] } }));
  sandbox.migrateToSchemaV3_();
  let links = ss.getSheetByName('Links').getDataRange().getValues();
  assert.strictEqual(links.length, 2);
  assert.strictEqual(links[1][6], '', 'alive edge has no DeletedAt');

  sandbox.setConfigValue('SUPERSESSION_LINKS', '{}');
  sandbox.migrateToSchemaV3_();
  links = ss.getSheetByName('Links').getDataRange().getValues();
  assert.strictEqual(links.length, 2, 'removed edge kept as tombstone');
  assert.ok(links[1][6], 'DeletedAt stamped on removed edge');
});

test('Step 2a schemaVersion 3 payload accepted; wrong password rejected on new modes', () => {
  const { sandbox } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const payload = movementsPayload(1, 0);
  payload.schemaVersion = 3;
  const res = post(sandbox, payload);
  assert.strictEqual(res.success, true, JSON.stringify(res));

  const bad = JSON.parse(sandbox.doGet({ parameter: { pwd: 'wrong', mode: 'snapshot' } }).getContent());
  assert.strictEqual(bad.success, false);
});

// ---- Step 2b applyOps -------------------------------------------------------
function applyOps(sandbox, batchId, ops, extra) {
  return post(sandbox, Object.assign({
    pwd: 'XXXX', schemaVersion: 3, action: 'applyOps', batchId,
    actorId: 'device-1', actorName: 'Simon', baseRevision: 0, ops
  }, extra || {}));
}

test('Step 2b applyOps: disjoint edits apply, version bump, SyncOps feed', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const seed = post(sandbox, fullV2Payload(0));
  assert.strictEqual(seed.revision, 1);

  const res = applyOps(sandbox, 'batch-1', [
    { opId: 'o1', entityType: 'movement', entityId: 'm0', kind: 'upsert', baseVersion: 1, patch: { 'Raw Remark': 'Delta edit' } },
    { opId: 'o2', entityType: 'person', entityId: 'p1', kind: 'upsert', baseVersion: 1, patch: { Nickname: 'Ah Man' } }
  ]);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.revision, 2, 'revision bumps once per batch');
  assert.deepStrictEqual(res.applied.map((a) => a.newVersion), [2, 2]);
  assert.deepStrictEqual(res.conflicts, []);
  assert.strictEqual(scriptProperties.READABLES_DIRTY, '1');

  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov[1][10], 'Delta edit');
  assert.deepStrictEqual(mov[1].slice(26), [2, 'Simon', '', 'o1']);
  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col[1][2], 'Ah Man');
  assert.strictEqual(col[1][17], 2);
  assert.strictEqual(col[1][7], 'data:image/png;base64,ABC', 'photo untouched by nickname op');

  const changes = get(sandbox, { mode: 'changes', since: '1' });
  assert.strictEqual(changes.ops.length, 2);
  assert.strictEqual(changes.ops[0].patch['Raw Remark'], 'Delta edit');
});

test('Step 2b applyOps: partial apply with per-op conflict + server entity', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  applyOps(sandbox, 'batch-a', [
    { opId: 'a1', entityType: 'movement', entityId: 'm0', kind: 'upsert', baseVersion: 1, patch: { 'Raw Remark': 'Cloud edit' } }
  ]);
  const res = applyOps(sandbox, 'batch-b', [
    { opId: 'b1', entityType: 'movement', entityId: 'm0', kind: 'upsert', baseVersion: 1, patch: { 'Raw Remark': 'Local edit' } },
    { opId: 'b2', entityType: 'person', entityId: 'p1', kind: 'upsert', baseVersion: 1, patch: { Notes: 'disjoint' } }
  ]);
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.applied.length, 1, 'disjoint op still applies');
  assert.strictEqual(res.conflicts.length, 1);
  assert.strictEqual(res.conflicts[0].code, 'OP_CONFLICT');
  assert.strictEqual(res.conflicts[0].serverVersion, 2);
  assert.strictEqual(res.conflicts[0].serverEntity['Raw Remark'], 'Cloud edit');
  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov[1][10], 'Cloud edit', 'conflicting op not applied');
});

test('Step 2b applyOps: batchId replay is idempotent', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  const ops = [{ opId: 'o1', entityType: 'movement', entityId: 'm0', kind: 'upsert', baseVersion: 1, patch: { 'Raw Remark': 'Once' } }];
  const first = applyOps(sandbox, 'batch-replay', ops);
  const second = applyOps(sandbox, 'batch-replay', ops);
  assert.strictEqual(first.revision, 2);
  assert.strictEqual(second.duplicate, true);
  assert.strictEqual(second.revision, 2, 'replay returns stored result');
  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov[1][26], 2, 'version bumped once only');
  assert.strictEqual(ss.getSheetByName('SyncOps').getLastRow(), 3, 'header + snapshot + 1 op');
});

test('Step 2b applyOps: create, tombstone delete, canonical GET hides deleted', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  const created = applyOps(sandbox, 'batch-create', [
    { opId: 'c1', entityType: 'movement', entityId: 'm-new', kind: 'upsert', baseVersion: 0,
      patch: { Name: 'LEE Mei', 'To Post': 'SO(X)', 'To Dept': 'Dept X', 'Effective Date': '2027-03-01', 'PN No.': '3/2027' } }
  ]);
  assert.strictEqual(created.applied[0].newVersion, 1);
  const del = applyOps(sandbox, 'batch-delete', [
    { opId: 'd1', entityType: 'movement', entityId: 'm-new', kind: 'delete', baseVersion: 1, patch: {} }
  ]);
  assert.strictEqual(del.applied[0].newVersion, 2);
  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov.length, 3, 'tombstone row retained');
  assert.ok(mov[2][28], 'DeletedAt stamped');
  const canonical = get(sandbox, { mode: 'canonical' });
  assert.strictEqual(canonical.Movements.length, 2, 'canonical GET excludes tombstone');
  const snap = get(sandbox, { mode: 'snapshot' });
  assert.strictEqual(snap.Movements.length, 2, 'snapshot excludes tombstone');
  // Edit-vs-delete: stale baseVersion conflicts with deleted server entity.
  const stale = applyOps(sandbox, 'batch-stale', [
    { opId: 's1', entityType: 'movement', entityId: 'm-new', kind: 'upsert', baseVersion: 1, patch: { 'Raw Remark': 'x' } }
  ]);
  assert.strictEqual(stale.conflicts.length, 1);
  assert.ok(stale.conflicts[0].serverEntity.deletedAt);
});

test('Step 2b applyOps: field allowlist, unknown entity, mass-delete guard', () => {
  const { sandbox } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const seed = post(sandbox, movementsPayload(20, 0));
  assert.strictEqual(seed.success, true);
  const badField = applyOps(sandbox, 'batch-bad', [
    { opId: 'x1', entityType: 'movement', entityId: 'm0', kind: 'upsert', baseVersion: 1, patch: { Version: 99 } }
  ]);
  assert.strictEqual(badField.success, false, 'Version is server-owned');
  const badEntity = applyOps(sandbox, 'batch-bad2', [
    { opId: 'x2', entityType: 'config', entityId: 'APP_PASSWORD', kind: 'upsert', baseVersion: 0, patch: { Value: 'hacked' } }
  ]);
  assert.strictEqual(badEntity.success, false, 'Config not writable via ops');
  const unknown = applyOps(sandbox, 'batch-unknown', [
    { opId: 'x3', entityType: 'movement', entityId: 'nope', kind: 'upsert', baseVersion: 3, patch: { 'Raw Remark': 'x' } }
  ]);
  assert.strictEqual(unknown.conflicts[0].reason, 'unknown-entity');
  const delOps = [];
  for (let i = 0; i < 11; i++) {
    delOps.push({ opId: 'del' + i, entityType: 'movement', entityId: 'm' + i, kind: 'delete', baseVersion: 1, patch: {} });
  }
  const blocked = applyOps(sandbox, 'batch-mass', delOps);
  assert.strictEqual(blocked.code, 'MASS_DELETE_BLOCKED');
  const allowed = applyOps(sandbox, 'batch-mass-ok', delOps, { allowMassDelete: true });
  assert.strictEqual(allowed.applied.length, 11);
});

test('Step 2b applyOps: photo op updates chunks/hash, feed redacts body; link op syncs Config', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  const body = 'data:image/jpeg;base64,' + 'Z'.repeat(50000);
  const res = applyOps(sandbox, 'batch-photo', [
    { opId: 'ph1', entityType: 'person', entityId: 'p1', kind: 'upsert', baseVersion: 1, patch: { imageData: body } },
    { opId: 'lk1', entityType: 'link', entityId: 'notice|n1|n3', kind: 'upsert', baseVersion: 0,
      patch: { Kind: 'notice', FromId: 'n1', ToId: 'n3' } }
  ]);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col[1].slice(7, 15).join(''), body, 'photo chunks reassemble');
  assert.ok(col[1][23], 'ImageHash updated');
  assert.strictEqual(col[1][24], 2, 'ImageVersion bumped');
  const changes = get(sandbox, { mode: 'changes', since: '1' });
  assert.ok(!JSON.stringify(changes).includes('ZZZZ'), 'changes feed redacts photo body');
  assert.strictEqual(changes.ops[0].patch.imageChanged, true);
  assert.ok(sandbox.getConfigValue('SUPERSESSION_LINKS').includes('n3'),
    'Config maps rebuilt from Links after link op');
});
