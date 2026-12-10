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

    const sheet = {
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
      setColumnWidth: () => sheet,
      getColumnWidth: () => 120,
      autoResizeColumn: () => sheet,
      hideColumns: () => sheet,
      insertRowAfter: (r) => { grid.splice(r, 0, []); },
      clear: () => { grid = []; filterObj = null; cfRules = []; },
      getFilter: () => filterObj,
      clearConditionalFormatRules: () => { cfRules = []; },
      setConditionalFormatRules: (rules) => { cfRules = rules; },
      appendRow: (row) => {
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
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {},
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

  const gasCode = fs.readFileSync(path.join(__dirname, 'Google-App-Script.txt'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(gasCode, sandbox, { filename: 'Google-App-Script.txt' });
  return { sandbox, ss };
}

test('GAS doPost syncWorkbook saves canonical Movements, Notices, Colleagues, and Posts without header duplication or data loss', () => {
  const { sandbox, ss } = createMockGasEnv();

  // Initial GET to seed Config and get revision 0
  const getRes0 = JSON.parse(sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } }).getContent());
  assert.strictEqual(getRes0.revision, 0);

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

  // Verify Current View readable sheet populated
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