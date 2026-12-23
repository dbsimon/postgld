'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');
const { test } = require('node:test');

function createMockGasEnv(options) {
  options = options || {};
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
  // Script-lock mock: held=true simulates another execution (readable
  // trigger / another save) holding the lock. waitLock throws like the
  // real LockService after its timeout; tryLock reports availability.
  const lockState = { held: !!options.lockHeld, waitCalls: [], tryCalls: [], releases: 0 };

  // ---- DriveApp + Utilities mocks (Step 2c) ----
  const drive = {
    folders: {}, files: {}, folderSeq: 0, fileSeq: 0,
    failCreateFolder: false, failCreateFile: false,
    failFileNameIncludes: null, corruptReadback: false
  };
  function makeBlob(bytes, contentType, name) {
    const data = Array.from(bytes || []);
    return {
      _bytes: data, _contentType: contentType || 'application/octet-stream',
      _name: name || '',
      getBytes: () => data.slice(),
      getContentType: () => contentType || 'application/octet-stream',
      getName: () => name || '',
      setName: (n) => { name = n; }
    };
  }
  function iterator(items) {
    let i = 0;
    return { hasNext: () => i < items.length, next: () => items[i++] };
  }
  function makeDriveFile(name, blob, folderId) {
    const id = 'file-' + (++drive.fileSeq);
    const file = {
      _id: id, _name: name, _blob: blob, _folderId: folderId, _trashed: false,
      getId: () => id,
      getName: () => name,
      getBlob: () => makeBlob(blob._bytes, blob._contentType, name),
      setTrashed: (v) => { file._trashed = !!v; return file; },
      isTrashed: () => file._trashed
    };
    drive.files[id] = file;
    return file;
  }
  function makeDriveFolder(name) {
    const id = 'folder-' + (++drive.folderSeq);
    const folder = {
      _id: id, _name: name, _trashed: false,
      getId: () => id,
      getName: () => name,
      isTrashed: () => folder._trashed,
      setTrashed: (v) => { folder._trashed = !!v; return folder; },
      createFile: (blobOrName, content, mimeType) => {
        if (drive.failCreateFile) throw new Error('Drive createFile failed (mock)');
        let blob; let fileName;
        if (typeof blobOrName === 'string') {
          fileName = blobOrName;
          blob = makeBlob(Buffer.from(String(content || ''), 'utf8'), mimeType, fileName);
        } else {
          blob = blobOrName;
          fileName = blob.getName();
        }
        if (drive.failFileNameIncludes && fileName.includes(drive.failFileNameIncludes)) {
          throw new Error('Drive createFile failed for ' + fileName + ' (mock)');
        }
        if (drive.corruptReadback && blob._bytes.length) {
          blob = makeBlob(blob._bytes.map((b, i) => (i === 0 ? b ^ 0xff : b)),
            blob._contentType, fileName);
        }
        return makeDriveFile(fileName, blob, id);
      },
      getFilesByName: (fileName) => iterator(Object.values(drive.files)
        .filter((f) => f._folderId === id && f._name === fileName && !f._trashed)),
      getFiles: () => iterator(Object.values(drive.files)
        .filter((f) => f._folderId === id && !f._trashed))
    };
    drive.folders[id] = folder;
    return folder;
  }
  const DriveAppMock = {
    getFolderById: (id) => {
      const folder = drive.folders[id];
      if (!folder) throw new Error('Folder not found: ' + id);
      return folder;
    },
    createFolder: (name) => {
      if (drive.failCreateFolder) throw new Error('Drive not authorised (mock)');
      return makeDriveFolder(name);
    },
    getFoldersByName: (name) => iterator(Object.values(drive.folders)
      .filter((f) => f._name === name && !f._trashed)),
    getFileById: (id) => {
      const file = drive.files[id];
      if (!file) throw new Error('File not found: ' + id);
      return file;
    }
  };
  const UtilitiesMock = {
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
    computeDigest: (algo, text) =>
      Array.from(crypto.createHash('sha256').update(String(text), 'utf8').digest()),
    base64Encode: (input) => {
      if (typeof input === 'string') return Buffer.from(input, 'utf8').toString('base64');
      return Buffer.from(Array.from(input)).toString('base64');
    },
    base64Decode: (b64) => Array.from(Buffer.from(String(b64), 'base64')),
    newBlob: (bytes, contentType, name) => makeBlob(bytes, contentType, name),
    getUuid: () => crypto.randomUUID()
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
        waitLock: (ms) => {
          lockState.waitCalls.push(ms);
          if (lockState.held) throw new Error('Lock timeout (mock)');
        },
        tryLock: (ms) => {
          lockState.tryCalls.push(ms);
          return !lockState.held;
        },
        releaseLock: () => { lockState.releases++; }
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
    DriveApp: DriveAppMock,
    Utilities: UtilitiesMock,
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
  return { sandbox, ss, scriptProperties, projectTriggers, drive, lockState };
}

test('GAS doPost restoreSnapshot saves canonical Movements, Notices, Colleagues, and Posts without header duplication or data loss', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();

  // Initial GET to seed Config and get revision 0
  const getRes0 = JSON.parse(sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } }).getContent());
  assert.strictEqual(getRes0.revision, 0);
  assert.strictEqual(getRes0.Config, undefined, 'canonical GET must not include Config');
  assert.strictEqual(getRes0.CurrentView, undefined, 'canonical GET must not include readable sheets');

  const payload = {
    pwd: 'XXXX',
    schemaVersion: 3,
    action: 'restoreSnapshot', confirm: 'RESTORE',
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
  assert.strictEqual(movData[1][6], '01.12.2026', 'Effective Date stored as dd.MM.yyyy text (3.14), not a serial Date');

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

test('GAS doPost restoreSnapshot supports legacy Records/Colleagues/Posts format', () => {
  const { sandbox, ss } = createMockGasEnv();
  sandbox.doGet({ parameter: { pwd: 'XXXX' } });

  const legacyPayload = {
    pwd: 'XXXX',
    schemaVersion: 3,
    action: 'restoreSnapshot', confirm: 'RESTORE',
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
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot', confirm: 'RESTORE',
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
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot', confirm: 'RESTORE', baseRevision: 0,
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

test('Step 1a unchanged sheet is skipped on kill-switch v2 re-save; no routine formatting', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();
  const rev = seedMovements(sandbox, 4);
  const mov = ss.getSheetByName('Movements');
  const setValuesBefore = mov._counts.setValues;
  const widthsBefore = mov._counts.setColumnWidth;

  // Hash-skip survives only on the kill-switch v2 path; restore never skips.
  scriptProperties.ALLOW_V2_SAVE = 'true';
  const v2 = movementsPayload(4, rev);
  v2.action = 'syncWorkbook'; delete v2.confirm; v2.schemaVersion = 2;
  const res = post(sandbox, v2);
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
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot', confirm: 'RESTORE', baseRevision,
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
  assert.strictEqual(res.restored, true);
  assert.strictEqual(res.deprecated, undefined);

  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.deepStrictEqual(mov[0].slice(26), ['Version', 'UpdatedBy', 'DeletedAt', 'LastOpId', 'MovementType', 'DepartureReason']);
  assert.strictEqual(mov[1][26], 1, 'Version backfilled to 1');

  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.deepStrictEqual(col[0].slice(17),
    ['Version', 'UpdatedBy', 'DeletedAt', 'LastOpId', 'ImageFileId', 'ImageThumbFileId', 'ImageHash', 'ImageVersion', 'Title']);
  assert.strictEqual(col[1][17], 1);
  assert.ok(col[1][23], 'ImageHash computed for existing photo');
  assert.strictEqual(col[1][24], 1, 'ImageVersion 1 when photo present');
  assert.strictEqual(col[1][7], 'data:image/png;base64,ABC', 'photo body untouched by migration');

  const links = ss.getSheetByName('Links').getDataRange().getValues();
  assert.strictEqual(links.length, 3, 'header + notice edge + movement edge');
  const kinds = links.slice(1).map((r) => r[1] + '|' + r[2] + '|' + r[3]).sort();
  assert.deepStrictEqual(kinds, ['movement|m0|m9', 'notice|n1|n2']);

  const ops = ss.getSheetByName('SyncOps').getDataRange().getValues();
  assert.strictEqual(ops.length, 2, 'one coarse snapshot op for the restore');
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

test('Step 3 restore preserves v3 tail by ID, bumps Version; new rows default Version=1', () => {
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
  // Restore bumps Version + stamps actor/op so pre-restore baseVersions
  // conflict instead of applying on top of restored fields.
  assert.deepStrictEqual(mov[1].slice(26), [8, 'restoreSnapshot', '', 'restoreSnapshot', 'Posting', ''],
    'v3 tail preserved except Version bump + restore stamp');

  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col[1][17], 4, 'colleague Version bumped by restore');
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
  assert.deepStrictEqual(mov[1].slice(26), [2, 'Simon', '', 'o1', 'Posting', '']);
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

test('Step 2b/2c applyOps: photo op routes to Drive, feed redacts body; link op syncs Config', () => {
  const { sandbox, ss, drive } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  const body = 'data:image/jpeg;base64,' + 'Z'.repeat(50000);
  const res = applyOps(sandbox, 'batch-photo', [
    { opId: 'ph1', entityType: 'person', entityId: 'p1', kind: 'upsert', baseVersion: 1, patch: { imageData: body } },
    { opId: 'lk1', entityType: 'link', entityId: 'notice|n1|n3', kind: 'upsert', baseVersion: 0,
      patch: { Kind: 'notice', FromId: 'n1', ToId: 'n3' } }
  ]);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.applied[0].imageStored, 'drive');
  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col[1].slice(7, 15).join(''), '', 'legacy chunks cleared after Drive verify');
  assert.ok(col[1][21], 'ImageFileId set');
  assert.ok(col[1][22], 'ImageThumbFileId set');
  assert.strictEqual(col[1][23], sandbox.hashContent_(body), 'ImageHash = hashContent_(dataUrl)');
  assert.strictEqual(col[1][24], 2, 'ImageVersion bumped');
  assert.strictEqual(drive.files[col[1][21]].getName(), 'p1-full.jpg');
  assert.strictEqual(drive.files[col[1][22]].getName(), 'p1-thumb.jpg');
  const img = get(sandbox, { mode: 'image', id: 'p1', kind: 'full' });
  assert.strictEqual(img.success, true);
  assert.strictEqual(img.dataUrl, body, 'mode=image returns the Drive photo');
  const changes = get(sandbox, { mode: 'changes', since: '1' });
  assert.ok(!JSON.stringify(changes).includes('ZZZZ'), 'changes feed redacts photo body');
  assert.strictEqual(changes.ops[0].patch.imageChanged, true);
  assert.strictEqual(changes.ops[0].patch.imageHash, col[1][23]);
  assert.strictEqual(changes.ops[0].patch.imageVersion, 2);
  assert.ok(sandbox.getConfigValue('SUPERSESSION_LINKS').includes('n3'),
    'Config maps rebuilt from Links after link op');
});

// ---- Step 2c Drive photos ---------------------------------------------------

function imgData(text, mime) {
  return 'data:' + (mime || 'image/jpeg') + ';base64,' +
    Buffer.from(text, 'utf8').toString('base64');
}
function seedColleagues(sandbox, rows) {
  get(sandbox, { mode: 'canonical' });
  const res = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot', confirm: 'RESTORE', baseRevision: 0,
    sheets: { Colleagues: [COL_HEADERS.slice()].concat(rows) }
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
  return res.revision;
}
function colleagueSheetRow(ss, personId) {
  const data = ss.getSheetByName('Colleagues').getDataRange().getValues();
  const row = data.find((r) => String(r[0]) === personId);
  assert.ok(row, 'colleague row exists: ' + personId);
  while (row.length < 25) row.push('');
  return row;
}
function imageUpload(sandbox, extra) {
  return post(sandbox, Object.assign({
    pwd: 'XXXX', schemaVersion: 3, action: 'imageUpload',
    personId: 'p1', actorId: 'device-1', actorName: 'Simon'
  }, extra));
}

test('Step 2c imageUpload: Drive files verified, chunks cleared, fields + SyncOps set', () => {
  const { sandbox, ss, drive, scriptProperties } = createMockGasEnv();
  const legacy = imgData('legacy-photo-bytes');
  const rev = seedColleagues(sandbox, [colleagueRow('p1', 'CHAN Tai-man', legacy)]);
  assert.strictEqual(rev, 1);
  let row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row[24], 1, 'seed ImageVersion 1');
  assert.strictEqual(row[23], sandbox.hashContent_(legacy));

  const ping = JSON.parse(sandbox.doGet({ parameter: { ping: '1' } }).getContent());
  assert.strictEqual(ping.version, '3.23-photo-conflict-yip');

  const full = imgData('new-full-photo-bytes-0123456789');
  const thumb = imgData('thumb-bytes');
  const res = imageUpload(sandbox, {
    batchId: 'img-1', baseImageVersion: 1, imageData: full, thumbData: thumb,
    imageHash: 'client-supplied-hash-is-ignored'
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.revision, 2, 'revision bumps once');
  assert.strictEqual(res.imageVersion, 2);
  assert.strictEqual(res.imageHash, sandbox.hashContent_(full),
    'server hashContent_(dataUrl) wins over client hash');
  assert.ok(res.imageFileId && res.imageThumbFileId);
  assert.strictEqual(scriptProperties.POSTGLD_PHOTOS_FOLDER_ID,
    Object.keys(drive.folders)[0], 'folder id cached in Script Properties');
  assert.strictEqual(Object.values(drive.folders)[0].getName(), 'PostgldPhotos');
  assert.strictEqual(scriptProperties.READABLES_DIRTY, '1');

  row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row.slice(7, 15).join(''), '', 'chunks cleared after verify');
  assert.strictEqual(row[21], res.imageFileId);
  assert.strictEqual(row[22], res.imageThumbFileId);
  assert.strictEqual(row[23], res.imageHash);
  assert.strictEqual(row[24], 2);
  assert.strictEqual(drive.files[res.imageFileId].getName(), 'p1-full.jpg');
  assert.strictEqual(drive.files[res.imageThumbFileId].getName(), 'p1-thumb.jpg');
  assert.strictEqual(drive.files[res.imageFileId]._trashed, false);

  const ops = ss.getSheetByName('SyncOps').getDataRange().getValues();
  const imgOp = ops[ops.length - 1];
  assert.strictEqual(imgOp[0], 2, 'RevisionAfter');
  assert.strictEqual(imgOp[3], 'person');
  assert.strictEqual(imgOp[4], 'p1');
  assert.strictEqual(imgOp[5], 'image');
  const patch = JSON.parse(imgOp[11]);
  assert.deepStrictEqual(patch,
    { imageChanged: true, imageHash: res.imageHash, imageVersion: 2 });
  assert.ok(!imgOp[11].includes('base64'), 'no photo body in SyncOps');

  const fullImg = get(sandbox, { mode: 'image', id: 'p1', kind: 'full' });
  assert.strictEqual(fullImg.dataUrl, full);
  assert.strictEqual(fullImg.hash, res.imageHash);
  assert.strictEqual(fullImg.imageVersion, 2);
  assert.strictEqual(fullImg.source, 'drive');
  const thumbImg = get(sandbox, { mode: 'image', id: 'p1', kind: 'thumb' });
  assert.strictEqual(thumbImg.dataUrl, thumb);

  // Canonical GET carries the v3 tail incl. ImageFileId, chunks empty.
  const canonical = get(sandbox, { mode: 'canonical' });
  assert.strictEqual(canonical.Colleagues[0][21], 'ImageFileId');
  assert.strictEqual(canonical.Colleagues[1].length, 26, 'v3 tail + Title');
  assert.strictEqual(canonical.Colleagues[0][25], 'Title');
  assert.strictEqual(canonical.Colleagues[1][21], res.imageFileId);
  assert.strictEqual(canonical.Colleagues[1].slice(7, 15).join(''), '');
  // Snapshot unchanged: no bodies, fileId/hash present.
  const snap = get(sandbox, { mode: 'snapshot' });
  assert.strictEqual(snap.Colleagues[1][21], res.imageFileId);
  assert.ok(!JSON.stringify(snap).includes('new-full-photo'));
});

test('Step 2c imageUpload: thumb defaults to full copy; batch replay idempotent', () => {
  const { sandbox, ss, drive } = createMockGasEnv();
  seedColleagues(sandbox, [colleagueRow('p1', 'CHAN Tai-man', '')]);
  const full = imgData('only-full-bytes');
  const payload = { batchId: 'img-replay', baseImageVersion: 0, imageData: full };
  const first = imageUpload(sandbox, payload);
  assert.strictEqual(first.success, true, JSON.stringify(first));
  assert.strictEqual(first.imageVersion, 1);
  assert.notStrictEqual(first.imageFileId, first.imageThumbFileId,
    'thumb is a separate file copy of full');
  const thumbImg = get(sandbox, { mode: 'image', id: 'p1', kind: 'thumb' });
  assert.strictEqual(thumbImg.dataUrl, full, 'thumb serves full copy');

  const fileCount = Object.keys(drive.files).length;
  const replay = imageUpload(sandbox, payload);
  assert.strictEqual(replay.success, true);
  assert.strictEqual(replay.duplicate, true);
  assert.strictEqual(replay.revision, first.revision);
  assert.strictEqual(replay.imageVersion, 1, 'no second ImageVersion bump');
  assert.strictEqual(Object.keys(drive.files).length, fileCount, 'no new Drive files');
  assert.strictEqual(colleagueSheetRow(ss, 'p1')[24], 1);
});

test('Step 2c imageUpload: version conflict and Drive failure leave row untouched', () => {
  const { sandbox, ss, drive } = createMockGasEnv();
  const legacy = imgData('keep-me-legacy');
  seedColleagues(sandbox, [colleagueRow('p1', 'CHAN Tai-man', legacy)]);

  const conflict = imageUpload(sandbox, {
    batchId: 'img-conflict', baseImageVersion: 99, imageData: imgData('other')
  });
  assert.strictEqual(conflict.success, false);
  assert.strictEqual(conflict.code, 'IMAGE_VERSION_CONFLICT');
  assert.strictEqual(conflict.serverImageVersion, 1);
  assert.strictEqual(conflict.serverImageHash, sandbox.hashContent_(legacy));
  let row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row.slice(7, 15).join(''), legacy, 'chunks untouched on conflict');
  assert.strictEqual(row[24], 1);
  assert.strictEqual(Object.keys(drive.files).length, 0, 'no Drive write on conflict');

  // Drive create failure: chunks/fields/revision untouched, retry works.
  drive.failCreateFile = true;
  const failed = imageUpload(sandbox, {
    batchId: 'img-drive-fail', baseImageVersion: 1, imageData: imgData('new-photo')
  });
  assert.strictEqual(failed.success, false);
  assert.strictEqual(failed.code, 'IMAGE_DRIVE_ERROR');
  row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row.slice(7, 15).join(''), legacy, 'chunks untouched on Drive error');
  assert.strictEqual(row[21], '');
  assert.strictEqual(row[24], 1);
  assert.strictEqual(get(sandbox, { mode: 'revision' }).revision, 1, 'no revision bump');

  drive.failCreateFile = false;
  const retry = imageUpload(sandbox, {
    batchId: 'img-drive-fail', baseImageVersion: 1, imageData: imgData('new-photo')
  });
  assert.strictEqual(retry.success, true, 'same batchId retries after Drive error');
  assert.strictEqual(colleagueSheetRow(ss, 'p1').slice(7, 15).join(''), '');

  // Corrupt readback: verify fails, chunks of a legacy person stay put.
  const env2 = createMockGasEnv();
  seedColleagues(env2.sandbox, [colleagueRow('p1', 'CHAN Tai-man', legacy)]);
  env2.drive.corruptReadback = true;
  const verifyFail = imageUpload(env2.sandbox, {
    batchId: 'img-verify', baseImageVersion: 1, imageData: imgData('replacement')
  });
  assert.strictEqual(verifyFail.success, false);
  assert.strictEqual(verifyFail.code, 'IMAGE_VERIFY_FAILED');
  const row2 = colleagueSheetRow(env2.ss, 'p1');
  assert.strictEqual(row2.slice(7, 15).join(''), legacy,
    'chunks cleared only after verify — verify failure keeps them');
  assert.strictEqual(row2[21], '');
  assert.ok(Object.values(env2.drive.files).every((f) => f._trashed),
    'unverified new Drive files are trashed');
});

test('Step 2c imageDelete: trashes files, clears fields, idempotent replay', () => {
  const { sandbox, ss, drive } = createMockGasEnv();
  seedColleagues(sandbox, [colleagueRow('p1', 'CHAN Tai-man', imgData('to-delete'))]);
  const up = imageUpload(sandbox, {
    batchId: 'img-up', baseImageVersion: 1, imageData: imgData('drive-photo')
  });
  assert.strictEqual(up.success, true);

  const stale = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'imageDelete', personId: 'p1',
    batchId: 'img-del-stale', baseImageVersion: 1
  });
  assert.strictEqual(stale.code, 'IMAGE_VERSION_CONFLICT');
  assert.strictEqual(drive.files[up.imageFileId]._trashed, false);

  const delPayload = {
    pwd: 'XXXX', schemaVersion: 3, action: 'imageDelete', personId: 'p1',
    batchId: 'img-del', baseImageVersion: 2, actorId: 'device-1'
  };
  const del = post(sandbox, delPayload);
  assert.strictEqual(del.success, true, JSON.stringify(del));
  assert.strictEqual(del.imageVersion, 3);
  assert.strictEqual(del.revision, up.revision + 1);
  assert.strictEqual(drive.files[up.imageFileId]._trashed, true, 'full trashed');
  assert.strictEqual(drive.files[up.imageThumbFileId]._trashed, true, 'thumb trashed');
  const row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row[21], '');
  assert.strictEqual(row[22], '');
  assert.strictEqual(row[23], '');
  assert.strictEqual(row[24], 3);
  assert.strictEqual(row.slice(7, 15).join(''), '');

  const ops = ss.getSheetByName('SyncOps').getDataRange().getValues();
  const patch = JSON.parse(ops[ops.length - 1][11]);
  assert.strictEqual(patch.imageChanged, true);
  assert.strictEqual(patch.imageDeleted, true);
  assert.strictEqual(patch.imageVersion, 3);

  const gone = get(sandbox, { mode: 'image', id: 'p1', kind: 'full' });
  assert.strictEqual(gone.success, false);
  assert.strictEqual(gone.code, 'IMAGE_NOT_FOUND');

  const replay = post(sandbox, delPayload);
  assert.strictEqual(replay.duplicate, true);
  assert.strictEqual(colleagueSheetRow(ss, 'p1')[24], 3, 'no second bump on replay');
});

test('Step 2c mode=image: legacy fallback, not-found, bad kind, wrong password', () => {
  const { sandbox } = createMockGasEnv();
  const legacy = 'data:image/png;base64,ABC';
  seedColleagues(sandbox, [
    colleagueRow('p1', 'CHAN Tai-man', legacy),
    colleagueRow('p2', 'WONG Siu-ming', '')
  ]);
  const full = get(sandbox, { mode: 'image', id: 'p1', kind: 'full' });
  assert.strictEqual(full.success, true);
  assert.strictEqual(full.source, 'legacy');
  assert.strictEqual(full.dataUrl, legacy);
  assert.strictEqual(full.base64, 'ABC');
  assert.strictEqual(full.hash, sandbox.hashContent_(legacy));
  assert.strictEqual(full.imageVersion, 1);
  const thumb = get(sandbox, { mode: 'image', id: 'p1', kind: 'thumb' });
  assert.strictEqual(thumb.dataUrl, legacy, 'legacy thumb falls back to the body');

  assert.strictEqual(get(sandbox, { mode: 'image', id: 'p2', kind: 'full' }).code,
    'IMAGE_NOT_FOUND');
  assert.strictEqual(get(sandbox, { mode: 'image', id: 'nope', kind: 'full' }).code,
    'IMAGE_NOT_FOUND');
  assert.strictEqual(get(sandbox, { mode: 'image', id: 'p1', kind: 'huge' }).code,
    'INVALID_IMAGE_KIND');
  const badPwd = JSON.parse(sandbox.doGet({
    parameter: { pwd: 'wrong', mode: 'image', id: 'p1', kind: 'full' }
  }).getContent());
  assert.strictEqual(badPwd.success, false);
});

test('Step 2c migratePhotos: limit, resumable, one revision bump, idempotent', () => {
  const { sandbox, ss, drive } = createMockGasEnv();
  const rev = seedColleagues(sandbox, [
    colleagueRow('p1', 'CHAN Tai-man', imgData('photo-one')),
    colleagueRow('p2', 'WONG Siu-ming', imgData('photo-two')),
    colleagueRow('p3', 'LEE Mei', imgData('photo-three')),
    colleagueRow('p4', 'HO Ka', '')
  ]);
  const first = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'migratePhotos',
    limit: 2, batchId: 'mig-1', actorId: 'device-1'
  });
  assert.strictEqual(first.success, true, JSON.stringify(first));
  assert.strictEqual(first.migrated, 2);
  assert.strictEqual(first.failed, 0);
  assert.strictEqual(first.remaining, 1);
  assert.strictEqual(first.revision, rev + 1, 'one revision bump for the run');
  let row = colleagueSheetRow(ss, 'p1');
  assert.ok(row[21] && row[22], 'fileIds set');
  assert.strictEqual(row.slice(7, 15).join(''), '', 'chunks cleared after verify');
  assert.strictEqual(row[23], sandbox.hashContent_(imgData('photo-one')),
    'hash preserved across migration');
  assert.strictEqual(row[24], 2, 'ImageVersion bumped');
  assert.strictEqual(get(sandbox, { mode: 'image', id: 'p1', kind: 'thumb' }).dataUrl,
    imgData('photo-one'), 'migrated thumb is a full copy');
  assert.strictEqual(colleagueSheetRow(ss, 'p3').slice(7, 15).join(''),
    imgData('photo-three'), 'over-limit person untouched');

  const ops = ss.getSheetByName('SyncOps').getDataRange().getValues()
    .filter((r) => r[5] === 'image');
  assert.strictEqual(ops.length, 2, 'one SyncOps entry per migrated person');
  assert.ok(ops.every((r) => r[0] === rev + 1), 'all at the single new revision');

  const replay = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'migratePhotos',
    limit: 2, batchId: 'mig-1'
  });
  assert.strictEqual(replay.duplicate, true, 'same batchId replays stored result');
  assert.strictEqual(replay.migrated, 2);
  assert.strictEqual(colleagueSheetRow(ss, 'p3')[21], '', 'replay migrates nobody new');

  const second = sandbox.migratePhotosToDrive(20);
  assert.strictEqual(second.migrated, 1, 'editor run resumes the remainder');
  assert.strictEqual(second.remaining, 0);
  const third = sandbox.migratePhotosToDrive();
  assert.strictEqual(third.migrated, 0, 'idempotent: nothing left to migrate');
  assert.strictEqual(third.remaining, 0);
  assert.strictEqual(third.revision, second.revision, 'no bump when nothing migrated');
  assert.strictEqual(Object.keys(drive.files).length, 6, 'full+thumb per person');
});

test('Step 2c migratePhotos: partial failure leaves bad person untouched', () => {
  const { sandbox, ss } = createMockGasEnv();
  seedColleagues(sandbox, [
    colleagueRow('p-bad', 'BAD Photo', 'data:image/jpeg;base64,!!!not-base64!!!'),
    colleagueRow('p1', 'CHAN Tai-man', imgData('good-one')),
    colleagueRow('p2', 'WONG Siu-ming', imgData('good-two'))
  ]);
  const res = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'migratePhotos', limit: 20
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.migrated, 2, 'good people still migrate');
  assert.strictEqual(res.failed, 1);
  assert.strictEqual(res.remaining, 1);
  assert.strictEqual(res.errors.length, 1);
  assert.strictEqual(res.errors[0].personId, 'p-bad');
  const bad = colleagueSheetRow(ss, 'p-bad');
  assert.strictEqual(bad.slice(7, 15).join(''),
    'data:image/jpeg;base64,!!!not-base64!!!', 'bad person chunks untouched');
  assert.strictEqual(bad[21], '');
  assert.ok(colleagueSheetRow(ss, 'p1')[21]);
  assert.ok(colleagueSheetRow(ss, 'p2')[21]);

  const again = sandbox.migratePhotosToDrive(20);
  assert.strictEqual(again.migrated, 0, 'second run migrates 0');
  assert.strictEqual(again.failed, 1, 'bad person still reported');
  assert.strictEqual(again.remaining, 1);
});

test('Step 3 restore: Drive fields preserved, same-hash chunks dropped, differing chunks clear fileIds', () => {
  const { sandbox, ss } = createMockGasEnv();
  const photo = imgData('migrated-photo');
  let rev = seedColleagues(sandbox, [colleagueRow('p1', 'CHAN Tai-man', photo)]);
  const mig = sandbox.migratePhotosToDrive(20);
  assert.strictEqual(mig.migrated, 1);
  rev = mig.revision;
  const before = colleagueSheetRow(ss, 'p1');
  assert.ok(before[21]);

  function v2Save(chunks, nickname) {
    const row = colleagueRow('p1', 'CHAN Tai-man', chunks);
    row[2] = nickname;
    return post(sandbox, {
      pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot', confirm: 'RESTORE',
      baseRevision: rev,
      sheets: { Colleagues: [COL_HEADERS.slice(), row] }
    });
  }

  // Snapshot-blanked client: empty chunks must not wipe the Drive photo.
  let res = v2Save('', 'Ah Man');
  assert.strictEqual(res.success, true, JSON.stringify(res));
  rev = res.revision;
  let row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row[2], 'Ah Man');
  assert.strictEqual(row[21], before[21], 'ImageFileId preserved');
  assert.strictEqual(row[22], before[22], 'ImageThumbFileId preserved');
  assert.strictEqual(row[23], before[23], 'ImageHash preserved');
  assert.strictEqual(row[24], before[24], 'ImageVersion preserved');
  assert.strictEqual(row.slice(7, 15).join(''), '');

  // Restore re-sending the same photo body: chunks dropped, Drive kept.
  res = v2Save(photo, 'Ah Man 2');
  assert.strictEqual(res.success, true, JSON.stringify(res));
  rev = res.revision;
  row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row.slice(7, 15).join(''), '', 'same-hash chunks not resurrected');
  assert.strictEqual(row[21], before[21]);
  assert.strictEqual(row[24], before[24], 'no ImageVersion bump for same photo');

  // Restore with a different photo body: chunks win, Drive ids cleared.
  const newPhoto = imgData('brand-new-legacy-photo');
  res = v2Save(newPhoto, 'Ah Man 3');
  assert.strictEqual(res.success, true, JSON.stringify(res));
  row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row.slice(7, 15).join(''), newPhoto, 'legacy chunks kept');
  assert.strictEqual(row[21], '', 'stale ImageFileId cleared');
  assert.strictEqual(row[22], '', 'stale ImageThumbFileId cleared');
  assert.strictEqual(row[23], sandbox.hashContent_(newPhoto));
  assert.strictEqual(row[24], before[24] + 1, 'ImageVersion bumped');
  const img = get(sandbox, { mode: 'image', id: 'p1', kind: 'full' });
  assert.strictEqual(img.source, 'legacy');
  assert.strictEqual(img.dataUrl, newPhoto, 'stale Drive copy is never served');
});

test('Step 2c applyOps imageData: Drive failure falls back to chunks; empty deletes', () => {
  const { sandbox, ss, drive } = createMockGasEnv();
  seedColleagues(sandbox, [colleagueRow('p1', 'CHAN Tai-man', imgData('seed-photo'))]);
  drive.failCreateFolder = true;
  const body = imgData('fallback-photo');
  const res = applyOps(sandbox, 'batch-fallback', [
    { opId: 'f1', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 1, patch: { imageData: body } }
  ]);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.applied[0].imageStored, 'chunks');
  let row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row.slice(7, 15).join(''), body, 'photo kept as chunks');
  assert.strictEqual(row[21], '');
  assert.strictEqual(row[23], sandbox.hashContent_(body));
  assert.strictEqual(row[24], 2);

  const del = applyOps(sandbox, 'batch-img-delete', [
    { opId: 'f2', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 2, patch: { imageData: '' } }
  ]);
  assert.strictEqual(del.applied[0].imageStored, 'deleted');
  row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row.slice(7, 15).join(''), '');
  assert.strictEqual(row[23], '');
  assert.strictEqual(row[24], 3);
  const changes = get(sandbox, { mode: 'changes', since: String(res.revision) });
  assert.strictEqual(changes.ops[0].patch.imageDeleted, true);
});

test('Step 2c applyOps imageData delete trashes Drive files', () => {
  const { sandbox, ss, drive } = createMockGasEnv();
  seedColleagues(sandbox, [colleagueRow('p1', 'CHAN Tai-man', '')]);
  const up = applyOps(sandbox, 'batch-up-drive', [
    { opId: 'u1', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 1, patch: { imageData: imgData('drive-via-ops') } }
  ]);
  assert.strictEqual(up.applied[0].imageStored, 'drive');
  const row = colleagueSheetRow(ss, 'p1');
  const fileId = row[21];
  const thumbId = row[22];
  const del = applyOps(sandbox, 'batch-del-drive', [
    { opId: 'u2', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 2, patch: { imageData: null } }
  ]);
  assert.strictEqual(del.applied[0].imageStored, 'deleted');
  assert.strictEqual(drive.files[fileId]._trashed, true);
  assert.strictEqual(drive.files[thumbId]._trashed, true);
  assert.strictEqual(colleagueSheetRow(ss, 'p1')[21], '');
});

test('Step 2c setup ensures Drive folder; Drive failure does not fail setup', () => {
  const ok = createMockGasEnv();
  const okRes = ok.sandbox.setup();
  assert.strictEqual(okRes.success, true);
  assert.ok(okRes.photosFolderId);
  assert.match(okRes.note, /PostgldPhotos/);
  assert.strictEqual(ok.scriptProperties.POSTGLD_PHOTOS_FOLDER_ID, okRes.photosFolderId);
  assert.strictEqual(ok.scriptProperties.POSTGLD_PHOTOS_FOLDER_STATUS, 'ok');
  assert.strictEqual(ok.sandbox._getPhotosFolder_(false).getId(), okRes.photosFolderId);

  const denied = createMockGasEnv();
  denied.drive.failCreateFolder = true;
  const deniedRes = denied.sandbox.setup();
  assert.strictEqual(deniedRes.success, true, 'setup survives Drive auth failure');
  assert.strictEqual(deniedRes.photosFolderId, '');
  assert.match(deniedRes.note, /NOT created/);
  assert.match(denied.scriptProperties.POSTGLD_PHOTOS_FOLDER_STATUS, /^error: /);
  assert.strictEqual(denied.projectTriggers.length, 1, 'trigger still installed');
  assert.strictEqual(denied.sandbox._getPhotosFolder_(false), null,
    'create=false returns null when folder unavailable');
});

// ---- Step 3: v2 save retired, restoreSnapshot, kill-switch -----------------
test('Step 3 plain v2 save rejected V2_SAVE_RETIRED, nothing written', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 2);
  for (const action of ['syncWorkbook', 'overwrite']) {
    const payload = movementsPayload(3, rev);
    payload.action = action; delete payload.confirm; payload.schemaVersion = 2;
    const res = post(sandbox, payload);
    assert.strictEqual(res.success, false, action);
    assert.strictEqual(res.code, 'V2_SAVE_RETIRED', action);
    assert.match(res.message, /update the Posting Manager frontend/);
    assert.strictEqual(res.currentRevision, rev);
  }
  assert.strictEqual(ss.getSheetByName('Movements').getLastRow(), 3, 'data unchanged');
  assert.strictEqual(get(sandbox, { mode: 'revision' }).revision, rev, 'revision unchanged');
});

test('Step 3 restoreSnapshot without confirm rejected; with confirm applies', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 2);

  for (const confirm of [undefined, '', 'restore', 'YES']) {
    const payload = movementsPayload(2, rev);
    if (confirm === undefined) delete payload.confirm; else payload.confirm = confirm;
    const res = post(sandbox, payload);
    assert.strictEqual(res.success, false, String(confirm));
    assert.strictEqual(res.code, 'RESTORE_CONFIRM_REQUIRED', String(confirm));
  }
  assert.strictEqual(get(sandbox, { mode: 'revision' }).revision, rev, 'nothing written');

  const payload = movementsPayload(2, rev, { operationId: 'restore-op-1', actorName: 'Simon' });
  payload.sheets.Movements[1][10] = 'Restored remark';
  const res = post(sandbox, payload);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.restored, true);
  assert.strictEqual(res.revision, rev + 1, 'revision bumped once');

  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov[1][10], 'Restored remark');
  assert.strictEqual(mov[1][26], 2, 'restored row Version bumped 1 -> 2');
  assert.strictEqual(mov[1][27], 'Simon', 'UpdatedBy stamped');
  assert.strictEqual(mov[1][29], 'restore-op-1', 'LastOpId stamped');

  const ops = ss.getSheetByName('SyncOps').getDataRange().getValues();
  const last = ops[ops.length - 1];
  assert.strictEqual(last[0], rev + 1, 'SyncOps RevisionAfter');
  assert.strictEqual(last[5], 'snapshot', 'coarse snapshot entry forces delta resync');
  assert.match(last[11], /restoreSnapshot/);

  const audit = ss.getSheetByName('Audit Log').getDataRange().getValues();
  assert.ok(audit.some((r) => r[1] === 'restoreSnapshot' && /admin whole-workbook restore/.test(r[4])),
    'audit logged');

  // Idempotent replay via operationId (stale baseRevision is fine).
  const replay = post(sandbox, payload);
  assert.strictEqual(replay.success, true);
  assert.strictEqual(replay.duplicate, true);
  assert.strictEqual(replay.revision, rev + 1);
  assert.strictEqual(ss.getSheetByName('Movements').getDataRange().getValues()[1][26], 2,
    'replay does not re-apply / re-bump');

  // batchId works as the idempotency key too.
  const batchPayload = movementsPayload(2, rev + 1, { batchId: 'restore-batch-1' });
  const batchRes = post(sandbox, batchPayload);
  assert.strictEqual(batchRes.success, true, JSON.stringify(batchRes));
  const batchReplay = post(sandbox, batchPayload);
  assert.strictEqual(batchReplay.duplicate, true);
});

test('Step 3 restore: mass-delete guard, stale revision, tombstone semantics', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 20);

  const blocked = post(sandbox, movementsPayload(5, rev));
  assert.strictEqual(blocked.code, 'MASS_DELETE_BLOCKED');
  assert.match(blocked.message, /^Restore blocked/);
  const allowed = post(sandbox, movementsPayload(5, rev, { allowMassDelete: true }));
  assert.strictEqual(allowed.success, true);

  const stale = post(sandbox, movementsPayload(5, rev));
  assert.strictEqual(stale.code, 'REVISION_CONFLICT', 'fresh baseRevision required');

  // Tombstone: delete m0 via delta, then restore a snapshot containing it
  // (resurrected alive) and omitting m1 (physically removed).
  const del = applyOps(sandbox, 'batch-del-m0', [
    { opId: 'd1', entityType: 'movement', entityId: 'm0', kind: 'delete', baseVersion: 2, patch: {} }
  ], { baseRevision: allowed.revision });
  assert.strictEqual(del.success, true, JSON.stringify(del));
  assert.strictEqual(del.applied.length, 1);
  const rows = [MOV_HEADERS.slice(), movementRow(0), movementRow(2), movementRow(3), movementRow(4)];
  const res = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot', confirm: 'RESTORE',
    baseRevision: del.revision, sheets: { Movements: rows }
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  const ids = mov.slice(1).map((r) => r[0]);
  assert.deepStrictEqual(ids, ['m0', 'm2', 'm3', 'm4'], 'absent row removed, tombstone row back');
  assert.strictEqual(mov[1][28], '', 'DeletedAt cleared for restored row');
});

test('Step 3 kill-switch ALLOW_V2_SAVE re-enables v2 temporarily', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();
  const rev = seedMovements(sandbox, 2);
  const v2 = movementsPayload(2, rev);
  v2.action = 'syncWorkbook'; delete v2.confirm; v2.schemaVersion = 2;
  assert.strictEqual(post(sandbox, v2).code, 'V2_SAVE_RETIRED');

  sandbox.enableV2SaveTemporarily();
  assert.strictEqual(scriptProperties.ALLOW_V2_SAVE, 'true');
  const res = post(sandbox, v2);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.deprecated, true);
  assert.strictEqual(res.v2SaveAllowedByKillSwitch, true);
  assert.strictEqual(res.revision, rev + 1);
  // Kill-switch v2 keeps old tail behaviour (Version preserved, not bumped).
  assert.strictEqual(ss.getSheetByName('Movements').getDataRange().getValues()[1][26], 1);

  sandbox.disableV2Save();
  assert.strictEqual(scriptProperties.ALLOW_V2_SAVE, undefined);
  const v2b = movementsPayload(2, rev + 1);
  v2b.action = 'syncWorkbook'; delete v2b.confirm; v2b.schemaVersion = 2;
  assert.strictEqual(post(sandbox, v2b).code, 'V2_SAVE_RETIRED');
});

test('applyOps: patch identical to server is no-op apply, not conflict', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  const created = applyOps(sandbox, 'batch-notice-create', [
    { opId: 'n1c', entityType: 'notice', entityId: 'n1', kind: 'upsert', baseVersion: 0,
      patch: { 'PN No.': '10/2026', Status: 'valid', 'Review Status': 'unreviewed', 'Source File': '', 'Superseded By': '' } }
  ]);
  assert.strictEqual(created.conflicts.length, 0, JSON.stringify(created));
  const revAfterCreate = created.revision;
  // Screenshot scenario: same values resent with baseVersion 0 (already
  // exists) and with a stale version — both no-op, no conflict, no bump.
  for (const [batch, bv] of [['batch-notice-noop0', 0], ['batch-notice-noop-stale', 99]]) {
    const res = applyOps(sandbox, batch, [
      { opId: batch + '-op', entityType: 'notice', entityId: 'n1', kind: 'upsert', baseVersion: bv,
        patch: { 'PN No.': '10/2026', Status: 'valid', 'Review Status': 'unreviewed', 'Source File': '', 'Superseded By': '' } }
    ]);
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.deepStrictEqual(res.conflicts, [], 'identical patch never conflicts');
    assert.strictEqual(res.applied.length, 1);
    assert.strictEqual(res.applied[0].noop, true);
    assert.strictEqual(res.revision, revAfterCreate, 'no-op does not bump revision');
  }
  // Genuine differing patch with stale version still conflicts.
  const genuine = applyOps(sandbox, 'batch-notice-genuine', [
    { opId: 'g1', entityType: 'notice', entityId: 'n1', kind: 'upsert', baseVersion: 99,
      patch: { Status: 'superseded' } }
  ]);
  assert.strictEqual(genuine.applied.length, 0);
  assert.strictEqual(genuine.conflicts.length, 1);
  assert.strictEqual(genuine.conflicts[0].code, 'OP_CONFLICT');
});

test('applyOps person create: title variant of existing colleague conflicts, no duplicate row', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0)); // Colleagues: p1 'CHAN Tai-man'
  const res = applyOps(sandbox, 'batch-identity', [
    { opId: 'o1', entityType: 'person', entityId: 'local-hash-9', kind: 'upsert',
      baseVersion: 0, patch: { Name: 'Mr CHAN Tai-man', Nickname: 'Dup' } }
  ]);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.applied.length, 0);
  assert.strictEqual(res.conflicts.length, 1);
  assert.strictEqual(res.conflicts[0].reason, 'identity-exists');
  assert.strictEqual(res.conflicts[0].serverEntity['Person ID'], 'p1');
  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col.length, 2, 'no duplicate colleague row created');
  // A genuinely new colleague still creates normally.
  const res2 = applyOps(sandbox, 'batch-identity-2', [
    { opId: 'o2', entityType: 'person', entityId: 'p-new', kind: 'upsert',
      baseVersion: 0, patch: { Name: 'LEE Mei-ling', Nickname: '' } }
  ]);
  assert.strictEqual(res2.applied.length, 1, JSON.stringify(res2));
});

test('name suffix 3.17: Athena/Karen are distinct colleagues; title variant still guarded', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  const a = applyOps(sandbox, 'athena', [
    { opId: 'a1', entityType: 'person', entityId: 'p-athena', kind: 'upsert',
      baseVersion: 0, patch: { Name: 'Miss CHAN Hoi-ting, Athena' } }]);
  assert.strictEqual(a.applied.length, 1, JSON.stringify(a));
  const k = applyOps(sandbox, 'karen', [
    { opId: 'k1', entityType: 'person', entityId: 'p-karen', kind: 'upsert',
      baseVersion: 0, patch: { Name: 'Miss CHAN Hoi-ting, Karen' } }]);
  assert.strictEqual(k.applied.length, 1, JSON.stringify(k));
  const dup = applyOps(sandbox, 'athena-dup', [
    { opId: 'a2', entityType: 'person', entityId: 'p-athena-2', kind: 'upsert',
      baseVersion: 0, patch: { Name: 'Ms CHAN Hoi-ting, Athena' } }]);
  assert.strictEqual(dup.applied.length, 0);
  assert.strictEqual(dup.conflicts[0].reason, 'identity-exists');
  const names = ss.getSheetByName('Colleagues').getDataRange().getValues()
    .slice(1).map((r) => r[1]);
  assert.ok(names.includes('CHAN Hoi-ting, Athena'), JSON.stringify(names));
  assert.ok(names.includes('CHAN Hoi-ting, Karen'), JSON.stringify(names));
});

test('Title field: migration adds Title column, backfills latest movement title', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();
  // Pre-Title workbook: v3 tail without Title, bare colleague names,
  // movements carrying Miss (2021) then Ms (2025).
  const tail = ['Version', 'UpdatedBy', 'DeletedAt', 'LastOpId', 'MovementType', 'DepartureReason'];
  const colTail = tail.concat(['ImageFileId', 'ImageThumbFileId', 'ImageHash', 'ImageVersion']);
  const movSheet = ss.insertSheet('Movements');
  const movRows = [MOV_HEADERS.concat(tail),
    movementRow(0).concat([1, '', '', '']),
    movementRow(1).concat([1, '', '', ''])];
  movRows[1][1] = 'Miss CHAN Wai-man'; movRows[1][6] = '2021-02-01';
  movRows[2][1] = 'Ms CHAN Wai-man'; movRows[2][6] = '2025-03-01';
  movSheet.getRange(1, 1, movRows.length, movRows[0].length).setValues(movRows);
  const colSheet = ss.insertSheet('Colleagues');
  const colRows = [COL_HEADERS.concat(colTail),
    colleagueRow('p1', 'CHAN Wai-man', '').concat([1, '', '', '', '', '', '', 0]),
    colleagueRow('p2', 'Miss LEE Mei-ling', '').concat([1, '', '', '', '', '', '', 0])];
  colSheet.getRange(1, 1, colRows.length, colRows[0].length).setValues(colRows);
  scriptProperties.SCHEMA_V3_MIGRATED = '1';

  get(sandbox, { mode: 'canonical' }); // auto-migrate on GET
  const col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  const titleIdx = col[0].indexOf('Title');
  assert.ok(titleIdx > 0, 'Title column added: ' + col[0].join(','));
  assert.strictEqual(col[1][titleIdx], 'Ms', 'latest movement title wins (Miss 2021 -> Ms 2025)');
  assert.strictEqual(col[2][titleIdx], 'Miss', 'backfilled from colleague Name prefix');
  assert.strictEqual(scriptProperties.TITLE_COLUMN_MIGRATED, '1');
  // Idempotent: second GET keeps values.
  get(sandbox, { mode: 'canonical' });
  const col2 = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col2[1][titleIdx], 'Ms');
});

test('Title field: applyOps Title patch, identity bare, identical patch no-op', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const seedPayload = fullV2Payload(0); // p1 CHAN Tai-man
  seedPayload.sheets.Movements[1][1] = 'CHAN Tai-man';
  seedPayload.sheets.Movements[1][6] = '2020-12-01';
  seedPayload.sheets.Posts = [
    ['Post ID','Post Title','Department','Rank Group','Status','Role Note','Current Holder','Current Since','Created At','Updated At'],
    ['tp','EO(2)','Div B','OTHER','active','','CHAN Tai-man','01.12.2020','','']
  ];
  post(sandbox, seedPayload);
  const res = applyOps(sandbox, 'batch-title', [
    { opId: 't1', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 1, patch: { Title: 'mr' } }
  ]);
  assert.strictEqual(res.success, true, JSON.stringify(res));
  assert.strictEqual(res.applied.length, 1);
  let col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  const titleIdx = col[0].indexOf('Title');
  assert.strictEqual(col[1][titleIdx], 'Mr', 'canonicalised');
  assert.strictEqual(col[1][1], 'CHAN Tai-man', 'Name stays bare');
  // Identical resend no-ops.
  const again = applyOps(sandbox, 'batch-title-2', [
    { opId: 't2', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 1, patch: { Title: 'Mr' } }
  ]);
  assert.strictEqual(again.applied[0].noop, true, JSON.stringify(again));
  assert.strictEqual(again.revision, res.revision);
  // Name variant patch splits into bare Name + Title, same colleague.
  const variant = applyOps(sandbox, 'batch-title-3', [
    { opId: 't3', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 2, patch: { Name: 'Dr CHAN Tai-man' } }
  ]);
  assert.strictEqual(variant.applied.length, 1, JSON.stringify(variant));
  col = ss.getSheetByName('Colleagues').getDataRange().getValues();
  assert.strictEqual(col.length, 2, 'no duplicate colleague');
  assert.strictEqual(col[1][1], 'CHAN Tai-man');
  assert.strictEqual(col[1][titleIdx], 'Dr');
  // Readable Current View shows title + name.
  get(sandbox, { mode: 'full' }); // regenerates dirty readables
  const cur = ss.getSheetByName('Current View').getDataRange().getValues();
  assert.ok(cur.flat().includes('Dr CHAN Tai-man'), JSON.stringify(cur));
});

test('ID backfill: blank/duplicate IDs in all masters get UUIDs, idempotent', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' }); // creates sheets + migration
  const mov = ss.getSheetByName('Movements');
  mov.appendRow(['', 'Miss CHAN Wai-man', 'ASO', 'HAD', 'SO', 'LR', '01.02.2025', '8/2025']);
  mov.appendRow(['m-dup', 'WONG Tai-man', 'ASO', 'HAD', 'SO', 'LR', '01.03.2025', '9/2025']);
  mov.appendRow(['m-dup', 'LEE Siu-ming', 'ASO', 'HAD', 'SO', 'LR', '01.04.2025', '10/2025']);
  mov.appendRow(['m-keep', 'HO Ka-yan', 'ASO', 'HAD', 'SO', 'LR', '01.05.2025', '11/2025']);
  ss.getSheetByName('Colleagues').appendRow(['', 'CHAN Wai-man']);
  ss.getSheetByName('Posts').appendRow(['', 'SO', 'LR']);
  ss.getSheetByName('Notices').appendRow(['', '8/2025']);
  // Simulate pre-3.6 deployment: flag absent, auto-migrate must rerun.
  delete scriptProperties.ID_BACKFILL_MIGRATED;
  const revBefore = sandbox.getWorkbookRevision();
  sandbox.migrateToSchemaV3_();
  assert.strictEqual(sandbox.getWorkbookRevision(), revBefore + 1,
    'backfill bumps revision so clients resync and learn the IDs');
  const rows = mov.getDataRange().getValues();
  const ids = rows.slice(1).map((r) => r[0]);
  assert.ok(ids.every(Boolean), 'every movement row has an ID: ' + ids);
  assert.strictEqual(new Set(ids).size, ids.length, 'IDs unique');
  assert.strictEqual(ids[1], 'm-dup', 'first duplicate keeps ID');
  assert.notStrictEqual(ids[2], 'm-dup', 'later duplicate reassigned');
  assert.strictEqual(ids[3], 'm-keep', 'existing ID untouched');
  assert.match(ids[0], /^[0-9a-f-]{36}$/, 'blank ID backfilled with UUID');
  assert.ok(ss.getSheetByName('Colleagues').getDataRange().getValues()[1][0], 'Person ID backfilled');
  assert.ok(ss.getSheetByName('Posts').getDataRange().getValues()[1][0], 'Post ID backfilled');
  assert.ok(ss.getSheetByName('Notices').getDataRange().getValues()[1][0], 'Notice ID backfilled');
  assert.strictEqual(scriptProperties.ID_BACKFILL_MIGRATED, '1');
  // Idempotent: rerun changes nothing.
  sandbox.migrateToSchemaV3_();
  assert.deepStrictEqual(mov.getDataRange().getValues().slice(1).map((r) => r[0]), ids);
  // Ping reports the new version.
  const ping = JSON.parse(sandbox.doGet({ parameter: { ping: '1' } }).getContent());
  assert.strictEqual(ping.version, '3.23-photo-conflict-yip');
});

test('busy: readable trigger skips when lock held, keeps dirty flag, tryLock(0)', () => {
  const { sandbox, scriptProperties, lockState } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' }); // sheets + migration
  scriptProperties.READABLES_DIRTY = '1';
  lockState.tryCalls.length = 0; // ignore initial-migration lock probe
  lockState.held = true; // a save holds the lock
  assert.strictEqual(sandbox.regenerateReadableSheetsIfDirty(), false,
    'trigger must yield instead of queueing behind / blocking saves');
  assert.strictEqual(scriptProperties.READABLES_DIRTY, '1',
    'dirty flag kept so the next trigger run regenerates');
  assert.deepStrictEqual(lockState.tryCalls, [0], 'non-blocking tryLock(0) only');
  lockState.held = false;
  assert.strictEqual(sandbox.regenerateReadableSheetsIfDirty(), true);
  assert.strictEqual(scriptProperties.READABLES_DIRTY, undefined, 'dirty cleared after regen');
});

test('busy: doPost waits 30s then LOCK_TIMEOUT, writes nothing; retry same batchId applies once', () => {
  const { sandbox, ss, lockState } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const payload = {
    pwd: 'XXXX', schemaVersion: 3, action: 'applyOps', batchId: 'busy-batch-1',
    baseRevision: sandbox.getWorkbookRevision(),
    ops: [{
      opId: 'op-busy-1', entityType: 'movement', entityId: 'm-busy',
      kind: 'upsert', baseVersion: 0,
      patch: { Name: 'CHAN Tai-man', 'To Post': 'SO', 'To Dept': 'LR',
               'Effective Date': '01.02.2027', 'PN No.': '1/2027' }
    }],
    auditEvents: []
  };
  const revBefore = sandbox.getWorkbookRevision();
  lockState.held = true; // readable trigger / other device holding lock
  const busy = post(sandbox, payload);
  assert.strictEqual(busy.success, false);
  assert.strictEqual(busy.code, 'LOCK_TIMEOUT');
  assert.match(busy.message, /Workbook is busy/);
  assert.deepStrictEqual(lockState.waitCalls, [30000], 'save waits up to 30s before busy');
  assert.strictEqual(sandbox.getWorkbookRevision(), revBefore, 'busy attempt wrote nothing');

  // Frontend auto-retry resends the identical payload/batchId.
  lockState.held = false;
  const ok = post(sandbox, payload);
  assert.strictEqual(ok.success, true, JSON.stringify(ok));
  assert.strictEqual(ok.revision, revBefore + 1, 'exactly one revision bump');
  // A further retry (response lost) is deduped: no double-apply/bump.
  const replay = post(sandbox, payload);
  assert.strictEqual(replay.success, true);
  assert.strictEqual(replay.duplicate, true);
  assert.strictEqual(sandbox.getWorkbookRevision(), revBefore + 1, 'no double bump on replay');
  const rows = ss.getSheetByName('Movements').getDataRange().getValues()
    .filter((r) => r[0] === 'm-busy');
  assert.strictEqual(rows.length, 1, 'movement written exactly once');
});

test('busy: doGet serves read without migrating when lock held; migrates when free', () => {
  const { sandbox, scriptProperties, lockState } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' }); // initial migration, flags set
  assert.strictEqual(scriptProperties.ID_BACKFILL_MIGRATED, '1');
  // Simulate first GET after a deploy that adds a migration flag.
  delete scriptProperties.ID_BACKFILL_MIGRATED;
  lockState.held = true;
  const res = get(sandbox, { mode: 'revision' });
  assert.strictEqual(res.success, true, 'read still served while lock busy');
  assert.strictEqual(scriptProperties.ID_BACKFILL_MIGRATED, undefined,
    'migration deferred, not run unlocked');
  assert.ok(lockState.tryCalls.includes(5000), 'brief lock wait for migration');
  lockState.held = false;
  get(sandbox, { mode: 'revision' });
  assert.strictEqual(scriptProperties.ID_BACKFILL_MIGRATED, '1',
    'migration runs under lock once free');
  // Flags set: no lock taken for migration on routine GETs.
  const tryCount = lockState.tryCalls.length;
  get(sandbox, { mode: 'revision' });
  assert.strictEqual(lockState.tryCalls.length, tryCount,
    'migration never re-runs per request once flags set');
});


// ---- Departure movement type ------------------------------------------------

test('departure migration: legacy fake-post rows converted, idempotent, revision bump', () => {
  const { sandbox, ss, scriptProperties } = createMockGasEnv();
  sandbox.doGet({ parameter: { pwd: 'XXXX', mode: 'canonical' } });
  const rows = [MOV_HEADERS.slice()];
  const r1 = movementRow(0); r1[4] = 'Resignation'; r1[5] = 'Resignation';
  const r2 = movementRow(1); r2[4] = 'retirement'; r2[5] = '';
  const r3 = movementRow(2); // normal posting
  rows.push(r1, r2, r3);
  const res = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot', confirm: 'RESTORE',
    baseRevision: 0, sheets: { Movements: rows }
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
  // Restore itself converts legacy destinations.
  let mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov[1][4], '', 'fake to-post cleared');
  assert.strictEqual(mov[1][30], 'Departure');
  assert.strictEqual(mov[1][31], 'Resignation');
  assert.strictEqual(mov[2][30], 'Departure');
  assert.strictEqual(mov[2][31], 'Retirement');
  assert.strictEqual(mov[3][30], 'Posting');
  assert.strictEqual(mov[3][4], 'EO(2)', 'normal posting untouched');

  // Simulate pre-migration Sheet state: legacy row written directly,
  // departure flag unset -> next migration converts + bumps revision.
  const sheet = ss.getSheetByName('Movements');
  sheet.getRange(4, 5, 1, 2).setValues([['Transfer out', 'Transfer out']]);
  sheet.getRange(4, 31, 1, 2).setValues([['', '']]);
  delete scriptProperties.DEPARTURE_MIGRATED;
  const revBefore = parseInt(scriptProperties.WORKBOOK_REVISION || '0', 10);
  const mig = sandbox.migrateToSchemaV3_();
  assert.strictEqual(mig.departuresConverted, 1);
  mov = sheet.getDataRange().getValues();
  assert.strictEqual(mov[3][4], '');
  assert.strictEqual(mov[3][30], 'Departure');
  assert.strictEqual(mov[3][31], 'Transfer-out');
  assert.strictEqual(parseInt(scriptProperties.WORKBOOK_REVISION, 10), revBefore + 1,
    'revision bump forces client resync');
  // Idempotent second run.
  const mig2 = sandbox.migrateToSchemaV3_();
  assert.strictEqual(mig2.departuresConverted, 0);
  assert.strictEqual(parseInt(scriptProperties.WORKBOOK_REVISION, 10), revBefore + 1);
  assert.strictEqual(get(sandbox, { ping: '1' }).version, '3.23-photo-conflict-yip');
});

test('departure applyOps: type/reason patch stored, destination cleared server-side', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 2);
  const res = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'applyOps', batchId: 'dep-1', baseRevision: rev,
    actor: { deviceId: 'dev1', name: 'Simon' },
    ops: [{
      opId: 'dep-op-1', entityType: 'movement', entityId: 'm0', kind: 'upsert', baseVersion: 1,
      patch: { MovementType: 'Departure', DepartureReason: 'Resignation' }
    }]
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  assert.strictEqual(mov[1][30], 'Departure');
  assert.strictEqual(mov[1][31], 'Resignation');
  assert.strictEqual(mov[1][4], '', 'To Post cleared by server');
  assert.strictEqual(mov[1][5], '', 'To Dept cleared by server');
});

test('date-fix: Date cells serialise as local dd.MM.yyyy, manual edit changes hash', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 2);
  // Simulate a genuine Sheet Date cell (restore wrote Date objects) and a
  // manual correction in the Sheet: 1 Apr 2027.
  const mov = ss.getSheetByName('Movements');
  mov.getRange(2, 7, 1, 1).setValue(new Date(2027, 3, 1));
  const canon = get(sandbox, { mode: 'canonical' });
  assert.strictEqual(canon.Movements[1][6], '01.04.2027',
    'canonical GET must not emit a UTC instant for a date-only cell');
  const snap = get(sandbox, { mode: 'snapshot' });
  assert.strictEqual(snap.Movements[1][6], '01.04.2027');
  assert.ok(canon.snapshotHash && snap.snapshotHash);
  assert.strictEqual(canon.snapshotHash, snap.snapshotHash);
  const revBefore = get(sandbox, { mode: 'revision' });
  assert.strictEqual(revBefore.revision, rev);
  assert.strictEqual(revBefore.snapshotHash, canon.snapshotHash);
  // Manual Sheet edit: revision unchanged, content hash must change.
  mov.getRange(2, 7, 1, 1).setValue(new Date(2027, 3, 8));
  const revAfter = get(sandbox, { mode: 'revision' });
  assert.strictEqual(revAfter.revision, rev, 'manual edit does not bump revision');
  assert.notStrictEqual(revAfter.snapshotHash, revBefore.snapshotHash,
    'manual Sheet edit detected by content hash');
  assert.strictEqual(get(sandbox, { mode: 'canonical' }).Movements[1][6], '08.04.2027');
});

test('date-text 3.14: text + Date-cell round-trip x3, ISO patch stores text, restore stores text', () => {
  const { sandbox, ss } = createMockGasEnv();
  let rev = seedMovements(sandbox, 2);
  const mov = ss.getSheetByName('Movements');
  // m0: canonical text cell (post-correction state). m1: legacy serial
  // Date cell (applyOps ISO patch parsed by Sheets pre-3.14).
  mov.getRange(2, 7, 1, 1).setValue('18.04.2023');
  mov.getRange(3, 7, 1, 1).setValue(new Date(2023, 3, 18));
  let version = { m0: 1, m1: 1 };
  for (let cycle = 0; cycle < 3; cycle++) {
    const snap = get(sandbox, { mode: 'snapshot' });
    assert.strictEqual(snap.Movements[1][6], '18.04.2023', 'text GET cycle ' + cycle);
    assert.strictEqual(snap.Movements[2][6], '18.04.2023', 'Date-cell GET cycle ' + cycle);
    // Unrelated edits only (name/title-style + validation): the date
    // must not move, and the Date cell freezes to text on first touch.
    const res = post(sandbox, {
      pwd: 'XXXX', schemaVersion: 3, action: 'applyOps',
      batchId: 'date-rt-' + cycle, baseRevision: rev,
      ops: [
        { opId: 'rt0-' + cycle, entityType: 'movement', entityId: 'm0',
          kind: 'upsert', baseVersion: version.m0,
          patch: { 'Validation Issues': 'note ' + cycle } },
        { opId: 'rt1-' + cycle, entityType: 'movement', entityId: 'm1',
          kind: 'upsert', baseVersion: version.m1,
          patch: { Name: 'Mr BBB Ken ' + cycle } }
      ]
    });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.strictEqual(res.conflicts.length, 0, JSON.stringify(res.conflicts));
    rev = res.revision;
    res.applied.forEach((a) => { version[a.entityId] = a.newVersion; });
    const grid = mov.getDataRange().getValues();
    assert.strictEqual(grid[1][6], '18.04.2023', 'text cell stays text cycle ' + cycle);
    assert.strictEqual(grid[2][6], '18.04.2023', 'Date cell frozen to same-date text cycle ' + cycle);
    assert.strictEqual(typeof grid[2][6], 'string');
  }
  // Explicit date edit: ISO patch must store dd.MM.yyyy text, not a
  // string Sheets would parse into a serial cell.
  const edit = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'applyOps',
    batchId: 'date-edit-1', baseRevision: rev,
    ops: [{ opId: 'de1', entityType: 'movement', entityId: 'm0',
      kind: 'upsert', baseVersion: version.m0,
      patch: { 'Effective Date': '2023-04-19' } }]
  });
  assert.strictEqual(edit.success, true, JSON.stringify(edit));
  rev = edit.revision;
  assert.strictEqual(mov.getDataRange().getValues()[1][6], '19.04.2023');
  // Same-date patch in another format is a no-op (no version bump).
  const noop = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'applyOps',
    batchId: 'date-noop-1', baseRevision: rev,
    ops: [{ opId: 'dn1', entityType: 'movement', entityId: 'm0',
      kind: 'upsert', baseVersion: 999,
      patch: { 'Effective Date': '19.04.2023' } }]
  });
  assert.strictEqual(noop.success, true, JSON.stringify(noop));
  assert.strictEqual(noop.applied[0].noop, true, 'format-only date patch is a no-op');
  // New movement via applyOps (AI/manual import shape): ISO in, text stored.
  const create = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'applyOps',
    batchId: 'date-new-1', baseRevision: rev,
    ops: [{ opId: 'dnew1', entityType: 'movement', entityId: 'm-new',
      kind: 'upsert', baseVersion: 0,
      patch: { Name: 'Mr NEW Guy', 'From Post': 'ASO', 'From Dept': 'GLD',
        'To Post': 'SO', 'To Dept': 'GLD', 'Effective Date': '2023-04-18',
        'PN No.': '1/2023' } }]
  });
  assert.strictEqual(create.success, true, JSON.stringify(create));
  const grid2 = mov.getDataRange().getValues();
  const newRow = grid2.find((r) => r[0] === 'm-new');
  assert.strictEqual(newRow[6], '18.04.2023', 'new movement date stored as text');
  // Restore payload carrying ISO + dmy dates stores text both ways.
  const rows = [MOV_HEADERS.slice()];
  const r0 = movementRow(0); r0[6] = '2023-04-18'; rows.push(r0);
  const r1 = movementRow(1); r1[6] = '18.4.2023'; rows.push(r1);
  const restore = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot',
    confirm: 'RESTORE', baseRevision: create.revision,
    sheets: { Movements: rows }
  });
  assert.strictEqual(restore.success, true, JSON.stringify(restore));
  const grid3 = mov.getDataRange().getValues();
  assert.strictEqual(grid3[1][6], '18.04.2023', 'restore ISO -> text');
  assert.strictEqual(grid3[2][6], '18.04.2023', 'restore dmy -> padded text');
  assert.strictEqual(get(sandbox, { ping: '1' }).version, '3.23-photo-conflict-yip');
});

test('date-text 3.14: retitle link EffectiveDate stored text, read back ISO', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 1);
  const res = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'applyOps',
    batchId: 'link-date-1', baseRevision: rev,
    ops: [{ opId: 'ld1', entityType: 'link',
      entityId: 'post-retitle|ASO%7C%7CJudiciary|ASO%7C%7CJud',
      kind: 'upsert', baseVersion: 0,
      patch: { Kind: 'post-retitle', FromId: 'ASO||Judiciary',
        ToId: 'ASO||Jud', EffectiveDate: '2026-09-11' } }]
  });
  assert.strictEqual(res.success, true, JSON.stringify(res));
  const links = ss.getSheetByName('Links').getDataRange().getValues();
  const linkRow = links.find((r) => r[1] === 'post-retitle');
  assert.strictEqual(linkRow[10], '11.09.2026', 'stored as dd.MM.yyyy text');
  const snap = get(sandbox, { mode: 'snapshot' });
  assert.strictEqual(
    snap.postRetitleLinks['ASO||Judiciary'].effectiveDate, '2026-09-11',
    'frontend contract stays ISO');
  const snapLink = snap.Links.find((r) => r[1] === 'post-retitle');
  assert.strictEqual(snapLink[10], '11.09.2026', 'snapshot Links serialised as text');
});

test('records-reconcile 3.14: label-mismatch second pass (retitle spelling)', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 3);
  const mov = ss.getSheetByName('Movements');
  let grid = mov.getDataRange().getValues();
  const hdr = grid[0];
  const col = (h) => hdr.indexOf(h);
  function setMov(rowIdx, fields) {
    const row = grid[rowIdx].slice();
    Object.keys(fields).forEach((h) => { row[col(h)] = fields[h]; });
    mov.getRange(rowIdx + 1, 1, 1, row.length).setValues([row]);
  }
  // PN 1/2023 shape: Movements ASO(E1) vs Records ASO(CS), date -1.
  setMov(1, { Name: 'Mr KWAN Ting-kin', 'From Post': 'ASO(E1)', 'From Dept': 'CSD',
    'To Post': 'ASO(PM-2)', 'To Dept': 'GLD', 'Effective Date': '17.04.2023',
    'PN No.': '1/2023' });
  // Same name+PN but no same-side endpoint match and delta +1: stays manual.
  setMov(2, { Name: 'Ms MAN Wai-yin', 'From Post': 'ASO', 'From Dept': 'C&ED',
    'To Post': 'ASO(Adm)', 'To Dept': 'C&ED', 'Effective Date': '11.04.2021',
    'PN No.': '2/2021' });
  // Label mismatch but delta 0: not the ratchet, never touched.
  setMov(3, { Name: 'Mr CHU Tik-lun', 'From Post': 'ASO', 'From Dept': 'HyD',
    'To Post': 'ASO', 'To Dept': 'Judiciary', 'Effective Date': '23.09.2019',
    'PN No.': '14/2019' });
  const rec = ss.insertSheet('Records');
  const REC_HDR = ['姓名 (Name)','原職 (From Post)','原部門 (From Dept)','原崗位備註',
    '現職 (To Post)','現部門 (To Dept)','現崗位備註','生效日期','備註 (Remark)','PN No.'];
  rec.getRange(1, 1, 4, 10).setValues([REC_HDR,
    ['Mr KWAN Ting-kin','ASO(CS)','CSD','','ASO(PM-2)','GLD','','18.4.2023','','1/2023'],
    ['Ms MAN Wai-yin','ASO(Adm)','C&ED','','SO','AMS','','12.4.2021','','2/2021'],
    ['Mr CHU Tik-lun','ASO','HyD','','ASO','JUD','','23.9.2019','','14/2019']
  ]);
  const cmp = post(sandbox, { pwd: 'XXXX', schemaVersion: 3, action: 'compareRecords' });
  assert.strictEqual(cmp.success, true, JSON.stringify(cmp));
  assert.strictEqual(cmp.labelMismatchMatched, 1, JSON.stringify(cmp));
  assert.strictEqual(cmp.matchedDifferingDate, 1);
  assert.ok(cmp.differingSample.some((d) => d.matchKind === 'label-mismatch' &&
    d.movementsDate === '17.04.2023' && d.recordsDate === '18.04.2023'));
  const applied = post(sandbox, { pwd: 'XXXX', schemaVersion: 3,
    action: 'applyRecordsDates', confirm: 'APPLY_RECORDS_DATES',
    actorName: 'Simon', batchId: 'rec-label-1' });
  assert.strictEqual(applied.success, true, JSON.stringify(applied));
  assert.strictEqual(applied.changed, 1);
  grid = mov.getDataRange().getValues();
  assert.strictEqual(grid[1][col('Effective Date')], '18.04.2023', 'label-mismatch row corrected');
  assert.strictEqual(grid[2][col('Effective Date')], '11.04.2021', 'no-endpoint-match row untouched');
  assert.strictEqual(grid[3][col('Effective Date')], '23.09.2019', 'delta-0 row untouched');
  assert.strictEqual(applied.revision, rev + 1);
});

test('records-reconcile: compare matching, delta distribution, ambiguous skip, idempotent apply', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 5);
  const mov = ss.getSheetByName('Movements');
  let grid = mov.getDataRange().getValues();
  const hdr = grid[0];
  const col = (h) => hdr.indexOf(h);
  function setMov(rowIdx, fields) {
    const row = grid[rowIdx].slice();
    Object.keys(fields).forEach((h) => { row[col(h)] = fields[h]; });
    mov.getRange(rowIdx + 1, 1, 1, row.length).setValues([row]);
  }
  // m0 same date, title differs (Records Miss vs Movements Ms)
  setMov(1, { Name: 'Ms AAA May', 'From Post': 'ASO(1)', 'From Dept': 'Div A',
    'To Post': 'EO(2)', 'To Dept': 'Div B', 'Effective Date': '1.12.2025', 'PN No.': '16/2025' });
  // m1 ratcheted -6 in Movements
  setMov(2, { Name: 'BBB Ken', 'From Post': 'ASO(2)', 'From Dept': 'Div A',
    'To Post': 'EO(3)', 'To Dept': 'Div B', 'Effective Date': '25.11.2025', 'PN No.': '16/2025' });
  // m2 departure: Movements type/reason + blank destination, Records legacy reason-as-destination, -7
  setMov(3, { Name: 'CCC Ann', 'From Post': 'ASO(3)', 'From Dept': 'Div C',
    'To Post': '', 'To Dept': '', 'Effective Date': '25.3.2026', 'PN No.': '1/2026',
    MovementType: 'Departure', DepartureReason: 'Resignation' });
  // m3 movements-only
  setMov(4, { Name: 'DDD Sam', 'From Post': 'ASO(4)', 'From Dept': 'Div A',
    'To Post': 'EO(4)', 'To Dept': 'Div B', 'Effective Date': '1.2.2026', 'PN No.': '2/2026' });
  // m4 ambiguous: two Records rows share its key
  setMov(5, { Name: 'EEE Zoe', 'From Post': 'ASO(5)', 'From Dept': 'Div A',
    'To Post': 'EO(5)', 'To Dept': 'Div B', 'Effective Date': '1.3.2026', 'PN No.': '3/2026' });

  const rec = ss.insertSheet('Records');
  const REC_HDR = ['姓名 (Name)','原職 (From Post)','原部門 (From Dept)','原崗位備註',
    '現職 (To Post)','現部門 (To Dept)','現崗位備註','生效日期','備註 (Remark)','PN No.'];
  rec.getRange(1, 1, 7, 10).setValues([REC_HDR,
    ['Miss AAA May','ASO(1)','Div A','','EO(2)','Div B','','1.12.2025','','16/2025'],
    ['Ms BBB Ken','ASO(2)','Div A','','EO(3)','Div B','','1.12.2025','','16/2025'],
    ['Miss CCC Ann','ASO(3)','Div C','','Resignation','Resignation','','1.4.2026','','1/2026'],
    ['Mr FFF Tom','ASO(9)','Div A','','EO(9)','Div B','','1.5.2026','','9/2026'],
    ['Miss EEE Zoe','ASO(5)','Div A','','EO(5)','Div B','','8.3.2026','','3/2026'],
    ['Miss EEE Zoe','ASO(5)','Div A','','EO(5)','Div B','','15.3.2026','','3/2026']
  ]);

  const cmp = post(sandbox, { pwd: 'XXXX', schemaVersion: 3, action: 'compareRecords' });
  assert.strictEqual(cmp.success, true, JSON.stringify(cmp));
  assert.strictEqual(cmp.dryRun, true);
  assert.strictEqual(cmp.recordsRows, 6);
  assert.strictEqual(cmp.movementsRows, 5);
  assert.strictEqual(cmp.matched, 3);
  assert.strictEqual(cmp.matchedSameDate, 1);
  assert.strictEqual(cmp.matchedDifferingDate, 2);
  assert.deepStrictEqual(cmp.deltaDistribution, { '+6': 1, '+7': 1 });
  assert.strictEqual(cmp.recordsOnly, 1);
  assert.strictEqual(cmp.movementsOnly, 1);
  assert.strictEqual(cmp.ambiguousKeys, 1);
  assert.strictEqual(cmp.ambiguousRecordsRows, 2);
  assert.strictEqual(cmp.ambiguousMovementsRows, 1);
  assert.strictEqual(cmp.titleDiffs, 1, 'title diff counted, never corrected');
  assert.strictEqual(cmp.differingSample.length, 2);
  assert.ok(cmp.differingSample.some((d) => d.deltaDays === 6 &&
    d.movementsDate === '25.11.2025' && d.recordsDate === '01.12.2025'));

  // Confirm required: nothing written without the token.
  const noConfirm = post(sandbox, { pwd: 'XXXX', schemaVersion: 3, action: 'applyRecordsDates' });
  assert.strictEqual(noConfirm.success, false);
  assert.strictEqual(noConfirm.code, 'RECORDS_APPLY_CONFIRM_REQUIRED');
  grid = mov.getDataRange().getValues();
  assert.strictEqual(grid[2][col('Effective Date')], '25.11.2025', 'unchanged without confirm');

  const versionBefore = parseInt(grid[2][col('Version')], 10) || 1;
  const applied = post(sandbox, { pwd: 'XXXX', schemaVersion: 3,
    action: 'applyRecordsDates', confirm: 'APPLY_RECORDS_DATES',
    actorName: 'Simon', batchId: 'rec-test-1' });
  assert.strictEqual(applied.success, true, JSON.stringify(applied));
  assert.strictEqual(applied.changed, 2);
  assert.strictEqual(applied.revision, rev + 1);
  grid = mov.getDataRange().getValues();
  assert.strictEqual(grid[2][col('Effective Date')], '01.12.2025', 'dd.MM.yyyy text written');
  assert.strictEqual(grid[3][col('Effective Date')], '01.04.2026', 'departure date corrected');
  assert.strictEqual(parseInt(grid[2][col('Version')], 10), versionBefore + 1, 'Version bumped');
  assert.strictEqual(grid[2][col('UpdatedBy')], 'Simon');
  assert.strictEqual(grid[5][col('Effective Date')], '1.3.2026', 'ambiguous row never auto-corrected');
  assert.strictEqual(grid[1][col('Name')], 'Ms AAA May', 'title/name untouched');
  const syncOps = ss.getSheetByName('SyncOps').getDataRange().getValues();
  const lastOp = syncOps[syncOps.length - 1];
  assert.strictEqual(lastOp[5], 'snapshot', 'coarse SyncOps entry forces resync');
  assert.ok(String(lastOp[11]).includes('applyRecordsDates'));
  const audit = ss.getSheetByName('Audit Log').getDataRange().getValues();
  assert.ok(audit.some((r) => r[1] === 'applyRecordsDates'), 'audit entry written');

  // Idempotent second run: zero changes, no revision bump.
  const again = post(sandbox, { pwd: 'XXXX', schemaVersion: 3,
    action: 'applyRecordsDates', confirm: 'APPLY_RECORDS_DATES', batchId: 'rec-test-2' });
  assert.strictEqual(again.success, true);
  assert.strictEqual(again.changed, 0);
  assert.strictEqual(again.revision, rev + 1);
  assert.strictEqual(get(sandbox, { ping: '1' }).version, '3.23-photo-conflict-yip');
});

test('records-reconcile: missing Records tab and header mismatch are clear errors', () => {
  const { sandbox, ss } = createMockGasEnv();
  seedMovements(sandbox, 1);
  const missing = post(sandbox, { pwd: 'XXXX', schemaVersion: 3, action: 'compareRecords' });
  assert.strictEqual(missing.success, false);
  assert.strictEqual(missing.code, 'RECORDS_TAB_MISSING');
  const rec = ss.insertSheet('Records');
  rec.getRange(1, 1, 1, 3).setValues([['Name', 'From', 'To']]);
  const badHdr = post(sandbox, { pwd: 'XXXX', schemaVersion: 3,
    action: 'applyRecordsDates', confirm: 'APPLY_RECORDS_DATES' });
  assert.strictEqual(badHdr.success, false);
  assert.strictEqual(badHdr.code, 'RECORDS_HEADERS_MISMATCH');
});

test('validation dismissal: link op stored, canonical returns it, un-ignore/re-ignore, restore preserves', () => {
  const { sandbox, ss } = createMockGasEnv();
  const rev = seedMovements(sandbox, 2);
  const entityId = 'validation-dismissal|m0|C07:abc123';
  const patch = { Kind: 'validation-dismissal', FromId: 'm0', ToId: 'C07:abc123' };
  const r1 = applyOps(sandbox, 'dismiss-1', [
    { opId: 'd1', entityType: 'link', entityId, kind: 'upsert', baseVersion: 0, patch }]);
  assert.strictEqual(r1.success, true, JSON.stringify(r1));
  assert.deepStrictEqual(r1.conflicts, []);
  let canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(canonical.validationDismissals['m0|C07|abc123'],
    'canonical metadata carries dismissal: ' + JSON.stringify(canonical.validationDismissals));
  assert.strictEqual(canonical.validationDismissals['m0|C07|abc123'].version, 1);
  // Un-ignore (delete), then re-ignore with stale baseVersion: link ops
  // are version-agnostic, so neither conflicts.
  const r2 = applyOps(sandbox, 'dismiss-2', [
    { opId: 'd2', entityType: 'link', entityId, kind: 'delete', baseVersion: 0, patch: {} }]);
  assert.deepStrictEqual(r2.conflicts, [], JSON.stringify(r2));
  canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(!canonical.validationDismissals['m0|C07|abc123'], 'tombstone hides dismissal');
  const r3 = applyOps(sandbox, 'dismiss-3', [
    { opId: 'd3', entityType: 'link', entityId, kind: 'upsert', baseVersion: 0, patch }]);
  assert.deepStrictEqual(r3.conflicts, [], JSON.stringify(r3));
  canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(canonical.validationDismissals['m0|C07|abc123'], 're-ignore resurrects');
  // Restore (syncLinksFromConfigMaps) must not tombstone dismissals.
  sandbox.syncLinksFromConfigMaps_();
  canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(canonical.validationDismissals['m0|C07|abc123'],
    'dismissal survives restore link rebuild');
  assert.strictEqual(get(sandbox, { ping: '1' }).version, '3.23-photo-conflict-yip');
});

test('post retitle: link stored, canonical returns it, cycle rejected, unlink/resurrect, restore preserves', () => {
  const { sandbox, ss } = createMockGasEnv();
  seedMovements(sandbox, 2);
  const oldKey = 'ASO(Judiciary)||JUD', newKey = 'ASO(Jud)||JUD';
  const entityId = 'post-retitle|' + encodeURIComponent(oldKey) + '|' + encodeURIComponent(newKey);
  const patch = { Kind: 'post-retitle', FromId: oldKey, ToId: newKey, EffectiveDate: '2024-04-01' };
  const r1 = applyOps(sandbox, 'retitle-1', [
    { opId: 'r1', entityType: 'link', entityId, kind: 'upsert', baseVersion: 0, patch }]);
  assert.deepStrictEqual(r1.conflicts, [], JSON.stringify(r1));
  let canonical = get(sandbox, { mode: 'canonical' });
  assert.strictEqual(canonical.postRetitleLinks[oldKey].retitledToKey, newKey);
  assert.strictEqual(canonical.postRetitleLinks[oldKey].effectiveDate, '2024-04-01');
  // Cycle back-link rejected, not written.
  const backId = 'post-retitle|' + encodeURIComponent(newKey) + '|' + encodeURIComponent(oldKey);
  const r2 = applyOps(sandbox, 'retitle-2', [
    { opId: 'r2', entityType: 'link', entityId: backId, kind: 'upsert', baseVersion: 0,
      patch: { Kind: 'post-retitle', FromId: newKey, ToId: oldKey, EffectiveDate: '' } }]);
  assert.strictEqual(r2.conflicts.length, 1, JSON.stringify(r2));
  assert.strictEqual(r2.conflicts[0].reason, 'post-retitle-cycle');
  // Restore link rebuild preserves retitle edges.
  sandbox.syncLinksFromConfigMaps_();
  canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(canonical.postRetitleLinks[oldKey], 'retitle survives restore rebuild');
  // Unlink then re-link (version-agnostic).
  const r3 = applyOps(sandbox, 'retitle-3', [
    { opId: 'r3', entityType: 'link', entityId, kind: 'delete', baseVersion: 0, patch: {} }]);
  assert.deepStrictEqual(r3.conflicts, [], JSON.stringify(r3));
  canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(!canonical.postRetitleLinks[oldKey], 'unlink hides edge');
  const r4 = applyOps(sandbox, 'retitle-4', [
    { opId: 'r4', entityType: 'link', entityId, kind: 'upsert', baseVersion: 0, patch }]);
  assert.deepStrictEqual(r4.conflicts, [], JSON.stringify(r4));
  canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(canonical.postRetitleLinks[oldKey], 're-link resurrects');
  assert.strictEqual(get(sandbox, { ping: '1' }).version, '3.23-photo-conflict-yip');
});

test('post identity: readable sheets merge variants; punct retitle no-op; duplicate post guard', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const mov = (id, name, fp, fd, tp, td, date, pn) => [
    id, name, fp, fd, tp, td, date, pn, 'general', '[]', 'Posting',
    'person-' + id, '', '', '', '', 'notice-' + id, 'manual', 'unreviewed',
    'ok', '[]', 'FALSE', 'FALSE', 'FALSE', '', ''];
  const postRow = (id, title, dept, note, holder) => [
    id, title, dept, 'OTHER', 'active', note, holder, '', '', ''];
  const seed = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot',
    confirm: 'RESTORE', baseRevision: 0,
    sheets: {
      Movements: [MOV_HEADERS.slice(),
        mov('m1', 'AAA One', '', '', 'ASO(A1)', 'GLD', '2022-01-01', '1/2022'),
        mov('m2', 'AAA One', 'ASO(A)1', 'GLD', 'SO(X)', 'GLD', '2024-04-01', '2/2024'),
        mov('m3', 'BBB Two', '', '', 'ASO(A)1', 'GLD', '2024-04-01', '2/2024'),
        mov('m4', 'CCC Three', '', '', 'SO', 'PlanD', '2023-01-01', '3/2023'),
        mov('m5', 'CCC Three', 'SO', 'Plan D', 'SO(Y)', 'GLD', '2024-04-01', '2/2024'),
        mov('m6', 'DDD Four', '', '', 'SO', 'Plan D', '2024-04-01', '2/2024')],
      Posts: [
        ['Post ID','Post Title','Department','Rank Group','Status','Role Note','Current Holder','Current Since','Created At','Updated At'],
        postRow('p1', 'ASO(A1)', 'GLD', 'kept note', 'AAA One'),
        postRow('p2', 'ASO(A)1', 'GLD', '', 'BBB Two'),
        postRow('p3', 'SO', 'PlanD', '', 'CCC Three'),
        postRow('p4', 'SO', 'Plan D', '', 'DDD Four'),
        postRow('p5', 'SO(X)', 'GLD', '', 'AAA One'),
        postRow('p6', 'SO(Y)', 'GLD', '', 'CCC Three')]
    } });
  assert.strictEqual(seed.success, true, JSON.stringify(seed));
  get(sandbox, { mode: 'full' }); // regenerates dirty readables
  const cur = ss.getSheetByName('Current View').getDataRange().getValues();
  const aso = cur.filter((r) => /^ASO/.test(String(r[0])));
  assert.strictEqual(aso.length, 1, 'one merged Current View entry: ' + JSON.stringify(cur));
  assert.strictEqual(aso[0][0], 'ASO(A)1', 'most recent spelling displayed');
  assert.strictEqual(aso[0][2], 'BBB Two', 'successor holds merged post');
  assert.ok(String(aso[0][10]).includes('kept note'),
    'role note from variant row retained');
  const plan = cur.filter((r) => r[0] === 'SO' && /Plan/.test(String(r[1])));
  assert.strictEqual(plan.length, 1, 'department spacing variants one entry');
  assert.strictEqual(plan[0][1], 'Plan D');
  assert.strictEqual(plan[0][2], 'DDD Four');
  const dept = ss.getSheetByName('Department Summary').getDataRange().getValues();
  const planDept = dept.filter((r) => /Plan/.test(String(r[0])));
  assert.strictEqual(planDept.length, 1, 'department summary not split by spacing');
  assert.strictEqual(planDept[0][1], 1, 'variant posts counted once');
  const gld = dept.find((r) => r[0] === 'GLD');
  assert.strictEqual(gld[1], 3, 'ASO variants + SO(X) + SO(Y) = 3 posts');

  // Punctuation-only retitle: applied no-op, never stored, no cycle error.
  const punctId = 'post-retitle|' + encodeURIComponent('ASO(A1)||GLD') +
    '|' + encodeURIComponent('ASO(A)1||GLD');
  const punct = applyOps(sandbox, 'punct-retitle', [
    { opId: 'pr1', entityType: 'link', entityId: punctId, kind: 'upsert',
      baseVersion: 0,
      patch: { Kind: 'post-retitle', FromId: 'ASO(A1)||GLD',
        ToId: 'ASO(A)1||GLD', EffectiveDate: '' } }]);
  assert.deepStrictEqual(punct.conflicts, [], JSON.stringify(punct));
  assert.strictEqual(punct.applied[0].noop, true);
  let canonical = get(sandbox, { mode: 'canonical' });
  assert.ok(!canonical.postRetitleLinks['ASO(A1)||GLD'],
    'punctuation-only link not stored');

  // Duplicate post create under a spelling variant conflicts, no new row.
  const postsBefore = ss.getSheetByName('Posts').getDataRange().getValues().length;
  const dup = applyOps(sandbox, 'dup-post', [
    { opId: 'dp1', entityType: 'post', entityId: 'p-new', kind: 'upsert',
      baseVersion: 0,
      patch: { 'Post Title': 'ASO (A1)', Department: 'GLD',
        Status: 'active', 'Role Note': '' } }]);
  assert.strictEqual(dup.conflicts.length, 1, JSON.stringify(dup));
  assert.strictEqual(dup.conflicts[0].reason, 'identity-exists');
  assert.strictEqual(
    ss.getSheetByName('Posts').getDataRange().getValues().length, postsBefore,
    'no duplicate variant Posts row created');

  // Genuine rename still stored; cycle through a spelling variant rejected.
  const oldKey = 'ASO(Judiciary)||JUD', newKey = 'ASO(Jud)||JUD';
  const linkId = 'post-retitle|' + encodeURIComponent(oldKey) + '|' +
    encodeURIComponent(newKey);
  const linked = applyOps(sandbox, 'genuine-retitle', [
    { opId: 'gr1', entityType: 'link', entityId: linkId, kind: 'upsert',
      baseVersion: 0,
      patch: { Kind: 'post-retitle', FromId: oldKey, ToId: newKey,
        EffectiveDate: '' } }]);
  assert.deepStrictEqual(linked.conflicts, [], JSON.stringify(linked));
  const cycleFrom = 'ASO (Jud)||JUD', cycleTo = 'ASO(Judiciary)||JUD';
  const cycleId = 'post-retitle|' + encodeURIComponent(cycleFrom) + '|' +
    encodeURIComponent(cycleTo);
  const cycle = applyOps(sandbox, 'variant-cycle', [
    { opId: 'vc1', entityType: 'link', entityId: cycleId, kind: 'upsert',
      baseVersion: 0,
      patch: { Kind: 'post-retitle', FromId: cycleFrom, ToId: cycleTo,
        EffectiveDate: '' } }]);
  assert.strictEqual(cycle.conflicts.length, 1, JSON.stringify(cycle));
  assert.strictEqual(cycle.conflicts[0].reason, 'post-retitle-cycle');
  canonical = get(sandbox, { mode: 'canonical' });
  assert.strictEqual(canonical.postRetitleLinks[oldKey].retitledToKey, newKey);
  assert.strictEqual(get(sandbox, { ping: '1' }).version, '3.23-photo-conflict-yip');
});

test('post identity: Current View holder fallback merges variant Posts rows', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  const seed = post(sandbox, {
    pwd: 'XXXX', schemaVersion: 3, action: 'restoreSnapshot',
    confirm: 'RESTORE', baseRevision: 0,
    sheets: {
      Movements: [MOV_HEADERS.slice()],
      Posts: [
        ['Post ID','Post Title','Department','Rank Group','Status','Role Note','Current Holder','Current Since','Created At','Updated At'],
        ['p1', 'ASO(A1)', 'GLD', 'OTHER', 'active', '', '', '', '', ''],
        ['p2', 'ASO(A)1', 'GLD', 'OTHER', 'active', 'note', 'BBB Two', '01.04.2024', '', '']]
    } });
  assert.strictEqual(seed.success, true, JSON.stringify(seed));
  get(sandbox, { mode: 'full' });
  const cur = ss.getSheetByName('Current View').getDataRange().getValues()
    .filter((r) => /^ASO/.test(String(r[0])));
  assert.strictEqual(cur.length, 1, JSON.stringify(cur));
  assert.strictEqual(cur[0][2], 'BBB Two',
    'holder stored on variant row shows when movements say nothing');
  assert.strictEqual(cur[0][4], 'Occupied');
});

test('conflict 3.16: three-way clean applies, genuine same-field still conflicts', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  // Derived churn bumps m0 version without touching Raw Remark.
  const churn = applyOps(sandbox, 'churn', [
    { opId: 'c1', entityType: 'movement', entityId: 'm0', kind: 'upsert',
      baseVersion: 1, patch: { 'Review Status': 'reviewed' } }]);
  assert.deepStrictEqual(churn.conflicts, [], JSON.stringify(churn));
  // Stale baseVersion + baseValues showing server field untouched: applies.
  const stale = applyOps(sandbox, 'stale-clean', [
    { opId: 's1', entityType: 'movement', entityId: 'm0', kind: 'upsert',
      baseVersion: 1, patch: { 'Raw Remark': 'manual edit' },
      baseValues: { 'Raw Remark': 'original remark' } }]);
  // fullV2Payload remark may differ; accept either applied or conflict
  // only if base value mismatched — assert with actual sheet value below.
  const mov = ss.getSheetByName('Movements').getDataRange().getValues();
  if (stale.conflicts.length) {
    const retry = applyOps(sandbox, 'stale-clean-2', [
      { opId: 's2', entityType: 'movement', entityId: 'm0', kind: 'upsert',
        baseVersion: 1, patch: { 'Raw Remark': 'manual edit 2' },
        baseValues: { 'Raw Remark': String(mov[1][10]) } }]);
    assert.deepStrictEqual(retry.conflicts, [], JSON.stringify(retry));
  }
  // Genuine: server changed same field to a third value.
  const cur = ss.getSheetByName('Movements').getDataRange().getValues();
  const genuine = applyOps(sandbox, 'genuine', [
    { opId: 'g1', entityType: 'movement', entityId: 'm0', kind: 'upsert',
      baseVersion: 1, patch: { 'Raw Remark': 'mine' },
      baseValues: { 'Raw Remark': 'not the server value' } }]);
  assert.strictEqual(genuine.conflicts.length, 1, JSON.stringify(genuine));
  assert.strictEqual(genuine.conflicts[0].reason, 'version-mismatch');
});

test('name suffix 3.17: suffix preserved in Name; derived patch is noop', () => {
  const { sandbox, ss } = createMockGasEnv();
  get(sandbox, { mode: 'canonical' });
  post(sandbox, fullV2Payload(0));
  const before = ss.getSheetByName('Movements').getDataRange().getValues()[1];
  const res = applyOps(sandbox, 'nick', [
    { opId: 'n1', entityType: 'movement', entityId: 'm0', kind: 'upsert',
      baseVersion: 1, patch: { Name: 'Miss FAN Sau-lai, Sarah',
        'Validation Status': 'ok', 'Validation Issues': '' } }]);
  assert.deepStrictEqual(res.conflicts, [], JSON.stringify(res));
  const after = ss.getSheetByName('Movements').getDataRange().getValues()[1];
  assert.strictEqual(after[1], 'Miss FAN Sau-lai, Sarah', 'suffix stored in Name');
  assert.strictEqual(after[19], before[19], 'validation status untouched');
  // Derived-only patch: applied noop, no version bump.
  const vBefore = after[26];
  const noop = applyOps(sandbox, 'derived-only', [
    { opId: 'd1', entityType: 'movement', entityId: 'm0', kind: 'upsert',
      baseVersion: 1, patch: { 'Validation Status': 'error',
        'Validation Issues': '["C07"]', 'Remark Type': 'vice' } }]);
  assert.deepStrictEqual(noop.conflicts, [], JSON.stringify(noop));
  assert.strictEqual(noop.applied[0].noop, true);
  const after2 = ss.getSheetByName('Movements').getDataRange().getValues()[1];
  assert.strictEqual(after2[26], vBefore, 'no version bump for derived churn');
});

test('latest landing 3.20: computeOccupancy holder leaving vacates', () => {
  const { sandbox } = createMockGasEnv();
  const mov = (name, fp, tp, dateKey, pn, extra) => Object.assign({
    name, fromPost: fp, fromDept: fp ? 'GLD' : '', toPost: tp,
    toDept: tp ? 'GLD' : '', effDate: dateKey, dateKey, pn,
    remarkType: 'general', rawRemark: '', movementType: 'Posting',
    departureReason: '', superseded: 'FALSE', cancelled: 'FALSE'
  }, extra || {});
  const state = sandbox.computeOccupancy([
    mov('Mr AAA One', '', 'SO(1)', '20240101', '1/2024'),
    mov('Mr AAA One', 'SO(1)', 'SO(2)', '20240601', '2/2024'),
    mov('Ms BBB Two', '', 'SO(1)', '20250101', '1/2025'),
    mov('Ms BBB Two', 'SO(1)', '', '20250601', '2/2025',
      { movementType: 'Departure', departureReason: 'Resignation' }),
    mov('Mr CCC Three', 'SO(9)', 'SO(2)', '20250201', '3/2025'),
    mov('Ms DDD Four', '', 'SO(3)', '20270101', '1/2027'),
    // Same-day successor into SO(4); future leaving of SO(5) ignored.
    mov('Mr EEE Five', '', 'SO(4)', '20240101', '1/2024'),
    mov('Mr EEE Five', 'SO(4)', 'SO(6)', '20240601', '2/2024'),
    mov('Ms FFF Six', '', 'SO(4)', '20240601', '2/2024'),
    mov('Ms GGG Seven', '', 'SO(5)', '20230101', '11/2022'),
    mov('Ms GGG Seven', 'SO(5)', 'PSO(1)', '20270104', '9/2026')
  ], [], '20261217', {});
  // BBB landed SO(1) then departed, no successor: SO(1) vacant,
  // no fallback to AAA. AAA holds SO(2) until CCC lands there.
  assert.ok(!Object.values(state).some((v) => /BBB/.test(v.holder)),
    'departed latest lander vacates: ' + JSON.stringify(state));
  assert.ok(!Object.values(state).some((v) => /AAA/.test(v.holder)),
    'no fallback to earlier lander / superseded at SO(2)');
  assert.ok(Object.values(state).some((v) => /CCC/.test(v.holder)),
    'successor latest landing SO(2)');
  assert.ok(Object.values(state).some((v) => v.status === 'Vacant' && !v.holder),
    'from-only / future-only vacant');
  assert.ok(!Object.values(state).some((v) => /DDD/.test(v.holder)),
    'future landing not holder yet');
  assert.ok(Object.values(state).some((v) => /DDD/.test(v.futureIncoming || '')),
    'future landing is incoming');
  assert.ok(Object.values(state).some((v) => /FFF/.test(v.holder)),
    'same-day successor occupied');
  assert.ok(Object.values(state).some((v) => /GGG/.test(v.holder)),
    'future leaving does not vacate as-of holder');
  assert.strictEqual(get(sandbox, { ping: '1' }).version, '3.23-photo-conflict-yip');
});


test('3.21 photo upload conflict: identity merge, ImageVersion guard', () => {
  const { sandbox, ss } = createMockGasEnv();
  seedColleagues(sandbox, [colleagueRow('p1', 'Miss CHAN Tai-man', '')]);
  // Upload save with a derived local ID merges into the existing row
  // (no photo yet) instead of identity-exists conflict.
  const body = imgData('new-photo');
  const merged = applyOps(sandbox, 'batch-merge-photo', [
    { opId: 'm1', entityType: 'person', entityId: 'hashid', kind: 'upsert',
      baseVersion: 0, baseImageVersion: 0,
      patch: { Name: 'Ms CHAN Tai-man', Title: 'Ms', imageData: body } }
  ]);
  assert.deepStrictEqual(merged.conflicts, [], JSON.stringify(merged));
  assert.strictEqual(merged.applied[0].entityId, 'p1');
  assert.strictEqual(merged.applied[0].imageVersion, 1);
  let row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row[23], sandbox.hashContent_(body));
  assert.strictEqual(ss.getSheetByName('Colleagues')
    .getDataRange().getValues().length, 2, 'no duplicate/blank row');
  // Genuine concurrent replace: baseImageVersion stale, different
  // body -> conflict, server photo untouched.
  const stale = applyOps(sandbox, 'batch-stale-photo', [
    { opId: 'm2', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 2, baseImageVersion: 0,
      patch: { imageData: imgData('other-photo') } }
  ]);
  assert.strictEqual(stale.conflicts.length, 1);
  assert.strictEqual(stale.conflicts[0].reason, 'image-version-mismatch');
  row = colleagueSheetRow(ss, 'p1');
  assert.strictEqual(row[23], sandbox.hashContent_(body));
  // Identical body re-sent (upload landed, then save): no-op.
  const same = applyOps(sandbox, 'batch-same-photo', [
    { opId: 'm3', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 2, baseImageVersion: 0, patch: { imageData: body } }
  ]);
  assert.deepStrictEqual(same.conflicts, []);
  assert.strictEqual(same.applied[0].noop, true);
  // Replace at correct ImageVersion applies; delete likewise.
  const replaced = applyOps(sandbox, 'batch-replace-photo', [
    { opId: 'm4', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 2, baseImageVersion: 1,
      patch: { imageData: imgData('replacement') } }
  ]);
  assert.deepStrictEqual(replaced.conflicts, [], JSON.stringify(replaced));
  assert.strictEqual(replaced.applied[0].imageVersion, 2);
  const deleted = applyOps(sandbox, 'batch-delete-photo', [
    { opId: 'm5', entityType: 'person', entityId: 'p1', kind: 'upsert',
      baseVersion: 3, baseImageVersion: 2, patch: { imageData: '' } }
  ]);
  assert.deepStrictEqual(deleted.conflicts, [], JSON.stringify(deleted));
  assert.strictEqual(deleted.applied[0].imageVersion, 3);
  assert.strictEqual(colleagueSheetRow(ss, 'p1')[23], '');
  assert.strictEqual(get(sandbox, { ping: '1' }).version,
    '3.23-photo-conflict-yip');
});

test('3.22 photo gone: plain-head+nickname merges, blank-name create rejected', () => {
  const { sandbox, ss } = createMockGasEnv();
  seedColleagues(sandbox, [colleagueRow('i7qfgw', 'Mr MAK Ka-fai, Angus', '')]);
  const body = imgData('angus-photo');
  const merged = applyOps(sandbox, 'batch-plain-head-photo', [
    { opId: 'g1', entityType: 'person', entityId: 'qwej0o', kind: 'upsert',
      baseVersion: 0, baseImageVersion: 0,
      patch: { Name: 'MAK Ka-fai', Nickname: 'Angus', imageData: body } }
  ]);
  assert.deepStrictEqual(merged.conflicts, [], JSON.stringify(merged));
  assert.strictEqual(merged.applied[0].entityId, 'i7qfgw');
  const row = colleagueSheetRow(ss, 'i7qfgw');
  assert.strictEqual(row[1], 'MAK Ka-fai, Angus', 'suffix Name kept');
  assert.strictEqual(row[23], sandbox.hashContent_(body));
  assert.strictEqual(ss.getSheetByName('Colleagues')
    .getDataRange().getValues().length, 2, 'no blank-name row');
  const blank = applyOps(sandbox, 'batch-blank-photo', [
    { opId: 'g2', entityType: 'person', entityId: 'newid', kind: 'upsert',
      baseVersion: 0, patch: { Nickname: 'Nobody', imageData: body } }
  ]);
  assert.strictEqual(blank.conflicts.length, 1);
  assert.strictEqual(blank.conflicts[0].reason, 'person-name-required');
  assert.strictEqual(ss.getSheetByName('Colleagues')
    .getDataRange().getValues().length, 2, 'blank create wrote nothing');
});


test('3.23 YIP: derived-ID photo op with Name merges; same photo noop', () => {
  const { sandbox, ss } = createMockGasEnv();
  const body = imgData('yip-photo');
  seedColleagues(sandbox, [colleagueRow('q87tq4', 'Ms YIP Lai-shan', '')]);
  const seeded = applyOps(sandbox, 'batch-yip-seed', [
    { opId: 'y0', entityType: 'person', entityId: 'q87tq4', kind: 'upsert',
      baseVersion: 1, baseImageVersion: 0,
      patch: { Nickname: 'Felicity', Title: 'Ms', imageData: body } }
  ]);
  assert.deepStrictEqual(seeded.conflicts, [], JSON.stringify(seeded));
  // Rebase resend: derived ID, Name added, same body already cloud.
  const same = applyOps(sandbox, 'batch-yip-same', [
    { opId: 'y1', entityType: 'person', entityId: 'oypt6x', kind: 'upsert',
      baseVersion: 0, baseImageVersion: 0,
      patch: { Name: 'YIP Lai-shan', Title: 'Ms', imageData: body } }
  ]);
  assert.deepStrictEqual(same.conflicts, [], JSON.stringify(same));
  assert.strictEqual(same.applied[0].entityId, 'q87tq4');
  assert.strictEqual(same.applied[0].noop, true);
  assert.strictEqual(same.applied[0].imageVersion, 1);
  assert.strictEqual(colleagueSheetRow(ss, 'q87tq4')[17], 2, 'no version bump');
  // Differing photo under derived ID: identity-exists with server
  // row, so frontend rebase can target q87tq4/ImageVersion 6.
  const diff = applyOps(sandbox, 'batch-yip-diff', [
    { opId: 'y2', entityType: 'person', entityId: 'oypt6x', kind: 'upsert',
      baseVersion: 0, baseImageVersion: 0,
      patch: { Name: 'YIP Lai-shan', Title: 'Ms',
        imageData: imgData('yip-new-photo') } }
  ]);
  assert.strictEqual(diff.conflicts.length, 1);
  assert.strictEqual(diff.conflicts[0].reason, 'identity-exists');
  assert.strictEqual(diff.conflicts[0].serverEntity['Person ID'], 'q87tq4');
  assert.strictEqual(diff.conflicts[0].serverEntity.ImageVersion, 1);
  // Without Name it is still rejected, never a blank-name row.
  const blank = applyOps(sandbox, 'batch-yip-blank', [
    { opId: 'y3', entityType: 'person', entityId: 'oypt6x', kind: 'upsert',
      baseVersion: 2, baseImageVersion: 1, patch: { imageData: body } }
  ]);
  assert.strictEqual(blank.conflicts[0].reason, 'person-name-required');
  assert.strictEqual(get(sandbox, { ping: '1' }).version,
    '3.23-photo-conflict-yip');
});
